// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { childSampling } from '../../../shared/plugin-isolation/child-sampling.js'
import { Context } from '@deepseek-ai/cordis'
import { context as otelContext, SpanStatusCode, trace } from '@opentelemetry/api'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { createServer,type IncomingMessage,type Server,type ServerResponse } from 'node:http'
import { basename,dirname,isAbsolute,join,resolve } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { Duplex } from 'node:stream'
import { isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { uiApiHostIdsFor } from '../../../../engineering/release/contracts/ui-api.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createNodeOtlpBudget } from '../../../../observability/telemetry/src/node-otlp-budget.js'
import { createOtlpRelay } from '../../../../observability/telemetry/src/adapters/core/otlp-relay.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { decodeOtlpBodyBuffer, observeHttp, OtlpBodyError } from '../../../../observability/telemetry/src/http-observation.js'
import { installLogger } from '../../../../observability/telemetry/src/logger.js'
import { createProcessRuntimeHealth, incomingContext, inSpan, setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createMetricsRegistry } from '../../../../observability/telemetry/src/metrics/registry.js'
import { metricNodeRegistrySeriesLimit } from '../../../../observability/telemetry/src/metrics/limits.js'
import { nodeMetricPoints } from '../../../../observability/telemetry/src/metrics/node.js'
import type { Operation } from '../../../../operations/applications/contracts/operations.js'
import { urls } from '../../../client/shared/urls/urls.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import { dependencySatisfied } from '../../../shared/dependencies/dependencies.js'
import { checkedHookDeliveryRequest,checkedHookDeliveryResult,hookDeliveryHttp,hookDeliveryPath,type HookDeliveryRequest } from '../../../shared/hook-delivery/hook-delivery.js'
import { ContentRequests,forwardContentResponse,forwardContentUpload } from '../../../shared/http/content-stream.js'
import { BundleUploadError,assembledBundleUpload,bundleUploadCommandHeader,bundleUploadKeyHeader,bundleUploadOffsetHeader,checkedBundleUploadCommand,checkedBundleUploadKey,checkedBundleUploadOffset,discardBundleUploadChunk,stageBundleUpload,stageBundleUploadChunk,sweepBundleUploads } from '../../../shared/http/bundle-upload.js'
import { eventHeartbeatInterval,keepEventStreamAlive,writeEventStream } from '../../../shared/http/event-stream.js'
import { businessCallLimit,failRequest,json,jsonBody,requestPath } from '../../../shared/http/http.js'
import type { DesiredComponent,PlatformUpdateState } from '../../../shared/installation-contracts/platform-update-state.js'
import { terminalRelay } from '../../../shared/native-relay/native-relay.js'
import { checkedCliSessionContext, clientBrowserLocationHeader, clientRequestIdentityHeader, type ClientPluginRequestContext } from '../../../shared/plugin-contracts/calls.js'
import { pluginCliBindingHeader } from '../../../shared/plugin-contracts/cli-contribution.js'
import type { ClientDeviceManagement, ClientPluginLauncher } from '../../../shared/plugin-contracts/client-service.js'
import { ContentStreamError } from '../../../shared/plugin-contracts/content-stream.js'
import type { FeatureBundleManifest, RemoteDelegationChannel } from '../../../shared/plugin-contracts/declarations.js'
import { browserContext,terminalRoute } from '../../../shared/plugin-contracts/native-plugin.js'
import { rollbackWithCleanup,runCleanupSteps } from '../../../shared/plugin-contracts/plugin-context.js'
import { checkedPluginCliResult } from '../../../shared/plugin-validation/cli-contribution.js'
import { scopedPluginCliInventory } from '../../../shared/plugin-validation/cli-scope.js'
import { assertSideloadAllowed, loadSideloadClientBundles } from '../../../shared/plugin-sideload/sideload.js'
import { readInstallationLauncher } from '../../application/src/bound-installation.js'
import { clientPaths } from '../../application/src/paths.js'
import { isCurrentSourceCli } from '../../application/src/source-cli-launcher.js'
import { BuiltinSkillStore, RemoteComponentsBuiltinSkillStore } from '../../installation/src/builtin-skill-store.js'
import { installTransactionActive } from '../../installation/src/install-transaction.js'
import { collectAndUploadClientLogs, collectLocalLogs } from '../../integrations/control/src/client-log-collection.js'
import { createPlatformUiHostCapabilitiesReader, readPlatformInventory } from '../../installation/src/platform-component-store.js'
import { createDesiredController } from '../../integrations/control/src/desired-controller.js'
import { deviceManagement,pendingDeviceManagement } from '../../integrations/control/src/device-management.js'
import { readLegacyClientUpdate,readClientProductVersion } from '../../integrations/control/src/environment-state.js'
import { serviceInstallationsDigest } from '../../../shared/installation/components-digest.js'
import { createCoreManagementBridge, type CoreHeartbeatApplyRequest } from '../../integrations/control/src/management.js'
import { applyPluginRetirement } from '../../integrations/control/src/plugin-retirement.js'
import { BundleHost,PluginCompatibilityError,type UiHostCapabilities } from '../../plugins/src/bundle-host.js'
import { pluginCliInventory,resolvePluginCliCommand,resolvePluginCliScope } from '../../plugins/src/cli-commands.js'
import { createConfigController } from '../../plugins/src/config-controller.js'
import { CustomExtensionManager } from '../../plugins/src/custom-extension-management.js'
import { createClientInstallationServices } from '../../plugins/src/installation-services.js'
import { handleLocalPluginRoute } from '../../plugins/src/local-plugin-routes.js'
import { handlePluginMarketRoute } from '../../plugins/src/plugin-market-routes.js'
import { PluginUsageState } from '../../plugins/src/plugin-usage.js'
import { RejectedBundleRelease } from '../../plugins/src/rejected-bundle-release.js'
import { registerCoreInstance,type CoreInstance } from '../../shared/core-instance/core-instance.js'
import { SUPPORTED_UI_API_VERSIONS, UI_DISCOVERY_API_VERSION } from '../../ui/src/contracts/ui.js'
import { installationOwner } from '../../updates/src/installation-state.js'
import { CustomExtensionHost } from './extensions/host.js'
import { createHostIdentityAccess } from './host-identity.js'
import { checkRemoteRuntimeIntegrity, listLocalDirectory, listRemoteDirectory, listenUnixSocket, loadOrCreateRemoteInstanceId, prepareInjectedSocket, RemoteFsError, validateHeadlessRemoteOptions, type HeadlessRemoteOptions } from './remote-headless.js'

export type { HeadlessRemoteOptions }

class DaemonRequestFailure extends Error { constructor(readonly status: number, message: string) { super(message) } }

export interface CoreRuntime {
  context: Context
  port: number
  socketPath?: string
  remoteInstanceId?: string
  injectConnection(socket: Duplex): void
  close(): Promise<void>
}

function authorized(header: string | undefined, credential: string): boolean {
  const actual = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '')
  const expected = Buffer.from(credential)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve((server.address() as { port: number }).port)
    })
  })
}

function startEventLoopLagMonitor() {
  const histogram = monitorEventLoopDelay({ resolution: 10 })
  histogram.enable()
  let lagMs = 0
  const window = setInterval(() => {
    const p99 = histogram.percentile(99)
    const peak = histogram.max
    const observed = Number.isFinite(p99) && Number.isFinite(peak) ? Math.max(p99, peak) : 0
    lagMs = Math.max(0, Math.round(observed / 1e6))
    histogram.reset()
  }, 1_000)
  window.unref()
  return {
    read: () => lagMs,
    close: () => { clearInterval(window); histogram.disable() },
  }
}

function resolvePluginIdleTimeoutMs(explicit: number | undefined): number | undefined {
  if (explicit !== undefined) return explicit
  const raw = process.env.ICODE_PLUGIN_IDLE_TIMEOUT_MS
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('invalid plugin idle timeout')
  return Number(trimmed)
}

export async function startCore(options: { port?: number, credential: string, controlUrl?: string, nodeCredential?: string, businessUrl?: string, daemonUrl?: string, nodeId?: string, pendingNodeId?: string, extensionPublicKey?: string, dataDir?: string, heartbeatMs?: number, telemetryFlushMs?: number, allowLoopbackHttpExtensions?: boolean, initialBundles?: Array<{ manifest: FeatureBundleManifest; artifactPath: string }>, sideloadDirs?: readonly string[], supervised?: boolean, pluginExecutionTimeoutMs?: number, pluginLifecycleTimeoutMs?: number, pluginIdleTimeoutMs?: number, sourceUiHostCapabilities?: UiHostCapabilities, sourceLauncher?: ClientPluginLauncher, headlessRemote?: HeadlessRemoteOptions, onShutdownRequested?: () => void, recordTelemetry?: (record: TelemetryRecord) => void }): Promise<CoreRuntime> {
  const eventHeartbeatMs = eventHeartbeatInterval()
  if (!options.credential) throw new Error('local credential is required')
  if (options.headlessRemote) validateHeadlessRemoteOptions(options.headlessRemote)

  const headlessRemote = options.headlessRemote
  const isAuthorized = (header: string | undefined): boolean =>
    authorized(header, options.credential)
    || (headlessRemote?.connectionToken !== undefined && authorized(header, headlessRemote.connectionToken))

  if (!headlessRemote && (options.controlUrl || options.nodeCredential) && (!options.controlUrl || !options.nodeCredential || !options.nodeId)) throw new Error('incomplete device management configuration')
  if (!headlessRemote && options.pendingNodeId && (options.nodeId || !options.daemonUrl)) throw new Error('incomplete pending device configuration')
  const managedDevice = headlessRemote ? undefined
    : options.controlUrl ? deviceManagement(options.nodeId!, options.controlUrl, options.nodeCredential!)
    : options.pendingNodeId ? pendingDeviceManagement(options.pendingNodeId, options.daemonUrl!, options.credential) : undefined
  const context = new Context()
  const paths = clientPaths()
  if (options.sideloadDirs?.length) {
    if (paths.installRoot) {
      throw new Error('Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) is forbidden in installed client environments')
    }
    assertSideloadAllowed(process.env, { installRoot: paths.installRoot })
  }
  if (options.sourceUiHostCapabilities && (paths.installRoot || !import.meta.url.endsWith('.ts'))) throw new Error('Source UI host capabilities require an uninstalled source Core')
  if (options.sourceLauncher) {
    if (paths.installRoot || !import.meta.url.endsWith('.ts')) throw new Error('Source CLI launcher requires an uninstalled source Core')
    const launcher = options.sourceLauncher
    if (launcher.profile !== 'source' || !isAbsolute(launcher.root) || !isAbsolute(launcher.commandPath) || launcher.invocation?.command !== process.execPath || !Array.isArray(launcher.invocation.args) || launcher.invocation.args.some(value => typeof value !== 'string' || value.includes('\0'))) throw new Error('Invalid source CLI launcher binding')
  }
  const dataDir = options.dataDir ?? process.env.ICODE_DATA_DIR
  const logs = installLogger(context, paths.installRoot ? paths.logDir : join(dataDir ?? paths.dataDir, 'logs'), 'client-core', { secrets: [options.credential, ...(options.nodeCredential ? [options.nodeCredential] : []), ...(headlessRemote?.connectionToken ? [headlessRemote.connectionToken] : [])] })
  const componentVersion = process.env.ICODE_COMPONENT_VERSION ?? '2.0.0'
  const nodeBudget = createNodeOtlpBudget()
  const otlp = !headlessRemote && options.controlUrl && options.nodeId && options.nodeCredential ? {
    budget: nodeBudget,
    tracesUrl: `${options.controlUrl.replace(/\/$/, '')}/api/node/otlp/v1/traces`,
    logsUrl: `${options.controlUrl.replace(/\/$/, '')}/api/node/otlp/v1/logs`,
    headers: { authorization: `Bearer ${options.nodeCredential}` },
    ...(options.telemetryFlushMs !== undefined ? { scheduledDelayMillis: options.telemetryFlushMs } : {}),
  } : undefined
  const metricsRegistry = otlp ? createMetricsRegistry({ seriesLimit: metricNodeRegistrySeriesLimit }) : undefined
  const processHealth = createProcessRuntimeHealth()
  const telemetry = setupTelemetry({
    serviceName: 'client-core', nodeId: headlessRemote?.endpointId ?? options.nodeId ?? process.env.ICODE_NODE_ID ?? 'local', version: componentVersion,
    record: options.recordTelemetry,
    otlp: headlessRemote?.sendTraces ? { sendTraces: headlessRemote.sendTraces, budget: nodeBudget, scheduledDelayMillis: options.telemetryFlushMs } : otlp,
    ...(metricsRegistry ? { metrics: { registry: metricsRegistry, push: {
      url: `${options.controlUrl!.replace(/\/$/, '')}/api/node/otlp/v1/metrics`, credential: options.nodeCredential!,
    } } } : {}),
  })
  metricsRegistry?.provider(() => nodeMetricPoints({ telemetry: telemetry.state(), runtime: processHealth.read() }))
  telemetry.provide(context)
  const eventLoopLag = startEventLoopLagMonitor()
  let management: Awaited<ReturnType<typeof createCoreManagementBridge>> | undefined
  let instance: { identity: CoreInstance; release(): Promise<void> } | undefined
  let closeBundles: (() => Promise<void>) | undefined
  let unsubscribeRemoteIdentity: (() => void) | undefined
  let unixSocketBound = false
  const sideloadCleanups: Array<() => Promise<void>> = []
  try {
  const remoteInstanceId = headlessRemote ? await loadOrCreateRemoteInstanceId(dataDir ?? paths.dataDir) : undefined
  const device: ClientDeviceManagement | undefined = headlessRemote
    ? {
        nodeId: remoteInstanceId!,
        bind: async () => {
          throw new Error('remote-headless endpoint cannot bind directly to Control')
        },
      }
    : managedDevice
  const components: ComponentState[] = [{ id: 'client-core', type: 'platform', version: componentVersion, health: 'healthy' }]
  const builtinSkills = headlessRemote?.componentsDir
    ? new RemoteComponentsBuiltinSkillStore(headlessRemote.componentsDir)
    : new BuiltinSkillStore(dataDir ?? paths.dataDir)
  components.push(...await builtinSkills.components())
  context.provide('components', components)
  const localGatewayUrl = urls.ui
  const readCachedUiHostCapabilities = createPlatformUiHostCapabilitiesReader(dataDir ?? paths.dataDir)
  const uiHostCapabilities: UiHostCapabilities = async (uiApi, readOptions) => {
    if (headlessRemote) {
      return uiApiHostIdsFor(uiApi).map(componentId => ({
        componentId,
        version: process.env.ICODE_REMOTE_PRODUCT_VERSION ?? componentVersion,
        hostApi: 'component-v1',
        supportedUiApis: componentId === 'client-cli'
          ? SUPPORTED_UI_API_VERSIONS.filter(api => Number(api) >= 9)
          : [...SUPPORTED_UI_API_VERSIONS],
      }))
    }
    const hosts = await (options.sourceUiHostCapabilities?.(uiApi, readOptions) ?? readCachedUiHostCapabilities(uiApi, readOptions))
    if (paths.installRoot) return hosts
    const declared = hosts.filter(host => host.componentId !== 'client-cli')
    if (Number(uiApi) >= 9 && await isCurrentSourceCli(options.sourceLauncher)) declared.push({ componentId: 'client-cli', version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: [UI_DISCOVERY_API_VERSION] })
    return declared
  }
  const drainTimeoutMs = options.pluginLifecycleTimeoutMs ?? 5_000
  const startupTimeoutMs = options.pluginLifecycleTimeoutMs ?? 15_000
  const bundles = new BundleHost(context, createClientInstallationServices(dataDir && join(dataDir, 'native-artifacts'), dataDir && join(dataDir, 'native-inventory.json')), createPluginIsolationObservation, drainTimeoutMs, options.businessUrl, device, options.pluginExecutionTimeoutMs ?? 30_000, undefined,
    uiHostCapabilities, localGatewayUrl, resolvePluginIdleTimeoutMs(options.pluginIdleTimeoutMs), undefined, startupTimeoutMs)
  bundles.setBuiltinResources(builtinSkills)
  if (headlessRemote) {
    bundles.setRemoteDelegation(headlessRemote.delegation)
    bundles.setRemoteDesktop(headlessRemote.desktop)
  }
  bundles.setComponentSource(() => components)
  bundles.setComponentsReady(false)
  closeBundles = () => bundles.close()
  if (headlessRemote?.launcher) {
    const { root, profile, commandPath, invocation } = headlessRemote.launcher
    bundles.setLauncher({ root, profile, commandPath, invocation })
  } else if (paths.installRoot) bundles.setLauncher(await readInstallationLauncher(paths.installRoot))
  else if (options.sourceLauncher) { const { root, profile, commandPath, invocation } = options.sourceLauncher; bundles.setLauncher({ root, profile, commandPath, invocation }) }
  const accountAccess = createHostIdentityAccess({
    manifests: () => bundles.catalogManifests(),
    installedManifests: () => bundles.installedManifests(),
    manifest: id => bundles.activeManifest(id),
    call: (id, input, execution) => bundles.call(id, input, undefined, execution),
    identityChanged: () => { usage.clear(); bundlesChanged() },
  })
  const usage = new PluginUsageState(options.nodeId ?? '', accountAccess.status)
  const fetchUsage = async () => {
    if (!device?.pluginUsage) throw new Error('verified device plugin usage is unavailable')
    usage.setSnapshot(await device.pluginUsage())
    await usage.refreshSubject()
  }
  bundles.setRequestInputPolicy(accountAccess.requestInput)
  bundles.setUsageGuard(manifest => usage.require(manifest), manifest => usage.visible(manifest), async manifest => {
    await fetchUsage()
    await usage.require(manifest)
  })
  await bundles.restore(dataDir && join(dataDir, 'bundles.json'), !paths.installRoot)
  let invalidExtensionRecords = 0
  const extensions = new CustomExtensionHost(bundles, { components: () => [...components, ...bundles.components()] }, runtime => new CustomExtensionManager(runtime, { allowLoopbackHttp: options.allowLoopbackHttpExtensions ?? process.env.NODE_ENV !== 'production', dataFile: dataDir && join(dataDir, 'extensions', 'inventory.json'), reportInvalid: error => { invalidExtensionRecords++; context.logger('extensions').error('extension.restore.skipped', error) } }))
  await telemetry.observe.run('core.extensions.restore', {}, async operation => {
    await extensions.restore()
    operation.event('core.extensions.restored', { installed: extensions.list().length, invalidRecords: invalidExtensionRecords })
  })
  const bundleEvents = new Set<ServerResponse>()
  let bundleRevision = 0
  let cliInventoryCache: { manifests: FeatureBundleManifest[]; inventory: ReturnType<typeof pluginCliInventory>; unscopedJson: Buffer; callerEnvKeys?: string[]; callerEnvKeysPending?: Promise<string[]> } | undefined
  const cachedCliInventory = (manifests: FeatureBundleManifest[]) => {
    if (cliInventoryCache && cliInventoryCache.manifests.length === manifests.length && cliInventoryCache.manifests.every((item, idx) => item === manifests[idx])) {
      return cliInventoryCache
    }
    const inventory = pluginCliInventory(manifests)
    cliInventoryCache = { manifests, inventory, unscopedJson: Buffer.from(JSON.stringify({ commands: inventory })) }
    return cliInventoryCache
  }
  const resolveCliCallerEnvKeys = async (manifests: FeatureBundleManifest[], cached: NonNullable<typeof cliInventoryCache>, browser: ReturnType<typeof browserContext>) => {
    if (cached.callerEnvKeys !== undefined) return cached.callerEnvKeys
    if (cached.callerEnvKeysPending) return cached.callerEnvKeysPending
    const providers = manifests.filter(item => item.sourceKind !== 'third-party' && item.peerActions?.includes('session.current.env-keys'))
    if (providers.length === 0) {
      cached.callerEnvKeys = []
      return cached.callerEnvKeys
    }
    const pending = (async () => {
      const keys = new Set<string>()
      let anyFailed = false
      for (const provider of providers) {
        try {
          const reply = await bundles.call(provider.id, { action: 'session.current.env-keys' }, browser) as { envKeys?: unknown } | null
          if (reply && Array.isArray(reply.envKeys)) {
            for (const key of reply.envKeys) {
              if (typeof key === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(key)) keys.add(key)
            }
          }
        } catch (error) {
          anyFailed = true
          context.logger('cli').warn('cli.caller-env-keys.provider-unavailable', {
            providerId: provider.id,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
      }
      const resolved = [...keys].sort()
      if (!anyFailed) {
        cached.callerEnvKeys = resolved
        if (resolved.length > 0) {
          cached.unscopedJson = Buffer.from(JSON.stringify({ commands: cached.inventory, callerEnvKeys: resolved }))
        }
      }
      return resolved
    })()
    cached.callerEnvKeysPending = pending
    try {
      return await pending
    } finally {
      if (cached.callerEnvKeysPending === pending) cached.callerEnvKeysPending = undefined
    }
  }
  const bundlesChanged = () => {
    cliInventoryCache = undefined
    const event = `event: bundles\ndata: ${JSON.stringify({ revision: ++bundleRevision })}\n\n`
    for (const client of bundleEvents) writeEventStream(client, event)
    bundles.publishComponents()
  }
  bundles.setOnStateChanged(() => bundlesChanged())
  if (headlessRemote?.delegation.onIdentityChanged) {
    unsubscribeRemoteIdentity = headlessRemote.delegation.onIdentityChanged(event => {
      usage.clear()
      bundlesChanged()
      const message = `event: remote-identity\ndata: ${JSON.stringify(event)}\n\n`
      for (const client of bundleEvents) writeEventStream(client, message)
    })
  }
  const refreshPluginUsage = async () => {
    if (!device?.pluginUsage || !bundles.installedReferences().some(entry => entry.current.manifest.sourceKind === 'third-party' && !entry.market && !entry.local)) return
    try { await fetchUsage() }
    catch (error) {
      usage.clear()
      for (const entry of bundles.installedReferences().filter(entry => entry.current.manifest.sourceKind === 'third-party' && !entry.market && !entry.local)) await bundles.suspendUsage(entry.current.manifest.id)
      bundlesChanged()
      throw error
    }
    for (const entry of bundles.installedReferences().filter(entry => entry.current.manifest.sourceKind === 'third-party' && !entry.market && !entry.local)) {
      const manifest = entry.current.manifest
      if (entry.enabled && usage.visible(manifest)) await bundles.resumeUsage(manifest.id)
      else await bundles.suspendUsage(manifest.id)
    }
    bundlesChanged()
  }
  const desiredComponents = new Map<string, ComponentState>()
  const failedDesired = new Map<string, { key: string; component: ComponentState; transactionId: string }>()
  let daemonComponent: ComponentState | undefined
  let serviceInstallations: Record<string, import('../../../shared/component-contracts/component-state.js').ComponentInstallation | null> | undefined
  let cachedServiceInstallationsDigest: string | null = null
  const compatibilityError = (id: string) => {
    if (!paths.installRoot || !options.controlUrl) return
    for (const dependency of bundles.installedManifest(id)?.dependencies ?? []) {
      if (dependency.host !== 'service') continue
      const provider = serviceInstallations?.[dependency.componentId]
      if (dependency.optional && !provider?.enabled) continue
      if (!provider?.enabled || !dependencySatisfied(provider.version, dependency.range)) return `${id} requires running service ${dependency.componentId}@${dependency.range}`
    }
  }
  const compatibilityErrors = (snapshot: ComponentState[]) => {
    const errors = new Map<string, string>()
    const disabled = new Set<string>()
    for (const component of snapshot) {
      if (component.installation?.enabled === false) disabled.add(component.id)
      const error = compatibilityError(component.id)
      if (error) errors.set(component.id, error)
    }
    if (!errors.size) return errors
    const dependents = new Map<string, string[]>()
    for (const component of snapshot) for (const dependency of component.dependencies ?? []) {
      if (dependency.host === 'service' || dependency.optional && disabled.has(dependency.componentId)) continue
      const list = dependents.get(dependency.componentId) ?? []
      list.push(component.id)
      dependents.set(dependency.componentId, list)
    }
    const queue = [...errors.keys()]
    for (let index = 0; index < queue.length; index++) {
      const error = errors.get(queue[index]!)!
      for (const dependent of dependents.get(queue[index]!) ?? []) {
        if (errors.has(dependent)) continue
        errors.set(dependent, error)
        queue.push(dependent)
      }
    }
    return errors
  }
  bundles.setCompatibilityCheck(id => compatibilityErrors(bundles.components()).get(id))
  const allComponents = () => {
    const result = [...installedPlatforms, ...components.filter(item => !installedPlatforms.some(reference => reference.id === item.id)), ...extensions.list()]
    if (daemonComponent) {
      const index = result.findIndex(component => component.id === 'client-daemon')
      if (index >= 0) result[index] = { ...result[index], version: daemonComponent.version }
    }
    for (const desired of desiredComponents.values()) {
      const index = result.findIndex(component => component.id === desired.id)
      if (index < 0) result.push(desired); else result[index] = desired
    }
    const errors = compatibilityErrors(result)
    return result.map(component => {
      const error = component.type === 'feature' && component.installation?.enabled !== false ? errors.get(component.id) : undefined
      return error ? { ...component, health: 'critical' as const, lastError: error } : component
    })
  }
  const desiredTransaction = (desired: DesiredComponent) => `${options.nodeId}:${desired.rolloutId ?? `baseline:${desired.id}:${desired.version}`}`.slice(0, 128)
  const daemonRequest = async (path: string, body: unknown, timeoutMs = 15_000) => {
    if (!options.daemonUrl) throw new Error('Daemon recovery service is unavailable')
    const headers = telemetry.observe.headers()
    const active = trace.getActiveSpan()?.spanContext()
    if (active) headers.traceparent = `00-${active.traceId}-${active.spanId}-${active.traceFlags.toString(16).padStart(2, '0')}`
    const response = await fetch(new URL(path, options.daemonUrl), { method: 'POST', headers: { ...headers, authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) {
      const error = `Daemon recovery request failed (${response.status}): ${await response.text()}`
      if (response.status >= 400 && response.status < 500) throw new RejectedBundleRelease(error)
      throw new DaemonRequestFailure(response.status, error)
    }
    return response
  }
  const installedPlatforms: ComponentState[] = paths.installRoot ? (await readPlatformInventory(dataDir ?? paths.dataDir)).components.map(reference => ({
    id: reference.componentId, type: 'platform', version: reference.version, health: 'healthy',
    installation: { version: reference.version, digest: reference.sha256, artifactSha256: reference.sha256, enabled: true },
  })) : []
  if (device?.pluginUsage) try { await refreshPluginUsage() }
  catch (error) { telemetry.observe.event('core.plugin-usage.refresh.failed', { componentId: 'client-core' }, error) }
  for (const initial of options.initialBundles ?? []) {
    const existing = bundles.installed().find(entry => entry.current.manifest.id === initial.manifest.id)
    if (existing && (!headlessRemote || existing.current.manifest.version === initial.manifest.version)) continue
    await bundles.apply(initial.manifest, initial.artifactPath)
    const loaded = bundles.loaded.get(initial.manifest.id)!
    extensions.nativeApplied(loaded.manifest, loaded.directory)
  }
  if (options.sideloadDirs?.length) {
    if (paths.installRoot) {
      throw new Error('Plugin sideloading (--sideload / ICODE_SIDELOAD_PLUGINS) is forbidden in installed client environments')
    }
    assertSideloadAllowed(process.env, { installRoot: paths.installRoot })
    const sideloaded = await loadSideloadClientBundles(options.sideloadDirs)
    for (const item of sideloaded) {
      if (item.cleanup) sideloadCleanups.push(item.cleanup)
    }
    for (const item of sideloaded) {
      await bundles.applySideload(item.manifest, item.artifactPath)
      const loaded = bundles.loaded.get(item.manifest.id)
      if (loaded) extensions.nativeApplied(loaded.manifest, loaded.directory)
    }
  }
  bundles.setComponentsReady(true)
  const desiredController = createDesiredController({ componentVersion, desiredComponents, failedDesired, desiredTransaction, daemonRequest, bundles,
    onFeatureApplied: componentId => { const loaded = bundles.loaded.get(componentId)!; extensions.nativeApplied(loaded.manifest, loaded.directory) },
    onBundlesChanged: bundlesChanged,
    observeDiagnostic: (attributes, error) => context.observe.event('diagnostic.snapshot', attributes, error),
  })
  const { applyDesired, cancelDesired } = desiredController
  const diagnosticComponent = (component: ComponentState) => ({ ...component, lastError: component.lastError === undefined ? undefined : logs.redact(component.lastError) })
  const configController = createConfigController((componentId, values) => bundles.configure(componentId, values))
  const executeOperation = async (operation: Operation): Promise<Record<string, string | number | boolean>> => {
    switch (operation.kind) {
      case 'refresh-state': return { components: allComponents().length }
      case 'flush-telemetry': {
        const flush = await telemetry.flush()
        const collector = telemetry.state()
        return { flushCompleted: flush.completed, flushFailed: flush.failed, flushTimedOut: flush.timedOut, exporterFlushed: flush.exporterFlushed,
          failed: collector.failed, timedOut: collector.timedOut, dropped: collector.dropped, inFlight: collector.inFlight }
      }
      case 'rollback-component': {
        if (paths.installRoot) throw new Error('component rollback requires the independent Installer')
        if (!operation.componentId || operation.componentId.startsWith('client-')) throw new Error('platform rollback requires the recovery service')
        const failed = failedDesired.get(operation.componentId)
        const component = await bundles.rollback(operation.componentId)
        if (failed) {
          context.observe.event('update.rolled-back', {
            'operation.id': failed.transactionId, 'update.transaction.id': failed.transactionId,
            componentId: component.id, version: component.version, phase: 'rolled-back', failedVersion: failed.component.desiredVersion!, rollbackOperationId: operation.id,
          })
          desiredController.clear(operation.componentId)
        }
        bundlesChanged()
        return { componentId: component.id, version: component.version }
      }
      case 'diagnose': {
        const recent = logs.recent()
        const breadcrumbs: string[] = []
        let length = 2
        for (const line of recent.reverse()) {
          const encodedLength = JSON.stringify(line).length + (breadcrumbs.length ? 1 : 0)
          if (length + encodedLength > 4_096) break
          breadcrumbs.unshift(line)
          length += encodedLength
        }
        const all = allComponents()
        const componentEntries: string[] = []
        let componentLength = 2
        for (const component of all) {
          const entry = JSON.stringify(diagnosticComponent(component))
          if (componentLength + entry.length + (componentEntries.length ? 1 : 0) > 4_096) break
          componentLength += entry.length + (componentEntries.length ? 1 : 0)
          componentEntries.push(entry)
        }
        const collector = telemetry.state()
        return {
          platform: process.platform, pid: process.pid, version: componentVersion, capturedAt: new Date().toISOString(),
          components: '[' + componentEntries.join(',') + ']', componentsTotal: all.length, componentsTruncated: componentEntries.length < all.length,
          breadcrumbs: JSON.stringify(breadcrumbs), breadcrumbsTruncated: breadcrumbs.length < recent.length,
          logging: JSON.stringify(logs.state()),
          telemetry: JSON.stringify({ childSampling: childSampling.snapshot(), collector: { ...collector, lastError: collector.lastError === undefined ? undefined : logs.redact(collector.lastError).slice(0, 512) },
            relay: { ...relayHealth, inFlight: otlpReading + otlpRelay.size, lastError: relayHealth.lastError === null ? null : logs.redact(relayHealth.lastError).slice(0, 512) } }),
        }
      }
      case 'collect-logs': {
        if (!options.controlUrl || !options.nodeCredential) throw new Error('Control connection is not configured for log collection')
        const logDir = paths.installRoot ? paths.logDir : join(dataDir ?? paths.dataDir, 'logs')
        return collectAndUploadClientLogs({
          logDir,
          serverUrl: options.controlUrl,
          nodeCredential: options.nodeCredential,
          operationId: operation.id,
          secrets: [options.credential, options.nodeCredential, headlessRemote?.connectionToken],
        })
      }
      case 'collect-remote-logs': throw new Error('collect-remote-logs requires the recovery service')
      case 'restart-core': throw new Error('restart-core requires the recovery service')
      case 'update-component': throw new Error('update-component requires a DesiredComponent release')
    }
  }
  const connectManagement = async () => {
    if (!headlessRemote && (options.nodeId || options.controlUrl)) {
      management = await createCoreManagementBridge({
        nodeId: options.nodeId ?? 'local',
        dataDir: dataDir ?? clientPaths().dataDir,
        onConnectionChanged: () => {
          for (const client of bundleEvents) writeEventStream(client, 'event: platform\ndata: {}\n\n')
        },
        observe: telemetry.observe,
        components: () => allComponents(),
        updateDaemonVersion: version => {
          daemonComponent = { id: 'client-daemon', type: 'platform', version, health: 'healthy' }
        },
        applyDesired: paths.installRoot ? async () => { throw new Error('installed programs require the independent Installer') } : applyDesired,
        cancelDesired,
        applyPluginRetirement: instruction => applyPluginRetirement(instruction, {
          components: allComponents, owns: () => false,
          disable: async id => {
            try { await extensions.disable(id) } catch (error) { throw new Error(logs.redact(error instanceof Error ? error.message : String(error))) }
            bundlesChanged()
          }, observe: context.observe,
        }),
        serviceInstallationsDigest: () => cachedServiceInstallationsDigest,
        updateServiceInstallations: installations => {
          const firstSnapshot = serviceInstallations === undefined
          serviceInstallations = structuredClone(installations)
          cachedServiceInstallationsDigest = serviceInstallationsDigest(serviceInstallations)
          if (firstSnapshot) for (const client of bundleEvents) writeEventStream(client, 'event: platform\ndata: {}\n\n')
        },
        applyComponentOperation: async ({ operation, release, queryOnly }, signal) => {
          if (!queryOnly && paths.installRoot && ['upgrade', 'rollback', 'restore'].includes(operation.action)) throw new Error('component changes require the independent Installer')
          if (queryOnly) {
            const record = bundles.operation(operation.id)
            if (!record) throw new Error('component operation receipt is unavailable; execution remains unknown')
            return record
          }
          if (isClientPlatformId(operation.componentId) || release && !['2', '3', '4', '5', '6'].includes(release.hostApi)) throw new Error('component installation operations require a Native plugin')
          const record = await bundles.executeOperation(operation, release, undefined, signal)
          if (record.status === 'completed') {
            desiredController.clear(operation.componentId)
            extensions.list()
            bundlesChanged()
          }
          return record
        },
        configReports: configController.reports,
        applyConfig: configController.applyConfig,
        executeOperation,
        refreshPluginUsage,
      })
      context.provide('node-management', { state: management.state })
    }
  }
  const contentRequests = new ContentRequests()
  const bundleUploadStagingDir = join(dataDir ?? paths.dataDir, 'bundle-uploads')
  try {
    const swept = await sweepBundleUploads(bundleUploadStagingDir)
    if (swept) telemetry.observe.event('core.bundle_upload.swept', { directory: bundleUploadStagingDir, removed: swept })
  } catch (error) {
    telemetry.observe.event('core.bundle_upload.sweep.failed', { directory: bundleUploadStagingDir }, error)
    context.logger('http').error('core.bundle_upload.sweep.failed', error)
  }
  const bundleUploadSweepTimer = setInterval(() => {
    void sweepBundleUploads(bundleUploadStagingDir).then(swept => {
      if (swept) telemetry.observe.event('core.bundle_upload.swept', { directory: bundleUploadStagingDir, removed: swept })
    }, error => telemetry.observe.event('core.bundle_upload.sweep.failed', { directory: bundleUploadStagingDir }, error))
  }, 10 * 60_000)
  bundleUploadSweepTimer.unref()
  const activeRequests = new Set<Promise<void>>()
  const businessRequests = new Set<Promise<void>>()
  let businessReady = false
  let shutdownRequested = false
  let stopping = false
  let closing: Promise<void> | undefined
  const otlpRelay = createOtlpRelay(options.controlUrl, options.nodeCredential, undefined, nodeBudget)
  let otlpReading = 0
  const relayHealth = otlpRelay.health
  const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } })
  const trustedOtlp = (body: Buffer, signal: 'traces' | 'logs', component: string | string[] | undefined, version: string | string[] | undefined) => {
    if (component === undefined && version === undefined) {
      const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload[signal === 'traces' ? 'resourceSpans' : 'resourceLogs']))
        throw new Error('invalid OTLP resource batch')
      return body
    }
    if ((component !== 'web-ui' && component !== 'ui-proxy') || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version))
      throw new Error('invalid trusted OTLP component identity')
    const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>
    const resources = payload[signal === 'traces' ? 'resourceSpans' : 'resourceLogs']
    if (!Array.isArray(resources)) throw new Error('invalid OTLP resource batch')
    const replace = (raw: unknown, fields: Record<string, string>) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid OTLP attributes')
      const target = raw as { attributes?: unknown }
      if (!Array.isArray(target.attributes)) throw new Error('invalid OTLP attributes')
      target.attributes = [...target.attributes.filter((entry: unknown) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid OTLP attribute')
        return !Object.hasOwn(fields, String((entry as { key?: unknown }).key))
      }), ...Object.entries(fields).map(([key, value]) => attribute(key, value))]
    }
    const sanitizeValue = (raw: unknown, depth = 0): void => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth > 16) return
      const entry = raw as { key?: unknown; value?: unknown; kvlistValue?: { values?: unknown } }
      const overrides: Record<string, string> = { componentId: component, version, 'icode.component.id': component,
        'icode.component.version': version, 'service.name': component, 'service.version': version }
      if (typeof entry.key === 'string' && Object.hasOwn(overrides, entry.key)) entry.value = { stringValue: overrides[entry.key] }
      if (entry.kvlistValue?.values && Array.isArray(entry.kvlistValue.values)) for (const value of entry.kvlistValue.values) sanitizeValue(value, depth + 1)
      if (entry.value) sanitizeValue(entry.value, depth + 1)
    }
    for (const raw of resources) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid OTLP resource')
      const resource = raw as Record<string, unknown>
      replace(resource.resource, { 'service.name': component, 'service.version': version, 'icode.component.id': component, 'icode.component.version': version })
      const scopes = resource[signal === 'traces' ? 'scopeSpans' : 'scopeLogs']
      if (!Array.isArray(scopes)) throw new Error('invalid OTLP scopes')
      for (const scope of scopes) {
        if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw new Error('invalid OTLP scope')
        const items = (scope as Record<string, unknown>)[signal === 'traces' ? 'spans' : 'logRecords']
        if (!Array.isArray(items)) throw new Error('invalid OTLP records')
        for (const item of items) {
          replace(item, { componentId: component, version, 'icode.component.id': component, 'icode.component.version': version })
          if (signal === 'logs' && item && typeof item === 'object' && !Array.isArray(item)) {
            sanitizeValue((item as { body?: unknown }).body)
          }
        }
      }
    }
    const normalized = Buffer.from(JSON.stringify(payload))
    if (normalized.length > 1_048_576) throw new Error('OTLP payload exceeds 1 MiB')
    return normalized
  }
  const receiveOtlp = async (request: IncomingMessage, path: '/v1/traces' | '/v1/logs') => {
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 1_048_576) throw new Error('OTLP payload exceeds 1 MiB')
        chunks.push(Buffer.from(chunk))
      }
      const decoded = decodeOtlpBodyBuffer(Buffer.concat(chunks, size), request.headers['content-encoding'], 1_048_576)
      const body = trustedOtlp(decoded, path === '/v1/traces' ? 'traces' : 'logs',
        request.headers['x-icode-telemetry-component'], request.headers['x-icode-telemetry-version'])
      otlpRelay.enqueue(body, path === '/v1/traces' ? 'traces' : 'logs')
    } finally { otlpReading-- }
  }

  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    let finished!: () => void
    const done = new Promise<void>(resolve => { finished = resolve })
    activeRequests.add(done)
    const delivered = new Promise<void>(resolve => {
      response.once('finish', resolve)
      response.once('close', resolve)
    })
    try {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (stopping) {
        if (request.method === 'GET' && url.pathname === '/api/bundles/events'
          && isAuthorized(request.headers.authorization)) {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform', connection: 'close' })
          return response.end('event: unavailable\ndata: {"reason":"Core is closing"}\n\n')
        }
        return json(response, 503, { error: 'Core is closing' })
      }
      if (request.method === 'GET' && request.url === '/health') {
        if (headlessRemote) {
          const integrity = await checkRemoteRuntimeIntegrity({
            dataDir: dataDir ?? paths.dataDir,
            socketPath: headlessRemote.socketPath,
            socketBound: unixSocketBound,
            ...(headlessRemote.componentsDir ? { componentsDir: headlessRemote.componentsDir } : {}),
          })
          if (!integrity.ok) {
            return json(response, 503, {
              status: 'unhealthy',
              reason: 'remote-runtime-missing',
              missing: integrity.missing,
              pid: process.pid,
              businessReady,
              eventLoopLagMs: eventLoopLag.read(),
              runtimeMode: 'remote-headless' as const,
              endpointId: headlessRemote.endpointId,
              remoteInstanceId,
              ...(process.env.ICODE_REMOTE_PRODUCT_VERSION ? { productVersion: process.env.ICODE_REMOTE_PRODUCT_VERSION } : {}),
            })
          }
        }
        return json(response, 200, {
          status: 'healthy',
          pid: process.pid,
          businessReady,
          eventLoopLagMs: eventLoopLag.read(),
          ...(headlessRemote ? {
            runtimeMode: 'remote-headless' as const,
            endpointId: headlessRemote.endpointId,
            remoteInstanceId,
            ...(process.env.ICODE_REMOTE_PRODUCT_VERSION ? { productVersion: process.env.ICODE_REMOTE_PRODUCT_VERSION } : {}),
          } : {}),
        })
      }
      if (request.method === 'POST' && url.pathname === hookDeliveryPath) {
        if (await installTransactionActive(paths.installRoot) || await installationOwner(paths.installRoot)) return json(response, 409, { error: 'installation has not committed' })
        return observeHttp(telemetry.observe, { name: 'core.hook_delivery', method: 'POST', path: url.pathname,
          parent: incomingContext(request.headers), response, errorStatus: () => 400 }, async () => {
          let delivery: HookDeliveryRequest
          try { delivery = checkedHookDeliveryRequest(await jsonBody(request)) }
          catch (error) { return json(response, 400, { error: error instanceof Error ? error.message : String(error) }) }
          try {
            const result = checkedHookDeliveryResult(await bundles.call('hook-management', { action: 'hooks.deliver',
              registrationId: delivery.registrationId, event: delivery.event, ...(delivery.payload === undefined ? {} : { payload: delivery.payload }),
              ...(delivery.auth === undefined ? {} : { auth: delivery.auth }), ...(delivery.context === undefined ? {} : { context: delivery.context }), ...(delivery.deadlineMs===undefined?{}:{deadlineMs:delivery.deadlineMs}) }, undefined, {timeoutMs:(delivery.deadlineMs??600000)+5000}))
            const mapped = hookDeliveryHttp(result)
            return json(response, mapped.status, mapped.body)
          } catch (error) {
            return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
        })
      }
      if (!isAuthorized(request.headers.authorization)) {
        return observeHttp(telemetry.observe, { name: 'core.local_api', method: request.method ?? 'GET', path: url.pathname,
          parent: incomingContext(request.headers), response, errorStatus: () => 401 }, async () => json(response, 401, { error: 'unauthorized' }))
      }
      if (request.method === 'GET' && url.pathname === '/api/fs/list') {
        return observeHttp(telemetry.observe, { name: 'core.local_fs.list', method: 'GET', path: url.pathname,
          parent: incomingContext(request.headers), response, errorStatus: () => 400 }, async () => {
          try {
            const rawMode = url.searchParams.get('mode')
            if (rawMode !== null && rawMode !== '' && rawMode !== 'directory' && rawMode !== 'file') {
              return json(response, 400, { error: 'mode must be directory or file', code: 'invalid-mode' })
            }
            const rawHidden = url.searchParams.get('includeHidden')
            const includeHidden = rawHidden === '0' || rawHidden === 'false' ? false : true
            const query = url.searchParams.get('query') ?? undefined
            const listing = await listLocalDirectory(url.searchParams.get('path'), {
              ...(rawMode === 'directory' || rawMode === 'file' ? { mode: rawMode } : {}),
              includeHidden,
              ...(query ? { query } : {}),
            })
            return json(response, 200, listing)
          } catch (error) {
            if (error instanceof RemoteFsError) return json(response, error.status, { error: error.message, code: error.code })
            return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
        })
      }
      if (request.method === 'GET' && url.pathname === '/api/remote/fs/list') {
        return observeHttp(telemetry.observe, { name: 'core.remote_fs.list', method: 'GET', path: url.pathname,
          parent: incomingContext(request.headers), response, errorStatus: () => 400 }, async () => {
          if (!headlessRemote) return json(response, 404, { error: 'remote filesystem listing is not enabled' })
          try {
            const rawMode = url.searchParams.get('mode')
            if (rawMode !== null && rawMode !== '' && rawMode !== 'directory' && rawMode !== 'file') {
              return json(response, 400, { error: 'mode must be directory or file', code: 'invalid-mode' })
            }
            const rawHidden = url.searchParams.get('includeHidden')
            const includeHidden = rawHidden === '0' || rawHidden === 'false' ? false : true
            const query = url.searchParams.get('query') ?? undefined
            const listing = await listRemoteDirectory(url.searchParams.get('path'), headlessRemote.remoteDirectoryRoot, {
              ...(rawMode === 'directory' || rawMode === 'file' ? { mode: rawMode } : {}),
              includeHidden,
              ...(query ? { query } : {}),
            })
            return json(response, 200, listing)
          } catch (error) {
            if (error instanceof RemoteFsError) return json(response, error.status, { error: error.message, code: error.code })
            return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
          }
        })
      }
      if (request.method === 'POST' && url.pathname === '/api/remote/internal/identity-changed') {
        return observeHttp(telemetry.observe, { name: 'core.remote_identity.push', method: 'POST', path: url.pathname,
          parent: incomingContext(request.headers), response, errorStatus: () => 400 }, async () => {
          if (!headlessRemote) return json(response, 404, { error: 'remote headless identity push is not enabled' })
          const payload = await jsonBody<{ reason?: unknown; userId?: unknown; username?: unknown }>(request, 4_096)
          if (typeof payload.reason !== 'string' || !['login', 'logout', 'switch', 'disconnected', 'reconnected'].includes(payload.reason)) {
            return json(response, 400, { error: 'invalid remote identity change reason' })
          }
          if (payload.userId !== undefined && typeof payload.userId !== 'string') {
            return json(response, 400, { error: 'invalid remote identity userId' })
          }
          if (payload.username !== undefined && typeof payload.username !== 'string') {
            return json(response, 400, { error: 'invalid remote identity username' })
          }
          headlessRemote.onRemoteIdentityPush?.({
            reason: payload.reason as 'login' | 'logout' | 'switch' | 'disconnected' | 'reconnected',
            ...(payload.userId ? { userId: payload.userId } : {}),
            ...(payload.username ? { username: payload.username } : {}),
          })
          return json(response, 200, { ok: true })
        })
      }
      if (request.method === 'POST' && url.pathname === '/api/remote/internal/collect-logs') {
        return observeHttp(telemetry.observe, { name: 'core.remote_logs.collect', method: 'POST', path: url.pathname,
          parent: incomingContext(request.headers), response, errorStatus: () => 500 }, async () => {
          if (!headlessRemote) return json(response, 404, { error: 'remote headless log collection is not enabled' })
          const controller = new AbortController()
          const onClose = () => controller.abort(new Error('remote log collection client disconnected'))
          request.once('aborted', onClose)
          response.once('close', () => { if (!response.writableEnded) onClose() })
          try {
            const logDir = paths.installRoot ? paths.logDir : join(dataDir ?? paths.dataDir, 'logs')
            const archive = await collectLocalLogs({
              logDir,
              secrets: [options.credential, options.nodeCredential, headlessRemote.connectionToken],
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]),
            })
            response.writeHead(200, {
              'content-type': 'application/gzip',
              'content-length': String(archive.sizeBytes),
              'cache-control': 'no-store',
              'x-icode-log-uncompressed-bytes': String(archive.uncompressedBytes),
              'x-icode-log-truncated': archive.truncated ? '1' : '0',
              'x-icode-log-sources': archive.sources.join(','),
              'x-icode-log-sha256': archive.sha256,
            })
            response.end(archive.gzipped)
          } catch (error) {
            if (response.headersSent) { response.destroy(); return }
            return json(response, 500, { error: logs.redact(error instanceof Error ? error.message : String(error)) })
          } finally {
            request.off('aborted', onClose)
          }
        })
      }
      const upload = request.method === 'POST' && url.pathname.match(/^\/api\/business\/([a-z0-9][a-z0-9-]{0,127})\/content-upload$/)
      if (upload) return observeHttp(telemetry.observe, { name: 'core.content.upload', method: 'POST', path: url.pathname, parent: incomingContext(request.headers), response, errorStatus: () => 503 }, () =>
        contentRequests.run(request, response, async (_reference, signal) => {
          let expectedIdentity
          try { expectedIdentity = accountAccess.requestContext(request.headers[clientRequestIdentityHeader])?.expectedIdentity } catch { throw new ContentStreamError('invalid-reference', 400) }
          if (!expectedIdentity) throw new ContentStreamError('permission-denied', 403)
          const credential = await accountAccess.contentCredential(expectedIdentity, signal)
          await forwardContentUpload(request, response, new URL(`/business/${upload[1]}/content-upload`, credential.businessUrl), { ...telemetry.observe.headers(), authorization: `Bearer ${credential.accessToken}` }, signal)
        }, true))
      const content = request.method === 'POST' && url.pathname.match(/^\/api\/business\/([a-z0-9][a-z0-9-]{0,127})\/content$/)
      if (content) return observeHttp(telemetry.observe, { name: 'core.content.request', method: 'POST', path: url.pathname, parent: incomingContext(request.headers), response, errorStatus: () => 503 }, () =>
        contentRequests.run(request, response, async (reference, signal) => {
          let expectedIdentity
          try { expectedIdentity = accountAccess.requestContext(request.headers[clientRequestIdentityHeader])?.expectedIdentity }
          catch { throw new ContentStreamError('invalid-reference', 400) }
          if (!expectedIdentity) throw new ContentStreamError('permission-denied', 403)
          const credential = await accountAccess.contentCredential(expectedIdentity, signal)
          const upstream = await fetch(new URL(`/business/${content[1]}/content`, credential.businessUrl), { method: 'POST', headers: {
            ...telemetry.observe.headers(), authorization: `Bearer ${credential.accessToken}`, 'content-type': 'application/json', 'accept-encoding': 'identity',
          }, body: JSON.stringify({ reference }), signal, redirect: 'error' })
          await forwardContentResponse(upstream, response, signal)
        }))
      if (request.method === 'POST' && url.pathname === '/api/observability/entry-facts') {
        if (!browserContext(request.headers)) return json(response, 403, { error: 'browser context required' })
        if (!otlp || !options.controlUrl || !options.nodeCredential) return json(response, 503, { error: 'Control is unavailable' })
        let fact: unknown
        try { fact = await jsonBody(request, 512) }
        catch { return json(response, 400, { error: 'invalid entry fact' }) }
        const upstream = await fetch(`${options.controlUrl.replace(/\/$/, '')}/api/node/entry-facts`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
          headers: { authorization: `Bearer ${options.nodeCredential}`, 'content-type': 'application/json' },
          body: JSON.stringify(fact),
        })
        if (upstream.status !== 200 || !/^application\/json(?:;|$)/i.test(upstream.headers.get('content-type') ?? '')) {
          await upstream.body?.cancel()
          return json(response, upstream.ok ? 502 : upstream.status, { accepted: false })
        }
        const ack = await upstream.json() as { accepted?: boolean } | null
        return ack?.accepted === true ? json(response, 200, { accepted: true }) : json(response, 502, { accepted: false })
      }
      const otlpPath = request.method === 'POST' && (url.pathname === '/api/otlp/v1/traces' || url.pathname === '/api/otlp/v1/logs')
        ? url.pathname.slice('/api/otlp'.length) as '/v1/traces' | '/v1/logs' : undefined
      if (otlpPath) {
        if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return json(response, 415, { error: 'OTLP HTTP/JSON requires application/json' })
        const declared = Number(request.headers['content-length'])
        if (Number.isFinite(declared) && declared > 1_048_576) return json(response, 413, { error: 'OTLP payload exceeds 1 MiB' })
        if (otlpReading + otlpRelay.size >= 16) return json(response, 503, { error: 'OTLP relay capacity is full' })
        otlpReading++
        try { await receiveOtlp(request, otlpPath) } catch (error) {
          if (request.aborted || response.destroyed) return
          const status = error instanceof OtlpBodyError ? error.status
            : error instanceof Error && error.message === 'OTLP payload exceeds 1 MiB' ? 413 : 400
          return json(response, status,
            { error: error instanceof Error ? error.message : String(error) })
        }
        return json(response, 200, { partialSuccess: {} })
      }
      if (request.method === 'GET' && url.pathname === '/api/supervision') {
        if (!instance) return json(response, 409, { error: 'Core is not registered for supervision' })
        return json(response, 200, instance.identity)
      }
      if (request.method === 'POST' && url.pathname === '/api/supervision/stop') {
        let input: { instanceId?: string } | null
        try { input = await jsonBody(request, 1024) } catch (error) {
          return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        if (!instance || input?.instanceId !== instance.identity.instanceId || !options.onShutdownRequested) {
          return json(response, 409, { error: 'Core supervision identity does not match' })
        }
        json(response, 202, { instanceId: instance.identity.instanceId, accepted: true })
        if (!shutdownRequested) {
          shutdownRequested = true
          setImmediate(options.onShutdownRequested)
        }
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/management/heartbeat-snapshot') {
        const bridge = management
        if (!bridge) return json(response, 404, { error: 'management bridge is not enabled' })
        try {
          const snapshot = await otelContext.with(incomingContext(request.headers), () => bridge.snapshot(businessReady))
          return json(response, 200, snapshot)
        } catch (error) {
          return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      }
      if (request.method === 'POST' && url.pathname === '/api/management/heartbeat-apply') {
        const bridge = management
        if (!bridge) return json(response, 404, { error: 'management bridge is not enabled' })
        try {
          const payload = await jsonBody<CoreHeartbeatApplyRequest>(request, 1_048_576)
          const applied = await otelContext.with(incomingContext(request.headers), () => bridge.apply(payload))
          return json(response, 200, applied)
        } catch (error) {
          return json(response, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      }
      if (request.method === 'GET' && url.pathname === '/api/bundles/events') {
        return observeHttp(telemetry.observe, { name: 'core.bundles.subscribe', method: 'GET', path: url.pathname, parent: incomingContext(request.headers), response, errorStatus: () => 400 }, async () => {
          response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          })
          if (businessReady) response.write(`event: ready\ndata: ${JSON.stringify({ revision: bundleRevision })}\n\n`)
          else response.write(`event: unavailable\ndata: ${JSON.stringify({ reason: 'Core is starting' })}\n\n`)
          bundleEvents.add(response)
          keepEventStreamAlive(response, eventHeartbeatMs)
          response.once('close', () => bundleEvents.delete(response))
          telemetry.observe.event('core.bundles.subscribed', { componentId: 'client-core', revision: bundleRevision })
        })
      }
      try {
        const callMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/(call|call-bound)$/)
        const bundleUploadMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/upload$/)
        const bundleUploadChunkMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/upload-chunk$/)
        return await observeHttp(telemetry.observe, {
          name: callMatch || bundleUploadMatch || bundleUploadChunkMatch ? 'core.bundle_call' : url.pathname.startsWith('/api/extensions') ? 'core.extension' : 'core.local_api',
          method: request.method ?? 'GET', path: url.pathname, parent: incomingContext(request.headers), response,
          operationId: typeof request.headers['x-icode-operation-id'] === 'string' && /^[A-Za-z0-9:._-]{1,128}$/.test(request.headers['x-icode-operation-id']) ? request.headers['x-icode-operation-id'] : undefined,
          errorStatus: error => error instanceof PluginCompatibilityError ? 503 : 400,
          quietWhenUntracedOk: (request.method ?? 'GET') === 'GET' && (url.pathname === '/api/components' || url.pathname === '/api/local-state'),
        }, async () => {
          if (request.method === 'POST' && (await installTransactionActive(paths.installRoot) || await installationOwner(paths.installRoot))) {
            return json(response, 503, { code: 'core-starting', error: 'Client installation has not committed' })
          }
          const updateState = async () => {
            if (paths.installRoot && options.daemonUrl && options.nodeId) {
              const reply = await daemonRequest('/api/recovery/client-update/status', {})
              const state = await reply.json() as { updates?: PlatformUpdateState }
              if (state.updates) return state.updates
            }
            return paths.installRoot && options.nodeId ? (await readLegacyClientUpdate(dataDir ?? paths.dataDir, options.nodeId))?.state : undefined
          }
          if (request.method === 'GET' && url.pathname === '/api/local-state') {
            const updates = await updateState()
            const components = allComponents()
            const productVersion = await readClientProductVersion(dataDir ?? paths.dataDir, components)
            return json(response, 200, { connected: management?.state().connected ?? true, businessReady, components, productVersion, ...(updates ? { updates } : {}) })
          }
          if (request.method === 'GET' && url.pathname === '/api/updates') return json(response, 200, await updateState() ?? { items: [], requiresConfirmation: false })
          if (request.method === 'POST' && url.pathname === '/api/updates/restart') {
            if (!paths.installRoot || !options.nodeId) return json(response, 409, { error: 'client updates require an installed enrolled client' })
            const input = await jsonBody<{ targetId?: string }>(request, 1024)
            if (!input || Object.keys(input).join() !== 'targetId' || !/^[a-f0-9]{64}$/.test(input.targetId ?? '')) return json(response, 400, { error: 'an exact prepared targetId is required' })
            try {
              const reply = await daemonRequest('/api/recovery/client-update/restart', input, 35_000)
              return json(response, reply.status, await reply.json())
            } catch (error) {
              const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
              const status = timedOut ? 504 : error instanceof TypeError ? 503 : 409
              return json(response, status, { error: timedOut ? '升级授权请求超时，请稍后重试。' : error instanceof Error ? error.message : String(error) })
            }
          }
          if (request.method === 'POST' && url.pathname === '/api/updates/retry') {
            if (!paths.installRoot || !options.nodeId) return json(response, 409, { error: 'client updates require an installed enrolled client' })
            if (!options.daemonUrl) return json(response, 503, { error: 'Daemon recovery service is unavailable' })
            const input = await jsonBody<Record<string, unknown>>(request, 1024)
            if (!input || typeof input !== 'object' || Array.isArray(input)
              || Object.keys(input).some(key => key !== 'targetId')
              || input.targetId !== undefined && (typeof input.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(input.targetId))) {
              return json(response, 400, { error: 'invalid client update retry request' })
            }
            try {
              const headers = telemetry.observe.headers()
              const active = trace.getActiveSpan()?.spanContext()
              if (active) headers.traceparent = `00-${active.traceId}-${active.spanId}-${active.traceFlags.toString(16).padStart(2, '0')}`
              const reply = await fetch(new URL('/api/recovery/client-update/retry', options.daemonUrl), {
                method: 'POST',
                headers: { ...headers, authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' },
                body: JSON.stringify(input),
                signal: AbortSignal.timeout(35_000),
              })
              const text = await reply.text()
              const contentType = reply.headers.get('content-type') ?? ''
              const body = contentType.includes('application/json') && text
                ? JSON.parse(text) as unknown
                : { error: text || `Daemon update retry failed (${reply.status})` }
              return json(response, reply.status, body)
            } catch (error) {
              return json(response, 503, { error: error instanceof Error ? error.message : String(error) })
            }
          }
          if (request.method === 'GET' && url.pathname === '/api/diagnostics/snapshot') return json(response, 200, {
            pid: process.pid, version: componentVersion, eventLoopLagMs: eventLoopLag.read(), activeWorkers: bundles.activeWorkerIds(), components: allComponents().map(diagnosticComponent), desired: [...desiredComponents.values()].map(diagnosticComponent), telemetry: { childSampling: childSampling.snapshot(), collector: telemetry.state(), relay: { ...relayHealth, inFlight: otlpReading + otlpRelay.size } }, management: management?.state(), breadcrumbs: logs.recent(), logging: logs.state(),
          })
          if (request.method === 'GET' && url.pathname === '/api/components') return json(response, 200, { components: allComponents() })
          if (request.method === 'GET' && url.pathname === '/api/install/readiness') return json(response, 200, { components: allComponents(), businessReady })
          if (!businessReady) {
            return json(response, 503, { code: 'core-starting', error: 'Core is starting and initializing plugins' })
          }
          const businessDone = Promise.all([done, delivered]).then(() => {})
          businessRequests.add(businessDone)
          void businessDone.then(() => businessRequests.delete(businessDone))
          if (request.method === 'GET' && url.pathname === '/api/extensions') return json(response, 200, { extensions: extensions.list() })
          if (request.method === 'GET' && url.pathname === '/api/bundles/contributions') return json(response, 200, { bundles: bundles.contributions() })
          if (url.pathname.startsWith('/api/plugin-market') && await handlePluginMarketRoute(request, response, url, { device, account: accountAccess, bundles, nodeId: options.nodeId, dataDir,
            pnpm: process.env.ICODE_PNPM_EXECUTABLE ?? resolve(import.meta.dirname, import.meta.filename.endsWith('.ts') ? '../../../../node_modules/pnpm/dist/pnpm.mjs' : 'pnpm.mjs'),
            onChanged: bundlesChanged, allComponents })) return
          if (url.pathname.startsWith('/api/local-plugins') && await handleLocalPluginRoute(request, response, url, {
            bundles, dataDir, onChanged: bundlesChanged, allComponents,
          })) return
          if (request.method === 'POST' && url.pathname === '/api/bundles/release') {
            if (paths.installRoot) return json(response, 409, { error: 'component upgrades require the independent Installer' })
            const release = await jsonBody<ReleaseManifest>(request)
            const transactionId = request.headers['x-icode-update-transaction-id']
            if (transactionId !== undefined && (typeof transactionId !== 'string' || !transactionId || transactionId.length > 128)) return json(response, 400, { error: 'invalid update transaction id' })
            const abort = new AbortController()
            const disconnected = () => abort.abort()
            response.once('close', disconnected)
            try {
              const component = await bundles.applyRelease(release, '', abort.signal, transactionId)
              bundlesChanged()
              return json(response, 200, { component, components: allComponents() })
            } catch (error) {
              return json(response, error instanceof RejectedBundleRelease ? 400 : 503, { error: error instanceof Error ? error.message : String(error) })
            } finally { response.off('close', disconnected) }
          }
          const uiMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/ui\.js$/)
          if (request.method === 'GET' && uiMatch) {
            const file = bundles.uiFile(uiMatch[1])
            if (!file) return json(response, 404, { error: 'bundle is not loaded' })
            const immutable = url.searchParams.get('d') === basename(dirname(file))
            response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-store' })
            return response.end(await readFile(file))
          }
          if (request.method === 'POST' && url.pathname === '/api/bundles/apply') {
            const policyError = paths.installRoot ? 'installed program changes require the independent Installer' : undefined
            if (policyError) return json(response, 409, { error: policyError })
            const body = await jsonBody<{ manifest: FeatureBundleManifest, artifactPath: string }>(request)
            if (!body.manifest || typeof body.artifactPath !== 'string') throw new Error('manifest and artifactPath are required')
            const component = await bundles.apply(body.manifest, body.artifactPath)
            const loaded = bundles.loaded.get(component.id)!
            extensions.nativeApplied(loaded.manifest, loaded.directory)
            trace.getActiveSpan()?.setAttributes({ 'target.componentId': component.id, 'target.version': component.version, 'extensionType': 'native', 'action': 'install' })
            bundlesChanged()
            return json(response, 200, { component, components: allComponents() })
          }
          if (request.method === 'POST' && url.pathname === '/api/extensions/install') {
            const extension = await extensions.install(await jsonBody(request))
            trace.getActiveSpan()?.setAttributes({ 'target.componentId': extension.id, 'target.version': extension.version, 'extensionType': extension.extensionType, 'action': 'install' })
            bundlesChanged()
            return json(response, 200, { extension, extensions: extensions.list() })
          }
          const extensionAction = url.pathname.match(/^\/api\/extensions\/([a-z0-9-]+)\/(enable|disable|check-update|update|show|hide|bridge)$/)
          if (request.method === 'POST' && extensionAction) {
            const [, id, action] = extensionAction
            if (action === 'bridge') {
              const body = await jsonBody<{ origin?: unknown, message?: unknown }>(request)
              const extension = extensions.get(id)
              const method = body.message && typeof body.message === 'object' && !Array.isArray(body.message) && typeof (body.message as { method?: unknown }).method === 'string' ? (body.message as { method: string }).method : 'invalid'
              trace.getActiveSpan()?.setAttributes({ 'target.componentId': id, 'target.version': extension.version, 'extensionType': extension.extensionType, 'action': `bridge:${method}` })
              const bridged = telemetry.observe.runSync('core.extension.bridge', {
                componentId: id, version: extension.version, extensionType: extension.extensionType, action: `bridge:${method}`,
              }, operation => {
                const result = extensions.bridge(id, body.origin, body.message)
                operation.result({ action: method })
                return result
              })
              return json(response, 200, { response: bridged })
            }
            const current = extensions.get(id)
            trace.getActiveSpan()?.setAttributes({ 'target.componentId': id, 'target.version': current.version, 'extensionType': current.extensionType, 'action': action })
            if (action === 'check-update') return json(response, 200, { ...(await extensions.checkUpdate(id)), extensions: extensions.list() })
            const extension = action === 'enable' ? await extensions.enable(id) : action === 'disable' ? await extensions.disable(id) : action === 'update' ? await extensions.update(id) : await extensions.show(id, action === 'show')
            bundlesChanged()
            return json(response, 200, { extension, extensions: extensions.list() })
          }
          const extensionResource = url.pathname.match(/^\/api\/extensions\/([a-z0-9-]+)\/content\/(.+)$/)
          if (request.method === 'GET' && extensionResource) {
            const extension = extensions.get(extensionResource[1])
            trace.getActiveSpan()?.setAttributes({ 'target.componentId': extension.id, 'target.version': extension.version, 'extensionType': extension.extensionType, 'action': 'resource' })
            const resource = extensions.resource(extensionResource[1], decodeURIComponent(extensionResource[2]))
            if (!resource) return json(response, 404, { error: 'extension resource not found' })
            response.writeHead(200, {
              'content-type': resource.contentType, 'cache-control': 'no-store',
              'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
            })
            return response.end(resource.body)
          }
          const disableMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/disable$/)
          const rollbackMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/rollback$/)
          if (request.method === 'POST' && rollbackMatch) {
            if (paths.installRoot) return json(response, 409, { error: 'component rollback requires the independent Installer' })
            const component = await bundles.rollback(rollbackMatch[1])
            bundlesChanged()
            return json(response, 200, { component, components: allComponents() })
          }
          if (request.method === 'POST' && disableMatch) {
            const existed = bundles.isEnabled(disableMatch[1])
            if (existed) await extensions.disable(disableMatch[1])
            if (existed) bundlesChanged()
            return json(response, 200, { components: allComponents() })
          }
          const ticketMatch = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/terminals\/([A-Za-z0-9_-]{1,128})\/ticket$/)
          if (request.method === 'POST' && ticketMatch) {
            const browser = browserContext(request.headers)
            if (!browser) return json(response, 403, { error: 'browser context required' })
            return json(response, 200, { result: await bundles.issueTerminal(ticketMatch[1], ticketMatch[2], await jsonBody(request, 4_096), browser) })
          }
          if (request.method === 'GET' && url.pathname === '/api/cli/commands') {
            const manifests = bundles.catalogManifests()
            const cached = cachedCliInventory(manifests)
            const browser = browserContext(request.headers)
            const callerEnvKeys = await resolveCliCallerEnvKeys(manifests, cached, browser)
            const scope = await resolvePluginCliScope(manifests, request.headers[pluginCliBindingHeader], (id, input) => bundles.call(id, input, browser), cached.inventory)
            if (!scope) {
              response.writeHead(200, { 'content-type': 'application/json', 'content-length': cached.unscopedJson.length })
              response.end(cached.unscopedJson)
              return
            }
            return json(response, 200, { commands: scopedPluginCliInventory(cached.inventory, scope), ...(callerEnvKeys.length > 0 ? { callerEnvKeys } : {}) })
          }
          if (request.method === 'POST' && url.pathname === '/api/cli/execute') {
            const manifests = bundles.catalogManifests()
            const cached = cachedCliInventory(manifests)
            const browser = browserContext(request.headers)
            const scope = await resolvePluginCliScope(manifests, request.headers[pluginCliBindingHeader], (id, input) => bundles.call(id, input, browser), cached.inventory)
            const rawBody = await jsonBody(request, businessCallLimit)
            let cliSessionContext: ClientPluginRequestContext['cliSessionContext']
            let commandPayload: unknown = rawBody
            if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && Object.hasOwn(rawBody, 'callerSessionContext')) {
              const copy = { ...(rawBody as Record<string, unknown>) }
              const rawContext = copy.callerSessionContext
              delete copy.callerSessionContext
              if (rawContext !== undefined) cliSessionContext = checkedCliSessionContext(rawContext)
              commandPayload = copy
            }
            const command = resolvePluginCliCommand(manifests, commandPayload, scope, cached.inventory)
            const targetManifest = manifests.find(item => item.id === command.componentId)
            let filteredSessionContext: ClientPluginRequestContext['cliSessionContext']
            if (cliSessionContext && targetManifest && targetManifest.sourceKind !== 'third-party') {
              const allowedKeys = new Set(await resolveCliCallerEnvKeys(manifests, cached, browser))
              const filteredEnv: Record<string, string> = {}
              for (const [key, value] of Object.entries(cliSessionContext.env ?? {})) {
                if (allowedKeys.has(key)) filteredEnv[key] = value
              }
              if (Object.keys(filteredEnv).length > 0 || cliSessionContext.cwd) {
                filteredSessionContext = {
                  ...(Object.keys(filteredEnv).length > 0 ? { env: filteredEnv } : {}),
                  ...(cliSessionContext.cwd ? { cwd: cliSessionContext.cwd } : {}),
                }
              }
            }
            const callError = accountAccess.browserCallError(command.componentId, command.input)
            if (callError) return json(response, 200, { result: { status: 'rejected', error: { code: 'permission-denied', message: callError } } })
            const result = checkedPluginCliResult(await bundles.call(
              command.componentId,
              command.input,
              browser,
              filteredSessionContext ? { requestContext: { cliSessionContext: filteredSessionContext } } : undefined,
            ))
            if (result.status === 'ok') {
              const identityBroadcast = accountAccess.didCall(command.componentId, command.input)
              if (identityBroadcast) response.setHeader('x-icode-identity-changed', identityBroadcast)
            }
            return json(response, 200, { result })
          }
          const rejectBundleUpload = (status: number, error: string, extra?: { received: number }) => {
            response.setHeader('connection', 'close')
            request.resume()
            return json(response, status, { error, ...extra })
          }
          const rejectBundleUploadChunk = (status: number, error: string, extra?: { received: number }) => {
            request.resume()
            return json(response, status, { error, ...extra })
          }
          if (bundleUploadChunkMatch && (request.method === 'POST' || request.method === 'DELETE')) {
            const bundleId = bundleUploadChunkMatch[1]
            let key: string
            try {
              key = checkedBundleUploadKey(request.headers[bundleUploadKeyHeader])
              const identity = accountAccess.requestContext(request.headers[clientRequestIdentityHeader])?.expectedIdentity
              if (identity) key = createHash('sha256').update(`${identity.serviceBindingId}\0${identity.subject}\0${key}`).digest('hex')
            } catch (error) { return rejectBundleUploadChunk(400, error instanceof Error ? error.message : String(error)) }
            if (request.method === 'DELETE') {
              const callError = accountAccess.browserCallError(bundleId, {})
              if (callError) return rejectBundleUploadChunk(403, callError)
              return json(response, 200, { deleted: await discardBundleUploadChunk(bundleUploadStagingDir, key) })
            }
            if (request.headers['content-type'] !== 'application/octet-stream') return rejectBundleUploadChunk(415, 'bundle upload chunk requires application/octet-stream')
            let command: Record<string, unknown>
            try { command = checkedBundleUploadCommand(request.headers[bundleUploadCommandHeader]) }
            catch (error) { return rejectBundleUploadChunk(400, error instanceof Error ? error.message : String(error)) }
            let offset: number
            try { offset = checkedBundleUploadOffset(request.headers[bundleUploadOffsetHeader]) }
            catch (error) { return rejectBundleUploadChunk(400, error instanceof Error ? error.message : String(error)) }
            const callError = accountAccess.browserCallError(bundleId, command)
            if (callError) return rejectBundleUploadChunk(403, callError)
            try { return json(response, 200, { received: (await stageBundleUploadChunk(request, bundleUploadStagingDir, key, offset)).received }) }
            catch (error) {
              if (error instanceof BundleUploadError) {
                return rejectBundleUploadChunk(error.status, error.message, error.received !== undefined ? { received: error.received } : undefined)
              }
              throw error
            }
          }
          if (request.method === 'POST' && bundleUploadMatch) {
            const bundleId = bundleUploadMatch[1]
            let uploadKey: string | undefined
            if (request.headers[bundleUploadKeyHeader] !== undefined) {
              try {
                uploadKey = checkedBundleUploadKey(request.headers[bundleUploadKeyHeader])
                const identity = accountAccess.requestContext(request.headers[clientRequestIdentityHeader])?.expectedIdentity
                if (identity) uploadKey = createHash('sha256').update(`${identity.serviceBindingId}\0${identity.subject}\0${uploadKey}`).digest('hex')
              } catch (error) { return rejectBundleUpload(400, error instanceof Error ? error.message : String(error)) }
              if (request.headers['content-length'] !== '0') return rejectBundleUpload(400, 'bundle upload with an upload key requires content-length 0')
            }
            if (uploadKey === undefined && request.headers['content-type'] !== 'application/octet-stream') return rejectBundleUpload(415, 'bundle upload requires application/octet-stream')
            let command: Record<string, unknown>
            try { command = checkedBundleUploadCommand(request.headers[bundleUploadCommandHeader]) }
            catch (error) { return rejectBundleUpload(400, error instanceof Error ? error.message : String(error)) }
            const requestedUploadTimeout = request.headers['x-icode-business-call-timeout-ms']
            let uploadTimeoutMs: number | undefined
            if (requestedUploadTimeout !== undefined) {
              if (typeof requestedUploadTimeout !== 'string') return rejectBundleUpload(400, 'invalid business call timeout')
              uploadTimeoutMs = Number(requestedUploadTimeout)
              if (!Number.isSafeInteger(uploadTimeoutMs) || uploadTimeoutMs <= 0 || uploadTimeoutMs > 600000) return rejectBundleUpload(400, 'invalid business call timeout')
            }
            const callError = accountAccess.browserCallError(bundleId, command)
            if (callError) return rejectBundleUpload(403, callError)
            let staged: Awaited<ReturnType<typeof stageBundleUpload>>
            try { staged = uploadKey !== undefined ? await assembledBundleUpload(bundleUploadStagingDir, uploadKey) : await stageBundleUpload(request, bundleUploadStagingDir) }
            catch (error) {
              if (error instanceof BundleUploadError) return rejectBundleUpload(error.status, error.message)
              if (error instanceof RangeError) return rejectBundleUpload(413, error.message)
              throw error
            }
            try {
              const requestContext: ClientPluginRequestContext = { ...accountAccess.requestContext(request.headers[clientRequestIdentityHeader]), hostOperation: 'bundle-upload' }
              const result = await bundles.call(bundleId, { ...command, filePath: staged.path }, browserContext(request.headers), { requestContext, ...(uploadTimeoutMs !== undefined ? { timeoutMs: uploadTimeoutMs } : {}) })
              const identityBroadcast = accountAccess.didCall(bundleId, command)
              if (identityBroadcast) response.setHeader('x-icode-identity-changed', identityBroadcast)
              return json(response, 200, { result })
            } finally {
              try { await rm(staged.path, { force: true }) }
              catch (error) {
                telemetry.observe.event('core.bundle_upload.cleanup.failed', { bundleId, path: staged.path }, error)
                context.logger('http').error('core.bundle_upload.cleanup.failed', error)
              }
            }
          }
          if (request.method === 'GET' && url.pathname === '/api/remote-delegation/capabilities') {
            if (headlessRemote) return json(response, 403, { error: 'remote-headless core cannot serve local delegation capabilities' })
            return json(response, 200, { excludedMigrationPlugins: accountAccess.excludedStandaloneMigrationPlugins() })
          }
          const delegationMatch = url.pathname.match(/^\/api\/remote-delegation\/(account|auth)$/)
          if (request.method === 'POST' && delegationMatch) {
            if (headlessRemote) return json(response, 403, { error: 'remote-headless core cannot serve local delegation' })
            const channel = delegationMatch[1] as RemoteDelegationChannel
            const provider = accountAccess.remoteDelegationProvider(channel)
            if (!provider) return json(response, 503, { error: `remote delegation channel ${channel} is unavailable` })
            const rawInput = await jsonBody<Record<string, unknown>>(request, businessCallLimit)
            if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
              return json(response, 400, { error: 'invalid remote delegation payload' })
            }
            const rawAction = rawInput.action
            const aliases = provider.declaration.actionAliases
            const aliasedAction = typeof rawAction === 'string' && aliases && Object.hasOwn(aliases, rawAction)
              ? aliases[rawAction]
              : rawAction
            const effectiveInput: Record<string, unknown> = aliasedAction === rawAction
              ? rawInput
              : { ...rawInput, action: aliasedAction }
            const delegatedSpec = accountAccess.allowsRemoteDelegatedCall(provider.id, effectiveInput)
            let payload: Record<string, unknown> = effectiveInput
            let delegatedCaller: { componentId: string; sourceKind?: 'teams' | 'third-party' } | undefined
            let effectiveRequestContext: ClientPluginRequestContext | undefined
            if (delegatedSpec) {
              const { delegatedCaller: rawCaller, ...rest } = effectiveInput
              if (typeof rawCaller !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(rawCaller)) {
                return json(response, 403, { error: 'delegated remote caller is not authorized' })
              }
              if (bundles.installedManifest(rawCaller)?.sourceKind === 'third-party') {
                return json(response, 403, { error: 'delegated remote caller is not authorized' })
              }
              payload = rest
              delegatedCaller = { componentId: rawCaller, sourceKind: 'teams' }
              if (delegatedSpec.hostOperation) {
                effectiveRequestContext = { hostOperation: delegatedSpec.hostOperation }
              }
            } else {
              const callError = accountAccess.remoteDelegationCallError(provider.id, effectiveInput)
              if (callError) return json(response, 403, { error: callError })
            }
            const requestedTimeout = request.headers['x-icode-business-call-timeout-ms']
            let timeoutMs: number | undefined
            if (requestedTimeout !== undefined) {
              if (typeof requestedTimeout !== 'string') return json(response, 400, { error: 'invalid business call timeout' })
              timeoutMs = Number(requestedTimeout)
              if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000) return json(response, 400, { error: 'invalid business call timeout' })
            }
            const result = await bundles.call(provider.id, payload, undefined, {
              ...(effectiveRequestContext ? { requestContext: effectiveRequestContext } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            }, delegatedCaller)
            return json(response, 200, { result })
          }
          if (request.method === 'POST' && callMatch) {
            const bound = callMatch[2] === 'call-bound'
            const requestContext = accountAccess.requestContext(request.headers[clientRequestIdentityHeader])
            if (bound !== (requestContext !== undefined)) throw new Error('call-bound requires an account request identity; ordinary call cannot carry one')
            const input = await jsonBody<{ action?: unknown }>(request, businessCallLimit)
            const rawDelegatedCaller = request.headers['x-icode-remote-delegated-caller']
            const validDelegatedCaller = typeof rawDelegatedCaller === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(rawDelegatedCaller)
              ? rawDelegatedCaller
              : undefined
            const delegatedSpec = !headlessRemote && validDelegatedCaller !== undefined
              ? accountAccess.allowsRemoteDelegatedCall(callMatch[1], input)
              : undefined
            const callError = delegatedSpec ? undefined : accountAccess.browserCallError(callMatch[1], input)
            if (callError) return json(response, 403, { error: callError })
            const requestedTimeout = request.headers['x-icode-business-call-timeout-ms']
            let timeoutMs: number | undefined
            if (requestedTimeout !== undefined) {
              if (typeof requestedTimeout !== 'string') return json(response, 400, { error: 'invalid business call timeout' })
              timeoutMs = Number(requestedTimeout)
              if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000) return json(response, 400, { error: 'invalid business call timeout' })
            }
            const browserRequestContext = request.headers[clientBrowserLocationHeader] === 'remote' ? { ...requestContext, browserLocation: 'remote' as const } : requestContext
            let delegatedCaller: { componentId: string; sourceKind?: 'teams' | 'third-party' } | undefined
            let effectiveRequestContext = browserRequestContext
            if (delegatedSpec && validDelegatedCaller) {
              if (bundles.installedManifest(validDelegatedCaller)?.sourceKind === 'third-party') {
                return json(response, 403, { error: 'delegated remote caller is not authorized' })
              }
              delegatedCaller = { componentId: validDelegatedCaller, sourceKind: 'teams' }
              if (delegatedSpec.hostOperation) {
                effectiveRequestContext = { ...browserRequestContext, hostOperation: delegatedSpec.hostOperation }
              }
            }
            const disconnect = request.headers['x-icode-cancel-on-disconnect'] === '1' ? new AbortController() : undefined
            const onClose = () => disconnect?.abort()
            if (disconnect) {
              response.once('close', onClose)
              if (response.destroyed || request.aborted) onClose()
            }
            try {
              const result = await bundles.call(callMatch[1], input, browserContext(request.headers), {
                requestContext: effectiveRequestContext,
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                ...(disconnect ? { signal: timeoutMs ? AbortSignal.any([disconnect.signal, AbortSignal.timeout(timeoutMs)]) : disconnect.signal } : {}),
              }, delegatedCaller)
              const identityBroadcast = accountAccess.didCall(callMatch[1], input)
              if (identityBroadcast) response.setHeader('x-icode-identity-changed', identityBroadcast)
              return json(response, 200, { result })
            } finally { response.off('close', onClose) }
          }
          return json(response, 404, { error: 'not found' })
        })
      } catch (error) {
        const upstreamStatus = error && typeof error === 'object' && 'status' in error && Number.isSafeInteger(Number(error.status)) && Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : undefined
        const managementState = management?.state()
        const discoveringServices = error instanceof PluginCompatibilityError && serviceInstallations === undefined
          && managementState && !managementState.connected && managementState.error === undefined
        const code = discoveringServices ? 'core-starting' : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code ? error.code : undefined
        const httpStatus = error instanceof PluginCompatibilityError ? 503
          : code === 'remote-delegation-forbidden' ? 403
          : code === 'remote-delegation-offline' || code === 'remote-delegation-policy-unavailable' ? 503
          : code === 'host-identity-unavailable' ? (upstreamStatus ?? 503)
          : 400
        return json(response, httpStatus, {
          error: discoveringServices ? 'Core is discovering shared service dependencies' : error instanceof Error ? error.message : String(error),
          ...(upstreamStatus !== undefined ? { status: upstreamStatus } : {}),
          ...(code ? { code } : {}),
          components: allComponents(),
        })
      }
    } finally { activeRequests.delete(done); finished() }
  }
  const requestListener = (request: IncomingMessage, response: ServerResponse) => {
    let path: string
    try { path = requestPath(request.url) } catch (error) {
      context.logger('http').error('core.request.rejected', error)
      return failRequest(response, error)
    }
    const handled = !path.startsWith('/api/supervision')
      ? handleRequest(request, response)
      : inSpan(telemetry.tracer, 'core.supervision', { 'http.request.method': request.method ?? 'GET', 'url.path': path }, async span => {
        await handleRequest(request, response)
        span.setAttribute('http.response.status_code', response.statusCode)
        if (response.statusCode >= 400) span.setStatus({ code: SpanStatusCode.ERROR, message: `supervision request rejected (${response.statusCode})` })
      }, incomingContext(request.headers))
    void Promise.resolve(handled).catch(error => {
      context.logger('http').error('core.request.failed', error)
      failRequest(response, error)
    })
  }
  const terminalUpgradeHandler = async (request: IncomingMessage) => {
    if (!isAuthorized(request.headers.authorization)) throw new Error('unauthorized')
    if (await installTransactionActive(paths.installRoot) || await installationOwner(paths.installRoot)) throw new Error('installation has not committed')
    const route = terminalRoute(request.url), browser = browserContext(request.headers)
    if (!route || !browser) throw new Error('invalid terminal request')
    return bundles.openTerminal(route.bundleId, route.ticket, route.terminalId, browser, route.transport)
  }
  const server = createServer(requestListener)
  const relay = terminalRelay(server, terminalUpgradeHandler)
  const injectedSockets = new Set<Duplex>()
  const injectConnection = (socket: Duplex): void => {
    if (stopping) {
      socket.destroy(new Error('Core is closing'))
      return
    }
    const prepared = prepareInjectedSocket(socket)
    injectedSockets.add(prepared)
    const release = () => { injectedSockets.delete(prepared) }
    prepared.once('close', release)
    prepared.once('end', release)
    server.emit('connection', prepared)
  }
  let tcpServer: Server | undefined
  let tcpRelay: ReturnType<typeof terminalRelay> | undefined
  let port = 0
  if (headlessRemote) {
    await listenUnixSocket(server, headlessRemote.socketPath)
    unixSocketBound = true
    if (options.port !== undefined) {
      tcpServer = createServer(requestListener)
      tcpRelay = terminalRelay(tcpServer, terminalUpgradeHandler)
      try {
        port = await listen(tcpServer, options.port)
      } catch (error) {
        tcpRelay.close()
        await new Promise<void>((resolveClose, reject) => server.close(cause => cause ? reject(cause) : resolveClose()))
        throw error
      }
    }
  } else {
    port = await listen(server, options.port ?? 0)
  }
  const closeHttpServers = async (): Promise<void> => {
    const closes: Promise<void>[] = [
      new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())),
    ]
    if (tcpServer) {
      const secondary = tcpServer
      closes.push(new Promise<void>((resolveClose, reject) => secondary.close(error => error ? reject(error) : resolveClose())))
    }
    await Promise.all(closes)
  }
  const closeAllServerConnections = (): void => {
    server.closeAllConnections()
    tcpServer?.closeAllConnections()
    for (const socket of injectedSockets) socket.destroy()
    injectedSockets.clear()
  }
  if (options.supervised) {
    if (!dataDir) {
      await closeHttpServers()
      throw new Error('supervised Core requires a data directory')
    }
    try { instance = await registerCoreInstance(dataDir, port, componentVersion, telemetry.observe) } catch (error) {
      await closeHttpServers()
      throw error
    }
  }
  try {
    await connectManagement()
    if (paths.installRoot) await bundles.activateRestored({ deferred: new Set(bundles.loaded.keys()), rejected: new Map() })
    businessReady = true
    for (const client of bundleEvents) writeEventStream(client, `event: ready\ndata: ${JSON.stringify({ revision: bundleRevision })}\n\n`)
  } catch (error) {
    stopping = true
    for (const client of bundleEvents) client.end()
    bundleEvents.clear()
    const closed = closeHttpServers()
    contentRequests.close()
    closeAllServerConnections()
    const cleanup = await Promise.allSettled([closed, Promise.all(activeRequests)])
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length) throw new AggregateError([error, ...failures.map(result => result.reason)], 'Core activation verification and cleanup failed')
    throw error
  }
  context.logger.info('client-core.listening', { port, ...(headlessRemote ? { socketPath: headlessRemote.socketPath, endpointId: headlessRemote.endpointId, remoteInstanceId } : {}) })

  return {
    context,
    port,
    ...(headlessRemote ? { socketPath: headlessRemote.socketPath, remoteInstanceId } : {}),
    injectConnection,
    close() {
      if (closing) return closing
      stopping = true
      closing = (async () => {
        bundles.setComponentsReady(false)
        relay.close()
        tcpRelay?.close()
        try {
          const managementClose = management?.close().then(
            () => ({ status: 'fulfilled' as const }),
            reason => ({ status: 'rejected' as const, reason }),
          )
          await telemetry.observe.run('core.http.drain', { componentId: 'client-core', graceMs: 1_000 }, async operation => {
            contentRequests.close()
            clearTimeout(bundleUploadSweepTimer)
            const closed = closeHttpServers()
            for (const client of bundleEvents) client.end()
            bundleEvents.clear()
            let forced = false
            const forceConnections = setTimeout(() => { forced = true; closeAllServerConnections() }, 1_000)
            try { await closed } finally { clearTimeout(forceConnections) }
            operation.event('core.http.drained', { componentId: 'client-core', forced, graceMs: 1_000 })
          })
          await otlpRelay.settle()
          await Promise.all(activeRequests)
          await runCleanupSteps([
            () => { unsubscribeRemoteIdentity?.(); unsubscribeRemoteIdentity = undefined },
            () => telemetry.flush(),
            () => otlpRelay.settle(),
            async () => {
              const managementResult = await managementClose
              if (managementResult?.status === 'rejected') throw managementResult.reason
            },
            () => bundles.close(),
            () => Promise.all(sideloadCleanups.splice(0).map(cleanup => cleanup())),
            () => telemetry.shutdown(),
            () => otlpRelay.settle(),
            () => context.fiber.dispose(),
            () => logs.close(),
          ], 'Core shutdown failed')
        } finally {
          eventLoopLag.close()
          processHealth.close()
          if (headlessRemote && unixSocketBound) await rm(headlessRemote.socketPath, { force: true })
          await instance?.release()
        }
      })()
      return closing
    },
  }
  } catch (error) {
    eventLoopLag.close()
    processHealth.close()
    return await rollbackWithCleanup(error, [
      () => { unsubscribeRemoteIdentity?.(); unsubscribeRemoteIdentity = undefined },
      () => closeBundles?.(),
      () => Promise.all(sideloadCleanups.splice(0).map(cleanup => cleanup())),
      () => management?.close(),
      () => telemetry.shutdown(),
      () => context.fiber.dispose(),
      () => logs.close(),
      () => headlessRemote && unixSocketBound ? rm(headlessRemote.socketPath, { force: true }) : undefined,
      () => instance?.release(),
    ], 'Core startup and cleanup failed')
  }
}
