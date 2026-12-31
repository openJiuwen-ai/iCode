// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readStoppedComponents } from '../../updates/src/installed-components.js'
import { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createDaemonRecoveryJournal } from '../../../../observability/telemetry/src/adapters/daemon/recovery-journal.js'
import { installLogger } from '../../../../observability/telemetry/src/logger.js'
import { createProcessRuntimeHealth, setupTelemetry, traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createMetricsRegistry } from '../../../../observability/telemetry/src/metrics/registry.js'
import { metricNodeRegistrySeriesLimit } from '../../../../observability/telemetry/src/metrics/limits.js'
import { nodeMetricPoints } from '../../../../observability/telemetry/src/metrics/node.js'
import type { Operation } from '../../../../operations/applications/contracts/operations.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'
import { installTransactionActive } from '../../installation/src/install-transaction.js'
import { activePlatformComponent, InvalidPlatformInventoryError, readPlatformInventory, type PlatformComponentReference } from '../../installation/src/platform-component-store.js'
import { ClientUpdateIntent as DaemonUpdates, UpdateManagementHttpError } from '../../updates/src/client-update-intent.js'
import { deviceManagement } from '../../integrations/control/src/device-management.js'
import { collectAndUploadClientLogs, uploadCollectedClientLogs } from '../../integrations/control/src/client-log-collection.js'
import { DEFAULT_STEADY_HEARTBEAT_MS, startDaemonHeartbeat, type CoreHeartbeatApplyRequest, type CoreHeartbeatApplyResult, type CoreHeartbeatSnapshot } from '../../integrations/control/src/management.js'
import { clientComponentVersion } from '../../shared/component-version/client-component-version.js'
import { coreInstanceAlive, coreProcessExists, readCoreInstance, verifyCoreInstance, type CoreInstance } from '../../shared/core-instance/core-instance.js'
import { CoreUnavailableError, createDaemonManagement, verifyDaemonCoreArtifact } from '../../updates/src/daemon-management.js'
import { fullRepairActive, installationOwner } from '../../updates/src/installation-state.js'
import { type CorePlatformState } from '../../updates/src/switch-core-platform.js'
import { createCoreLivenessMonitor, type CoreLivenessSnapshot } from './core-liveness.js'
import { buildCoreProcessEnv, createCoreReadinessWaiter, stopAdoptedCoreProcess, stopOwnedCoreProcess } from './core-process.js'
import { createCoreStartupStateMachine, readDaemonTimingConfig, type CoreRestartBudgetState, type CoreStartupState } from './core-startup-state.js'
import { createDaemonDiagnostics, type DiagnosticsState } from './diagnostics.js'
import { prepareBootstrapUninstall, promotePendingDeviceRegistration } from './device-registration.js'
import { createDaemonHttpServer } from './http-routes.js'
import { createProcessHistory, processHistoryPhases, type ProcessHistoryRecord, type ProcessHistoryState } from './process-history.js'
import { createRemoteAttachedSync } from './remote-attached-sync.js'

interface DaemonState {
  status: 'running' | 'stopped'
  corePid?: number
  restarts: number
  coreStartup: CoreStartupState
  restart: CoreRestartBudgetState
  connected: boolean
  lastHeartbeat?: string
  heartbeatError?: string
  updateHeartbeatError?: string
  heartbeatIntervalMs: number
  heartbeatTrigger?: { protocol: 1; nodeId: string; origin: string }
  components: ComponentState[]
  recovery: { pendingEvents: number; exhaustedEvents: number; droppedEvents: number; deliveryError?: string; restoreFailures: number; saveFailures: number; pendingWrites: number; shutdownIncomplete: boolean; persistenceError?: string }
  coreRecovery: { state: 'pending' | 'running' | 'completed' | 'failed'; attempts: number; startedAt?: string; completedAt?: string; error?: string; nextRetryAt?: string; exhausted?: boolean }
  platform: import('../../updates/contracts/recovery-view.js').PlatformState
  lastUpdate?: { transactionId: string; componentId: string; fromVersion?: string; toVersion: string; phase: string; at: string; error?: string }
  diagnostics: DiagnosticsState
  logging?: { queued: number; dropped: number; failed: boolean; error?: string }
  liveness: CoreLivenessSnapshot
  processes: ProcessHistoryRecord[]
  processHistory: ProcessHistoryState
}

type PlatformState = CorePlatformState

export interface DaemonRuntime {
  context: Context
  port: number
  state(): DaemonState
  close(options?: { preserveCore?: boolean }): Promise<void>
}

export interface DaemonOptions {
  port?: number
  corePort: number
  credential: string
  restartDelayMs?: number
  serverUrl?: string
  nodeId?: string
  nodeHostname?: string
  nodePlatform?: string
  nodeCredential?: string
  pendingNodeId?: string
  pendingNodeCredential?: string
  heartbeatMs?: number
  updateAuthorizeTimeoutMs?: number
  dataDir?: string
  releasePublicKey?: string
  gatewayPort?: number
  telemetryFlushMs?: number
  installRoot?: string
  onUpgradeExit?: () => void
  recordTelemetry?: (record: TelemetryRecord) => void
}

export const UPDATE_HEARTBEAT_TIMEOUT_MS = 10_000
export const UPDATE_AUTHORIZE_TIMEOUT_MS = 30_000
const UPDATE_TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const UPDATE_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_CONNECT', 'UND_ERR_SOCKET'])

function hasErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  while (queue.length && seen.size < 8) {
    const current = queue.shift()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && codes.has(code)) return true
    const cause = (current as { cause?: unknown }).cause
    if (cause) queue.push(cause)
  }
  return false
}

export function classifyUpdateRestartError(error: unknown): { status: number; message: string } {
  const status = error && typeof error === 'object' && 'status' in error ? Number((error as { status?: unknown }).status) : undefined
  const timedOut = status === 504
    || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    || (error instanceof Error && error.cause instanceof Error && (error.cause.name === 'TimeoutError' || error.cause.name === 'AbortError'))
    || hasErrorCode(error, UPDATE_TIMEOUT_CODES)
  if (timedOut) return { status: 504, message: '升级授权请求超时（Control 未在 30 秒内响应），请稍后重试。' }
  const networkFailed = status === 502 || status === 503 || error instanceof TypeError || hasErrorCode(error, UPDATE_NETWORK_CODES)
  if (networkFailed) return { status: 503, message: '无法连接 Control 获取升级授权，请检查网络或服务状态后重试。' }
  return { status: 409, message: error instanceof Error ? error.message : String(error) }
}

async function startDaemonRuntime(options: DaemonOptions): Promise<{ runtime: DaemonRuntime; startHeartbeat: () => void }> {
  if (!options.credential) throw new Error('local credential is required')
  const timing = readDaemonTimingConfig()
  const registered = Boolean(options.nodeCredential)
  const pending = Boolean(options.pendingNodeId || options.pendingNodeCredential)
  if (options.serverUrl && !registered && !pending
    || registered && (!options.serverUrl || !options.nodeId || !options.nodeCredential)
    || pending && (!options.serverUrl || !options.pendingNodeId || !options.pendingNodeCredential || !options.nodeHostname || !options.nodePlatform)
    || (registered || options.nodeId) && pending) {
    throw new Error('incomplete device management configuration')
  }
  if (options.dataDir) await mkdir(options.dataDir, { recursive: true })

  let emitProcessHistoryFailure: (error: Error) => void = () => {}
  let observeRecoveryPersistence: () => void = () => {}
  let observedRecoveryPersistenceError: string | undefined
  const processHistory = createProcessHistory({
    file: options.dataDir && join(options.dataDir, 'process-history.ndjson'),
    onPersistError: error => emitProcessHistoryFailure(error),
  })
  await processHistory.restore()

  let installedCoreSelection: Awaited<ReturnType<typeof activePlatformComponent>> | undefined
  let installedCoreReference: PlatformComponentReference | undefined
  let installedCoreSelectionError: Error | undefined
  let inventoryError: InvalidPlatformInventoryError | undefined
  if (options.installRoot) {
    const dataDir = options.dataDir ?? join(options.installRoot, 'state')
    try { installedCoreReference = (await readPlatformInventory(dataDir)).components.find(item => item.componentId === 'client-core')! }
    catch (error) { if (!(error instanceof InvalidPlatformInventoryError)) throw error; inventoryError = error }
    if (installedCoreReference) {
      try { installedCoreSelection = await verifyDaemonCoreArtifact(dataDir, installedCoreReference) }
      catch (error) { if (!(error instanceof CoreUnavailableError)) throw error; installedCoreSelectionError = error }
    }
  }

  const daemonVersion = process.env.ICODE_COMPONENT_VERSION ?? clientComponentVersion
  const context = new Context()
  const logDirectory = options.installRoot ? join(options.installRoot, 'logs') : options.dataDir && join(options.dataDir, 'logs')
  const logs = logDirectory
    ? installLogger(context, logDirectory, 'client-daemon', {
      secrets: [options.credential, ...(options.nodeCredential ? [options.nodeCredential] : []), ...(options.pendingNodeCredential ? [options.pendingNodeCredential] : [])],
    })
    : undefined

  let child: ChildProcess | undefined
  let adoptedCore: CoreInstance | undefined
  let adoptionTimer: NodeJS.Timeout | undefined
  let adoptionCheck: Promise<void> | undefined
  const supervisedPid = () => child?.pid ?? adoptedCore?.pid
  const coreProcesses = new Set<ChildProcess>()
  let daemonPort = options.port ?? 0
  let closing = false
  let retiring = false
  let updates: DaemonUpdates | undefined
  let uninstallTimer: NodeJS.Timeout | undefined
  let coreMaintenance: Promise<void> | undefined
  let deviceActivationTimer: NodeJS.Timeout | undefined
  let updateHeartbeatError: string | undefined
  let updatesRestored = false
  let updateView: string | undefined
  let coreRecovery: DaemonState['coreRecovery'] = { state: 'pending', attempts: 0 }
  let restartingCore = false
  const heartbeatHolder: { current?: ReturnType<typeof startDaemonHeartbeat> } = {}
  let releaseSwitchOwnership: (() => Promise<void>) | undefined

  let platform: PlatformState = {
    currentVersion: inventoryError
      ? 'unknown'
      : installedCoreReference?.version ?? process.env.ICODE_CORE_BOOTSTRAP_VERSION ?? process.env.ICODE_COMPONENT_VERSION ?? '2.0.0',
  }
  let bootstrapReference: PlatformComponentReference | undefined = installedCoreReference
  let coreStartError: string | undefined = inventoryError?.message ?? installedCoreSelectionError?.message
  let remote = registered
  const daemonManagement = createDaemonManagement(options)
  const recoveryJournal = createDaemonRecoveryJournal({ options, closing: () => closing, remote: () => remote })
  const coreUrl = `http://127.0.0.1:${options.corePort}`

  const recordedPlatform = await daemonManagement.restore(platform)
  if (recordedPlatform.currentPath || recordedPlatform.stagedPath || recordedPlatform.selectionPending
    || recordedPlatform.baseRecovery && !['completed', 'failed'].includes(recordedPlatform.baseRecovery.phase)) {
    coreStartError = 'unfinished legacy Core selection requires full installation repair'
    installedCoreSelectionError = new CoreUnavailableError(new Error(coreStartError))
  }
  platform = { currentVersion: platform.currentVersion, bootstrapReference }

  if (!inventoryError && !installedCoreSelectionError && options.installRoot && platform.bootstrapReference) {
    bootstrapReference = platform.bootstrapReference
    installedCoreSelection = undefined
    installedCoreSelectionError = undefined
    coreStartError = undefined
    try { installedCoreSelection = await verifyDaemonCoreArtifact(options.dataDir ?? join(options.installRoot, 'state'), bootstrapReference) }
    catch (error) { if (!(error instanceof CoreUnavailableError)) throw error; installedCoreSelectionError = error; coreStartError = error.message }
  }
  if (options.installRoot && !platform.currentPath && installedCoreSelection && installedCoreSelection.version !== platform.currentVersion) {
    throw new Error('Core platform version differs from its selected bootstrap artifact')
  }

  await recoveryJournal.restore()

  const metricsRegistry = options.serverUrl && options.nodeCredential && options.nodeId ? createMetricsRegistry({ seriesLimit: metricNodeRegistrySeriesLimit }) : undefined
  const processHealth = createProcessRuntimeHealth()
  const daemonTelemetry = setupTelemetry({
    serviceName: 'client-daemon',
    nodeId: options.nodeId ?? 'local',
    version: platform.currentVersion,
    ...(metricsRegistry ? { metrics: { registry: metricsRegistry, push: {
      url: new URL('/api/node/otlp/v1/metrics', options.serverUrl).href, credential: options.nodeCredential!,
    } } } : {}),
    record: record => {
      options.recordTelemetry?.(record)
      if (/^(?:process|diagnostic)\./.test(record.name)) {
        void recoveryJournal.queue(record).catch(error => {
          context.logger('daemon.recovery').warn('optional rescue evidence could not be saved', error)
        }).then(observeRecoveryPersistence)
      }
    },
    otlp: {
      tracesUrl: `${coreUrl}/api/otlp/v1/traces`,
      logsUrl: `${coreUrl}/api/otlp/v1/logs`,
      headers: { authorization: `Bearer ${options.credential}` },
      ...(options.telemetryFlushMs !== undefined ? { scheduledDelayMillis: options.telemetryFlushMs } : {}),
    },
  })
  daemonTelemetry.provide(context)
  metricsRegistry?.provider(() => nodeMetricPoints({ telemetry: daemonTelemetry.state(), runtime: processHealth.read() }))

  observeRecoveryPersistence = () => {
    const persistenceError = recoveryJournal.state().persistenceError
    if (persistenceError === observedRecoveryPersistenceError) return
    observedRecoveryPersistenceError = persistenceError
    if (persistenceError === undefined) return
    daemonTelemetry.observe.event('recovery.persistence.failed', {
      componentId: 'client-daemon',
      phase: 'persistence-failed',
      saveFailures: recoveryJournal.state().saveFailures,
      restoreFailures: recoveryJournal.state().restoreFailures,
    }, new Error(persistenceError))
  }
  emitProcessHistoryFailure = error => daemonTelemetry.observe.event('process.history.persist.failed', {
    componentId: 'client-daemon',
    phase: 'persist-failed',
    retained: processHistory.state().retained,
  }, error)

  const recordStage = (stage: CoreStartupState['stage'], elapsedMs: number, error?: unknown) => {
    daemonTelemetry.observe.event('process.stage', { componentId: 'client-core', version: platform.currentVersion, stage, elapsedMs }, error)
  }

  let recordProcess: (componentId: string, phase: string, attributes?: Record<string, string | number | boolean>, error?: unknown, observedAt?: string) => void = () => {}

  const startup = createCoreStartupStateMachine({
    restartBudget: timing.coreRestartBudget,
    baseRestartDelayMs: options.restartDelayMs,
    onStage: recordStage,
    onRestartExhausted: (attempts, budget, error) => {
      coreStartError = error.message
      recordProcess('client-core', 'restart.exhausted', { attempts, budget }, error)
    },
  })

  let emitPlatformEvent: () => void = () => {}

  const liveness = createCoreLivenessMonitor({
    intervalMs: timing.livenessIntervalMs,
    lagThresholdMs: timing.livenessLagThresholdMs,
    failureLimit: timing.livenessFailureLimit,
    recoveryBudget: timing.livenessRecoveryBudget,
    recoveryDelayMs: timing.livenessRecoveryDelayMs,
    isClosing: () => closing,
    supervisedPid,
    isCoreReady: () => startup.ready,
    isTransactionActive: () => Boolean(coreMaintenance || restartingCore),
    isInstallTransactionActive: () => installTransactionActive(options.installRoot),
    fetchHealth: async signal => {
      const response = await fetch(`${coreUrl}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(500)]) })
      if (!response.ok) throw new Error(`health request failed (${response.status})`)
      return await response.json() as { status?: unknown; pid?: unknown; eventLoopLagMs?: unknown; businessReady?: unknown }
    },
    verifyIdentity: async pid => {
      if (!options.dataDir) return
      const identity = await readCoreInstance(options.dataDir)
      if (!identity || identity.pid !== pid) throw new Error('Core identity changed during liveness recovery')
      await verifyCoreInstance(identity, options.credential, traceHeaders)
    },
    onRecoveredOrReady: () => {
      startup.setReady(true)
      startup.resetRestartBudget()
      void recoveryJournal.flush()
      emitPlatformEvent()
    },
    onUnresponsive: () => {
      startup.setReady(false)
      startup.setIdentified(false)
      emitPlatformEvent()
    },
    onIdentifiedChange: identified => startup.setIdentified(identified),
    recoverCore: async () => { await withCoreMaintenance(() => restartCore('business')) },
    recordProcess: (componentId, phase, attributes, error) => recordProcess(componentId, phase, attributes, error),
    logger: context.logger('daemon.liveness'),
  })

  const components = (): ComponentState[] => [
    {
      id: 'client-core',
      type: 'platform',
      version: platform.currentVersion,
      ...(platform.stagedVersion ? { desiredVersion: platform.stagedVersion } : {}),
      health: coreStartError || platform.lastError || liveness.error ? 'critical' : platform.stagedVersion ? 'pending' : startup.ready ? 'healthy' : supervisedPid() ? 'pending' : 'offline',
      ...(liveness.error ?? coreStartError ?? platform.lastError ? { lastError: liveness.error ?? coreStartError ?? platform.lastError } : {}),
    },
  ]

  const diagnostics = createDaemonDiagnostics({
    dataDir: options.dataDir,
    installRoot: options.installRoot,
    coreUrl,
    corePort: options.corePort,
    gatewayPort: options.gatewayPort ?? 45833,
    secrets: () => [options.credential, options.nodeCredential],
    isClosing: () => closing,
    currentChildPid: () => child?.pid,
    platformVersions: () => ({ currentVersion: platform.currentVersion, stagedVersion: platform.stagedVersion }),
    components,
    probeHealthPid: async (url, signal) => {
      signal.throwIfAborted()
      try {
        const value = await fetch(url, { signal: AbortSignal.timeout(300) }).then(response => response.json()) as { pid?: unknown }
        return typeof value.pid === 'number' ? value.pid : 0
      } catch { /* fallback-reviewed: diagnostic-pid */ return 0 }
    },
    fetchCoreDiagnostic: () => fetch(`${coreUrl}/api/diagnostics/snapshot`, {
      headers: { authorization: `Bearer ${options.credential}` }, signal: AbortSignal.timeout(500),
    }).then(response => response.ok ? response.json() : undefined).catch(() => { /* fallback-reviewed: diagnostic-core */ return undefined }) as Promise<{ breadcrumbs?: unknown; desired?: unknown } | undefined>,
    observeEvent: (name, attributes, error) => daemonTelemetry.observe.event(name, attributes, error),
    recordProcess: (componentId, phase, attributes, error, observedAt) => recordProcess(componentId, phase, attributes, error, observedAt),
  })

  recordProcess = (componentId, phase, attributes = {}, error, observedAt) => {
    if (closing && phase === 'exited') return
    if (processHistoryPhases.has(phase)) {
      const failure = error === undefined ? undefined : error instanceof Error ? error.message : String(error)
      processHistory.append({
        at: observedAt ?? new Date().toISOString(),
        componentId,
        phase,
        ...(typeof attributes.childPid === 'number' ? { pid: attributes.childPid } : {}),
        ...(typeof attributes.exitCode === 'number' ? { exitCode: attributes.exitCode } : {}),
        ...(typeof attributes.signal === 'string' && attributes.signal ? { signal: attributes.signal } : {}),
        ...(typeof attributes.runnerPid === 'number' ? { runnerPid: attributes.runnerPid } : {}),
        ...(typeof attributes.durationMs === 'number' ? { durationMs: attributes.durationMs } : {}),
        ...(typeof attributes.eventLoopLagMs === 'number' ? { eventLoopLagMs: attributes.eventLoopLagMs } : {}),
        ...(failure === undefined ? {} : { error: (logs ? logs.redact(failure) : failure).slice(0, 1_024) }),
      })
    }
    const operationId = `process:${options.nodeId ?? 'local'}:${componentId}`.slice(0, 128)
    const values = { componentId, version: components().find(component => component.id === componentId)?.version ?? platform.currentVersion, phase, 'operation.id': operationId, ...attributes }
    diagnostics.setProcessEvidence(componentId, values)
    daemonTelemetry.observe.event(`process.${phase}`, values, error)
    if (error) diagnostics.emitSnapshot(error, { componentId, 'operation.id': operationId })
  }

  const state = (): DaemonState => {
    const hb = heartbeatHolder.current?.state()
    return {
    status: startup.ready ? 'running' : 'stopped',
    corePid: supervisedPid(),
    restarts: startup.restarts,
    coreStartup: startup.startup,
    restart: startup.restartState(),
    connected: hb?.connected ?? false,
    lastHeartbeat: hb?.lastHeartbeat,
    heartbeatError: hb?.heartbeatError,
    updateHeartbeatError,
    heartbeatIntervalMs: hb?.heartbeatIntervalMs ?? options.heartbeatMs ?? DEFAULT_STEADY_HEARTBEAT_MS,
    ...(remote ? { heartbeatTrigger: { protocol: 1, nodeId: options.nodeId!, origin: new URL(options.serverUrl!).origin } } : {}),
    components: components(),
    diagnostics: diagnostics.state(),
    recovery: recoveryJournal.state(),
    coreRecovery,
    liveness: liveness.state(),
    processes: processHistory.recent(20),
    processHistory: processHistory.state(),
    platform: {
      currentVersion: platform.currentVersion,
      stagedVersion: platform.stagedVersion,
      readyToRestart: !inventoryError && Boolean(platform.stagedVersion),
      ...(inventoryError ? { recoveryError: inventoryError.message } : {}),
      ...(platform.baseRecovery ? {
        baseUpdate: {
          planId: platform.baseRecovery.plan.id,
          phase: platform.baseRecovery.phase,
          version: platform.baseRecovery.plan.releases.find(item => item.componentId === 'client-core')!.version,
          error: platform.baseRecovery.error,
        },
      } : {}),
    },
    ...(logs ? { logging: logs.state() } : {}),
  }
  }

  observeRecoveryPersistence()

  const remoteAttachedSync = createRemoteAttachedSync({
    gatewayPort: options.gatewayPort,
    credential: options.credential,
    hostNodeId: () => options.nodeId,
    logger: context.logger('daemon.remote-sync'),
    recordEvent: (name, attributes, error) => {
      daemonTelemetry.observe.event(name, { componentId: 'client-daemon', version: platform.currentVersion, ...attributes }, error)
    },
  })
  let lastRemoteSyncVersion: string | undefined
  let remoteSyncAbort: AbortController | undefined
  let activeRemoteSync: Promise<void> | undefined
  let remoteSyncRetryTimer: NodeJS.Timeout | undefined
  let remoteProductCommitTimer: NodeJS.Timeout | undefined
  let remoteProductWatchTimer: NodeJS.Timeout | undefined
  let businessReadyWatch: { pid: number; ready: Promise<boolean>; cancel: () => void } | undefined
  const clearBusinessReadyWatch = () => {
    businessReadyWatch?.cancel()
    businessReadyWatch = undefined
  }
  const watchCoreBusinessReady = (expectedPid: number, initiallyReady: boolean) => {
    clearBusinessReadyWatch()
    let timer: NodeJS.Timeout | undefined
    let finish!: (ready: boolean) => void
    const ready = new Promise<boolean>(resolve => { finish = resolve })
    businessReadyWatch = { pid: expectedPid, ready, cancel: () => { clearTimeout(timer); finish(false) } }
    if (initiallyReady) { finish(true); return }
    const deadline = Date.now() + 60_000
    const current = () => !closing && startup.ready && child?.pid === expectedPid && businessReadyWatch?.ready === ready
    const poll = async () => {
      if (!current() || Date.now() >= deadline) return finish(false)
      try {
        const response = await fetch(`${coreUrl}/health`, { signal: AbortSignal.timeout(500) })
        if (response.ok) {
          const health = await response.json() as { status?: unknown; pid?: unknown; businessReady?: unknown }
          if (!current()) return finish(false)
          if (health.status === 'healthy' && health.pid === expectedPid && health.businessReady === true) {
            finish(true)
            void heartbeatHolder.current?.triggerNow()
            return
          }
        }
      } catch (error) {
        if (!current()) return finish(false)
        context.logger('daemon.readiness').debug('core.business-ready.probe.failed', { pid: expectedPid, error: error instanceof Error ? error.message : String(error) })
      }
      if (!current()) return finish(false)
      timer = setTimeout(() => { void poll() }, 100).unref()
    }
    timer = setTimeout(() => { void poll() }, 100).unref()
  }
  const readDesiredProductVersion = async (): Promise<string | undefined> => {
    if (!options.dataDir) return undefined
    const releaseFile = join(options.dataDir, 'product-release.json')
    if (!existsSync(releaseFile)) return undefined
    const parsed = JSON.parse(await readFile(releaseFile, 'utf8')) as { release?: { version?: unknown } }
    return typeof parsed?.release?.version === 'string' && parsed.release.version.trim()
      ? parsed.release.version.trim()
      : undefined
  }
  const checkAndScheduleRemoteVersionSync = () => {
    if (closing || !options.gatewayPort || !options.dataDir) return
    void readDesiredProductVersion().then(productVersion => {
      if (productVersion) scheduleRemoteVersionSync(productVersion)
    }, error => {
      context.logger('daemon.remote-sync').error('daemon.remote-sync.read-product-version.failed', error)
    })
  }
  const scheduleDelayedProductVersionCheck = () => {
    if (closing || !options.gatewayPort || !options.dataDir) return
    if (remoteProductCommitTimer) clearTimeout(remoteProductCommitTimer)
    remoteProductCommitTimer = setTimeout(() => {
      remoteProductCommitTimer = undefined
      checkAndScheduleRemoteVersionSync()
    }, 3_000)
    remoteProductCommitTimer.unref()
  }
  if (options.gatewayPort && options.dataDir) {
    remoteProductWatchTimer = setInterval(() => {
      checkAndScheduleRemoteVersionSync()
    }, 30_000)
    remoteProductWatchTimer.unref()
  }
  const scheduleRemoteVersionSync = (version: string, attempt = 0) => {
    if (closing || !options.gatewayPort || !version || version === 'unknown' || version === lastRemoteSyncVersion) return
    if (remoteSyncRetryTimer) {
      clearTimeout(remoteSyncRetryTimer)
      remoteSyncRetryTimer = undefined
    }
    remoteSyncAbort?.abort()
    const abort = new AbortController()
    remoteSyncAbort = abort
    const task = remoteAttachedSync.triggerVersionSyncAfterUpgrade(version, abort.signal).then(result => {
      if (closing || abort.signal.aborted) return
      if (result.failed.length === 0) {
        lastRemoteSyncVersion = version
        return
      }
      if (attempt < 5) {
        const delayMs = Math.min(60_000, 10_000 * (attempt + 1))
        remoteSyncRetryTimer = setTimeout(() => {
          remoteSyncRetryTimer = undefined
          scheduleRemoteVersionSync(version, attempt + 1)
        }, delayMs)
        remoteSyncRetryTimer.unref()
      }
    }).catch(error => {
      if (!closing && !abort.signal.aborted) {
        context.logger('daemon.remote-sync').error('daemon.remote-sync.unexpected-failure', error)
        daemonTelemetry.observe.event('daemon.remote-sync.failed', { componentId: 'client-daemon', version }, error)
        if (attempt < 5) {
          const delayMs = Math.min(60_000, 10_000 * (attempt + 1))
          remoteSyncRetryTimer = setTimeout(() => {
            remoteSyncRetryTimer = undefined
            scheduleRemoteVersionSync(version, attempt + 1)
          }, delayMs)
          remoteSyncRetryTimer.unref()
        }
      }
    }).finally(() => {
      if (remoteSyncAbort === abort) remoteSyncAbort = undefined
      if (activeRemoteSync === task) activeRemoteSync = undefined
    })
    activeRemoteSync = task
  }

  const readinessWaiter = createCoreReadinessWaiter({
    coreUrl,
    credential: options.credential,
    dataDir: options.dataDir,
    startup,
    isClosing: () => closing,
    currentChild: () => child,
    currentVersion: () => platform.currentVersion,
    releaseSwitchOwnership: () => releaseSwitchOwnership?.(),
    onReady: (childPid, contract, businessReady) => {
      coreStartError = undefined
      recordProcess('client-core', 'ready', { childPid, readinessContract: contract })
      void recoveryJournal.flush()
      liveness.scheduleProbe()
      checkAndScheduleRemoteVersionSync()
      scheduleDelayedProductVersionCheck()
      void heartbeatHolder.current?.triggerNow()
      watchCoreBusinessReady(childPid, businessReady)
    },
    createUnavailableError: cause => new CoreUnavailableError(cause),
    isUnavailableError: error => error instanceof CoreUnavailableError,
  })

  const startChild = () => {
    if (inventoryError) throw inventoryError
    if (closing) return
    if (adoptedCore) return adoptedCore
    if (child) return child
    startup.cancelScheduledRestart()
    startup.setReady(false)
    startup.setIdentified(false)
    liveness.resetStreak()
    startup.beginStartup()
    if (installedCoreSelectionError) {
      coreStartError = installedCoreSelectionError.message
      startup.fail(coreStartError)
      recordProcess('client-core', 'start-failed', { reason: 'installed-component-selection' }, installedCoreSelectionError)
      return
    }
    const installedCore = installedCoreSelection && join(installedCoreSelection.directory, 'core/index.js')
    const bundledCore = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../core/src/entry/client-core.ts' : '../core/index.js', import.meta.url))
    const coreEntry = installedCore || bundledCore
    if (!existsSync(coreEntry)) {
      const error = new Error(`Selected Core entry is missing: ${coreEntry}`)
      coreStartError = error.message
      startup.fail(coreStartError)
      recordProcess('client-core', 'start-failed', { entry: coreEntry }, error)
      return
    }
    const sourceMode = coreEntry.endsWith('.ts')
    const spawned = spawn(process.execPath, sourceMode ? ['--import', 'tsx', coreEntry] : [coreEntry], {
      env: buildCoreProcessEnv({
        corePort: options.corePort,
        daemonPort,
        credential: options.credential,
        componentVersion: platform.currentVersion,
        nodeId: options.nodeId,
        serverUrl: options.serverUrl,
        nodeCredential: options.nodeCredential,
        pendingNodeId: options.pendingNodeId,
        pendingNodeCredential: options.pendingNodeCredential,
        installRoot: options.installRoot,
        dataDir: options.dataDir,
        telemetryFlushMs: options.telemetryFlushMs,
        heartbeatMs: options.heartbeatMs,
      }),
      detached: process.platform === 'win32',
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    child = spawned
    coreProcesses.add(spawned)
    recordProcess('client-core', 'started', { childPid: spawned.pid ?? 0 })
    spawned.once('error', error => recordProcess('client-core', 'start-failed', { childPid: spawned.pid ?? 0 }, error))
    spawned.once('exit', (exitCode, signal) => {
      recordProcess(
        'client-core',
        'exited',
        { childPid: spawned.pid ?? 0, exitCode: exitCode ?? -1, signal: signal ?? '', requested: closing },
        !closing && (exitCode !== 0 || signal) ? new Error(`client-core exited (${signal ?? exitCode})`) : undefined,
      )
      coreProcesses.delete(spawned)
      if (child !== spawned) return
      child = undefined
      clearBusinessReadyWatch()
      startup.markExited()
      liveness.resetStreak()
      readinessWaiter.abortCurrentProbe()
      if (!closing) {
        startup.incrementRestarts()
        startup.scheduleRestart(startChild)
      }
    })
    setTimeout(() => void (async () => {
      while (!closing && child === spawned && !startup.ready) {
        try { await readinessWaiter.waitForCore() }
        catch (error) {
          if (!closing && child === spawned) recordProcess('client-core', 'not-ready', {}, error)
        }
        if (!closing && child === spawned && !startup.ready) await new Promise(resolve => setTimeout(resolve, 250))
      }
    })(), 0)
    return spawned
  }

  const stopCoreProcess = (core: ChildProcess, graceful = startup.ready) => stopOwnedCoreProcess({
    core,
    ownedProcesses: coreProcesses,
    graceful,
    coreUrl,
    credential: options.credential,
    dataDir: options.dataDir,
    observeHeaders: () => daemonTelemetry.observe.headers(),
    recordEscalation: (childPid, error) => recordProcess('client-core', 'termination-escalated', { childPid }, error),
  })

  const stopAdoptedCore = async () => {
    const current = adoptedCore
    if (!current) return
    await stopAdoptedCoreProcess({
      instance: current,
      coreUrl,
      credential: options.credential,
      observeHeaders: () => daemonTelemetry.observe.headers(),
    })
    if (adoptedCore === current) adoptedCore = undefined
    startup.setReady(false)
    startup.setIdentified(false)
  }

  const handleAdoptedCoreExit = (current: CoreInstance) => {
    adoptedCore = undefined
    startup.markExited()
    liveness.resetStreak()
    startup.incrementRestarts()
    recordProcess('client-core', 'exited', { childPid: current.pid })
    startup.scheduleRestart(startChild)
  }

  const monitorAdoptedCore = () => {
    adoptionCheck = (async () => {
      const current = adoptedCore
      if (closing || !current) return
      if (!coreProcessExists(current.pid)) {
        handleAdoptedCoreExit(current)
        return
      }
      try {
        await verifyCoreInstance(current, options.credential, traceHeaders)
        startup.setReady(true)
        startup.setIdentified(true)
        coreStartError = undefined
        liveness.scheduleProbe()
      } catch (error) {
        if (options.dataDir && !await coreInstanceAlive(options.dataDir, current)) {
          handleAdoptedCoreExit(current)
          return
        }
        startup.setReady(false)
        startup.setIdentified(false)
        coreStartError = error instanceof Error ? error.message : String(error)
        recordProcess('client-core', 'supervision-failed', { childPid: current.pid }, error)
      }
    })().finally(() => {
      adoptionCheck = undefined
      if (!closing && adoptedCore) adoptionTimer = setTimeout(monitorAdoptedCore, 250)
    })
  }

  const restartCoreProcess = async (readiness: 'business' | 'identity'): Promise<Record<string, string | number | boolean>> => {
    if (adoptedCore) {
      const oldPid = adoptedCore.pid
      if (adoptionTimer) { clearTimeout(adoptionTimer); adoptionTimer = undefined }
      try {
        await adoptionCheck
        await stopAdoptedCore()
        const started = startChild()
        if (!started?.pid || !child || started !== child) throw new CoreUnavailableError(new Error(coreStartError ?? 'Core could not be started'))
        await readinessWaiter.waitForRestartedCore(child, readiness)
        return { oldPid, newPid: started.pid, forced: false }
      } catch (error) {
        if (!closing && adoptedCore && !adoptionTimer) adoptionTimer = setTimeout(monitorAdoptedCore, 250)
        throw error
      }
    }
    if (!child && !adoptedCore) {
      startup.cancelScheduledRestart()
      const started = startChild()
      if (!started?.pid || !child || started !== child) throw new CoreUnavailableError(new Error(coreStartError ?? 'Core could not be started'))
      await readinessWaiter.waitForRestartedCore(child, readiness)
      return { oldPid: 0, newPid: started.pid }
    }
    if (!child?.pid) throw new Error('Core is not supervised')
    const restartingChild = child
    const oldPid = restartingChild.pid!
    const graceful = startup.ready
    startup.setReady(false)
    startup.setIdentified(false)
    const forced = await stopCoreProcess(restartingChild, graceful)
    const deadline = Date.now() + 5_000
    while (!child && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    const activeCoreWait = readinessWaiter.activeWait
    if (readiness === 'business' && activeCoreWait) await activeCoreWait.catch(() => { /* fallback-reviewed: restart-wait */ })
    const started = child
    if (!started) throw new CoreUnavailableError(new Error(coreStartError ?? 'Core could not be restarted'))
    await readinessWaiter.waitForRestartedCore(started, readiness)
    return { oldPid, newPid: started.pid ?? 0, forced }
  }

  const restartCore = async (readiness: 'business' | 'identity' = 'business') => {
    if (inventoryError) throw inventoryError
    if (restartingCore) throw new Error('Core restart is already in progress')
    restartingCore = true
    recordProcess('client-core', 'restart-requested')
    try {
      const result = await restartCoreProcess(readiness)
      startup.resetRestartBudget()
      recordProcess('client-core', 'restart-completed', result)
      return result
    } catch (error) {
      recordProcess('client-core', 'restart-failed', {}, error)
      throw error
    } finally { restartingCore = false }
  }

  const activateDevice = async () => {
    if (!options.gatewayPort) return restartCore()
    const id = randomUUID()
    const url = `http://127.0.0.1:${options.gatewayPort}/api/supervision/core-activation`
    const notify = async (phase: 'drain' | 'ready' | 'failed') => {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(phase === 'drain' ? 35_000 : 5_000),
        headers: { authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id, phase }),
      })
      if (response.status !== 200) throw new Error(`Gateway rejected Core activation ${phase} (${response.status})`)
    }
    await notify('drain')
    let ready = false
    try {
      const result = await withCoreMaintenance(() => restartCore('business'))
      const watch = businessReadyWatch
      if (!watch || watch.pid !== result.newPid || !await watch.ready || businessReadyWatch !== watch || closing || child?.pid !== watch.pid) {
        throw new Error('Activated Core did not reach business readiness')
      }
      ready = true
      return result
    } finally {
      await notify(ready ? 'ready' : 'failed')
    }
  }

  const withCoreMaintenance = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (inventoryError) throw inventoryError
    if (coreMaintenance) throw new Error('Core maintenance or activation is already in progress')
    let settled!: () => void
    coreMaintenance = new Promise<void>(resolveSettled => { settled = resolveSettled })
    try {
      const release = options.installRoot ? await acquireFileLock(join(options.installRoot, 'client-management.lock')) : undefined
      let released = false
      const releaseOnce = async () => { if (released) return; released = true; await release?.() }
      releaseSwitchOwnership = releaseOnce
      try {
        if (closing || await installTransactionActive(options.installRoot)) throw new Error('client is closing or installation has not committed')
        return await operation()
      } finally {
        releaseSwitchOwnership = undefined
        await releaseOnce()
      }
    } finally {
      coreMaintenance = undefined
      settled()
    }
  }

  const executeOperation = async (operation: Operation, signal: AbortSignal): Promise<Record<string, string | number | boolean>> => {
    if (operation.nodeId !== options.nodeId) throw new Error('operation targets another node')
    switch (operation.kind) {
      case 'rollback-component': throw new Error('program rollback belongs to the independent Installer')
      case 'restart-core': return withCoreMaintenance(restartCore)
      case 'collect-logs': {
        if (!options.serverUrl || !options.nodeCredential) throw new Error('Control connection is not configured for log collection')
        if (!logDirectory) throw new Error('client log directory is not configured')
        return collectAndUploadClientLogs({
          logDir: logDirectory,
          serverUrl: options.serverUrl,
          nodeCredential: options.nodeCredential,
          operationId: operation.id,
          secrets: [options.credential, options.nodeCredential, options.pendingNodeCredential],
          signal,
        })
      }
      case 'collect-remote-logs': {
        if (!options.serverUrl || !options.nodeCredential) throw new Error('Control connection is not configured for log collection')
        if (!operation.endpointId) throw new Error('collect-remote-logs requires endpointId')
        const opSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        const archive = await remoteAttachedSync.collectRemoteLogs(operation.endpointId, opSignal, daemonTelemetry.observe.headers())
        return uploadCollectedClientLogs({
          archive,
          serverUrl: options.serverUrl,
          nodeCredential: options.nodeCredential,
          operationId: operation.id,
          extraResult: { endpointId: operation.endpointId },
          timeoutMs: 30_000,
          signal: opSignal,
        })
      }
      default: throw new Error('operation is not a Daemon recovery action')
    }
  }

  const logOpsAbort = new AbortController()
  const activeLogOps = new Set<string>()
  let logOpsChain: Promise<void> = Promise.resolve()

  const runOneOperation = async (operation: Operation, signal: AbortSignal) => {
    await daemonTelemetry.observe.run('daemon.remote-operation', {
      componentId: 'client-daemon',
      'operation.id': operation.id,
      kind: operation.kind,
      ...(operation.endpointId ? { 'endpoint.id': operation.endpointId } : {}),
    }, async scope => {
      const result = await daemonManagement.executeOnce(operation.id, () => executeOperation(operation, signal))
      const response = await fetch(`${options.serverUrl!.replace(/\/$/, '')}/api/node/operations/${encodeURIComponent(operation.id)}/result`, {
        method: 'POST',
        redirect: 'error',
        headers: { ...daemonTelemetry.observe.headers(), authorization: `Bearer ${options.nodeCredential}`, 'content-type': 'application/json' },
        body: JSON.stringify(result),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`operation result rejected: ${response.status}`)
      scope.event('daemon.remote-operation.result', { componentId: 'client-daemon', kind: operation.kind, status: result.status })
    })
  }

  const runOperations = async (operations: Operation[], signal: AbortSignal) => {
    for (const operation of operations) {
      if (operation.kind === 'collect-logs' || operation.kind === 'collect-remote-logs') {
        if (closing || logOpsAbort.signal.aborted || activeLogOps.has(operation.id)) continue
        activeLogOps.add(operation.id)
        logOpsChain = logOpsChain.then(async () => {
          try {
            if (closing || logOpsAbort.signal.aborted) return
            await runOneOperation(operation, logOpsAbort.signal)
          } catch (error) {
            if (!closing && !logOpsAbort.signal.aborted) {
              context.logger('daemon.remote-operation').error('daemon.log-operation.failed', { operationId: operation.id, kind: operation.kind }, error)
            }
          } finally {
            activeLogOps.delete(operation.id)
          }
        })
        continue
      }
      await runOneOperation(operation, signal)
    }
  }

  const ensureUpdates = async (): Promise<DaemonUpdates | undefined> => {
    if (!options.installRoot || !options.nodeId || !options.nodeCredential || !options.serverUrl) return undefined
    updates ??= new DaemonUpdates({
      root: options.installRoot,
      nodeId: options.nodeId,
      observe: daemonTelemetry.observe,
      request: async (path, input) => {
        const timeoutMs = path === '/api/node/update-authorize' || path === '/api/node/update-retry'
          ? (options.updateAuthorizeTimeoutMs ?? UPDATE_AUTHORIZE_TIMEOUT_MS)
          : UPDATE_HEARTBEAT_TIMEOUT_MS
        const response = await fetch(new URL(path, options.serverUrl), {
          method: 'POST',
          redirect: 'error',
          headers: { ...daemonTelemetry.observe.headers(), authorization: `Bearer ${options.nodeCredential}`, 'content-type': 'application/json' },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!response.ok) {
          const text = (await response.text()).slice(0, 4096)
          const contentType = response.headers.get('content-type') ?? ''
          let detail: string | undefined
          if (contentType.includes('application/json') && text) {
            const parsed = JSON.parse(text) as { error?: unknown }
            if (typeof parsed?.error === 'string' && parsed.error.trim()) detail = parsed.error
          }
          throw new UpdateManagementHttpError(response.status, detail ?? `update management rejected (${response.status}): ${text}`)
        }
        return response.json()
      },
      components: async () => {
        if (startup.ready) {
          const response = await fetch(`${coreUrl}/api/components`, {
            headers: { authorization: `Bearer ${options.credential}` },
            signal: AbortSignal.timeout(2_000),
            redirect: 'error',
          })
          if (!response.ok) throw new Error(`Core installation observation failed (${response.status})`)
          const body = await response.json() as { components: ComponentState[] }
          if (!Array.isArray(body.components)) throw new Error('Core installation observation is invalid')
          return body.components
        }
        return (await readStoppedComponents(options.dataDir!)).map(item => item.id === 'client-daemon' ? { ...item, version: daemonVersion, health: 'healthy' as const } : item)
      },
    })
    if (!updatesRestored) {
      await updates.restore()
      updatesRestored = true
    }
    return updates
  }

  const collectStoppedComponents = async (): Promise<ComponentState[]> => {
    if (options.installRoot && options.dataDir) {
      return (await readStoppedComponents(options.dataDir)).map(item => item.id === 'client-daemon'
        ? { ...item, version: daemonVersion, health: 'healthy' as const }
        : item.id === 'client-core' && (liveness.error || coreStartError)
          ? { ...item, health: 'critical' as const, lastError: liveness.error ?? coreStartError }
          : item)
    }
    return components()
  }

  const unifiedHeartbeat = startDaemonHeartbeat({
    isRemote: () => remote,
    serverUrl: () => options.serverUrl,
    nodeId: () => options.nodeId,
    nodeCredential: () => options.nodeCredential,
    nodeHostname: options.nodeHostname,
    nodePlatform: options.nodePlatform,
    dataDir: options.dataDir,
    installRoot: options.installRoot,
    heartbeatMs: options.heartbeatMs,
    localGatewayUrl: options.gatewayPort ? `http://127.0.0.1:${options.gatewayPort}` : undefined,
    localCredential: options.credential,
    observe: daemonTelemetry.observe,
    isSuspended: async () => {
      if (await fullRepairActive(options.installRoot)) return true
      return Boolean(await installationOwner(options.installRoot))
    },
    onSuspended: async () => {
      if (options.installRoot && await installationOwner(options.installRoot)) {
        const activeUpdates = await ensureUpdates()
        await activeUpdates?.refresh()
      }
    },
    beforeHeartbeat: () => diagnostics.ingestRunnerEvents(),
    hasClientUpdates: () => Boolean(options.installRoot && options.nodeId && options.nodeCredential && options.serverUrl),
    prepareUpdate: async () => {
      const activeUpdates = await ensureUpdates()
      if (!activeUpdates) return undefined
      try {
        const prepared = await activeUpdates.prepareHeartbeat()
        updateHeartbeatError = undefined
        return prepared
      } catch (error) {
        updateHeartbeatError = error instanceof Error ? error.message : String(error)
        context.logger('daemon.updates').error('daemon.update.heartbeat.failed', error)
        throw error
      }
    },
    applyUpdateResult: async (report, result) => {
      const activeUpdates = await ensureUpdates()
      if (!activeUpdates) return
      try {
        await activeUpdates.applyHeartbeatResult(report, result)
        updateHeartbeatError = undefined
      } catch (error) {
        updateHeartbeatError = error instanceof Error ? error.message : String(error)
        context.logger('daemon.updates').error('daemon.update.heartbeat.failed', error)
        throw error
      }
    },
    needsFastUpdateHeartbeat: () => Boolean(updates?.needsFastHeartbeat()),
    isRecoveryActive: () => Boolean(!startup.ready || coreStartError || liveness.error || restartingCore),
    collectCoreSnapshot: async signal => {
      if (startup.ready && !restartingCore) {
        try {
          const response = await fetch(`${coreUrl}/api/management/heartbeat-snapshot`, {
            headers: { authorization: `Bearer ${options.credential}` },
            signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
            redirect: 'error',
          })
          if (response.ok) {
            const snapshot = await response.json() as CoreHeartbeatSnapshot
            if (Array.isArray(snapshot.components)) {
              const stamped = snapshot.components.map(item => item.id === 'client-daemon'
                ? { ...item, version: daemonVersion, health: 'healthy' as const }
                : item)
              return { coreReady: true, components: stamped, snapshot: { ...snapshot, components: stamped } }
            }
          } else if (response.status !== 404) {
            daemonTelemetry.observe.event('daemon.core.snapshot.failed', { componentId: 'client-daemon', status: response.status })
          }
        } catch (error) {
          daemonTelemetry.observe.event('daemon.core.snapshot.failed', { componentId: 'client-daemon' }, error)
        }
      }
      return { coreReady: false, components: await collectStoppedComponents() }
    },
    dispatchCore: async (request: CoreHeartbeatApplyRequest, signal: AbortSignal): Promise<CoreHeartbeatApplyResult | undefined> => {
      if (!startup.ready || restartingCore) return undefined
      const response = await fetch(`${coreUrl}/api/management/heartbeat-apply`, {
        method: 'POST',
        headers: { ...daemonTelemetry.observe.headers(), authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, daemonVersion }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        redirect: 'error',
      })
      if (response.status === 404) return undefined
      if (!response.ok) throw new Error(`Core management dispatch rejected (${response.status}): ${(await response.text()).slice(0, 4096)}`)
      return await response.json() as CoreHeartbeatApplyResult
    },
    runRecoveryOperations: runOperations,
    ensureCoreRunning: async () => {
      if (!child && !adoptedCore && !startup.restartExhausted) {
        startChild()
        await readinessWaiter.waitForCore()
      }
    },
    onHeartbeatFailed: () => {
      if (!child && !adoptedCore && !startup.restartExhausted) startChild()
    },
    afterHeartbeat: () => {
      observeRecoveryPersistence()
      const view = JSON.stringify(updates?.state())
      if (view !== updateView) { updateView = view; httpServer.emitPlatform() }
      if (heartbeatHolder.current?.state().connected) checkAndScheduleRemoteVersionSync()
    },
  })
  heartbeatHolder.current = unifiedHeartbeat
  let requestedHeartbeat: Promise<string | void> | undefined
  let nextHeartbeatRequest = 0

  const httpServer = createDaemonHttpServer({
    credential: options.credential,
    observe: daemonTelemetry.observe,
    logger: context.logger('http'),
    isClosing: () => closing,
    inventoryError: () => inventoryError,
    getState: state,
    triggerHeartbeat: async () => {
      if (!remote || !options.nodeId || !options.nodeCredential || !options.serverUrl || !startup.ready || restartingCore || coreMaintenance) {
        return { status: 409, body: { error: 'managed Core is not ready' } }
      }
      if (!requestedHeartbeat) {
        if (performance.now() < nextHeartbeatRequest) return { status: 429, body: { error: 'heartbeat was requested too recently' } }
        requestedHeartbeat = unifiedHeartbeat.triggerNow().finally(() => {
          nextHeartbeatRequest = performance.now() + 1_000
          requestedHeartbeat = undefined
        })
      }
      const lastHeartbeat = await requestedHeartbeat
      if (!lastHeartbeat) return { status: 503, body: { error: 'managed heartbeat did not complete' } }
      return { status: 200, body: { nodeId: options.nodeId, lastHeartbeat } }
    },
    getPlatformView: () => state().platform,
    getClientUpdateStatus: async () => {
      await updates?.refresh()
      const owner = await installationOwner(options.installRoot)
      const repair = owner?.bootstrap && await fullRepairActive(options.installRoot)
        ? { targetId: owner.target.id, planId: owner.bootstrap.plan.planId } : undefined
      return { current: updates?.projection(), updates: updates?.state(), ...(repair ? { repair } : {}) }
    },
    restartClientUpdate: async targetId => {
      if (!updates) return { status: 409, body: { error: 'installed update management is unavailable' } }
      try { return { status: 202, body: await updates.restart(targetId) } }
      catch (error) {
        const classified = classifyUpdateRestartError(error)
        return { status: classified.status, body: { error: classified.message } }
      }
    },
    retryClientUpdate: async targetId => {
      if (!options.installRoot || !options.nodeId || !options.nodeCredential || !options.serverUrl) {
        return { status: 409, body: { error: 'installed update management is unavailable' } }
      }
      if (await fullRepairActive(options.installRoot) || await installationOwner(options.installRoot)) {
        return { status: 409, body: { error: 'installation transaction is currently active' } }
      }
      try {
        const receiver = await ensureUpdates()
        if (!receiver) return { status: 409, body: { error: 'installed update management is unavailable' } }
        const result = await receiver.retry(targetId)
        await unifiedHeartbeat.triggerNow()
        const view = JSON.stringify(receiver.state())
        if (view !== updateView) { updateView = view; httpServer.emitPlatform() }
        return { status: 200, body: { ...result, updates: receiver.state() } }
      } catch (error) {
        if (error instanceof UpdateManagementHttpError) return { status: error.status, body: { error: error.message } }
        const classified = classifyUpdateRestartError(error)
        return { status: classified.status, body: { error: classified.message } }
      }
    },
    restartCore: async () => {
      if (restartingCore || coreMaintenance) return { status: 409, body: { error: 'Core restart or activation is already in progress' } }
      try {
        const result = await withCoreMaintenance(async () => {
          let preparedTarget = false
          try {
            const updateState = options.dataDir ? JSON.parse(await readFile(join(options.dataDir, 'client-update.json'), 'utf8')) as { current?: { phase?: string } } : undefined
            preparedTarget = updateState?.current?.phase === 'prepared'
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          return await restartCore(preparedTarget ? 'identity' : 'business')
        })
        return { status: 200, body: result }
      } catch (error) {
        return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } }
      }
    },
    deviceRegisterPrecondition: async () => await installTransactionActive(options.installRoot)
      ? { status: 409, body: { error: 'installation has not committed' } }
      : undefined,
    registerDevice: async claimToken => {
      if (remote) {
        try {
          return { status: 200, body: await deviceManagement(options.nodeId!, options.serverUrl!, options.nodeCredential!).bind(claimToken) }
        } catch (error) {
          return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } }
        }
      }
      if (!options.serverUrl || !options.pendingNodeId || !options.pendingNodeCredential || !options.nodeHostname || !options.dataDir) {
        return { status: 409, body: { error: 'device registration is not pending' } }
      }
      try {
        const result = await promotePendingDeviceRegistration({
          serverUrl: options.serverUrl,
          credential: options.credential,
          pendingNodeId: options.pendingNodeId,
          pendingNodeCredential: options.pendingNodeCredential,
          nodeHostname: options.nodeHostname,
          nodePlatform: options.nodePlatform,
          dataDir: options.dataDir,
        }, claimToken)
        options.nodeId = options.pendingNodeId
        options.nodeCredential = options.pendingNodeCredential
        options.pendingNodeId = undefined
        options.pendingNodeCredential = undefined
        remote = true
        return {
          status: 200,
          body: result,
          afterSend: () => {
            deviceActivationTimer = setTimeout(() => {
              deviceActivationTimer = undefined
              void activateDevice().catch(error => context.logger('device-registration').error('device.activation.failed', error)).finally(() => unifiedHeartbeat?.triggerNow())
            }, 500)
          },
        }
      } catch (error) {
        return { status: 503, body: { error: error instanceof Error ? error.message : String(error) } }
      }
    },
    retireSupervision: async instanceId => {
      if (!options.onUpgradeExit || !options.dataDir || coreMaintenance) {
        return { status: 409, body: { error: 'Daemon cannot retire during this operation' } }
      }
      const identity = await readCoreInstance(options.dataDir)
      if (!identity || instanceId !== identity.instanceId || identity.pid !== supervisedPid()) {
        return { status: 409, body: { error: 'Core handover identity does not match' } }
      }
      await verifyCoreInstance(identity, options.credential, traceHeaders)
      return {
        status: 202,
        body: { accepted: true, instanceId: identity.instanceId },
        afterSend: () => {
          if (!retiring) {
            retiring = true
            setImmediate(options.onUpgradeExit!)
          }
        },
      }
    },
    scheduleUninstall: async () => {
      uninstallTimer = await prepareBootstrapUninstall({
        installRoot: options.installRoot,
        dataDir: options.dataDir,
        remote,
        serverUrl: options.serverUrl,
        nodeCredential: options.nodeCredential,
      })
    },
  })

  emitPlatformEvent = () => httpServer.emitPlatform()
  context.provide('process-supervisor', { state, restartCore })
  context.provide('node-heartbeat', { state })
  const port = await httpServer.listen(options.port ?? 0)
  daemonPort = port
  context.logger.info('client-daemon.listening', { port })

  const runtime: DaemonRuntime = {
    context,
    port,
    state,
    async close(closeOptions = {}) {
      if (closeOptions.preserveCore) {
        if (!options.dataDir || coreMaintenance) throw new Error('Core cannot be handed over during this operation')
        const identity = await readCoreInstance(options.dataDir)
        if (!identity || identity.pid !== supervisedPid()) throw new Error('Core handover identity is unavailable')
        await verifyCoreInstance(identity, options.credential, traceHeaders)
      }
      closing = true
      await unifiedHeartbeat?.close()
      await updates?.close()
      await coreMaintenance
      if (adoptionTimer) clearTimeout(adoptionTimer)
      await adoptionCheck
      startup.cancelScheduledRestart()
      liveness.stop()
      recoveryJournal.stopDelivery()
      if (remoteProductCommitTimer) {
        clearTimeout(remoteProductCommitTimer)
        remoteProductCommitTimer = undefined
      }
      if (remoteProductWatchTimer) {
        clearInterval(remoteProductWatchTimer)
        remoteProductWatchTimer = undefined
      }
      if (remoteSyncRetryTimer) {
        clearTimeout(remoteSyncRetryTimer)
        remoteSyncRetryTimer = undefined
      }
      clearBusinessReadyWatch()
      remoteSyncAbort?.abort()
      logOpsAbort.abort()
      readinessWaiter.abortCurrentProbe()
      if (uninstallTimer) clearTimeout(uninstallTimer)
      if (deviceActivationTimer) clearTimeout(deviceActivationTimer)
      if (activeRemoteSync) await activeRemoteSync
      await logOpsChain
      const activeCoreWait = readinessWaiter.activeWait
      if (activeCoreWait) await activeCoreWait.catch(() => { /* fallback-reviewed: shutdown-wait */ })
      await liveness.waitClosed()
      const stopFailures: unknown[] = []
      if (!closeOptions.preserveCore) {
        const stopped = await Promise.allSettled([stopAdoptedCore(), ...[...coreProcesses].map(core => stopCoreProcess(core))])
        for (const result of stopped) if (result.status === 'rejected') stopFailures.push(result.reason)
      }
      try {
        await httpServer.close()
        await diagnostics.finishShutdown()
        await daemonTelemetry.shutdown()
        processHealth.close()
        await recoveryJournal.close()
        await processHistory.close()
        await daemonManagement.finish()
        await context.fiber.dispose()
        await logs?.close()
      } catch (error) {
        stopFailures.push(error)
      }
      if (stopFailures.length === 1) throw stopFailures[0]
      if (stopFailures.length) throw new AggregateError(stopFailures, 'Daemon shutdown failed')
    },
  }

  try {
    if (inventoryError) {
      recordProcess('client-core', 'inventory-invalid', {}, inventoryError)
      return { runtime, startHeartbeat: () => {} }
    }
    if (options.dataDir) {
      const existing = await readCoreInstance(options.dataDir)
      if (existing && await coreInstanceAlive(options.dataDir, existing)) {
        const source = platform.transitionSource
        const recordedSource = Boolean((platform.selectionPending || platform.switchingReleaseKey) && source
          && existing.instanceId === source.instanceId && existing.pid === source.pid && existing.port === source.port
          && existing.version === source.version && existing.dataDir === source.dataDir)
        if (existing.port !== options.corePort || existing.version !== platform.currentVersion && !recordedSource) {
          throw new Error('running Core does not match selected platform state or recorded transition source')
        }
        await verifyCoreInstance(existing, options.credential, traceHeaders)
        adoptedCore = existing
        startup.markAdopted()
        recordProcess('client-core', 'adopted', { childPid: existing.pid, instanceId: existing.instanceId })
        liveness.scheduleProbe()
        checkAndScheduleRemoteVersionSync()
        scheduleDelayedProductVersionCheck()
        adoptionTimer = setTimeout(monitorAdoptedCore, 250)
      }
    }
    if (!adoptedCore) startChild()
    coreRecovery = coreStartError
      ? { state: 'failed', attempts: 0, error: coreStartError }
      : { state: 'completed', attempts: 0, completedAt: new Date().toISOString() }
    httpServer.emitPlatform()

    return { runtime, startHeartbeat: () => { unifiedHeartbeat?.triggerNow() } }
  } catch (error) {
    try { await runtime.close({ preserveCore: Boolean(adoptedCore) }) } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Daemon startup and cleanup failed')
    }
    throw error
  }
}

export async function startDaemon(options: DaemonOptions): Promise<DaemonRuntime> {
  const telemetry = setupTelemetry({
    serviceName: 'client-daemon',
    nodeId: options.nodeId ?? 'local',
    record: options.recordTelemetry,
  })
  let started: { runtime: DaemonRuntime; startHeartbeat: () => void }
  try {
    started = await telemetry.observe.run('daemon.start', { componentId: 'client-daemon' }, async operation => {
      const result = await startDaemonRuntime(options)
      operation.event('daemon.started', { componentId: 'client-daemon', port: result.runtime.port })
      return result
    })
  } finally { await telemetry.shutdown() }
  started.startHeartbeat()
  return started.runtime
}
