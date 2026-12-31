// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type CoreStartupStage = 'idle' | 'spawn' | 'identity' | 'business' | 'ready' | 'failed'

export interface CoreStartupState {
  stage: CoreStartupStage
  startedAt?: string
  elapsedMs?: number
  error?: string
  contract?: 'base'
}

export interface CoreRestartBudgetState {
  attempts: number
  exhausted: boolean
  nextDelayMs?: number
}

export interface CoreStartupBudgets {
  spawn: number
  identity: number
  business: number
}

export interface DaemonTimingConfig {
  livenessIntervalMs: number
  livenessLagThresholdMs: number
  livenessFailureLimit: number
  livenessRecoveryBudget: number
  livenessRecoveryDelayMs: number
  coreRestartBudget: number
}

export function positiveIntegerEnv(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const configured = env[name]
  if (configured === undefined) return fallback
  const value = Number(configured)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
  return value
}

export function readDaemonTimingConfig(env: NodeJS.ProcessEnv = process.env): DaemonTimingConfig {
  const livenessIntervalMs = positiveIntegerEnv('ICODE_CORE_LIVENESS_INTERVAL_MS', 5_000, env)
  const livenessLagThresholdMs = positiveIntegerEnv('ICODE_CORE_LIVENESS_LAG_MS', 5_000, env)
  const livenessFailureLimit = positiveIntegerEnv('ICODE_CORE_LIVENESS_FAILURES', 3, env)
  const livenessRecoveryBudget = positiveIntegerEnv('ICODE_CORE_LIVENESS_RECOVERIES', 3, env)
  const livenessRecoveryDelayMs = positiveIntegerEnv('ICODE_CORE_LIVENESS_RECOVERY_DELAY_MS', 1_000, env)
  const coreRestartBudget = positiveIntegerEnv('ICODE_CORE_RESTART_BUDGET', 10, env)
  for (const [name, fallback] of [
    ['ICODE_CORE_STARTUP_TIMEOUT_MS', 30_000],
    ['ICODE_CORE_IDENTITY_TIMEOUT_MS', 15_000],
    ['ICODE_CORE_BUSINESS_TIMEOUT_MS', 180_000],
    ['ICODE_CORE_READY_TIMEOUT_MS', 240_000],
  ] as const) positiveIntegerEnv(name, fallback, env)
  return {
    livenessIntervalMs,
    livenessLagThresholdMs,
    livenessFailureLimit,
    livenessRecoveryBudget,
    livenessRecoveryDelayMs,
    coreRestartBudget,
  }
}

export function readCoreStartupBudgets(env: NodeJS.ProcessEnv = process.env): CoreStartupBudgets {
  return {
    spawn: positiveIntegerEnv('ICODE_CORE_STARTUP_TIMEOUT_MS', 30_000, env),
    identity: positiveIntegerEnv('ICODE_CORE_IDENTITY_TIMEOUT_MS', 15_000, env),
    business: positiveIntegerEnv('ICODE_CORE_BUSINESS_TIMEOUT_MS', 180_000, env),
  }
}

export function readCoreReadyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntegerEnv('ICODE_CORE_READY_TIMEOUT_MS', 240_000, env)
}

export interface CoreStartupStateMachine {
  readonly ready: boolean
  readonly identified: boolean
  readonly restarts: number
  readonly startup: CoreStartupState
  readonly attemptStartedAt: number | undefined
  readonly restartExhausted: boolean
  restartState(): CoreRestartBudgetState
  setReady(value: boolean): void
  setIdentified(value: boolean): void
  beginStartup(): void
  transition(stage: CoreStartupStage): void
  markReady(contract: 'base'): void
  markAdopted(): void
  fail(message: string): Error
  resetRestartBudget(): void
  cancelScheduledRestart(): void
  markExited(): void
  incrementRestarts(): void
  scheduleRestart(onRestart: () => void): void
}

export function createCoreStartupStateMachine(options: {
  restartBudget: number
  baseRestartDelayMs?: number
  now?: () => number
  onStage?: (stage: CoreStartupStage, elapsedMs: number, error?: unknown) => void
  onRestartExhausted?: (attempts: number, budget: number, error: Error) => void
}): CoreStartupStateMachine {
  const now = options.now ?? (() => Date.now())
  const baseRestartDelayMs = options.baseRestartDelayMs ?? 100
  let ready = false
  let identified = false
  let restarts = 0
  let startup: CoreStartupState = { stage: 'idle' }
  let attemptStartedAt: number | undefined
  let restartAttempts = 0
  let restartExhausted = false
  let nextRestartDelayMs: number | undefined
  let restartTimer: NodeJS.Timeout | undefined

  const cancelScheduledRestart = () => {
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = undefined
    }
    nextRestartDelayMs = undefined
  }

  const beginStartup = () => {
    attemptStartedAt = now()
    startup = { stage: 'spawn', startedAt: new Date(attemptStartedAt).toISOString(), elapsedMs: 0 }
    options.onStage?.('spawn', 0)
  }

  const transition = (stage: CoreStartupStage) => {
    const startedAt = attemptStartedAt
    startup = {
      stage,
      ...(startedAt === undefined ? {} : { startedAt: new Date(startedAt).toISOString(), elapsedMs: now() - startedAt }),
    }
    options.onStage?.(stage, startup.elapsedMs ?? 0)
  }

  const fail = (message: string) => {
    const error = new Error(message)
    const startedAt = attemptStartedAt
    startup = {
      stage: 'failed',
      ...(startedAt === undefined ? {} : { startedAt: new Date(startedAt).toISOString(), elapsedMs: now() - startedAt }),
      error: message,
    }
    options.onStage?.('failed', startup.elapsedMs ?? 0, error)
    return error
  }

  const resetRestartBudget = () => {
    restartAttempts = 0
    restartExhausted = false
    nextRestartDelayMs = undefined
  }

  const markReady = (contract: 'base') => {
    transition('ready')
    startup = { ...startup, contract }
    ready = true
    resetRestartBudget()
  }

  const markAdopted = () => {
    ready = true
    identified = true
    attemptStartedAt = now()
    startup = { stage: 'ready', startedAt: new Date(attemptStartedAt).toISOString(), elapsedMs: 0 }
    options.onStage?.('ready', 0)
    resetRestartBudget()
  }

  const scheduleRestart = (onRestart: () => void) => {
    const budget = options.restartBudget
    if (restartAttempts >= budget) {
      restartExhausted = true
      nextRestartDelayMs = undefined
      const error = fail(`Core restart budget exhausted after ${budget} consecutive restarts`)
      options.onRestartExhausted?.(restartAttempts, budget, error)
      return
    }
    restartAttempts++
    nextRestartDelayMs = Math.min(baseRestartDelayMs * 2 ** (restartAttempts - 1), 30_000)
    restartTimer = setTimeout(() => {
      restartTimer = undefined
      nextRestartDelayMs = undefined
      onRestart()
    }, nextRestartDelayMs)
  }

  const markExited = () => {
    ready = false
    identified = false
    startup = { stage: 'idle' }
  }

  const incrementRestarts = () => {
    restarts++
  }

  return {
    get ready() { return ready },
    get identified() { return identified },
    get restarts() { return restarts },
    get startup() { return startup },
    get attemptStartedAt() { return attemptStartedAt },
    get restartExhausted() { return restartExhausted },
    restartState: () => ({
      attempts: restartAttempts,
      exhausted: restartExhausted,
      ...(nextRestartDelayMs === undefined ? {} : { nextDelayMs: nextRestartDelayMs }),
    }),
    setReady: value => { ready = value },
    setIdentified: value => { identified = value },
    beginStartup,
    transition,
    markReady,
    markAdopted,
    fail,
    resetRestartBudget,
    cancelScheduledRestart,
    markExited,
    incrementRestarts,
    scheduleRestart,
  }
}
