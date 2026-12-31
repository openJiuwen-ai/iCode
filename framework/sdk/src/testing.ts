// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { bundleFiles } from '../../shared/plugin-contracts/bundle-manifest.js'
import { businessCallLimit } from '../../shared/plugin-contracts/calls.js'
import type { ClientPluginConfig, NativeClientPluginCall } from '../../shared/plugin-contracts/client-service.js'
import type { FeatureBundleManifest, PluginScope } from '../../shared/plugin-contracts/declarations.js'
import {
  EXTERNAL_RECORDS_CAPABILITY,
  EXTERNAL_RECORDS_DISPATCH_ACTIONS,
  EXTERNAL_RECORDS_ERROR_CODES,
  checkedExternalDescribeResponse,
  checkedExternalRecordGetResponse,
  checkedExternalRecordListResponse,
  checkedExternalSectionResponse,
  checkedExternalSourcesResponse,
  extractRecordKeyFromLink,
  type ExternalAuthSource,
  type ExternalRecordDetail,
  type ExternalRecordSummary,
  type ExternalSourceDescriptor,
} from '../../shared/plugin-contracts/external-records.js'
import {
  IM_CHANNEL_CAPABILITY,
  IM_CHANNEL_DISPATCH_ACTIONS,
  IM_CHANNEL_REQUIRED_DISPATCH_ACTIONS,
  checkedIMChannelDescriptor,
  checkedIMConnectionStatus,
  readIMChannelErrorKind,
  type IMChannelDescriptor,
  type IMConnectionStatus,
  type IMCursorHistoryPage,
  type IMSendRequest,
  type IMSendResult,
  type IMTarget,
} from '../../shared/plugin-contracts/im-channel.js'
import type { BrowserCallContext } from '../../shared/plugin-contracts/native-plugin.js'
import type { EvidenceAttributes, ObserveService, OperationScope } from '../../shared/plugin-contracts/observation.js'
import { isSupportedUiApi } from '../../client/ui/src/contracts/ui.js'
import { validateUiContribution } from '../../client/ui/src/contracts/ui-contributions.js'
import { validateUiExtensions } from '../../client/ui/src/contracts/ui-state.js'
import {
  createPluginContext,
  type PluginLogger,
  type PluginLoggerService,
} from '../../shared/plugin-contracts/plugin-context.js'
import {
  THIRD_PARTY_HOST_API,
  THIRD_PARTY_SOURCE_KIND,
  type ClientPluginContext,
  type ClientPluginEntry,
  type ClientPluginService,
  type ThirdPartyBundleManifest,
} from './index.js'

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const DEP_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/
const ACTION_RE = /^[a-z][a-z0-9.-]{0,127}$/
const CAPABILITY_RE = /^[a-z][a-z0-9._-]{0,63}$/
const SCHEDULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SCHEDULE_ACTION_RE = /^[a-z][a-z0-9._-]{0,127}$/
const CRON_FIELD_RE = /^[0-9*,/?LW#-]+$/i
const RUNTIME_PLATFORM_RE = /^(darwin|linux|win32)-(arm64|x64)$/
const BUNDLE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const NPM_PACKAGE_NAME_RE = /^@(?:teams-user|teams-group)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/[a-z0-9][a-z0-9._-]*$/
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/
const BOUNDED_RANGE_RE = /^>=(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)? <(0|[1-9]\d*)\.0\.0-0$/

function validateBoundedDependencyRange(range: unknown, componentId: string): void {
  if (typeof range !== 'string' || range.length > 256) {
    throw new Error(`dependency ${componentId}: range must be a bounded version range`)
  }
  const match = BOUNDED_RANGE_RE.exec(range)
  if (!match) {
    throw new Error(`dependency ${componentId}: range must use ">=minimum <major.0.0-0"`)
  }
  const minMajor = Number(match[1])
  const upperMajor = Number(match[4])
  if (minMajor >= upperMajor) {
    throw new Error(`dependency ${componentId}: upper major version must exceed lower major version`)
  }
}

function validateScheduleDeclarations(schedules: unknown): void {
  if (schedules === undefined) return
  if (!Array.isArray(schedules) || schedules.length > 32) {
    throw new Error('schedules must be an array of at most 32 entries')
  }
  const allowed = new Set(['id', 'intervalMs', 'cron', 'action', 'payload', 'initialDelayMs'])
  const seen = new Set<string>()
  for (const item of schedules) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('schedule declaration must be an object')
    }
    const row = item as Record<string, unknown>
    for (const key of Object.keys(row)) {
      if (!allowed.has(key)) throw new Error(`unknown schedule field: ${key}`)
    }
    if (typeof row.id !== 'string' || !SCHEDULE_ID_RE.test(row.id) || seen.has(row.id)) {
      throw new Error(`invalid or duplicate schedule id: ${String(row.id)}`)
    }
    seen.add(row.id)
    if (typeof row.action !== 'string' || !SCHEDULE_ACTION_RE.test(row.action)) {
      throw new Error(`invalid schedule action for ${row.id}`)
    }
    const hasInterval = row.intervalMs !== undefined
    const hasCron = row.cron !== undefined
    if (hasInterval === hasCron) {
      throw new Error(`schedule ${row.id} must declare exactly one of intervalMs or cron`)
    }
    if (hasInterval && (typeof row.intervalMs !== 'number' || !Number.isSafeInteger(row.intervalMs) || row.intervalMs < 10 || row.intervalMs > 30 * 24 * 60 * 60 * 1000)) {
      throw new Error(`invalid schedule intervalMs for ${row.id}`)
    }
    if (hasCron) {
      if (typeof row.cron !== 'string' || !row.cron.trim() || row.cron.length > 128) {
        throw new Error(`invalid schedule cron for ${row.id}`)
      }
      const parts = row.cron.trim().split(/\s+/)
      if ((parts.length !== 5 && parts.length !== 6) || parts.some(part => !CRON_FIELD_RE.test(part))) {
        throw new Error(`invalid schedule cron for ${row.id}`)
      }
    }
    if (row.initialDelayMs !== undefined) {
      if (!hasInterval || typeof row.initialDelayMs !== 'number' || !Number.isSafeInteger(row.initialDelayMs) || row.initialDelayMs < 0 || row.initialDelayMs > 30 * 24 * 60 * 60 * 1000) {
        throw new Error(`invalid schedule initialDelayMs for ${row.id}`)
      }
    }
    if (row.payload !== undefined) {
      const encoded = JSON.stringify(row.payload)
      if (encoded === undefined || encoded.length > 16_384) {
        throw new Error(`schedule ${row.id} payload must be JSON-serializable within 16 KiB`)
      }
    }
  }
}

function validateExactActions(value: unknown, label: string, max: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.length || value.length > max || value.some(action => typeof action !== 'string' || !ACTION_RE.test(action)) || new Set(value).size !== value.length) {
    throw new Error(`${label} must be unique exact operation names`)
  }
  return value as string[]
}

export function validateThirdPartyManifest(raw: unknown): ThirdPartyBundleManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest must be an object')
  }
  const manifest = raw as FeatureBundleManifest & { database?: unknown }
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) {
    throw new Error('manifest.id must match /^[a-z0-9][a-z0-9-]*$/')
  }
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    throw new Error('manifest.version must be a valid semver string')
  }
  if (manifest.hostApi !== THIRD_PARTY_HOST_API) {
    throw new Error(`third-party plugins must declare hostApi: "${THIRD_PARTY_HOST_API}"`)
  }
  if (manifest.sourceKind !== THIRD_PARTY_SOURCE_KIND) {
    throw new Error(`third-party plugins must declare sourceKind: "${THIRD_PARTY_SOURCE_KIND}"`)
  }
  if (typeof manifest.business !== 'string' || !manifest.business || typeof manifest.contract !== 'string' || !manifest.contract) {
    throw new Error('manifest.business and manifest.contract are required')
  }
  if (manifest.database !== undefined) {
    throw new Error('client bundles cannot declare database access')
  }
  if (manifest.ui !== undefined ? !isSupportedUiApi(manifest.uiApi) : manifest.uiApi !== undefined || (manifest.contributions?.length ?? 0) > 0) {
    throw new Error('UI contributions require both ui entry and a supported uiApi')
  }
  validateUiExtensions(manifest.id, manifest.uiApi, manifest.uiExtensions)
  if (manifest.terminalTransport !== undefined && !['raw', 'engineio-websocket'].includes(manifest.terminalTransport)) {
    throw new Error('invalid terminalTransport declaration')
  }
  if (manifest.contributions !== undefined) {
    if (!Array.isArray(manifest.contributions) || new Set(manifest.contributions.map(item => item?.id)).size !== manifest.contributions.length) {
      throw new Error('invalid or duplicate UI contributions')
    }
    for (const item of manifest.contributions) validateUiContribution(item, manifest.uiApi)
  }
  if (manifest.assets !== undefined && (!Array.isArray(manifest.assets) || manifest.assets.length > 32 || manifest.assets.some(file => typeof file !== 'string'))) {
    throw new Error('invalid manifest.assets')
  }
  const scope = manifest.pluginScope as PluginScope | undefined
  if (!scope || scope.layer !== 'business' || typeof scope.id !== 'string' || !DEP_ID_RE.test(scope.id)) {
    throw new Error('third-party plugins must declare pluginScope with layer: "business" and a valid id')
  }
  if (manifest.runtimePlatform !== undefined && !RUNTIME_PLATFORM_RE.test(manifest.runtimePlatform)) {
    throw new Error('invalid manifest.runtimePlatform (expected darwin|linux|win32 + arm64|x64)')
  }
  if (manifest.startup !== undefined && manifest.startup !== 'required' && manifest.startup !== 'optional') {
    throw new Error('invalid manifest.startup policy')
  }
  if (manifest.activation !== undefined && manifest.activation !== 'eager' && manifest.activation !== 'on-demand') {
    throw new Error('invalid manifest.activation policy')
  }
  validateScheduleDeclarations(manifest.schedules)

  if (manifest.dependencies !== undefined) {
    if (!Array.isArray(manifest.dependencies) || manifest.dependencies.length > 20) {
      throw new Error('dependencies must be an array of at most 20 entries')
    }
    const depIds = new Set<string>()
    for (const dep of manifest.dependencies) {
      if (!dep || typeof dep.componentId !== 'string' || !DEP_ID_RE.test(dep.componentId) || dep.componentId === manifest.id || depIds.has(dep.componentId)) {
        throw new Error('invalid, duplicate or self dependency')
      }
      if ('version' in dep) throw new Error(`dependency ${dep.componentId} must use range, not version`)
      if (dep.optional !== undefined && dep.optional !== true) throw new Error(`dependency ${dep.componentId} has invalid optional flag`)
      if (dep.host !== undefined && !['core', 'service', 'resource'].includes(dep.host)) throw new Error(`dependency ${dep.componentId} has invalid host`)
      validateBoundedDependencyRange(dep.range, dep.componentId)
      if (dep.actions !== undefined) validateExactActions(dep.actions, `dependency ${dep.componentId} actions`, 64)
      depIds.add(dep.componentId)
    }
  }

  validateExactActions(manifest.peerActions, 'peerActions', 64)
  if (manifest.hostDispatch !== undefined && manifest.hostDispatch !== true) {
    throw new Error('hostDispatch must be true when set')
  }
  const dispatchActions = validateExactActions(manifest.dispatchActions, 'dispatchActions', 32)
  if (manifest.capabilities !== undefined) {
    if (!Array.isArray(manifest.capabilities) || !manifest.capabilities.length || manifest.capabilities.length > 16
      || manifest.capabilities.some(item => typeof item !== 'string' || !CAPABILITY_RE.test(item))
      || new Set(manifest.capabilities).size !== manifest.capabilities.length) {
      throw new Error('capabilities must be unique capability identifiers')
    }
  }
  if (manifest.capabilities?.includes(EXTERNAL_RECORDS_CAPABILITY)) {
    const missing = EXTERNAL_RECORDS_DISPATCH_ACTIONS.filter(action => !dispatchActions.includes(action))
    if (missing.length) {
      throw new Error(`capability "${EXTERNAL_RECORDS_CAPABILITY}" requires dispatchActions to include: ${missing.join(', ')}`)
    }
  }
  if (manifest.capabilities?.includes(IM_CHANNEL_CAPABILITY)) {
    const missing = IM_CHANNEL_REQUIRED_DISPATCH_ACTIONS.filter(action => !dispatchActions.includes(action))
    if (missing.length) {
      throw new Error(`capability "${IM_CHANNEL_CAPABILITY}" requires dispatchActions to include: ${missing.join(', ')}`)
    }
    const validImActions: ReadonlySet<string> = new Set(IM_CHANNEL_DISPATCH_ACTIONS)
    const invalidImActions = dispatchActions.filter(action => action.startsWith('im.') && !validImActions.has(action))
    if (invalidImActions.length) {
      throw new Error(`capability "${IM_CHANNEL_CAPABILITY}" contains unknown IM dispatchActions: ${invalidImActions.join(', ')}`)
    }
  }

  for (const file of bundleFiles(manifest as ThirdPartyBundleManifest)) {
    if (typeof file !== 'string' || !BUNDLE_FILE_RE.test(file) || file === 'manifest.json' || file.includes('..')) {
      throw new Error(`bundle entry must be a plain file in the artifact directory: ${String(file)}`)
    }
  }
  return manifest as ThirdPartyBundleManifest
}

export function validateThirdPartyPackageJson(
  pkg: unknown,
  manifest?: Pick<FeatureBundleManifest, 'version'>,
): { name: string; version: string; manifestPath: string } {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new Error('package.json must be an object')
  }
  const meta = pkg as Record<string, unknown>
  if (typeof meta.name !== 'string' || !NPM_PACKAGE_NAME_RE.test(meta.name)) {
    throw new Error('package.json name must use @teams-user-<uuid>/<name> or @teams-group-<uuid>/<name>')
  }
  if (typeof meta.version !== 'string' || !SEMVER_RE.test(meta.version)) {
    throw new Error('package.json version must be a valid semver string')
  }
  const pointer = meta.icodeTeams
  if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer) || Object.keys(pointer).length !== 1
    || typeof (pointer as { manifest?: unknown }).manifest !== 'string') {
    throw new Error('package.json must declare icodeTeams: { manifest: "<relative-path>" } with no extra keys')
  }
  const manifestPath = (pointer as { manifest: string }).manifest
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(manifestPath)
    || manifestPath.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`invalid icodeTeams.manifest path: ${manifestPath}`)
  }
  if (manifest && manifest.version !== meta.version) {
    throw new Error(`package.json version (${meta.version}) must match manifest.version (${manifest.version})`)
  }
  return { name: meta.name, version: meta.version, manifestPath }
}

export interface RecordedLogEntry {
  readonly scope: string
  readonly level: 'debug' | 'info' | 'warn' | 'error'
  readonly args: readonly unknown[]
}

export interface RecordedObserveEvent {
  readonly name: string
  readonly attributes?: EvidenceAttributes
  readonly error?: unknown
}

export interface MockPluginHarness {
  readonly ctx: ClientPluginContext
  readonly config: ClientPluginConfig
  readonly services: ReadonlyMap<string, ClientPluginService>
  readonly logs: readonly RecordedLogEntry[]
  readonly events: readonly RecordedObserveEvent[]
  mount(entry: ClientPluginEntry, id: string, expectedVersion: string): Promise<ClientPluginService>
  dispose(): Promise<void>
}

export interface MockPluginHarnessOptions {
  dataDir?: string
  businessUrl?: string
  localGatewayUrl?: string
  callDependency?: (pluginId: string, input: unknown) => Promise<unknown>
}

export function createMockPluginHarness(options: MockPluginHarnessOptions = {}): MockPluginHarness {
  const services = new Map<string, ClientPluginService>()
  const logs: RecordedLogEntry[] = []
  const events: RecordedObserveEvent[] = []
  let operationSeq = 0

  const observe: ObserveService = {
    enabled: true,
    headers: () => ({}),
    runSync: (name, attributes, callback) => {
      events.push({ name: `${name}:start`, attributes })
      const scope: OperationScope = {
        id: `op-${++operationSeq}`,
        event: (evName, evAttrs) => { events.push({ name: evName, attributes: evAttrs }) },
        result: (resAttrs) => { events.push({ name: `${name}:result`, attributes: resAttrs }) },
      }
      return callback(scope)
    },
    run: async (name, attributes, callback) => {
      events.push({ name: `${name}:start`, attributes })
      const scope: OperationScope = {
        id: `op-${++operationSeq}`,
        event: (evName, evAttrs) => { events.push({ name: evName, attributes: evAttrs }) },
        result: (resAttrs) => { events.push({ name: `${name}:result`, attributes: resAttrs }) },
      }
      return await callback(scope)
    },
    event: (name, attributes, error) => {
      events.push({ name, attributes, ...(error !== undefined ? { error } : {}) })
    },
  }

  const loggerFor = (scope: string): PluginLogger => ({
    debug: (...args) => { logs.push({ scope, level: 'debug', args }) },
    info: (...args) => { logs.push({ scope, level: 'info', args }) },
    warn: (...args) => { logs.push({ scope, level: 'warn', args }) },
    error: (...args) => { logs.push({ scope, level: 'error', args }) },
  })
  const logger = ((scope = 'plugin') => loggerFor(scope)) as PluginLoggerService
  logger.debug = (...args) => { logs.push({ scope: 'plugin', level: 'debug', args }) }
  logger.info = (...args) => { logs.push({ scope: 'plugin', level: 'info', args }) }
  logger.warn = (...args) => { logs.push({ scope: 'plugin', level: 'warn', args }) }
  logger.error = (...args) => { logs.push({ scope: 'plugin', level: 'error', args }) }

  const runtime = createPluginContext({ observe, logger })
  const ctx = runtime.ctx as unknown as ClientPluginContext

  const config: ClientPluginConfig = {
    dataDir: options.dataDir ?? '/tmp/icode-plugin-sdk-test',
    ...(options.businessUrl ? { businessUrl: options.businessUrl } : {}),
    ...(options.localGatewayUrl ? { localGatewayUrl: options.localGatewayUrl } : {}),
    ...(options.callDependency ? { dependencies: { call: options.callDependency } } : {}),
  }

  return {
    ctx,
    config,
    services,
    logs,
    events,
    async mount(entry, id, expectedVersion) {
      await runtime.scope.collectResult(entry(ctx, config), id)
      const service = runtime.getService(id) as ClientPluginService | undefined
      if (!service) throw new Error(`plugin did not call ctx.provide("${id}", service)`)
      if (service.version !== expectedVersion) {
        throw new Error(`service.version (${service.version}) does not match expected version (${expectedVersion})`)
      }
      const healthy = await service.health()
      if (healthy !== true) throw new Error(`service.health() must return true, got ${String(healthy)}`)
      services.set(id, service)
      return service
    },
    async dispose() {
      try {
        await runtime.dispose()
      } finally {
        services.clear()
      }
    },
  }
}

export interface VerifyExternalRecordsOptions {
  sampleSourceKey?: string
  sampleKey?: string
  missingKey?: string
  unauthenticatedSourceKey?: string
  sampleLink?: { title: string; url: string; expectedKey: string }
  browser?: BrowserCallContext
}

export interface ExternalRecordsConformanceReport {
  readonly descriptor: ExternalSourceDescriptor
  readonly sources: ExternalAuthSource[]
  readonly listedItems: ExternalRecordSummary[]
  readonly inspectedDetail?: ExternalRecordDetail
  readonly verifiedSections: string[]
  readonly checkedNotFound: boolean
  readonly checkedLoginRequired: boolean
  readonly checkedLinkMatch: boolean
}

function assertWithinResponseBudget(action: string, payload: unknown): void {
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).byteLength
  if (bytes > businessCallLimit) {
    throw new Error(`${action} response (${bytes} bytes) exceeds the 4 MiB Teams call budget`)
  }
}

export async function verifyExternalRecordsProvider(
  call: NativeClientPluginCall,
  options: VerifyExternalRecordsOptions = {},
): Promise<ExternalRecordsConformanceReport> {
  const invoke = async (input: unknown) => {
    const output = await call(input, options.browser)
    assertWithinResponseBudget(String((input as { action?: unknown })?.action ?? 'call'), output)
    return output
  }

  const described = checkedExternalDescribeResponse(await invoke({ action: 'datasource.describe' }))
  const sourcesResult = checkedExternalSourcesResponse(await invoke({ action: 'datasource.sources' }))

  const sourceKey = options.sampleSourceKey ?? sourcesResult.sources[0]?.key
  if (!sourceKey) {
    throw new Error('verifyExternalRecordsProvider requires at least one source from datasource.sources or options.sampleSourceKey')
  }

  const defaultView = described.descriptor.views?.find(view => view.default)?.key ?? described.descriptor.views?.[0]?.key
  const listed = checkedExternalRecordListResponse(
    await invoke({
      action: 'datasource.items.list',
      sourceKey,
      ...(defaultView ? { view: defaultView } : {}),
      pageIndex: 1,
      pageSize: 10,
    }),
    1,
    10,
    sourceKey,
  )
  if (listed.state !== 'ok') {
    throw new Error(`datasource.items.list for sampleSourceKey "${sourceKey}" returned ${listed.state}; provide an authenticated sampleSourceKey`)
  }

  const sampleKey = options.sampleKey ?? listed.page.items[0]?.key
  let inspectedDetail: ExternalRecordDetail | undefined
  const verifiedSections: string[] = []
  if (sampleKey) {
    const detailResult = checkedExternalRecordGetResponse(
      await invoke({ action: 'datasource.items.get', sourceKey, key: sampleKey }),
      sourceKey,
    )
    if (detailResult.state !== 'ok') {
      throw new Error(`datasource.items.get for "${sampleKey}" returned ${detailResult.state}`)
    }
    if (detailResult.item.key !== sampleKey) {
      throw new Error(`datasource.items.get returned key "${detailResult.item.key}", expected "${sampleKey}"`)
    }
    inspectedDetail = detailResult.item

    for (const section of described.descriptor.sections ?? []) {
      const sectionResult = checkedExternalSectionResponse(
        await invoke({
          action: 'datasource.items.section',
          sourceKey,
          key: sampleKey,
          sectionKey: section.key,
          pageIndex: 1,
          pageSize: 10,
        }),
        1,
        10,
        sourceKey,
      )
      if (sectionResult.state !== 'ok') {
        throw new Error(`datasource.items.section (${section.key}) returned ${sectionResult.state}`)
      }
      verifiedSections.push(section.key)
    }
  }

  let checkedNotFound = false
  if (options.missingKey) {
    let caught: unknown
    try {
      await invoke({ action: 'datasource.items.get', sourceKey, key: options.missingKey })
    } catch (error) {
      caught = error
    }
    if (!caught || typeof caught !== 'object') {
      throw new Error(`datasource.items.get for missingKey "${options.missingKey}" must throw a 404 error`)
    }
    const status = (caught as { status?: unknown }).status
    const code = (caught as { code?: unknown }).code
    if (status !== 404 && code !== EXTERNAL_RECORDS_ERROR_CODES.notFound) {
      throw new Error(`missingKey error must have status 404 or code "${EXTERNAL_RECORDS_ERROR_CODES.notFound}", got status=${String(status)} code=${String(code)}`)
    }
    checkedNotFound = true
  }

  let checkedLoginRequired = false
  if (options.unauthenticatedSourceKey) {
    const loginResult = checkedExternalRecordListResponse(
      await invoke({
        action: 'datasource.items.list',
        sourceKey: options.unauthenticatedSourceKey,
        pageIndex: 1,
        pageSize: 10,
      }),
      1,
      10,
      options.unauthenticatedSourceKey,
    )
    if (loginResult.state !== 'login-required' || loginResult.sourceKey !== options.unauthenticatedSourceKey) {
      throw new Error(`unauthenticatedSourceKey "${options.unauthenticatedSourceKey}" must return { state: "login-required", sourceKey }`)
    }
    checkedLoginRequired = true
  }

  let checkedLinkMatch = false
  if (options.sampleLink) {
    const extracted = extractRecordKeyFromLink(
      { title: options.sampleLink.title, url: options.sampleLink.url },
      described.descriptor.match,
    )
    if (extracted !== options.sampleLink.expectedKey) {
      throw new Error(`descriptor.match extracted "${String(extracted)}" from sampleLink, expected "${options.sampleLink.expectedKey}"`)
    }
    checkedLinkMatch = true
  }

  return {
    descriptor: described.descriptor,
    sources: sourcesResult.sources,
    listedItems: listed.page.items,
    ...(inspectedDetail ? { inspectedDetail } : {}),
    verifiedSections,
    checkedNotFound,
    checkedLoginRequired,
    checkedLinkMatch,
  }
}

export interface VerifyIMChannelOptions {
  sampleSend?: IMSendRequest
  sampleHistoryTarget?: IMTarget
  browser?: BrowserCallContext
}

export interface IMChannelConformanceReport {
  readonly descriptor: IMChannelDescriptor
  readonly connectionStatus: IMConnectionStatus
  readonly sendResult?: IMSendResult
  readonly historyPage?: IMCursorHistoryPage
  readonly checkedUnsupportedAction: boolean
  readonly checkedInvalidCommand: boolean
}

export async function verifyIMChannelProvider(
  call: NativeClientPluginCall,
  options: VerifyIMChannelOptions = {},
): Promise<IMChannelConformanceReport> {
  const invoke = async (input: unknown) => {
    const output = await call(input, options.browser)
    assertWithinResponseBudget(String((input as { action?: unknown })?.action ?? 'call'), output)
    return output
  }

  const descriptor = checkedIMChannelDescriptor(await invoke({ action: 'im.capabilities.get' }))
  const connectionStatus = checkedIMConnectionStatus(await invoke({ action: 'im.connection.probe' }))
  if (connectionStatus.channel !== descriptor.channel) {
    throw new Error(`im.connection.probe returned channel "${connectionStatus.channel}", expected "${descriptor.channel}"`)
  }

  let sendResult: IMSendResult | undefined
  if (options.sampleSend) {
    const raw = await invoke({ action: 'im.message.send', ...options.sampleSend }) as IMSendResult
    if (!raw || typeof raw !== 'object' || raw.channel !== descriptor.channel || (raw.deliveryState !== 'sent' && raw.deliveryState !== 'accepted')) {
      throw new Error('im.message.send returned a malformed IMSendResult')
    }
    sendResult = raw
  }

  let historyPage: IMCursorHistoryPage | undefined
  if (options.sampleHistoryTarget) {
    const raw = await invoke({
      action: 'im.message.history',
      target: options.sampleHistoryTarget,
      direction: 'older',
      limit: 10,
    }) as IMCursorHistoryPage
    if (!raw || typeof raw !== 'object' || raw.channel !== descriptor.channel || !Array.isArray(raw.messages)) {
      throw new Error('im.message.history returned a malformed IMCursorHistoryPage')
    }
    historyPage = raw
  }

  let unsupportedErr: unknown
  try {
    await invoke({ action: 'im.nonexistent.capability' })
  } catch (error) {
    unsupportedErr = error
  }
  if (readIMChannelErrorKind(unsupportedErr) !== 'unsupported') {
    throw new Error(`unknown im.* action must reject with IMErrorKind "unsupported", got ${String(readIMChannelErrorKind(unsupportedErr))}`)
  }

  let invalidErr: unknown
  try {
    await invoke({ action: 'im.message.send', target: { type: 'user', id: 'bad id!' }, text: 'hi' })
  } catch (error) {
    invalidErr = error
  }
  if (readIMChannelErrorKind(invalidErr) !== 'invalid-request') {
    throw new Error(`malformed im.message.send must reject with IMErrorKind "invalid-request", got ${String(readIMChannelErrorKind(invalidErr))}`)
  }

  return {
    descriptor,
    connectionStatus,
    ...(sendResult ? { sendResult } : {}),
    ...(historyPage ? { historyPage } : {}),
    checkedUnsupportedAction: true,
    checkedInvalidCommand: true,
  }
}
