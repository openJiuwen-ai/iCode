// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChildProcess } from 'node:child_process'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { coreProcessExists, readCoreInstance, verifyCoreInstance, type CoreInstance } from '../../shared/core-instance/core-instance.js'
import { readCoreReadyTimeoutMs, readCoreStartupBudgets, type CoreStartupStateMachine } from './core-startup-state.js'

export interface CoreProcessEnvOptions {
  corePort: number
  daemonPort: number
  credential: string
  componentVersion: string
  nodeId?: string
  serverUrl?: string
  nodeCredential?: string
  pendingNodeId?: string
  pendingNodeCredential?: string
  installRoot?: string
  dataDir?: string
  telemetryFlushMs?: number
  heartbeatMs?: number
}

export function buildCoreProcessEnv(options: CoreProcessEnvOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ICODE_CORE_PORT: String(options.corePort),
    ICODE_LOCAL_CREDENTIAL: options.credential,
    ICODE_DAEMON_URL: `http://127.0.0.1:${options.daemonPort}`,
    ...(options.nodeId ? { ICODE_NODE_ID: options.nodeId } : {}),
    ...(options.serverUrl && options.nodeCredential ? { ICODE_SERVER_URL: options.serverUrl, ICODE_NODE_CREDENTIAL: options.nodeCredential } : {}),
    ICODE_PENDING_NODE_ID: options.pendingNodeId,
    ICODE_PENDING_NODE_CREDENTIAL: options.pendingNodeCredential,
    ...(options.installRoot ? { ICODE_INSTALL_ROOT: options.installRoot } : {}),
    ...(options.dataDir ? { ICODE_DATA_DIR: options.dataDir } : {}),
    ...(options.telemetryFlushMs ? { ICODE_TELEMETRY_FLUSH_MS: String(options.telemetryFlushMs) } : {}),
    ...(options.heartbeatMs ? { ICODE_HEARTBEAT_MS: String(options.heartbeatMs) } : {}),
    ICODE_COMPONENT_VERSION: options.componentVersion,
  }
  if (options.installRoot || env.ICODE_INSTALL_ROOT) {
    delete env.ICODE_SIDELOAD_PLUGINS
  }
  return env
}

export async function stopOwnedCoreProcess(options: {
  core: ChildProcess
  ownedProcesses: ReadonlySet<ChildProcess>
  graceful: boolean
  coreUrl: string
  credential: string
  dataDir?: string
  observeHeaders: () => Record<string, string>
  recordEscalation: (childPid: number, error: Error) => void
}): Promise<boolean> {
  const { core, ownedProcesses, graceful, coreUrl, credential, dataDir } = options
  if (core.exitCode !== null || core.signalCode !== null) return false
  if (!ownedProcesses.has(core)) throw new Error('Core process is not owned by this Daemon')
  let forced = false
  let onExit!: () => void
  let forceTimer: ReturnType<typeof setTimeout> | undefined
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolveExit, reject) => {
      onExit = resolveExit
      core.once('exit', onExit)
      forceTimer = setTimeout(() => {
        forced = true
        options.recordEscalation(core.pid ?? 0, new Error('Core did not exit after SIGTERM within 3 seconds'))
        try {
          if (!core.kill('SIGKILL')) reject(new Error('Core force termination signal failed'))
        } catch (error) { reject(error) }
      }, 3_000)
      deadlineTimer = setTimeout(() => reject(new Error('Core did not exit within 5 seconds')), 5_000)
      if (process.platform === 'win32' && graceful && dataDir) {
        void (async () => {
          const identity = await readCoreInstance(dataDir)
          if (!identity || identity.pid !== core.pid) {
            throw new Error(`Core shutdown identity does not match owned process: expected ${core.pid}, recorded ${identity?.pid ?? 'none'}`)
          }
          await verifyCoreInstance(identity, credential, traceHeaders)
          const response = await fetch(`${coreUrl}/api/supervision/stop`, {
            method: 'POST',
            headers: { ...options.observeHeaders(), authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
            body: JSON.stringify({ instanceId: identity.instanceId }),
            signal: AbortSignal.timeout(2_000),
            redirect: 'error',
          })
          if (response.status !== 202) throw new Error(`Core shutdown was not accepted (${response.status})`)
        })().catch(reject)
      } else {
        try { if (!core.kill('SIGTERM')) reject(new Error('Core termination signal failed')) }
        catch (error) { reject(error) }
      }
    })
    return forced
  } finally {
    clearTimeout(forceTimer)
    clearTimeout(deadlineTimer)
    core.removeListener('exit', onExit)
  }
}

export async function stopAdoptedCoreProcess(options: {
  instance: CoreInstance
  coreUrl: string
  credential: string
  observeHeaders: () => Record<string, string>
}): Promise<void> {
  await verifyCoreInstance(options.instance, options.credential, traceHeaders)
  const response = await fetch(`${options.coreUrl}/api/supervision/stop`, {
    method: 'POST',
    headers: { ...options.observeHeaders(), authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId: options.instance.instanceId }),
    signal: AbortSignal.timeout(2_000),
    redirect: 'error',
  })
  if (response.status !== 202) throw new Error(`Core shutdown was not accepted (${response.status})`)
  const deadline = Date.now() + 5_000
  while (coreProcessExists(options.instance.pid)) {
    if (Date.now() >= deadline) throw new Error('adopted Core did not stop within 5 seconds')
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
  }
}

export interface CoreReadinessWaiter {
  readonly activeWait: Promise<void> | undefined
  abortCurrentProbe(): void
  waitForCore(timeoutMs?: number): Promise<void>
  waitForRestartedCore(started: ChildProcess, readiness: 'business' | 'identity'): Promise<void>
}

export function createCoreReadinessWaiter(options: {
  coreUrl: string
  credential: string
  dataDir?: string
  startup: CoreStartupStateMachine
  isClosing: () => boolean
  currentChild: () => ChildProcess | undefined
  currentVersion: () => string
  releaseSwitchOwnership: () => Promise<void> | undefined
  onReady: (childPid: number, contract: 'base', businessReady: boolean) => void
  createUnavailableError: (cause: Error) => Error
  isUnavailableError: (error: unknown) => boolean
}): CoreReadinessWaiter {
  let coreHealthAbort: AbortController | undefined
  let activeCoreWait: Promise<void> | undefined

  const waitForCore = (timeoutMs = readCoreReadyTimeoutMs()): Promise<void> => {
    if (options.startup.ready) return Promise.resolve()
    if (activeCoreWait) return activeCoreWait
    activeCoreWait = (async () => {
      if (!options.currentChild()) throw new Error('Core is not ready')
      if (options.startup.startup.stage === 'idle' || options.startup.startup.stage === 'failed') options.startup.beginStartup()
      let observed: ChildProcess | undefined = options.currentChild()
      let attemptStartedAt = options.startup.attemptStartedAt ?? Date.now()
      let deadline = attemptStartedAt + timeoutMs
      const budgets = readCoreStartupBudgets()
      let stage: 'spawn' | 'identity' | 'business' = 'spawn'
      let stageStartedAt = attemptStartedAt
      const stageBudget = () => stage === 'spawn' ? budgets.spawn : stage === 'identity' ? budgets.identity : budgets.business
      const stageBudgetError = () => stage === 'spawn'
        ? `Core spawn readiness exceeded ${budgets.spawn}ms`
        : stage === 'identity'
          ? `Core identity readiness exceeded ${budgets.identity}ms`
          : `Core business readiness exceeded ${budgets.business}ms`
      while (!options.isClosing() && options.currentChild() && Date.now() < deadline) {
        const current = options.currentChild()!
        if (current !== observed) {
          observed = current
          attemptStartedAt = options.startup.attemptStartedAt ?? Date.now()
          deadline = attemptStartedAt + timeoutMs
          stage = 'spawn'
          stageStartedAt = attemptStartedAt
        }
        const checkedChild: ChildProcess = current
        let health: { status?: string; pid?: number; businessReady?: boolean } | undefined
        coreHealthAbort = new AbortController()
        try {
          const response = await fetch(`${options.coreUrl}/health`, {
            signal: AbortSignal.any([coreHealthAbort.signal, AbortSignal.timeout(500)]),
          })
          health = response.ok ? await response.json() as { status?: string; pid?: number; businessReady?: boolean } : undefined
          if (health?.status === 'healthy' && health.pid === checkedChild.pid && options.currentChild() === checkedChild && checkedChild.pid) {
            if (stage === 'spawn') {
              stage = 'identity'
              stageStartedAt = Date.now()
              options.startup.transition('identity')
            }
            if (stage === 'identity') {
              try {
                if (options.dataDir) {
                  const identity = await readCoreInstance(options.dataDir)
                  if (!identity || identity.pid !== checkedChild.pid || identity.version !== options.currentVersion()) {
                    throw new Error('Core identity is not ready')
                  }
                  await verifyCoreInstance(identity, options.credential, traceHeaders)
                  if (options.currentChild() !== checkedChild) throw new Error('Core changed during readiness verification')
                }
                await options.releaseSwitchOwnership()
                if (options.currentChild() !== checkedChild || checkedChild.exitCode !== null || checkedChild.signalCode !== null) {
                  throw new Error('Core changed during ownership release')
                }
                options.startup.setIdentified(true)
                stage = 'business'
                stageStartedAt = Date.now()
                options.startup.transition('business')
              } catch (error) {
                if (options.isClosing()) throw error
              }
            }
            if (stage === 'business') {
              const contract = 'base' as const
              options.startup.markReady(contract)
              options.onReady(checkedChild.pid, contract, health.businessReady === true)
              return
            }
          }
        } catch (error) {
          if (options.isClosing()) throw error
        } finally {
          coreHealthAbort = undefined
        }
        if (Date.now() - stageStartedAt >= stageBudget()) throw options.startup.fail(stageBudgetError())
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      if (!options.isClosing() && options.currentChild() && Date.now() >= deadline) {
        throw options.createUnavailableError(options.startup.fail(`Core readiness exceeded ${timeoutMs}ms during ${stage} stage`))
      }
      throw options.createUnavailableError(new Error('Core is not ready'))
    })().finally(() => { activeCoreWait = undefined })
    return activeCoreWait
  }

  const waitForRestartedCore = async (started: ChildProcess, readiness: 'business' | 'identity'): Promise<void> => {
    const deadline = Date.now() + 30_000
    while (!options.isClosing() && Date.now() < deadline) {
      if (options.currentChild() !== started || started.exitCode !== null || started.signalCode !== null) {
        throw options.createUnavailableError(new Error('Restarted Core exited before readiness'))
      }
      if (readiness === 'identity') {
        if (options.startup.identified) return
        await new Promise(resolve => setTimeout(resolve, 25))
        continue
      }
      try {
        await waitForCore(Math.min(5_000, deadline - Date.now()))
        if (options.currentChild() !== started || started.exitCode !== null || started.signalCode !== null) {
          throw options.createUnavailableError(new Error('Restarted Core changed during readiness verification'))
        }
        return
      } catch (error) {
        if (!options.isUnavailableError(error) || options.currentChild() !== started
          || started.exitCode !== null || started.signalCode !== null) throw error
      }
    }
    if (options.isClosing()) throw options.createUnavailableError(new Error('Daemon is closing'))
    throw options.createUnavailableError(new Error('Restarted Core did not become ready within its startup budget'))
  }

  return {
    get activeWait() { return activeCoreWait },
    abortCurrentProbe: () => { coreHealthAbort?.abort() },
    waitForCore,
    waitForRestartedCore,
  }
}
