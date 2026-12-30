// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type CoreLivenessPhase = 'running' | 'degraded' | 'unresponsive' | 'stopped'

export interface CoreLivenessSnapshot {
  failures: number
  lastProbeAt?: string
  error?: string
  state: CoreLivenessPhase
  recoveries: number
  recoveryExhausted: boolean
  nextRecoveryAt?: string
}

export interface CoreLivenessProbeResult {
  status?: unknown
  pid?: unknown
  eventLoopLagMs?: unknown
  businessReady?: unknown
}

export interface CoreLivenessLogger {
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface CoreLivenessMonitor {
  state(): CoreLivenessSnapshot
  readonly error: string | undefined
  resetStreak(): void
  scheduleProbe(): void
  probeOnce(): Promise<void>
  stop(): void
  waitClosed(): Promise<void>
  close(): Promise<void>
}

export interface CoreLivenessMonitorOptions {
  intervalMs: number
  lagThresholdMs: number
  failureLimit: number
  recoveryBudget: number
  recoveryDelayMs: number
  now?: () => number
  isClosing: () => boolean
  supervisedPid: () => number | undefined
  isCoreReady: () => boolean
  isTransactionActive: () => boolean
  isInstallTransactionActive: () => Promise<boolean>
  fetchHealth: (signal: AbortSignal) => Promise<CoreLivenessProbeResult>
  verifyIdentity: (pid: number) => Promise<void>
  onRecoveredOrReady: () => void
  onUnresponsive: () => void
  onIdentifiedChange: (identified: boolean) => void
  recoverCore: () => Promise<void>
  recordProcess: (componentId: string, phase: string, attributes?: Record<string, string | number | boolean>, error?: unknown) => void
  logger: CoreLivenessLogger
}

export function createCoreLivenessMonitor(options: CoreLivenessMonitorOptions): CoreLivenessMonitor {
  const now = options.now ?? (() => Date.now())
  type LivenessFields = Omit<CoreLivenessSnapshot, 'state'>
  let liveness: LivenessFields = { failures: 0, recoveries: 0, recoveryExhausted: false }
  let healthyProbes = 0
  let probeTimer: NodeJS.Timeout | undefined
  let probeScheduledAt: number | undefined
  let probeAbort: AbortController | undefined
  let activeProbe: Promise<void> | undefined
  let recoveryTimer: NodeJS.Timeout | undefined
  let recoveryRunning = false
  let activeRecovery: Promise<void> | undefined

  const setLiveness = (patch: Partial<LivenessFields>) => {
    liveness = { ...liveness, ...patch }
  }

  const derivedState = (): CoreLivenessPhase => {
    if (!options.supervisedPid()) return 'stopped'
    if (liveness.failures >= options.failureLimit) return 'unresponsive'
    if (liveness.failures > 0) return 'degraded'
    return options.isCoreReady() ? 'running' : 'stopped'
  }

  const exhaustRecovery = () => {
    liveness.recoveryExhausted = true
    liveness.nextRecoveryAt = undefined
    try {
      options.recordProcess(
        'client-core',
        'liveness.recovery.exhausted',
        { attempts: liveness.recoveries, budget: options.recoveryBudget },
        new Error(`Core stayed unresponsive after ${liveness.recoveries} bounded restarts`),
      )
    } catch (reportError) {
      options.logger.error('client-daemon.liveness.recovery.report.failed', reportError)
    }
  }

  const scheduleProbe = (delayMs = options.intervalMs) => {
    if (options.isClosing() || probeTimer || !options.supervisedPid()) return
    const expectedDelayMs = delayMs
    probeScheduledAt = now()
    probeTimer = setTimeout(() => {
      probeTimer = undefined
      const scheduledAt = probeScheduledAt
      probeScheduledAt = undefined
      const timerSlipMs = scheduledAt === undefined ? 0 : now() - scheduledAt - expectedDelayMs
      const sleepSlipThresholdMs = Math.max(options.intervalMs, options.lagThresholdMs, 2_000)
      if (timerSlipMs > sleepSlipThresholdMs) {
        healthyProbes = 0
        if (liveness.failures < options.failureLimit) setLiveness({ failures: 0 })
        scheduleProbe(Math.min(options.intervalMs, 1_500))
        return
      }
      activeProbe = probeOnce().finally(() => { activeProbe = undefined })
    }, expectedDelayMs)
  }

  const scheduleRecovery = () => {
    if (options.isClosing() || recoveryTimer || recoveryRunning || liveness.recoveryExhausted) return
    if (liveness.recoveries >= options.recoveryBudget) {
      exhaustRecovery()
      return
    }
    const delay = options.isTransactionActive()
      ? options.recoveryDelayMs
      : Math.min(options.recoveryDelayMs * 2 ** liveness.recoveries, 30_000)
    liveness.nextRecoveryAt = new Date(now() + delay).toISOString()
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined
      if (options.isTransactionActive()) {
        scheduleRecovery()
        return
      }
      activeRecovery = recoverUnresponsiveCore().finally(() => { activeRecovery = undefined })
    }, delay)
  }

  const recoverUnresponsiveCore = async () => {
    if (options.isClosing() || recoveryRunning || liveness.recoveryExhausted) return
    const pid = options.supervisedPid()
    if (!pid || liveness.failures < options.failureLimit) {
      liveness.nextRecoveryAt = undefined
      return
    }
    recoveryRunning = true
    liveness.nextRecoveryAt = undefined
    liveness.recoveries++
    let retry = false
    try {
      if (options.isTransactionActive() || await options.isInstallTransactionActive()) {
        liveness.recoveries--
        retry = true
        return
      }
      options.recordProcess('client-core', 'liveness.recovery.started', {
        childPid: pid,
        attempt: liveness.recoveries,
        budget: options.recoveryBudget,
        intervalMs: options.intervalMs,
      })
      await options.recoverCore()
      healthyProbes = 0
      scheduleProbe()
    } catch (error) {
      options.logger.error('client-daemon.liveness.recovery.failed', error)
      try {
        const failedPid = options.supervisedPid()
        options.recordProcess(
          'client-core',
          'liveness.recovery.failed',
          { attempt: liveness.recoveries, budget: options.recoveryBudget, ...(failedPid ? { childPid: failedPid } : {}) },
          error,
        )
      } catch (reportError) {
        options.logger.error('client-daemon.liveness.recovery.report.failed', reportError)
      }
      setLiveness({
        failures: Math.max(liveness.failures, options.failureLimit),
        error: `Core liveness recovery failed: ${error instanceof Error ? error.message : String(error)}`,
      })
      if (liveness.recoveries >= options.recoveryBudget) exhaustRecovery()
      else retry = true
    } finally {
      recoveryRunning = false
      scheduleProbe()
      if (retry) scheduleRecovery()
    }
  }

  const probeOnce = async () => {
    if (options.isClosing()) return
    const pid = options.supervisedPid()
    if (!pid) return
    if (!options.isCoreReady() && recoveryRunning) return
    if (!options.isCoreReady() && liveness.failures === 0 && liveness.error === undefined) return
    const observedAt = new Date(now()).toISOString()
    const probeStartedAt = now()
    const controller = new AbortController()
    probeAbort = controller
    let eventLoopLagMs: number | undefined
    try {
      const health = await options.fetchHealth(controller.signal)
      if (health.status !== 'healthy' || health.pid !== pid) throw new Error(`health identity mismatch (pid ${String(health.pid)})`)
      if (health.businessReady !== undefined && typeof health.businessReady !== 'boolean') throw new Error('health returned an invalid businessReady')
      if (health.eventLoopLagMs !== undefined) {
        if (typeof health.eventLoopLagMs !== 'number' || !Number.isFinite(health.eventLoopLagMs)) throw new Error('health returned an invalid eventLoopLagMs')
        eventLoopLagMs = health.eventLoopLagMs
        if (eventLoopLagMs > options.lagThresholdMs) throw new Error(`event loop lag ${Math.round(eventLoopLagMs)}ms exceeds ${options.lagThresholdMs}ms`)
      }
      if (options.isClosing() || options.supervisedPid() !== pid) return
      const recovered = liveness.error !== undefined
      healthyProbes++
      const stable = healthyProbes >= options.failureLimit
      setLiveness({
        failures: 0,
        error: undefined,
        lastProbeAt: observedAt,
        ...(stable ? { recoveries: 0, recoveryExhausted: false, nextRecoveryAt: undefined } : {}),
      })
      if (recoveryTimer) {
        clearTimeout(recoveryTimer)
        recoveryTimer = undefined
      }
      if (recovered || !options.isCoreReady()) {
        options.onRecoveredOrReady()
        if (recovered) {
          options.recordProcess('client-core', 'liveness.recovered', {
            childPid: pid,
            durationMs: now() - probeStartedAt,
            ...(eventLoopLagMs === undefined ? {} : { eventLoopLagMs }),
          })
        }
        try {
          await options.verifyIdentity(pid)
          options.onIdentifiedChange(true)
        } catch (error) {
          options.onIdentifiedChange(false)
          options.logger.warn('client-daemon.liveness.identify.failed', error)
        }
      }
    } catch (error) {
      if (options.isClosing() || options.supervisedPid() !== pid) return
      healthyProbes = 0
      const failures = liveness.failures + 1
      const message = `Core liveness probe failed: ${error instanceof Error ? error.message : String(error)}`
      setLiveness({ failures, lastProbeAt: observedAt, ...(failures >= options.failureLimit ? { error: message } : {}) })
      if (failures === options.failureLimit) {
        options.onUnresponsive()
        try {
          options.recordProcess(
            'client-core',
            'liveness.failed',
            {
              childPid: pid,
              failures,
              intervalMs: options.intervalMs,
              lagThresholdMs: options.lagThresholdMs,
              durationMs: now() - probeStartedAt,
              ...(eventLoopLagMs === undefined ? {} : { eventLoopLagMs }),
            },
            error,
          )
        } catch (reportError) {
          options.logger.error('client-daemon.liveness.report.failed', reportError)
        }
      }
      if (failures >= options.failureLimit) scheduleRecovery()
    } finally {
      if (probeAbort === controller) probeAbort = undefined
      scheduleProbe()
    }
  }

  const stop = () => {
    probeScheduledAt = undefined
    if (probeTimer) {
      clearTimeout(probeTimer)
      probeTimer = undefined
    }
    if (recoveryTimer) {
      clearTimeout(recoveryTimer)
      recoveryTimer = undefined
    }
    probeAbort?.abort()
  }

  const waitClosed = async () => {
    if (activeProbe) await activeProbe
    if (activeRecovery) {
      await activeRecovery.catch(error => options.logger.error('client-daemon.liveness.recovery.failed', error))
    }
  }

  return {
    state: () => ({ ...liveness, state: derivedState() }),
    get error() { return liveness.error },
    resetStreak: () => {
      healthyProbes = 0
      setLiveness({ failures: 0, error: undefined })
    },
    scheduleProbe,
    probeOnce,
    stop,
    waitClosed,
    async close() {
      stop()
      await waitClosed()
    },
  }
}
