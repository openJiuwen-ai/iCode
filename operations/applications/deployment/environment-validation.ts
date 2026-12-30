// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { checkedPluginRetirements } from '../../../engineering/release/src/plugin-retirement.js'
import type { PluginRetirement } from '../../../engineering/release/contracts/plugin-retirement.js'
import { assertProductReleases } from '../../../engineering/release/contracts/product-release.js'
import type { ProductVersionState, ProductReleases } from '../../../engineering/release/contracts/product-release.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { assertEnvironmentComponentsAllowed, dynamicPluginCatalogFromReleases } from './src/environment-plugins.js'
import { assertTestInventory, testEditions, type TestEdition } from './src/test-edition.js'
import type { EnvironmentPlugins } from './contracts/environment-plugins.js'
import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import { assertArchivedServerReleases, checkedServerReleases, serverReleaseSelectionId } from '../../../engineering/release/src/server-release-selection.js'
import { eligibleCatalogReleases, fetchNpmReleaseCatalog } from '../../../engineering/release/src/npm-release-catalog.js'
import { createPluginFeeds } from '../../../engineering/release/src/plugin-feed.js'
import { isFeedOwnershipHandedOff, normalizePluginFeeds, type PluginFeed } from '../../../engineering/release/src/private-plugins.js'
import type { NpmArtifactRegistry } from '../../../engineering/release/src/npm-artifacts.js'
import { compareReleaseVersions } from '../../../engineering/release/contracts/release-versions.js'
import { npmRegistryArguments } from '../../../engineering/release/npm-registry-config.js'
import { releaseHost } from '../../../engineering/release/contracts/release-dependencies.js'
import type { ReleaseCatalogSnapshot } from '../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import type { TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { StoredDeploymentExecution } from './contracts/deployment-records.js'
import type { ClientUpdateResult } from './contracts/client-update.js'
import { releaseMetadataSha256 } from '../../../engineering/release/src/release-combination.js'
import { loadInstallation, parseClientEnvironment } from '../../../framework/client/installation/src/management/installation.js'
import { acquireFileLock } from '../../../framework/shared/file-lock/file-lock.js'
import { deploymentPlanId } from './src/runtime/deployment-plan.js'
import { mainTaskJournal } from './src/main-task-journal.js'
import { ControlCommandReader } from './src/control-reader.js'
import { clientPlatformIds, isClientPlatformId } from '../../../engineering/release/contracts/client-platform.js'
import type { StoredDeploymentPreview } from './contracts/deployment-records.js'
import { checkInstallation } from '../../../framework/shared/installation/component-operation.js'
import { dependencySatisfied } from '../../../framework/shared/dependencies/dependencies.js'
import { dependencyOrder } from '../../../framework/shared/plugin-validation/dependency-order.js'
import { checkedCatalogDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { pluginRetirementTargets } from './src/plugin-retirement.js'
import type { Site } from './src/delivery-config.js'
import { matchesDeviceChange, type DeviceChange } from './validation-device.js'
import { endChildStdin } from '../../../framework/shared/shutdown/child-stdin.js'

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
type Reader = { request<T>(path: string): Promise<T> }
type ClientState = { id: string; health: string; lastSeenAt: string; components: ComponentState[]; clientUpdateProtocol?: 1; productVersion?: ProductVersionState }

function verifyTestRetirements(retirements: PluginRetirement[], components: ComponentState[]) {
  return retirements.map(({ componentId }) => {
    const installation = components.find(item => item.id === componentId)?.installation
    if (installation?.enabled) throw new Error(`TEST client retirement is still enabled: ${componentId}`)
    return { componentId, status: installation ? 'disabled' : 'not-installed' }
  })
}
export interface BusinessOperation { operationId: string; componentId: string; name: string }

export function validationReleases(selected: ReleaseManifest[], execution: StoredDeploymentExecution, catalog: ReleaseCatalogSnapshot, testFeeds = false) {
  const { id, ...body } = execution.plan
  if (deploymentPlanId(body) !== id || execution.plan.hosts.filter(host => host.role === 'server').length !== 1) throw new Error('invalid original validation plan')
  const releases = new Map(checkedServerReleases(selected, testFeeds).map(release => [release.componentId, release]))
  for (const host of execution.plan.hosts.filter(host => host.role === 'server')) for (const component of host.components.filter(item => item.enabled)) {
    const release = catalog.releases[component.release.componentId]?.[component.release.version] as ReleaseManifest | undefined
    if (!release) throw new Error(`original server member is not archived: ${component.release.componentId}`)
    const { artifact: _planUrl, ...planned } = component.release, { artifact: _archiveUrl, ...archived } = release
    if (!isDeepStrictEqual(planned, archived)) throw new Error(`original server member identity differs: ${release.componentId}`)
    const existing = releases.get(release.componentId)
    if (existing ? !isDeepStrictEqual(existing, release) : component.change) throw new Error(`validation selection differs from original server target: ${release.componentId}`)
    releases.set(release.componentId, release)
  }
  const result = [...releases.values()].sort((a, b) => a.componentId.localeCompare(b.componentId))
  assertArchivedServerReleases(result, catalog, testFeeds)
  return result
}

export interface TestValidationDevice { nodeId: string; origin: string }
interface TestEditionInput {
  testClient?: TestValidationDevice
  testEdition?: TestEdition
  testFeeds?: PluginFeed[]
  testFeedCache?: string
  device?: Site['device']
}

function validationFeeds(config: TestEditionInput) {
  if (config.testEdition === undefined && config.testFeeds === undefined) return
  if (!config.testClient || (config.device && config.device.nodeId !== config.testClient.nodeId)) {
    throw new Error('edition requires a fixed TEST device and matching plugin feeds')
  }
  if (config.testEdition === undefined) {
    if (!Array.isArray(config.testFeeds) || !config.testFeeds.length) {
      throw new Error('edition requires a fixed TEST device and matching plugin feeds')
    }
    return normalizePluginFeeds(config.testFeeds)
  }
  if (!testEditions.includes(config.testEdition)
    || (config.testEdition === 'full' ? !Array.isArray(config.testFeeds) || config.testFeeds.length !== 1 || config.testFeeds[0]?.sourceKind !== 'teams' : config.testFeeds !== undefined)) {
    throw new Error('edition requires a fixed TEST device and matching plugin feeds')
  }
  return config.testFeeds
}

type TestHistory = Pick<ReleaseManifest, 'componentId' | 'version' | 'sha256' | 'dependencies'>
const isTestFeature = (release: ReleaseManifest) => release.type === 'feature' && releaseHost(release.hostApi) === 'core'
  && (release.npmArtifact ? release.sourceKind !== 'third-party' : release.sourceKind === 'teams')

const uninstalledTestFeature = (item: ComponentState) => item.type === 'feature' && item.version === 'uninstalled'
  && !item.installation && ['pending', 'critical'].includes(item.health)

export function testPluginHistory(targets: ReleaseManifest[], components: ComponentState[], config?: PluginFeed) {
  const selected = new Map(targets.filter(isTestFeature).map(item => [item.componentId, item]))
  const handedOff = (target: ReleaseManifest) => !target.npmArtifact && config?.sourceKind === 'teams'
    && target.businessScope?.role === 'client' && target.businessScope.owner === config.repository
    && isFeedOwnershipHandedOff(config, target.componentId, target.businessScope.id)
  const npm = components.flatMap(item => {
    const target = selected.get(item.id)
    if (!target || item.installation?.enabled !== false || target.version === item.installation.version
      || !target.npmArtifact && !handedOff(target)) return []
    checkInstallation(item.installation)
    return [{ componentId: item.id, version: item.installation.version }]
  })
  function verify(catalog: ReleaseCatalogSnapshot, registry: string, feed?: { contains(item: ReleaseManifest): boolean }): TestHistory[] {
    const eligible = eligibleCatalogReleases(catalog, 'test')
    for (const target of selected.values()) {
      const archived = eligible.find(item => item.componentId === target.componentId && item.version === target.version)
      if (!archived || !isDeepStrictEqual(archived, target) || (target.npmArtifact ? target.npmArtifact.registry !== registry : !feed?.contains(archived))) {
        throw new Error(`TEST plugin target is outside the verified archive: ${target.componentId}`)
      }
    }
    return eligible.filter(item => {
      const target = selected.get(item.componentId)
      if (!target || !isTestFeature(item)) return false
      if (target.npmArtifact) return item.publisher === target.publisher && item.npmArtifact?.registry === registry
      if (!item.npmArtifact) return item.publisher === target.publisher && feed?.contains(item)
      return handedOff(target) && item.publisher === 'icode-teams-official' && item.npmArtifact.registry === registry
        && item.source && /^[a-f0-9]{40}$/.test(item.source.commit)
        && compareReleaseVersions(item.version, target.version) < 0 && (item.businessScope
          ? item.businessScope.role === 'client' && item.businessScope.id === target.businessScope!.id
          : item.componentId === target.businessScope!.id)
    }).map(({ componentId, version, sha256, dependencies }) => ({ componentId, version, sha256, dependencies }))
  }
  return { npm, verify }
}

async function validationArchive(registry: NpmArtifactRegistry, targets: ReleaseManifest[], components: ComponentState[],
  config: TestEditionInput, cache: string) {
  const feeds = validationFeeds(config)
  const selection = testPluginHistory(targets, components, feeds?.[0])
  const npm = targets.filter(item => !feeds || item.npmArtifact).map(({ componentId, version }) => ({ componentId, version }))
  const snapshot = await fetchNpmReleaseCatalog(registry, undefined, { includeCurrent: false, releases: [...npm, ...selection.npm] })
  if (!snapshot) throw new Error('original validation archive missing')
  const feed = feeds ? await createPluginFeeds(feeds, cache, { purpose: 'dev', registry: registry.registry }) : undefined
  const catalog = feed ? await feed.merge(snapshot.catalog) : snapshot.catalog
  const history = config.testEdition ? selection.verify(catalog, registry.registry, feed) : undefined
  return { catalog, history }
}

function currentTestClient(releases: ReleaseManifest[], client: Map<string, ComponentState>) {
  return releases.filter(item => ['core', 'resource'].includes(releaseHost(item.hostApi) ?? '')).every(release => {
    const installed = client.get(release.componentId)?.installation
    return installed && (installed.enabled || isTestFeature(release)) && installed.version === release.version && installed.artifactSha256 === release.sha256
  })
}

export function testEditionChanges(releases: ReleaseManifest[], components: ComponentState[], server: ComponentState[] | { planned: ReleaseManifest[] },
  retirements: PluginRetirement[], history: TestHistory[], localDevice: boolean): DeviceChange[] {
  const client = new Map(components.map(item => [item.id, item]))
  if (client.size !== components.length) throw new Error('duplicate TEST component')
  const enable = releases.filter(isTestFeature).flatMap(release => {
    const component = client.get(release.componentId)
    if (component?.installation?.enabled !== false) return []
    const installed = component.installation
    checkInstallation(installed)
    const verified = history.find(item => item.componentId === release.componentId
      && item.version === installed.version && item.sha256 === installed.artifactSha256)
    if (component.type !== 'feature' || component.extensionType !== undefined && component.extensionType !== 'native' || component.version !== installed.version
      || !installed.artifactSha256 || !verified) {
      throw new Error(`disabled TEST installation is outside the verified archive: ${release.componentId}`)
    }
    return [{ ...component, dependencies: verified.dependencies }]
  })
  const active = new Set(enable.map(item => item.id))
  const ordered = dependencyOrder(enable, item => item.id, item => {
    const providers = []
    for (const dependency of checkedCatalogDependencyDeclarations(item.dependencies, item.id)) {
      const service = dependency.host === 'service'
      if (service && !Array.isArray(server)) {
        const planned = server.planned.find(entry => entry.componentId === dependency.componentId && releaseHost(entry.hostApi) === 'service')
        if (planned ? !dependencySatisfied(planned.version, dependency.range) : !dependency.optional) {
          throw new Error(`cannot enable TEST plugin ${item.id}: required provider unavailable: ${dependency.componentId}`)
        }
        continue
      }
      const provider = service && Array.isArray(server) ? server.find(entry => entry.id === dependency.componentId) : client.get(dependency.componentId)
      const activating = !service && active.has(dependency.componentId)
      if (dependency.optional && !provider?.installation?.enabled && !activating) continue
      if (!provider || (!provider.installation?.enabled && !activating) || !dependencySatisfied(provider.version, dependency.range)
        || (service && provider.health !== 'healthy')) throw new Error(`cannot enable TEST plugin ${item.id}: required provider unavailable: ${dependency.componentId}`)
      if (activating && !dependency.optional) providers.push(provider.id)
    }
    return providers
  })
  const disable = localDevice && retirements.length && currentTestClient(releases, client)
    ? pluginRetirementTargets({ retirements, components: [] }, components, 'core') : []
  return [...ordered, ...disable].map(item => ({
    id: item.id, enabled: active.has(item.id), version: item.version, digest: item.installation!.digest, artifactSha256: item.installation!.artifactSha256!,
  }))
}

export async function preflightTestDevice(config: TestEditionInput & { testClient: TestValidationDevice; controlCli: string; controlConfig: string; context: string; registryConfig: string },
  releases: ReleaseManifest[], retirements: PluginRetirement[], control: Reader = new ControlCommandReader(config)) {
  const nodeId = validationNode(await control.request('/api/instance'), config.testClient, true)
  const { components } = await waitForValidationClient(nodeId, control, { readiness: 'online' })
  if (!Array.isArray(components) || !components.length || new Set(components.map(item => item.id)).size !== components.length) {
    throw new Error('dedicated TEST client inventory is unavailable or ambiguous')
  }
  const targets = new Set(releases.filter(isTestFeature).map(item => item.componentId))
  const retiring = new Set(retirements.filter(item => item.host === 'core').map(item => item.componentId))
  const changes: DeviceChange[] = []
  for (const item of components) {
    const enabled = targets.has(item.id)
    if (!enabled && !retiring.has(item.id)) continue
    if (uninstalledTestFeature(item)) {
      if (retiring.has(item.id)) throw new Error(`resolve unfinished TEST installation before retirement: ${item.id}`)
      continue
    }
    const installed = item.installation
    if (!installed) throw new Error(`dedicated TEST installation state is unavailable: ${item.id}`)
    checkInstallation(installed)
    if (installed.enabled === enabled) continue
    if (item.type !== 'feature' || item.extensionType !== undefined && item.extensionType !== 'native'
      || item.version !== installed.version || !installed.artifactSha256) throw new Error(`unsupported dedicated TEST installation: ${item.id}`)
    changes.push({ id: item.id, enabled, version: installed.version, digest: installed.digest, artifactSha256: installed.artifactSha256 })
  }
  if (!changes.length) return
  if (config.device?.nodeId !== nodeId) throw new Error('TEST plugin changes require the matching dedicated validation device before server deployment')
  const deferredRetirements = !currentTestClient(releases, new Map(components.map(item => [item.id, item])))
  await applyDeviceChanges(config.device, config.testClient.origin, changes, { deferredRetirements })
  const restoring = new Set(changes.filter(item => item.enabled).map(item => item.id))
  if (!restoring.size) return
  if (!config.testEdition || config.testEdition === 'full' && !config.testFeedCache) throw new Error('explicit TEST edition and full feed cache required')
  const telemetry = setupTelemetry({ serviceName: 'test-device-preflight' })
  try {
    const { registry } = await npmRegistryArguments(['--registry-config', config.registryConfig], telemetry.observe)
    if (!registry || registry.productionArchive) throw new Error('explicit TEST publication registry required')
    const selected = releases.filter(item => restoring.has(item.componentId))
    const { history } = await validationArchive(registry, selected, components, config, config.testFeedCache ?? registry.cache)
    testEditionChanges(selected, components, { planned: releases }, [], history!, true)
  } finally { await telemetry.shutdown() }
}

async function applyDeviceChanges(device: NonNullable<Site['device']>, origin: string, changes: DeviceChange[], preflight?: { deferredRetirements: boolean }) {
  const { nodeId, ssh, root } = device
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(nodeId) || typeof ssh !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.@_-]+$/.test(ssh)
    || typeof root !== 'string' || !/^\/[A-Za-z0-9./_-]+$/.test(root) || root.split('/').includes('..')) throw new Error('invalid dedicated device')
  const action = preflight ? 'check-plugins' : 'plugins'
  const input = Buffer.from(JSON.stringify({ origin: new URL(origin).origin, changes, ...preflight })).toString('base64url')
  const source = await readFile(new URL('./validation-device.ts', import.meta.url))
  const acknowledgement = await new Promise<string>((resolve, reject) => {
    const child = execFile('ssh', ['-o', 'BatchMode=yes', ssh, 'node', '--input-type=module-typescript', '-', action, nodeId, root, input],
      { encoding: 'utf8', timeout: 120_000 }, (error, stdout) => error ? reject(error) : resolve(stdout))
    endChildStdin(child.stdin, source, { onError: reject })
  })
  if (!isDeepStrictEqual(JSON.parse(acknowledgement), { nodeId, changes })) throw new Error('dedicated TEST plugin acknowledgement differs')
}

export function validationNode(identity: { purpose: string; channel: string; origin: string; validationNodeIds?: string[] },
  device: { nodeId: string; origin: string; instance?: string }, test = false) {
  if (!device.nodeId || identity.channel !== 'test' || new URL(device.origin).origin !== new URL(identity.origin).origin
    || (test ? identity.purpose !== 'dev' : identity.purpose !== 'main' || device.instance !== 'main' || !identity.validationNodeIds?.includes(device.nodeId))) {
    throw new Error('validation is outside the fixed dedicated environment membership')
  }
  return device.nodeId
}

export function assertArchivedExecution(releases: ReleaseManifest[], execution: StoredDeploymentExecution, actual: ComponentState[], deploymentId: string) {
  const { id, ...body } = execution.plan
  const servers = execution.plan.hosts.filter(host => host.role === 'server')
  if (deploymentPlanId(body) !== id || execution.requestId !== deploymentId || execution.error || execution.withdrawnAt || servers.length !== 1
    || !execution.hosts.some(host => host.nodeId === servers[0]!.nodeId && host.phase === 'completed' && !host.error)) throw new Error('original server deployment is incomplete or differs')
  for (const item of servers[0]!.components.filter(item => item.enabled)) {
    const selected = releases.find(release => release.componentId === item.release.componentId)
    const installed = actual.find(component => component.id === item.release.componentId)
    if (!selected || selected.version !== item.release.version || selected.sha256 !== item.release.sha256 || !installed?.installation?.enabled
      || installed.health !== 'healthy' || installed.version !== selected.version || installed.installation.version !== selected.version
      || installed.installation.artifactSha256 !== selected.sha256) throw new Error(`frozen server installation differs: ${item.release.componentId}`)
  }
  for (const release of releases.filter(item => item.hostApi === 'server-host-v1' || releaseHost(item.hostApi) === 'service')) {
    if (!servers[0]!.components.some(item => item.enabled && item.release.componentId === release.componentId)) throw new Error(`server deployment omits ${release.componentId}`)
  }
}

export function assertArchivedClient(releases: ReleaseManifest[], node: ClientState, now = Date.now()) {
  if (node.health !== 'healthy' || !Number.isFinite(Date.parse(node.lastSeenAt)) || now - Date.parse(node.lastSeenAt) > 60_000) throw new Error('dedicated client is offline or unhealthy')
  assertArchivedClientComponents(releases, node)
}

function assertArchivedClientComponents(releases: ReleaseManifest[], node: ClientState) {
  const targets = releases.filter(release => ['core', 'resource'].includes(releaseHost(release.hostApi) ?? ''))
  if (!targets.some(release => release.componentId === 'client-core')) throw new Error('frozen client Core is missing')
  for (const release of targets) {
    const actual = node.components.find(item => item.id === release.componentId)
    if (!actual?.installation?.enabled || actual.health !== 'healthy' || actual.version !== release.version || actual.installation.version !== release.version
      || actual.installation.artifactSha256 !== release.sha256) throw new Error(`dedicated client installation differs: ${release.componentId}`)
  }
}

export async function waitForValidationClient(nodeId: string, control: Reader,
  options: { readiness?: 'online' | 'healthy'; releases?: ReleaseManifest[]; changes?: DeviceChange[]; timeoutMs?: number; pollIntervalMs?: number; now?: number } = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? 60_000)
  for (;;) {
    const node = (await control.request<ClientState[]>('/api/nodes')).find(item => item.id === nodeId)
    if (!node) throw new Error('dedicated client is missing')
    const seen = Date.parse(node.lastSeenAt)
    if (!Number.isFinite(seen)) throw new Error('dedicated client heartbeat is invalid')
    const ready = node.health === 'healthy' || options.readiness === 'online' && (node.health === 'pending' || node.health === 'critical')
    const componentsReady = !options.releases || options.releases.filter(release => ['core', 'resource'].includes(releaseHost(release.hostApi) ?? ''))
      .every(release => node.components.some(component => component.id === release.componentId && component.health === 'healthy'))
    const reported = !options.changes || options.changes.every(change => matchesDeviceChange(node.components, change, 'control'))
    if (ready && componentsReady && reported && (options.now ?? Date.now()) - seen <= 60_000) return node
    if (!reported && Date.now() >= deadline) throw new Error('dedicated TEST plugin changes not yet reported to Control')
    if (Date.now() >= deadline) throw new Error(options.readiness === 'online' ? 'dedicated client is offline or its heartbeat is stale' : 'dedicated client is offline or unhealthy')
    await new Promise(resolve => setTimeout(resolve, options.pollIntervalMs ?? 1000))
  }
}

function assertValidationReleases(releases: ReleaseManifest[], policy: EnvironmentPlugins) {
  if (!Array.isArray(policy.defaults)) throw new Error('actual environment plugin policy is unavailable')
  const catalog = dynamicPluginCatalogFromReleases(releases)
  const required = ['client-core', ...policy.defaults.flatMap(id => {
    const plugin = catalog.find(item => item.id === id)
    if (!plugin) throw new Error(`dedicated validation component is absent from the frozen selection: ${id}`)
    return plugin.client ? [plugin.client] : []
  })]
  for (const id of required) if (!releases.some(item => item.componentId === id)) throw new Error(`dedicated validation component is absent from the frozen selection: ${id}`)
}

export async function verifyArchivedBusiness(
  releases: ReleaseManifest[],
  deploymentId: string,
  nodeId: string,
  operations: BusinessOperation[],
  control: Reader,
  now?: number,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {},
) {
  if (!operations.length || new Set(operations.map(item => item.operationId)).size !== operations.length
    || operations.some(item => !item || !/^[A-Za-z0-9-]{1,128}$/.test(item.operationId) || !item.name || !releases.some(release => release.componentId === item.componentId))) throw new Error('explicit unique business operation identities required')
  const timeoutMs = options.timeoutMs ?? 15_000
  const pollIntervalMs = options.pollIntervalMs ?? 500
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 60_000) throw new Error('invalid business trace wait timeout')
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 10_000) throw new Error('invalid business trace poll interval')
  assertValidationReleases(releases, await control.request<EnvironmentPlugins>('/api/deployments/plugin-policy'))
  const record = await control.request<{ execution: StoredDeploymentExecution }>(`/api/deployments/${deploymentId}/record`)
  if (!record.execution) throw new Error('original server deployment is missing')
  const overview = await control.request<{ components: ComponentState[] }>('/api/server-overview?view=current')
  assertArchivedExecution(releases, record.execution, overview.components, deploymentId)
  const node = await waitForValidationClient(nodeId, control, { now, releases })
  assertArchivedClient(releases, node, now ?? Date.now())
  const completedAt = Math.max(...record.execution.hosts.filter(host => host.nodeId === 'server').map(host => Date.parse(host.updatedAt)))
  if (!Number.isFinite(completedAt)) throw new Error('server completion time is missing')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const query = new URLSearchParams({ nodeId, since: new Date(completedAt).toISOString(), until: new Date(Math.max(completedAt + 1, Date.now())).toISOString() })
    const evidence = await control.request<TelemetryRecord[]>(`/api/telemetry?${query}`)
    let missingOperationId: string | undefined
    const verified: Array<BusinessOperation & { version: string; traceId: string }> = []
    for (const operation of operations) {
      const version = releases.find(item => item.componentId === operation.componentId)!.version
      const span = evidence.find(item => item.operationId === operation.operationId && item.componentId === operation.componentId && item.version === version
        && item.nodeId === 'server' && item.kind === 'span' && item.name === operation.name && item.status === 'ok' && Date.parse(item.startedAt) >= completedAt)
      if (!span || !evidence.some(item => item.traceId === span.traceId && item.nodeId === nodeId)
        || !evidence.some(item => item.traceId === span.traceId && item.operationId === operation.operationId && item.componentId === operation.componentId
          && item.nodeId === 'server' && item.version === version && item.status === 'ok' && item.name === 'operation.completed' && item.attributes?.name === operation.name)) {
        missingOperationId = operation.operationId
        break
      }
      verified.push({ ...operation, version, traceId: span.traceId })
    }
    if (!missingOperationId) {
      return { selectionId: serverReleaseSelectionId(releases), deploymentId, nodeId, status: 'verified' as const, operations: verified, evidenceSha256: digest(JSON.stringify(evidence)) }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`business operation has no completed cross-end Trace: ${missingOperationId}`)
    await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, remaining)))
  }
}

async function privateJson(file: string) {
  const info = await lstat(file)
  if (!info.isFile() || info.mode & 0o077) throw new Error('private regular validation input required')
  return JSON.parse(await readFile(file, 'utf8'))
}

export async function validationClientRequest(journal: Awaited<ReturnType<typeof mainTaskJournal>>) {
  let request = await journal.read<{ key: string; expiresAt: string }>('request')
  if (request === undefined) {
    request = { key: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }
    await journal.save('request', request)
  }
  if (!request || typeof request.key !== 'string' || !/^[a-f0-9]{64}$/.test(request.key) || typeof request.expiresAt !== 'string' || !Number.isFinite(Date.parse(request.expiresAt))) {
    throw new Error('invalid original validation request; inspect and recover its identity without resubmission')
  }
  return request
}

export async function bootstrapValidationPlatform(releases: ReleaseManifest[], nodeId: string,
  control: Pick<ControlCommandReader, 'request' | 'command'>, journal: Awaited<ReturnType<typeof mainTaskJournal>>,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {}) {
  const selected = clientPlatformIds.map(id => {
    const release = releases.find(item => item.componentId === id)
    if (!release || release.hostApi !== 'component-v1') throw new Error(`legacy bootstrap requires all six frozen platform components: ${id}`)
    return release
  })
  const targets = selected.map(({ componentId, version }) => ({ componentId, version }))
  let request = await journal.read<{ key: string; expiresAt: string; nodeId: string; targets: typeof targets }>('legacy-platform-request')
  if (!request) {
    request = { key: randomBytes(32).toString('hex'), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), nodeId, targets }
    await journal.save('legacy-platform-request', request)
  }
  if (request.nodeId !== nodeId || !/^[a-f0-9]{64}$/.test(request.key) || !Number.isFinite(Date.parse(request.expiresAt))
    || !isDeepStrictEqual(request.targets, targets)) throw new Error('original legacy platform request differs')
  let preview = await journal.read<StoredDeploymentPreview>('legacy-platform-selection')
  if (!preview) {
    preview = (await control.command<StoredDeploymentPreview>(['deployments', 'preview', '--scope', 'client', '--clients', nodeId,
      '--targets', targets.map(item => `${item.componentId}@${item.version}`).join(','), '--auto-confirm-core',
      '--request-key', request.key, '--request-expires-at', request.expiresAt])).value
    await journal.save('legacy-platform-selection', preview)
  }
  const plan = preview.plan, selection = preview.requestSelection ?? preview.selection
  const expectedSelection = { scope: 'client', nodeIds: [nodeId], targets, autoConfirmCore: true, requestKey: request.key, requestExpiresAt: request.expiresAt }
  if (!plan || preview.error || preview.withdrawnAt || preview.supersededBy || preview.blockingReasons?.length
    || preview.rejectedTargets?.length || preview.compatibilityWarnings?.length || preview.operationConflicts?.length || preview.isolated?.length || preview.predecessorIds.length
    || !isDeepStrictEqual(selection, expectedSelection)) throw new Error('original legacy platform preview is blocked or differs')
  const { id, ...body } = plan
  const clients = plan.hosts.filter(host => host.role === 'client'), servers = plan.hosts.filter(host => host.role === 'server')
  if (deploymentPlanId(body) !== id || preview.id !== id || clients.length !== 1 || clients[0]!.nodeId !== nodeId
    || clients[0]!.requiresConfirmation || servers.length !== 1 || servers[0]!.components.some(item => item.change)) throw new Error('legacy platform transition affects another host')
  for (const item of clients[0]!.components) {
    const frozen = selected.find(release => release.componentId === item.release.componentId)
    if (!frozen && (item.change || !item.baseline || item.enabled !== item.baseline.enabled
        || item.release.version !== item.baseline.version || item.release.sha256 !== item.baseline.artifactSha256)
      || item.change && !isClientPlatformId(item.release.componentId)) throw new Error('legacy platform transition changes another component or publication')
    if (frozen) {
      const { artifact: _planUrl, ...planned } = item.release, { artifact: _archiveUrl, ...archived } = frozen
      if (!item.enabled || !isDeepStrictEqual(planned, archived)) throw new Error('legacy platform transition changes another component or publication')
    }
  }
  for (const target of selected) if (!clients[0]!.components.some(item => item.enabled && item.release.componentId === target.componentId)) throw new Error(`legacy platform transition omits ${target.componentId}`)
  const record = await control.request<{ preview: StoredDeploymentPreview; execution?: StoredDeploymentExecution }>(`/api/deployments/${preview.id}/record`)
  if (!isDeepStrictEqual(record.preview.plan, plan) || record.preview.error || record.preview.withdrawnAt || record.preview.supersededBy
    || record.execution?.error || record.execution?.withdrawnAt || record.execution?.hosts.some(host => host.error || ['failed', 'rolled-back', 'revoked', 'superseded'].includes(host.phase))) throw new Error('original legacy platform deployment requires recovery')
  if (!record.preview.authorizedAt) await control.command(['deployments', 'start', '--id', preview.id, '--policy', 'independent'])
  const deadline = Date.now() + (options.timeoutMs ?? 600_000)
  for (;;) {
    const waited = await control.command<StoredDeploymentExecution | { timeout: true; deploymentId: string }>(['deployments', 'wait', '--id', preview.id, '--timeout', '30'])
    if (waited.exitCode === 0) {
      const execution = waited.value
      if (!('plan' in execution) || !isDeepStrictEqual(execution.plan, plan) || execution.error || execution.withdrawnAt
        || execution.hosts.length !== plan.hosts.length
        || plan.hosts.some(host => !execution.hosts.some(actual => actual.nodeId === host.nodeId && actual.phase === 'completed' && !actual.error))) throw new Error('original legacy platform deployment is incomplete')
      await journal.save('legacy-platform-execution', execution)
      break
    }
    if (!('timeout' in waited.value) || waited.value.timeout !== true || waited.value.deploymentId !== preview.id) throw new Error('legacy platform wait identity differs')
    await journal.save('legacy-platform-wait', waited.value)
    if (Date.now() >= deadline) throw new Error('legacy platform transition timed out; query the original deployment')
  }
  const actual = await waitForValidationClient(nodeId, control, { ...options, readiness: 'online' })
  assertArchivedClientComponents(selected, actual)
  if (actual.clientUpdateProtocol !== 1) throw new Error('legacy platform transition has not reported protocol 1')
  await journal.save('legacy-platform-verified', { deploymentId: preview.id, node: actual })
  return { deploymentId: preview.id, node: actual }
}

export async function validateEnvironment(action: 'client' | 'business', releasesFile: string, configFile: string, deploymentId: string, output: string, testRetirementsFile?: string) {
  const journal = operationJournal(join(output, 'operations'))
  const telemetry = setupTelemetry({ serviceName: 'environment-validation', record: record => journal.record(record) })
  try {
    return await telemetry.observe.run('environment.validation', { action, deploymentId }, async operation => {
      const result = await validateEnvironmentWork(action, releasesFile, configFile, deploymentId, output, testRetirementsFile)
      operation.result({ selectionId: result.selectionId, status: result.status })
      return result
    })
  } catch (error) {
    await (await mainTaskJournal(output)).save('result', { action, deploymentId, status: 'failed', error: error instanceof Error ? error.message : 'validation failed' })
    throw error
  } finally { await telemetry.shutdown(); await journal.close() }
}

async function resolveValidationControlCli(configuredCli: string, output: string, cli: ReleaseManifest) {
  const compiledFile = join(dirname(resolve(output)), 'prepared/compiled.json')
  let preparedCli: string | undefined
  try {
    const info = await lstat(compiledFile)
    if (!info.isFile() || info.mode & 0o077) throw new Error('private prepared deployment specification required')
    const compiled = JSON.parse(await readFile(compiledFile, 'utf8')) as { controlCli?: { prefix?: string } }
    if (!compiled.controlCli?.prefix || !isAbsolute(compiled.controlCli.prefix)) throw new Error('prepared Control CLI prefix is missing')
    preparedCli = join(compiled.controlCli.prefix, 'node_modules/@icode-teams/component-control-cli/payload/icode-teams-control.js')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const executable = preparedCli ?? configuredCli
  if (digest(await readFile(executable)) !== cli.sha256) throw new Error('validation requires the frozen published Control CLI')
  return executable
}

async function validateEnvironmentWork(action: 'client' | 'business', releasesFile: string, configFile: string, deploymentId: string, output: string, testRetirementsFile?: string) {
  const config = await privateJson(configFile) as TestEditionInput & { root?: string; controlCli: string; controlConfig: string; context: string; bootstrapClientPlatform?: true; businessOperations?: BusinessOperation[]; businessCommand?: { executable: string; args: string[] }; clientRestartCommand?: { executable: string; args: string[] } }
  const feeds = validationFeeds(config)
  const releases = checkedServerReleases(await privateJson(releasesFile), Boolean(feeds))
  const products = assertProductReleases(await privateJson(`${releasesFile}.products.json`), releases, { allowExternalFeeds: Boolean(feeds) })
  const testRetirements = testRetirementsFile ? checkedPluginRetirements(await privateJson(testRetirementsFile), new Set(releases.map(item => item.componentId))) : []
  if (testRetirementsFile && (!config.testClient || testRetirements.some(item => item.host !== 'core'))) throw new Error('client retirements require fixed TEST validation')
  if (config.bootstrapClientPlatform !== undefined && config.bootstrapClientPlatform !== true) throw new Error('bootstrapClientPlatform must be explicitly true when supplied')
  if (!/^[a-f0-9]{64}$/.test(deploymentId) || (config.testClient ? config.root !== undefined : !config.root || !isAbsolute(config.root))) throw new Error('exact server deployment and dedicated installation required')
  const cli = releases.find(item => item.componentId === 'control-cli')!
  const controlCli = await resolveValidationControlCli(config.controlCli, output, cli)
  const control = new ControlCommandReader({ ...config, controlCli })
  const identity = await control.request<{ purpose: string; channel: string; origin: string; validationNodeIds?: string[] }>('/api/instance')
  let nodeId: string
  if (config.testClient) nodeId = validationNode(identity, config.testClient, true)
  else {
    const installation = await loadInstallation(config.root!, 'test')
    const environment = parseClientEnvironment(await readFile(join(config.root!, 'state/client.env'), 'utf8'))
    nodeId = validationNode(identity, { nodeId: environment.ICODE_NODE_ID!, origin: environment.ICODE_SERVER_URL!, instance: installation.binding.instance })
  }
  const journal = await mainTaskJournal(output), unlock = await acquireFileLock(join(output, '.validation.lock'))
  try {
    const binding = { action, products, selectionId: serverReleaseSelectionId(releases), deploymentId, nodeId, origin: identity.origin, ...(config.testEdition ? { testEdition: config.testEdition } : {}), ...(testRetirements.length ? { testRetirements } : {}) }
    const previous = await journal.read('binding')
    if (previous && !isDeepStrictEqual(previous, binding)) throw new Error('validation task belongs to another frozen selection or device')
    if (!previous) await journal.save('binding', binding)
    const execution = (await control.request<{ execution: StoredDeploymentExecution }>(`/api/deployments/${deploymentId}/record`)).execution
    if (!execution) throw new Error('original server deployment is missing')
    const server = await control.request<{ components: ComponentState[] }>('/api/server-overview?view=current')
    assertArchivedExecution(releases, execution, server.components, deploymentId)
    if (config.testEdition) assertTestInventory('server', releases, server.components)
    if (action === 'business') {
      let operations = await journal.read<BusinessOperation[]>('operations')
      if (!operations) {
        if (config.businessCommand) {
          if (await journal.read('business-command')) throw new Error('original business command outcome is unknown; inspect it and provide its operation identities without resubmission')
          if (!isAbsolute(config.businessCommand.executable) || !Array.isArray(config.businessCommand.args)) throw new Error('explicit business executable and arguments required')
          await journal.save('business-command', { status: 'started', command: config.businessCommand })
          try {
            const result = await promisify(execFile)(config.businessCommand.executable, config.businessCommand.args, { timeout: 600_000, maxBuffer: 4 * 1024 * 1024 })
            operations = JSON.parse(result.stdout) as BusinessOperation[]
          } catch (error) {
            await journal.save('business-command-failure', { error: error instanceof Error ? error.message : 'execution failed' })
            throw new Error('developer business command failed; inspect its private execution result')
          }
        } else operations = config.businessOperations
        if (!operations) throw new Error('developer businessOperations or businessCommand required')
        await journal.save('operations', operations)
      }
      const verified = await verifyArchivedBusiness(releases, deploymentId, nodeId, operations, control)
      const node = await waitForValidationClient(nodeId, control, { releases })
      if (config.testEdition) assertTestInventory('client', releases, node.components)
      const retirements = verifyTestRetirements(testRetirements, node.components)
      if (products.client && (node.productVersion?.releaseId !== products.client.id || node.productVersion.status !== 'verified')) throw new Error('business validation client application differs from frozen version')
      const result = { ...verified, products, ...(retirements.length ? { retirements } : {}), ...(node.productVersion ? { productVersion: node.productVersion } : {}) }
      await journal.save('result', result)
      return result
    }
    const policy = await control.request<EnvironmentPlugins>('/api/deployments/plugin-policy')
    assertValidationReleases(releases, policy)
    if (config.testEdition) assertEnvironmentComponentsAllowed(releases.map(item => item.componentId), policy, releases)
    const targets = releases.filter(item => ['core', 'resource'].includes(releaseHost(item.hostApi) ?? '')).map(({ componentId, version }) => ({ componentId, version }))
    if (!targets.some(item => item.componentId === 'client-core')) throw new Error('frozen dedicated client Core is missing')
    const node = await waitForValidationClient(nodeId, control, { readiness: 'online' })
    const legacy = config.bootstrapClientPlatform === true || await journal.read('legacy-platform-request') !== undefined
    const bootstrap = legacy ? await bootstrapValidationPlatform(releases, nodeId, control, journal) : undefined
    const saved = await journal.read<ClientUpdateResult>('selection')
    if (config.testEdition && config.testClient && !saved && !await journal.read('request')) {
      const history = await privateJson(`${releasesFile}.test-history.json`)
      if (history?.selectionId !== binding.selectionId || history?.deploymentId !== deploymentId || history?.origin !== config.testClient.origin
        || history?.nodeId !== nodeId || !Array.isArray(history?.entries)) throw new Error('verified TEST inventory belongs to another selection or device')
      const changes = testEditionChanges(releases, (bootstrap?.node ?? node).components, server.components, testRetirements, history.entries, Boolean(config.device))
      if (changes.length) {
        if (!config.device) throw new Error('restoring disabled TEST plugins requires the dedicated validation device')
        await applyDeviceChanges(config.device, config.testClient.origin, changes)
        await waitForValidationClient(nodeId, control, { readiness: 'online', changes })
        await journal.save('plugin-changes', changes)
      }
    }
    const request = await validationClientRequest(journal)
    const preview = saved ?? (await control.command<ClientUpdateResult>(['deployments', 'client-update-preview', '--validation',
      ...(testRetirements.length ? ['--test-retirements', testRetirementsFile!] : []), ...(products.client ? ['--product-release-id', products.client.id] : []),
      '--clients', nodeId, '--targets', targets.map(item => `${item.componentId}@${item.version}`).join(','), '--request-key', request.key, '--request-expires-at', request.expiresAt])).value
    if (preview.productRelease?.id !== products.client?.id) throw new Error('dedicated client product differs from frozen application version')
    if (!isDeepStrictEqual(preview.selection.testRetirements ?? [], testRetirements)) throw new Error('dedicated client preview lost frozen TEST retirements')
    if (!saved) await journal.save('selection', preview)
    const verified = await completeArchivedClient(releases, nodeId, preview, control, async target => {
      const command = config.clientRestartCommand
      if (!command || !isAbsolute(command.executable) || !Array.isArray(command.args) || command.args.some(value => typeof value !== 'string')) throw new Error('explicit dedicated clientRestartCommand required after preparation')
      const restartKey = target.revision > 1 ? `client-restart-${target.revision}` : 'client-restart'
      const previous = await journal.read<{ targetId: string; nodeId: string; status: string }>(restartKey)
      if (previous) {
        if (previous.targetId !== target.targetId || previous.nodeId !== nodeId || previous.status !== 'acknowledged') throw new Error('original client restart outcome is unknown; inspect the dedicated device without resubmission')
        return
      }
      await journal.save(restartKey, { ...target, status: 'started' })
      const output = await promisify(execFile)(command.executable, command.args, { timeout: 120_000, maxBuffer: 1024 * 1024,
        env: { ...process.env, ICODE_VALIDATION_NODE_ID: nodeId, ICODE_VALIDATION_TARGET_ID: target.targetId } })
      const acknowledgement = JSON.parse(output.stdout) as { accepted?: boolean; nodeId?: string; targetId?: string }
      if (acknowledgement.accepted !== true || acknowledgement.nodeId !== nodeId || acknowledgement.targetId !== target.targetId) throw new Error('dedicated client restart acknowledgement differs')
      await journal.save(restartKey, { ...target, status: 'acknowledged' })
    })
    if (config.testEdition) assertTestInventory('client', releases, verified.components)
    const retirements = verifyTestRetirements(testRetirements, verified.components)
    const receipt = { ...binding, status: 'verified', clientDeploymentId: preview.id, ...(bootstrap ? { legacyPlatformDeploymentId: bootstrap.deploymentId } : {}), ...(retirements.length ? { retirements } : {}), ...verified }
    await journal.save('result', receipt)
    return receipt
  } catch (error) {
    await journal.save('result', { selectionId: serverReleaseSelectionId(releases), deploymentId, status: 'failed', error: error instanceof Error ? error.message : 'validation failed' })
    throw error
  } finally { await unlock() }
}

export async function completeArchivedClient(releases: ReleaseManifest[], nodeId: string, preview: ClientUpdateResult, control: Pick<ControlCommandReader, 'request' | 'command'>,
  restart?: (target: { nodeId: string; targetId: string; revision: number }) => Promise<void>, options: { timeoutMs?: number; pollIntervalMs?: number } = {}) {
  const targets = releases.filter(item => ['core', 'resource'].includes(releaseHost(item.hostApi) ?? ''))
  const selected = targets.map(({ componentId, version }) => ({ componentId, version }))
  const assertSelection = (result: ClientUpdateResult) => {
    if (result.id !== preview.id || result.selection.validation !== true || !isDeepStrictEqual(result.selection.nodeIds, [nodeId])
      || !isDeepStrictEqual(result.selection.targets, selected) || result.releaseSnapshotId !== preview.releaseSnapshotId
      || result.catalogRevision !== preview.catalogRevision || !isDeepStrictEqual(result.selection, preview.selection)
      || !isDeepStrictEqual(result.productRelease, preview.productRelease) || !isDeepStrictEqual(result.releases, preview.releases) || result.devices.length !== 1 || result.devices[0]!.nodeId !== nodeId) throw new Error('dedicated client target differs from its frozen selection')
    for (const release of targets) if (!result.releases.some(ref => ref.componentId === release.componentId && ref.version === release.version
      && ref.sha256 === release.sha256 && ref.metadataSha256 === releaseMetadataSha256(release))) throw new Error(`dedicated client target publication differs: ${release.componentId}`)
    if (result.releases.some(ref => !releases.some(release => ref.componentId === release.componentId && ref.version === release.version
      && ref.sha256 === release.sha256 && ref.metadataSha256 === releaseMetadataSha256(release)))) throw new Error('dedicated client target contains an unarchived release')
    const device = result.devices[0]!
    if (['failed', 'rolled-back', 'cancelled', 'superseded', 'rejected'].includes(device.status)) throw new Error(`original dedicated client update requires recovery: ${device.error ?? device.status}`)
    return device
  }
  let result = preview
  let restartedTargetId: string | undefined
  let activation: { targetId: string; revision: number; deferred: boolean } | undefined
  const deadline = Date.now() + (options.timeoutMs ?? 600_000)
  while (true) {
    const device = assertSelection(result)
    const hasDeferred = Boolean(device.deferredExternalFeeds?.length)
    if (device.targetId) {
      if (!Number.isSafeInteger(device.revision) || device.revision! < 1) throw new Error('invalid dedicated client target revision')
      const identity = { targetId: device.targetId, revision: device.revision!, deferred: hasDeferred }
      if (activation) {
        const sameHop = activation.targetId === identity.targetId && activation.revision === identity.revision
        const nextTwoHop = activation.deferred && identity.revision > activation.revision && identity.targetId !== activation.targetId
        if (!sameHop && !nextTwoHop) throw new Error('original dedicated client target identity changed')
      }
      activation = identity
    }
    if (device.status === 'applied' || device.status === 'already-target') {
      const actual = await waitForValidationClient(nodeId, control, { releases, timeoutMs: Math.min(60_000, Math.max(0, deadline - Date.now())), pollIntervalMs: options.pollIntervalMs })
      assertArchivedClient(releases, actual)
      if (preview.productRelease && (actual.productVersion?.releaseId !== preview.productRelease.id || actual.productVersion.status !== 'verified' || actual.productVersion.deploymentId !== device.targetId)) throw new Error('dedicated client did not adopt its frozen application version')
      return { outcome: device.status === 'already-target' ? 'already-target' : 'completed', targetId: device.targetId, ...(actual.productVersion ? { productVersion: actual.productVersion } : {}), components: actual.components }
    }
    if (!result.authorizedAt) {
      result = (await control.command<ClientUpdateResult>(['deployments', 'client-update', '--id', preview.id, '--start'])).value
      if (!result.authorizedAt) throw new Error('dedicated client update authorization was not acknowledged')
      continue
    }
    if (device.status === 'prepared' && restartedTargetId !== device.targetId) {
      if (!restart || !device.targetId || !Number.isSafeInteger(device.revision) || device.revision! < 1) throw new Error('explicit dedicated client restart and exact prepared target required')
      await restart({ nodeId, targetId: device.targetId, revision: device.revision! })
      restartedTargetId = device.targetId
    }
    if (Date.now() >= deadline) throw new Error('dedicated client update is not applied; continue querying the original target')
    await new Promise(resolve => setTimeout(resolve, options.pollIntervalMs ?? 2000))
    result = (await control.command<ClientUpdateResult>(['deployments', 'client-update', '--id', preview.id])).value
  }
}

export async function freezeEnvironmentValidation(releasesFile: string, configFile: string, deploymentId: string, output: string) {
  const config = await privateJson(configFile) as TestEditionInput & { controlCli: string; controlConfig: string; context: string; registryConfig: string; testClient: TestValidationDevice }
  const feeds = validationFeeds(config)
  const input = checkedServerReleases(await privateJson(releasesFile), Boolean(feeds))
  const products = assertProductReleases(await privateJson(`${releasesFile}.products.json`), input, { allowExternalFeeds: Boolean(feeds) })
  if (digest(await readFile(config.controlCli)) !== input.find(item => item.componentId === 'control-cli')!.sha256) throw new Error('validation requires the frozen published Control CLI')
  const control = new ControlCommandReader(config)
  validationNode(await control.request('/api/instance'), config.testClient, true)
  if (!/^[a-f0-9]{64}$/.test(deploymentId)) throw new Error('original server deployment required')
  const execution = (await control.request<{ execution: StoredDeploymentExecution }>(`/api/deployments/${deploymentId}/record`)).execution
  if (!execution) throw new Error('original server deployment is missing')
  await mainTaskJournal(output)
  const operations = operationJournal(join(output, 'operations'))
  const telemetry = setupTelemetry({ serviceName: 'environment-validation-freeze', record: record => operations.record(record) })
  try {
    return await telemetry.observe.run('environment.validation.freeze', { deploymentId }, async operation => {
    const { registry } = await npmRegistryArguments(['--registry-config', config.registryConfig], telemetry.observe)
    if (!registry) throw new Error('explicit validation registry required')
    const targets = [...input, ...execution.plan.hosts.filter(host => host.role === 'server').flatMap(host => host.components.filter(item => item.enabled).map(item => item.release))]
    let components: ComponentState[] = []
    if (config.testEdition && config.device) {
      const node = (await control.request<ClientState[]>('/api/nodes')).find(item => item.id === config.testClient.nodeId)
      if (!node) throw new Error('dedicated client is missing')
      components = node.components
    }
    const { catalog, history } = await validationArchive(registry, targets, components, config, config.testFeedCache ?? join(output, 'feed-cache'))
    const releases = validationReleases(input, execution, catalog, Boolean(feeds))
    if (config.testEdition && releases.length !== input.length) throw new Error('TEST server plan includes components outside the selected edition')
    assertArchivedExecution(releases, execution, (await control.request<{ components: ComponentState[] }>('/api/server-overview?view=current')).components, deploymentId)
    const result = await retainValidationInventory(output, releases, products, { deploymentId, nodeId: config.testClient.nodeId, origin: config.testClient.origin }, history, Boolean(feeds))
    operation.result({ selectionId: result.selectionId, status: 'frozen' })
    return result
    })
  } finally { await telemetry.shutdown(); await operations.close() }
}

export async function retainValidationInventory(output: string, releases: ReleaseManifest[], products: ProductReleases, identity: { deploymentId: string; nodeId: string; origin: string }, history?: TestHistory[], allowExternalFeeds = false) {
  assertProductReleases(products, releases, { allowExternalFeeds })
  const journal = await mainTaskJournal(output), unlock = await acquireFileLock(join(output, '.validation.lock'))
  try {
    const binding = { action: 'freeze', products, ...identity, selectionId: serverReleaseSelectionId(releases) }
    const bound = await journal.read('binding')
    if (bound && !isDeepStrictEqual(bound, binding)) throw new Error('validation inventory belongs to another deployment or device')
    if (!bound) await journal.save('binding', binding)
    const previous = await journal.read('releases')
    if (previous && !isDeepStrictEqual(previous, releases)) throw new Error('validation inventory is already frozen with different input')
    if (!previous) await journal.save('releases', releases)
    await atomicWrite(join(output, 'releases.json.products.json'), JSON.stringify(products), 0o600)
    if (history) await atomicWrite(join(output, 'releases.json.test-history.json'), JSON.stringify({ ...identity, selectionId: binding.selectionId, entries: history }), 0o600)
    return { selectionId: binding.selectionId, deploymentId: identity.deploymentId, releasesFile: join(output, 'releases.json') }
  } finally { await unlock() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, releases, config, deploymentId, output] = process.argv.slice(2)
  if (!['freeze', 'client', 'business'].includes(action!) || !releases || !config || !deploymentId || !output) throw new Error('usage: environment-validation.ts freeze|client|business RELEASES PRIVATE_CONFIG DEPLOYMENT_ID OUTPUT')
  console.log(JSON.stringify(action === 'freeze' ? await freezeEnvironmentValidation(releases, config, deploymentId, output) : await validateEnvironment(action as 'client' | 'business', releases, config, deploymentId, output)))
}
