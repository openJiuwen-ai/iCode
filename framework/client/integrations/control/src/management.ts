// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { hostname } from 'node:os'
import type { ConfigDesired, ConfigReport, Operation } from '../../../../../operations/applications/contracts/operations.js'
import type { ClientUpdateReport, ClientUpdateTarget, ClientUpdateTargetUnchanged, KnownClientUpdateTarget } from '../../../../../operations/applications/deployment/contracts/client-update.js'
import type { DeploymentInstruction, HeldDeployment, HostPlanReceipt } from '../../../../../operations/applications/deployment/contracts/deployment-plan.js'
import type { PluginRetirementInstruction, PluginRetirementReport } from '../../../../../operations/applications/deployment/contracts/plugin-retirement.js'
import { CLIENT_UPDATE_CAPABILITIES, type AttachedEndpointSummary, type HeartbeatRequest, type HeartbeatResponse } from '../../../../../operations/devices/contracts/device.js'
import type { DevicePlatform } from '../../../../../operations/devices/contracts/device-platform.js'
import { readProductInstallation } from '../../../installation/src/product-installation.js'
import { componentsDigest, productInstallationDigest } from '../../../../shared/installation/components-digest.js'
import type { ComponentState } from '../../../../shared/component-contracts/component-state.js'
import type { ComponentOperationRecord } from '../../../../shared/installation-contracts/installation-state.js'
import type { DesiredComponent } from '../../../../shared/installation-contracts/platform-update-state.js'
import type { ObserveService } from '../../../../shared/plugin-contracts/observation.js'
import { isValidRemoteEndpointId } from '../../../../shared/remote-tunnel/contracts/tunnel.js'
import { installTransactionActive } from '../../../installation/src/install-transaction.js'
import { applyHeartbeatInstructions } from './heartbeat-instructions.js'
import { createCoreOperationRunner, type CoreOperationOutcome } from './remote-operations.js'

export const DEFAULT_STEADY_HEARTBEAT_MS = 30_000
export const DEFAULT_ACTIVE_HEARTBEAT_MS = 5_000
export const DEFAULT_SUSPENDED_HEARTBEAT_MS = 250
export const CONTROL_KEEP_ALIVE_TIMEOUT_MS = 65_000

const VALID_PLATFORMS = new Set<DevicePlatform>(['aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd'])
const VALID_HEALTH = new Set<AttachedEndpointSummary['health']>(['healthy', 'pending', 'critical', 'offline'])
const ATTACHED_ENDPOINT_KEYS = new Set([
  'endpointId', 'name', 'hostname', 'platform', 'runtimeMode', 'clientUpdateOwner',
  'hostNodeId', 'remoteInstanceId', 'version', 'health', 'connected', 'lastSeenAt',
])
const MAX_ATTACHED_ENDPOINTS = 64

function isConnectionRefusedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; cause?: unknown; errors?: unknown }
  if (candidate.code === 'ECONNREFUSED') return true
  if (Array.isArray(candidate.errors) && candidate.errors.length > 0 && candidate.errors.every(isConnectionRefusedError)) {
    return true
  }
  if (candidate.cause !== undefined) return isConnectionRefusedError(candidate.cause)
  return false
}

function normalizeAttachedEndpointSummary(raw: unknown, hostNodeId: string): AttachedEndpointSummary {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid attached endpoint summary entry')
  const entry = raw as Record<string, unknown>
  if (Object.keys(entry).some(key => !ATTACHED_ENDPOINT_KEYS.has(key))) {
    throw new Error('unknown attached endpoint summary field')
  }
  if (!isValidRemoteEndpointId(entry.endpointId)) throw new Error('invalid attached endpoint id')
  if (typeof entry.name !== 'string' || !entry.name || entry.name.length > 128) throw new Error('invalid attached endpoint name')
  if (typeof entry.hostname !== 'string' || !entry.hostname || entry.hostname.length > 128) throw new Error('invalid attached endpoint hostname')
  if (typeof entry.platform !== 'string' || !VALID_PLATFORMS.has(entry.platform as DevicePlatform)) throw new Error('invalid attached endpoint platform')
  if (entry.runtimeMode !== undefined && entry.runtimeMode !== 'remote-headless') throw new Error('invalid attached endpoint runtimeMode')
  if (entry.clientUpdateOwner !== undefined && entry.clientUpdateOwner !== 'host-desktop') throw new Error('invalid attached endpoint clientUpdateOwner')
  if (entry.hostNodeId !== undefined && typeof entry.hostNodeId !== 'string') throw new Error('invalid attached endpoint hostNodeId')
  if (typeof entry.health !== 'string' || !VALID_HEALTH.has(entry.health as AttachedEndpointSummary['health'])) throw new Error('invalid attached endpoint health')
  if (typeof entry.connected !== 'boolean') throw new Error('invalid attached endpoint connected flag')
  if (typeof entry.lastSeenAt !== 'string' || !entry.lastSeenAt || entry.lastSeenAt.length > 64 || !Number.isFinite(Date.parse(entry.lastSeenAt))) {
    throw new Error('invalid attached endpoint lastSeenAt')
  }
  if (entry.remoteInstanceId !== undefined && (typeof entry.remoteInstanceId !== 'string' || !entry.remoteInstanceId || entry.remoteInstanceId.length > 128)) {
    throw new Error('invalid attached endpoint remoteInstanceId')
  }
  if (entry.version !== undefined && (typeof entry.version !== 'string' || !entry.version || entry.version.length > 128)) {
    throw new Error('invalid attached endpoint version')
  }
  return {
    endpointId: entry.endpointId,
    name: entry.name,
    hostname: entry.hostname,
    platform: entry.platform as DevicePlatform,
    runtimeMode: 'remote-headless',
    clientUpdateOwner: 'host-desktop',
    hostNodeId,
    ...(entry.remoteInstanceId !== undefined ? { remoteInstanceId: entry.remoteInstanceId } : {}),
    ...(entry.version !== undefined ? { version: entry.version } : {}),
    health: entry.health as AttachedEndpointSummary['health'],
    connected: entry.connected,
    lastSeenAt: entry.lastSeenAt,
  }
}

export function normalizeAttachedEndpoints(rawList: unknown, hostNodeId: string): AttachedEndpointSummary[] {
  const list = Array.isArray(rawList)
    ? rawList
    : rawList && typeof rawList === 'object' && !Array.isArray(rawList) && Array.isArray((rawList as { attachedEndpoints?: unknown }).attachedEndpoints)
      ? (rawList as { attachedEndpoints: unknown[] }).attachedEndpoints
      : undefined
  if (!list || list.length > MAX_ATTACHED_ENDPOINTS) throw new Error('invalid attached endpoints summary list')
  const seen = new Set<string>()
  return list.map(item => {
    const normalized = normalizeAttachedEndpointSummary(item, hostNodeId)
    if (seen.has(normalized.endpointId)) throw new Error(`duplicate attached endpoint id: ${normalized.endpointId}`)
    seen.add(normalized.endpointId)
    return normalized
  })
}

export async function fetchLocalGatewayAttachedSummaries(
  gatewayUrl: string,
  credential: string | undefined,
  hostNodeId: string,
  signal: AbortSignal,
): Promise<AttachedEndpointSummary[] | undefined> {
  let response: Response
  try {
    response = await fetch(new URL('/api/remote-endpoints/attached-summaries', gatewayUrl), {
      method: 'GET',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...(credential ? { authorization: `Bearer ${credential}` } : {}),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    })
  } catch (error) {
    if (isConnectionRefusedError(error)) return undefined
    throw error
  }
  if (response.status === 404) return []
  if (!response.ok) throw new Error(`gateway attached summaries rejected (${response.status})`)
  return normalizeAttachedEndpoints(await response.json(), hostNodeId)
}

export interface CoreManagementState {
  connected: boolean
  lastHeartbeat?: string
  error?: string
  activities?: Array<{ id: string; kind: 'remote-operation' | 'component-operation' | 'config'; owner: string; startedAt: string }>
}

export interface CoreHeartbeatSnapshot {
  components: ComponentState[]
  serviceInstallationsDigest?: string | null
  configReports?: ConfigReport[]
  pluginRetirementReports?: PluginRetirementReport[]
  hasPluginRetirement?: boolean
  deploymentReceipts?: HostPlanReceipt[]
  heldDeployment?: HeldDeployment | null
  heldDeployments?: HeldDeployment[]
  businessReady: boolean
}

export interface CoreHeartbeatApplyRequest {
  connected: boolean
  lastHeartbeat?: string
  error?: string
  daemonVersion?: string
  response?: HeartbeatResponse
}

export interface CoreHeartbeatApplyResult {
  operationResults: CoreOperationOutcome[]
  componentOperationResults: ComponentOperationRecord[]
  operationErrors: string[]
  pluginRetirementReports: PluginRetirementReport[]
  mutated: boolean
  componentsChanged?: boolean
}

export async function createCoreManagementBridge(options: {
  nodeId: string
  dataDir: string
  onConnectionChanged?(): void
  observe?: ObserveService
  components(): ComponentState[] | Promise<ComponentState[]>
  updateDaemonVersion?(version: string): void
  applyDesired(desired: DesiredComponent, signal: AbortSignal): Promise<void>
  cancelDesired(componentId: string): Promise<void>
  deploymentReceipts?(): HostPlanReceipt[]
  heldDeployment?(): HeldDeployment | null
  heldDeployments?(): HeldDeployment[]
  acknowledgeDeploymentReceipts?(planIds: string[]): Promise<void>
  serviceInstallationsDigest?(): string | null
  updateServiceInstallations?(installations: NonNullable<HeartbeatResponse['serviceInstallations']>): void
  applyDeploymentInstruction?(instruction: DeploymentInstruction): Promise<void>
  applyPluginRetirement?(instruction: PluginRetirementInstruction): Promise<void>
  businessPaused?(): boolean
  applyComponentOperation?(request: NonNullable<HeartbeatResponse['componentOperations']>[number], signal: AbortSignal): Promise<ComponentOperationRecord>
  configReports?(): ConfigReport[]
  refreshPluginUsage?(): Promise<void>
  applyConfig?(desired: ConfigDesired): Promise<void>
  executeOperation(operation: Operation): Promise<Record<string, string | number | boolean>>
  reportOperationResult?(operationId: string, outcome: CoreOperationOutcome['outcome'], signal: AbortSignal): Promise<void>
  reportComponentOperationResult?(record: ComponentOperationRecord, signal: AbortSignal): Promise<void>
}) {
  const state: CoreManagementState = { connected: false }
  let pluginRetirementReports: PluginRetirementReport[] = []
  let active: Promise<CoreHeartbeatApplyResult> | undefined
  let abort: AbortController | undefined
  let closing = false
  const operations = await createCoreOperationRunner({
    nodeId: options.nodeId,
    dataDir: options.dataDir,
    observe: options.observe,
    businessPaused: options.businessPaused,
    executeOperation: options.executeOperation,
    reportResult: options.reportOperationResult,
  })

  const snapshot = async (businessReady: boolean): Promise<CoreHeartbeatSnapshot> => ({
    components: await options.components(),
    ...(options.serviceInstallationsDigest ? { serviceInstallationsDigest: options.serviceInstallationsDigest() } : {}),
    ...(options.configReports ? { configReports: options.configReports() } : {}),
    ...(options.applyPluginRetirement ? { hasPluginRetirement: true, pluginRetirementReports } : {}),
    ...(options.deploymentReceipts ? { deploymentReceipts: options.deploymentReceipts() } : {}),
    ...(options.heldDeployment ? { heldDeployment: options.heldDeployment() } : {}),
    ...(options.heldDeployments ? { heldDeployments: options.heldDeployments() } : {}),
    businessReady,
  })

  const apply = async (request: CoreHeartbeatApplyRequest): Promise<CoreHeartbeatApplyResult> => {
    if (closing) throw new Error('Core management bridge is closing')
    if (request.daemonVersion) options.updateDaemonVersion?.(request.daemonVersion)
    const wasConnected = state.connected
    const previousError = state.error
    const controller = new AbortController()
    abort = controller
    const task = (async (): Promise<CoreHeartbeatApplyResult> => {
      try {
        if (!request.connected || !request.response) {
          state.connected = request.connected
          if (request.lastHeartbeat) state.lastHeartbeat = request.lastHeartbeat
          if (request.error) state.error = request.error
          else if (request.connected) delete state.error
          return { operationResults: [], componentOperationResults: [], operationErrors: [], pluginRetirementReports, mutated: false }
        }
        const result = request.response
        if (result.pluginRetirements?.length && !options.applyPluginRetirement) {
          throw new Error('plugin retirement execution is not configured')
        }
        const beforeDigest = componentsDigest(await options.components())
        pluginRetirementReports = []
        let mutated = false
        for (const instruction of result.pluginRetirements ?? []) {
          mutated = true
          const report: PluginRetirementReport = {
            requestId: instruction.requestId,
            ...(instruction.candidateId ? { candidateId: instruction.candidateId } : { catalogRevision: instruction.catalogRevision }),
          }
          try {
            await operations.runBusiness({ id: instruction.requestId, kind: 'component-operation', owner: 'plugin-retirement' }, () => options.applyPluginRetirement!(instruction))
          } catch (error) {
            report.error = (error instanceof Error ? error.message : String(error)).slice(0, 4096)
          }
          pluginRetirementReports.push(report)
        }
        const applied = await applyHeartbeatInstructions(result, options, operations, controller.signal, message => { state.error = message })
        const afterDigest = componentsDigest(await options.components())
        const componentsChanged = beforeDigest !== afterDigest
        const operationErrors = [
          ...applied.operationErrors,
          ...pluginRetirementReports.flatMap(report => report.error ? [report.error] : []),
        ]
        const receiptErrors = (result.deploymentReceiptErrors ?? []).map(item => `${item.planId}: ${item.error}`)
        const errors = [...operationErrors, ...receiptErrors, ...(request.error ? [request.error] : [])]
        state.connected = true
        state.lastHeartbeat = request.lastHeartbeat ?? new Date().toISOString()
        if (errors.length) state.error = errors.join('; ')
        else delete state.error
        return {
          operationResults: options.reportOperationResult ? [] : applied.operationResults,
          componentOperationResults: options.reportComponentOperationResult ? [] : applied.componentOperationResults,
          operationErrors,
          pluginRetirementReports,
          mutated: mutated || applied.mutated,
          componentsChanged,
        }
      } catch (error) {
        if (!closing) {
          state.connected = false
          state.error = error instanceof Error ? error.message : String(error)
        }
        throw error
      } finally {
        if (abort === controller) {
          abort = undefined
          active = undefined
        }
        if (!closing && (state.connected !== wasConnected || state.error !== previousError)) {
          options.onConnectionChanged?.()
        }
      }
    })()
    active = task
    return task
  }

  return {
    state: (): CoreManagementState => ({ ...state, activities: operations.activities() }),
    snapshot,
    apply,
    drainBusiness: operations.drainBusiness,
    async close() {
      closing = true
      abort?.abort()
      if (active) await active.then(() => {}, () => {})
      await operations.close()
    },
  }
}

export interface DaemonUpdateHeartbeatInput {
  report?: ClientUpdateReport
  repair?: { id: string; planId: string }
  knownTarget?: KnownClientUpdateTarget
}

export interface DaemonUpdateHeartbeatOutcome {
  target?: ClientUpdateTarget
  targetUnchanged?: ClientUpdateTargetUnchanged
  revoked?: { targetId: string; revision: number; reason: string }
  acknowledged?: { targetId: string; revision: number }
  rejectedReport?: { targetId: string; revision: number; error: string }
  acknowledgedRepair?: string
}

export interface DaemonHeartbeatState {
  connected: boolean
  lastHeartbeat?: string
  heartbeatError?: string
  heartbeatIntervalMs: number
}

function validateHeartbeatResponse(result: HeartbeatResponse): void {
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || !Array.isArray(result.desired) || !Array.isArray(result.operations)
    || result.recoveryOperations !== undefined && !Array.isArray(result.recoveryOperations)
    || result.cancelled !== undefined && !Array.isArray(result.cancelled)
    || result.configDesired !== undefined && !Array.isArray(result.configDesired)
    || result.deploymentReceiptErrors !== undefined && (!Array.isArray(result.deploymentReceiptErrors) || result.deploymentReceiptErrors.some(item => !item || typeof item.planId !== 'string' || typeof item.error !== 'string'))
    || result.componentOperations !== undefined && !Array.isArray(result.componentOperations)
    || result.deploymentInstructions !== undefined && !Array.isArray(result.deploymentInstructions)
    || result.pluginRetirements !== undefined && (!Array.isArray(result.pluginRetirements) || result.pluginRetirements.length > 32)
    || result.serviceInstallationsDigest !== undefined && (typeof result.serviceInstallationsDigest !== 'string' || !/^[a-f0-9]{64}$/.test(result.serviceInstallationsDigest))
    || result.acknowledgedDeploymentReceipts !== undefined && (!Array.isArray(result.acknowledgedDeploymentReceipts)
      || result.acknowledgedDeploymentReceipts.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))) {
    throw new Error('invalid heartbeat response')
  }
}

export function startDaemonHeartbeat(options: {
  isRemote(): boolean
  serverUrl(): string | undefined
  nodeId(): string | undefined
  nodeCredential(): string | undefined
  nodeHostname?: string
  nodePlatform?: string
  dataDir?: string
  installRoot?: string
  heartbeatMs?: number
  localGatewayUrl?: string
  localCredential?: string
  observe?: ObserveService
  attachedEndpoints?(): AttachedEndpointSummary[] | Promise<AttachedEndpointSummary[]>
  isSuspended?(): Promise<boolean>
  onSuspended?(): Promise<void>
  beforeHeartbeat?(): Promise<void>
  prepareUpdate?(): Promise<DaemonUpdateHeartbeatInput | undefined>
  hasClientUpdates?(): boolean
  applyUpdateResult?(report: ClientUpdateReport | undefined, result: DaemonUpdateHeartbeatOutcome): Promise<void>
  needsFastUpdateHeartbeat?(): boolean
  isRecoveryActive?(): boolean
  collectCoreSnapshot(signal: AbortSignal): Promise<{ coreReady: boolean; components: ComponentState[]; snapshot?: CoreHeartbeatSnapshot }>
  dispatchCore(request: CoreHeartbeatApplyRequest, signal: AbortSignal): Promise<CoreHeartbeatApplyResult | undefined>
  runRecoveryOperations(operations: Operation[], signal: AbortSignal): Promise<void>
  ensureCoreRunning?(): Promise<void>
  onHeartbeatFailed?(): void
  afterHeartbeat?(): void
}) {
  const steadyMs = options.heartbeatMs ?? DEFAULT_STEADY_HEARTBEAT_MS
  const activeMs = Math.min(steadyMs, DEFAULT_ACTIVE_HEARTBEAT_MS)
  const suspendedMs = Math.min(activeMs, DEFAULT_SUSPENDED_HEARTBEAT_MS)
  const state: DaemonHeartbeatState = {
    connected: false,
    heartbeatIntervalMs: steadyMs,
  }
  let closing = false
  let timer: NodeJS.Timeout | undefined
  let abort: AbortController | undefined
  let active: Promise<void> | undefined
  let consecutiveImmediateFollowUps = 0
  let lastConfirmedComponentsDigest: string | undefined
  let lastConfirmedProductDigest: string | undefined
  let controlSupportsServiceInstallationsDigest = false
  let lastConfirmedServiceInstallationsDigest: string | undefined
  let lastIdentityKey: string | undefined
  let hadAttachedEndpoints = false
  let attachedEndpointsReconciled = false
  const httpAgent = new HttpAgent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 4,
    maxFreeSockets: 2,
    timeout: CONTROL_KEEP_ALIVE_TIMEOUT_MS,
  })
  const httpsAgent = new HttpsAgent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 4,
    maxFreeSockets: 2,
    timeout: CONTROL_KEEP_ALIVE_TIMEOUT_MS,
  })

  const clearScheduled = () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const postControl = async (serverUrl: string, nodeCredential: string, path: string, payload: unknown, signal: AbortSignal): Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<unknown> }> => {
    const target = new URL(path, serverUrl)
    const isHttps = target.protocol === 'https:'
    if (!isHttps && target.protocol !== 'http:') throw new Error(`unsupported Control protocol: ${target.protocol}`)
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const headers: Record<string, string> = {
      ...(options.observe ? options.observe.headers() : {}),
      authorization: `Bearer ${nodeCredential}`,
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      connection: 'keep-alive',
    }
    return new Promise((resolve, reject) => {
      if (combinedSignal.aborted) {
        reject(combinedSignal.reason ?? new Error('request aborted'))
        return
      }
      let settled = false
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        combinedSignal.removeEventListener('abort', onAbort)
        fn()
      }
      const req = (isHttps ? httpsRequest : httpRequest)(target, {
        method: 'POST',
        headers,
        agent: isHttps ? httpsAgent : httpAgent,
      }, res => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          done(() => reject(new Error(`unexpected redirect (${status})`)))
          return
        }
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('error', error => done(() => reject(error)))
        res.on('end', () => {
          const textValue = Buffer.concat(chunks).toString('utf8')
          done(() => resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => textValue,
            json: async () => JSON.parse(textValue) as unknown,
          }))
        })
      })
      const onAbort = () => {
        const reason = combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error('request aborted')
        req.destroy(reason)
        done(() => reject(reason))
      }
      combinedSignal.addEventListener('abort', onAbort, { once: true })
      req.on('error', error => done(() => reject(error)))
      req.end(body)
    })
  }

  const scheduleNext = (delayMs: number) => {
    if (closing) return
    clearScheduled()
    state.heartbeatIntervalMs = delayMs
    timer = setTimeout(() => {
      timer = undefined
      void runOnce()
    }, delayMs)
    timer.unref()
  }

  const runOnce = async (): Promise<string | void> => {
    if (closing) return
    if (active) return active
    if (!options.isRemote()) {
      scheduleNext(steadyMs)
      return
    }
    const serverUrl = options.serverUrl()
    const nodeId = options.nodeId()
    const nodeCredential = options.nodeCredential()
    if (!serverUrl || !nodeId || !nodeCredential) {
      scheduleNext(steadyMs)
      return
    }
    const identityKey = `${serverUrl}\0${nodeId}`
    if (identityKey !== lastIdentityKey) {
      lastIdentityKey = identityKey
      lastConfirmedComponentsDigest = undefined
      lastConfirmedProductDigest = undefined
      controlSupportsServiceInstallationsDigest = false
      lastConfirmedServiceInstallationsDigest = undefined
      hadAttachedEndpoints = false
      attachedEndpointsReconciled = false
    }

    let finish!: () => void
    active = new Promise<void>(resolve => { finish = resolve })
    const controller = new AbortController()
    abort = controller
    let nextDelayMs = steadyMs
    try {
      if (await installTransactionActive(options.installRoot) || await options.isSuspended?.()) {
        await options.onSuspended?.()
        consecutiveImmediateFollowUps = 0
        nextDelayMs = suspendedMs
        return
      }
      await options.beforeHeartbeat?.()
      const preparedUpdate = await options.prepareUpdate?.()
      const coreCollection = await options.collectCoreSnapshot(controller.signal)
      const measuredComponents = coreCollection.components
      const currentDigest = componentsDigest(measuredComponents)
      const productInstallation = options.dataDir ? await readProductInstallation(options.dataDir) : undefined
      const currentProductDigest = productInstallation ? productInstallationDigest(productInstallation) : undefined

      let attachedCollectionError: string | undefined
      let attachedEndpoints: AttachedEndpointSummary[] | undefined
      let nextAttachedState: { hadAttached: boolean; reconciled: boolean } | undefined
      if (options.attachedEndpoints || options.localGatewayUrl) {
        try {
          const summaries = options.attachedEndpoints
            ? normalizeAttachedEndpoints(await options.attachedEndpoints(), nodeId)
            : await fetchLocalGatewayAttachedSummaries(options.localGatewayUrl!, options.localCredential, nodeId, controller.signal)
          if (summaries !== undefined) {
            if (summaries.length > 0) {
              attachedEndpoints = summaries
              nextAttachedState = { hadAttached: true, reconciled: true }
            } else if (hadAttachedEndpoints || !attachedEndpointsReconciled) {
              attachedEndpoints = []
              nextAttachedState = { hadAttached: false, reconciled: true }
            }
          }
        } catch (error) {
          attachedCollectionError = `attached endpoints: ${error instanceof Error ? error.message : String(error)}`
          options.observe?.event('daemon.attached-endpoints.collect.failed', { componentId: 'client-daemon', nodeId }, error)
        }
      }

      const snap = coreCollection.snapshot
      const clientUpdatesEnabled = Boolean(options.hasClientUpdates?.())
      const hasSnapshotServiceDigest = snap !== undefined && 'serviceInstallationsDigest' in snap
      const requestServiceInstallationsDigest = controlSupportsServiceInstallationsDigest && coreCollection.coreReady
        ? (hasSnapshotServiceDigest
          ? (typeof snap.serviceInstallationsDigest === 'string' ? snap.serviceInstallationsDigest : undefined)
          : lastConfirmedServiceInstallationsDigest)
        : undefined
      const buildBody = (includeFull: boolean): HeartbeatRequest => ({
        unifiedHeartbeatProtocol: 1,
        coreReady: coreCollection.coreReady,
        nodeId,
        hostname: options.nodeHostname || hostname(),
        platform: (options.nodePlatform as DevicePlatform) || process.platform,
        runtimeMode: 'standard',
        componentsDigest: currentDigest,
        ...(includeFull ? { components: measuredComponents } : {}),
        ...(requestServiceInstallationsDigest !== undefined ? { serviceInstallationsDigest: requestServiceInstallationsDigest } : {}),
        ...(currentProductDigest !== undefined ? { productInstallationDigest: currentProductDigest } : {}),
        ...(includeFull && productInstallation !== undefined ? { productInstallation } : {}),
        productVersionProtocol: 1,
        ...(attachedEndpoints !== undefined ? { attachedEndpoints } : {}),
        ...(snap?.configReports ? { configReports: snap.configReports } : {}),
        ...(snap?.deploymentReceipts ? { deploymentReceipts: snap.deploymentReceipts } : {}),
        ...(snap?.heldDeployment !== undefined ? { heldDeployment: snap.heldDeployment } : {}),
        ...(snap?.heldDeployments ? { heldDeployments: snap.heldDeployments, concurrentDeploymentPlans: true as const } : {}),
        ...(snap?.hasPluginRetirement ? {
          pluginRetirement: true as const,
          pluginRetirementProtocol: 2,
          environmentPluginPolicy: true as const,
          pluginRetirementReports: snap.pluginRetirementReports ?? [],
        } : {}),
        ...(clientUpdatesEnabled ? {
          clientUpdateOwner: 'daemon' as const,
          clientUpdateProtocol: 1 as const,
          clientUpdateCapabilities: [...CLIENT_UPDATE_CAPABILITIES],
          ...(preparedUpdate?.report ? { clientUpdateReport: preparedUpdate.report } : {}),
          ...(preparedUpdate?.knownTarget ? { knownClientUpdateTarget: preparedUpdate.knownTarget } : {}),
          ...(preparedUpdate?.repair ? { repair: preparedUpdate.repair } : {}),
        } : {}),
      })

      if (await installTransactionActive(options.installRoot)) {
        consecutiveImmediateFollowUps = 0
        nextDelayMs = suspendedMs
        return
      }
      const sendFullInitial = lastConfirmedComponentsDigest !== currentDigest || lastConfirmedProductDigest !== currentProductDigest
      let response = await postControl(serverUrl, nodeCredential, '/api/node/heartbeat', buildBody(sendFullInitial), controller.signal)
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          lastConfirmedComponentsDigest = undefined
          lastConfirmedProductDigest = undefined
          lastConfirmedServiceInstallationsDigest = undefined
        }
        throw new Error(`heartbeat rejected (${response.status}): ${(await response.text()).slice(0, 4096)}`)
      }
      let result = await response.json() as HeartbeatResponse
      validateHeartbeatResponse(result)
      if (result.requireFullComponents) {
        if (sendFullInitial) throw new Error('Control requested full components after full components were sent')
        lastConfirmedComponentsDigest = undefined
        lastConfirmedProductDigest = undefined
        response = await postControl(serverUrl, nodeCredential, '/api/node/heartbeat', buildBody(true), controller.signal)
        if (!response.ok) throw new Error(`heartbeat full-components retry rejected (${response.status}): ${(await response.text()).slice(0, 4096)}`)
        result = await response.json() as HeartbeatResponse
        validateHeartbeatResponse(result)
        if (result.requireFullComponents) throw new Error('Control repeatedly requested full components')
      }

      lastConfirmedComponentsDigest = currentDigest
      lastConfirmedProductDigest = currentProductDigest
      if (nextAttachedState !== undefined) {
        hadAttachedEndpoints = nextAttachedState.hadAttached
        attachedEndpointsReconciled = nextAttachedState.reconciled
      }

      if (clientUpdatesEnabled && options.applyUpdateResult) {
        await options.applyUpdateResult(preparedUpdate?.report, {
          ...(result.clientUpdateTarget ? { target: result.clientUpdateTarget } : {}),
          ...(result.clientUpdateTargetUnchanged ? { targetUnchanged: result.clientUpdateTargetUnchanged } : {}),
          ...(result.clientUpdateRevoked ? { revoked: result.clientUpdateRevoked } : {}),
          ...(result.acknowledgedClientUpdateReport ? { acknowledged: result.acknowledgedClientUpdateReport } : {}),
          ...(result.rejectedClientUpdateReport ? { rejectedReport: result.rejectedClientUpdateReport } : {}),
          ...(result.acknowledgedRepair ? { acknowledgedRepair: result.acknowledgedRepair } : {}),
        })
      }

      const recoveryOps = result.recoveryOperations ?? []
      if (recoveryOps.length) {
        await options.runRecoveryOperations(recoveryOps, controller.signal)
      }
      await options.ensureCoreRunning?.()

      const nowIso = new Date().toISOString()
      let coreApplied: CoreHeartbeatApplyResult | undefined
      if (coreCollection.coreReady) {
        const corePayload: HeartbeatResponse = {
          ...result,
          clientUpdateTarget: undefined,
          clientUpdateTargetUnchanged: undefined,
          clientUpdateRevoked: undefined,
          acknowledgedClientUpdateReport: undefined,
          rejectedClientUpdateReport: undefined,
          acknowledgedRepair: undefined,
          recoveryOperations: undefined,
        }
        coreApplied = await options.dispatchCore({
          connected: true,
          lastHeartbeat: nowIso,
          ...(attachedCollectionError ? { error: attachedCollectionError } : {}),
          response: corePayload,
        }, controller.signal)
        if (result.serviceInstallationsDigest !== undefined) {
          controlSupportsServiceInstallationsDigest = true
          lastConfirmedServiceInstallationsDigest = result.serviceInstallationsDigest
        } else {
          controlSupportsServiceInstallationsDigest = false
          lastConfirmedServiceInstallationsDigest = undefined
        }
        for (const item of coreApplied?.operationResults ?? []) {
          const ack = await postControl(serverUrl, nodeCredential, `/api/node/operations/${encodeURIComponent(item.id)}/result`, item.outcome, controller.signal)
          if (!ack.ok) throw new Error(`operation result rejected: ${ack.status}`)
        }
        for (const record of coreApplied?.componentOperationResults ?? []) {
          const ack = await postControl(serverUrl, nodeCredential, `/api/node/component-operations/${encodeURIComponent(record.id)}/result`, record, controller.signal)
          if (!ack.ok) throw new Error(`component operation result rejected: ${ack.status}`)
        }
      } else {
        lastConfirmedServiceInstallationsDigest = undefined
      }

      const receiptErrors = (result.deploymentReceiptErrors ?? []).map(item => `${item.planId}: ${item.error}`)
      const allErrors = [
        ...(coreApplied?.operationErrors ?? []),
        ...receiptErrors,
        ...(attachedCollectionError ? [attachedCollectionError] : []),
      ]
      state.connected = true
      state.lastHeartbeat = nowIso
      state.heartbeatError = allErrors.length ? allErrors.join('; ') : undefined

      const workActive = Boolean(
        !coreCollection.coreReady
        || (snap !== undefined && !snap.businessReady)
        || allErrors.length > 0
        || recoveryOps.length > 0
        || coreApplied?.mutated
        || coreApplied?.componentsChanged
        || (result.operations?.length ?? 0) > 0
        || (result.pluginRetirements?.length ?? 0) > 0
        || (result.configDesired?.length ?? 0) > 0
        || options.isRecoveryActive?.()
        || options.needsFastUpdateHeartbeat?.(),
      )
      if (coreApplied?.componentsChanged && consecutiveImmediateFollowUps < 1) {
        consecutiveImmediateFollowUps++
        nextDelayMs = 0
      } else {
        consecutiveImmediateFollowUps = 0
        nextDelayMs = workActive ? activeMs : steadyMs
      }
      if (coreCollection.coreReady && !state.heartbeatError) return nowIso
    } catch (error) {
      if (!closing) {
        const message = error instanceof Error ? error.message : String(error)
        state.connected = false
        state.heartbeatError = message
        options.onHeartbeatFailed?.()
        try {
          await options.dispatchCore({ connected: false, error: message }, controller.signal)
        } catch (notifyError) {
          options.observe?.event('daemon.core.disconnect-notify.failed', { componentId: 'client-daemon', nodeId }, notifyError)
        }
        consecutiveImmediateFollowUps = 0
        nextDelayMs = activeMs
      }
    } finally {
      if (abort === controller) abort = undefined
      options.afterHeartbeat?.()
      active = undefined
      finish()
      scheduleNext(nextDelayMs)
    }
  }

  return {
    state: (): DaemonHeartbeatState => ({ ...state }),
    async triggerNow() {
      if (closing) return
      clearScheduled()
      if (active) await active
      if (closing) return
      clearScheduled()
      return runOnce()
    },
    async close() {
      closing = true
      clearScheduled()
      abort?.abort()
      if (active) await active
      httpAgent.destroy()
      httpsAgent.destroy()
    },
  }
}
