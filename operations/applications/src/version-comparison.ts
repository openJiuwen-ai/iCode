// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InstancePurpose } from '../deployment/contracts/deployment-policy.js'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ReleaseCatalogSnapshot } from '../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { ComparedClient, ComparedEnvironment, ComparedInstallation, ComparedRelease, SourceComparisonSnapshot, VersionComparisonOptions, VersionComparisonReadState, VersionComparisonSnapshot } from '../../../engineering/release/contracts/version-comparison.js'
import { eligibleCatalogReleases } from '../../../engineering/release/src/npm-release-catalog.js'
import { compareReleaseVersions } from '../../../engineering/release/contracts/release-versions.js'
import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { NodeState } from '../../devices/contracts/device.js'

export const versionComparisonComponents = [
  { componentId: 'control-host', name: 'Control Host', role: 'server' },
  { componentId: 'business-host', name: 'Business Host', role: 'server' },
  { componentId: 'client-daemon', name: 'Client Daemon', role: 'client' },
  { componentId: 'client-core', name: 'Client Core', role: 'client' },
  { componentId: 'client-web-gateway', name: 'Client Web Gateway', role: 'client' },
  { componentId: 'client-ui', name: 'Client UI', role: 'client' },
  { componentId: 'client-cli', name: 'Client CLI', role: 'client' },
  { componentId: 'client-installer', name: 'Client Installer', role: 'client' },
  { componentId: 'control-cli', name: 'Control CLI', role: 'tool' },
] as const

const sha = (value: unknown, length = 64): value is string => typeof value === 'string' && new RegExp(`^[a-f0-9]{${length}}$`).test(value)
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const date = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value))
const health = (value: unknown): value is ComponentState['health'] => ['healthy', 'pending', 'critical', 'offline'].includes(String(value))
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function checkedVersionComparisonOptions(options: VersionComparisonOptions = {}): VersionComparisonOptions {
  if (!options || Object.keys(options).some(key => !['sourceFile', 'collector', 'otherEnvironment'].includes(key))) throw new Error('invalid version comparison options')
  if (options.sourceFile !== undefined && (typeof options.sourceFile !== 'string' || !isAbsolute(options.sourceFile))) throw new Error('version comparison sourceFile must be an absolute path')
  if (options.collector !== undefined) {
    const collector = options.collector
    if (!options.sourceFile || !collector || typeof collector.url !== 'string' || typeof collector.tokenFile !== 'string' || !isAbsolute(collector.tokenFile)
      || !validComparisonBranch(collector.branch) || !Number.isSafeInteger(collector.intervalMs) || collector.intervalMs < 60_000) throw new Error('version comparison collector requires sourceFile, URL, absolute tokenFile, branch and intervalMs >= 60000')
    const url = new URL(collector.url)
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('version comparison collector must be an HTTPS origin or loopback HTTP origin')
  }
  if (options.otherEnvironment !== undefined) {
    const remote = options.otherEnvironment
    if (!remote || Object.keys(remote).some(key => !['purpose', 'url', 'tokenFile'].includes(key)) || !['dev', 'main', 'prod'].includes(remote.purpose) || typeof remote.url !== 'string' || typeof remote.tokenFile !== 'string' || !isAbsolute(remote.tokenFile)) throw new Error('version comparison remote URL and absolute token file are required together')
    const url = new URL(remote.url)
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('version comparison remote must be an HTTPS origin or loopback HTTP origin')
  }
  return options
}

export function validComparisonBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) && !branch.includes('..') && !branch.includes('//') && !branch.endsWith('/')
}

export function sourceComparisonFile(options: VersionComparisonOptions, branch: string): string {
  if (!options.sourceFile) throw new Error('source comparison file is not configured')
  return options.collector && branch !== options.collector.branch
    ? `${options.sourceFile}.${createHash('sha256').update(branch).digest('hex')}.json` : options.sourceFile
}

export function checkedSourceComparison(value: unknown, branch: string, catalog: ReleaseCatalogSnapshot, latest: Map<string, ReleaseManifest>): SourceComparisonSnapshot {
  if (!record(value) || value.schemaVersion !== 1 || typeof value.branch !== 'string' || !date(value.collectedAt) || !sha(value.commit, 40) || !Array.isArray(value.components)
    || value.analyzerRulesSha256 !== undefined && !sha(value.analyzerRulesSha256)
    || value.catalogRevision !== undefined && !sha(value.catalogRevision)
    || value.repositoryIdentity !== undefined && (typeof value.repositoryIdentity !== 'string' || value.repositoryIdentity.length > 512)) throw new Error('源码比较快照格式或身份无效，请重新采集')
  if (value.branch !== branch) throw new Error('尚无当前分支的源码比较快照，请重新采集')
  if (value.catalogRevision !== undefined && value.catalogRevision !== catalog.revision) throw new Error('发布目录已更新，源码比较快照已过期，请重新采集或等待自动采集')
  const ids = new Set<string>()
  for (const item of value.components) {
    if (!record(item) || typeof item.componentId !== 'string' || !versionComparisonComponents.some(component => component.componentId === item.componentId)
      || ids.has(item.componentId) || !record(item.baseline) || typeof item.baseline.version !== 'string' || !sha(item.baseline.commit, 40) || !sha(item.baseline.sha256)
      || !sha(item.inputSha256) || !sha(item.baselineInputSha256) || !['same', 'changed'].includes(String(item.status))
      || (item.status === 'same') !== (item.inputSha256 === item.baselineInputSha256)
      || !Array.isArray(item.changedFiles) || item.changedFiles.some(file => typeof file !== 'string' || !file || file.length > 1024 || file.includes('\0'))
      || item.status === 'same' && item.changedFiles.length > 0) throw new Error('source component comparison is invalid')
    ids.add(item.componentId)
    const release = latest.get(item.componentId)
    if (!release || release.version !== item.baseline.version || release.sha256 !== item.baseline.sha256 || release.source?.commit !== item.baseline.commit) throw new Error(`source comparison baseline no longer matches latest artifact: ${item.componentId}`)
  }
  return value as unknown as SourceComparisonSnapshot
}

function projectedRelease(release: ReleaseManifest): ComparedRelease {
  if (!sha(release.sha256)) throw new Error('comparison artifact digest is invalid')
  compareReleaseVersions(release.version, release.version)
  if (release.source && (!sha(release.source.commit, 40) || typeof release.source.ref !== 'string'
    || release.source.buildNumber !== undefined && typeof release.source.buildNumber !== 'string'
    || release.source.workflowUrl !== undefined && typeof release.source.workflowUrl !== 'string')) throw new Error('comparison artifact source is invalid')
  if (release.builtAt !== undefined && !date(release.builtAt)) throw new Error('comparison artifact build time is invalid')
  return { version: release.version, sha256: release.sha256, ...(release.source ? { source: { ...release.source } } : {}), ...(release.builtAt ? { builtAt: release.builtAt } : {}) }
}

export function latestComparisonReleases(catalog: ReleaseCatalogSnapshot, channel: 'test' | 'prod') {
  const result = new Map<string, ReleaseManifest>()
  for (const release of eligibleCatalogReleases(catalog, channel)) {
    if (!versionComparisonComponents.some(component => component.componentId === release.componentId)) continue
    projectedRelease(release)
    const old = result.get(release.componentId)
    if (!old || compareReleaseVersions(release.version, old.version) > 0) result.set(release.componentId, release)
  }
  return result
}

export function comparedInstallation(componentId: string, component: ComponentState | undefined, catalog?: ReleaseCatalogSnapshot): ComparedInstallation {
  if (!component) return { componentId, identity: 'unreported', message: '组件未上报' }
  const result: ComparedInstallation = { componentId, version: component.version, health: component.health, identity: 'unknown' }
  const explain = (detail: string) => component.lastError ? `运行错误：${component.lastError}；${detail}` : detail
  if (component.version === 'development' || /(?:^|[-.])dev(?:elopment)?(?:[.-]|$)/i.test(component.version)) return { ...result, identity: 'development', message: explain('开发版本，无法确定发布 commit') }
  const digest = component.installation?.artifactSha256
  if (digest) result.sha256 = digest
  if (component.installation && component.installation.version !== component.version) return { ...result, message: explain('上报版本与安装身份不一致') }
  if (!catalog) return { ...result, message: explain('制品目录不可用，commit 未核验') }
  const release = catalog.releases[componentId]?.[component.version] as ReleaseManifest | undefined
  if (!release) return { ...result, message: explain('上报版本没有对应的发布制品') }
  if (digest !== undefined && (!sha(digest) || digest !== release.sha256)) return { ...result, message: explain('安装制品摘要与发布目录不一致') }
  if (!release.source || !sha(release.source.commit, 40)) return { ...result, message: explain('制品未提供有效的源码 commit') }
  return { ...result, commit: release.source.commit, identity: digest ? 'artifact-map' : 'version-map', message: explain(digest ? 'commit 由版本和制品摘要映射' : 'commit 仅按上报版本映射，设备未上报制品摘要') }
}

function checkedComponents(value: unknown): ComponentState[] {
  if (!Array.isArray(value) || value.some(item => !record(item) || typeof item.id !== 'string' || typeof item.version !== 'string' || !health(item.health)
    || item.installation !== undefined && (!record(item.installation) || typeof item.installation.version !== 'string'
      || item.installation.artifactSha256 !== undefined && typeof item.installation.artifactSha256 !== 'string'))
    || new Set(value.map(item => item.id)).size !== value.length) throw new Error('invalid environment component response')
  return value as ComponentState[]
}

function checkedNodes(value: unknown): NodeState[] {
  if (!Array.isArray(value) || value.some(item => !record(item) || typeof item.id !== 'string' || typeof item.hostname !== 'string' || typeof item.platform !== 'string'
    || !health(item.health) || !date(item.lastSeenAt)) || new Set(value.map(item => item.id)).size !== value.length) throw new Error('invalid environment client response')
  for (const node of value) checkedComponents(node.components)
  return value as NodeState[]
}

type Read<T> = VersionComparisonReadState & { value?: T }
interface EnvironmentRead { server: Read<ComponentState[]>; clients: Read<NodeState[]> }

export interface VersionComparisonCapabilities {
  currentEnvironment: 'test' | 'prod'
  currentPurpose?: InstancePurpose
  options?: VersionComparisonOptions
  catalog(): Promise<ReleaseCatalogSnapshot | undefined>
  serverComponents(): Promise<ComponentState[]>
  publicNodes(): Promise<NodeState[]>
  observe: ObserveService
  now(): number
  runCollection?(work: () => Promise<void>): Promise<void>
  logError?(branch: string, message: string): void
}

export function createVersionComparison(capabilities: VersionComparisonCapabilities) {
  const options = checkedVersionComparisonOptions(capabilities.options)
  const purpose = capabilities.currentPurpose ?? (capabilities.currentEnvironment === 'test' ? 'dev' : 'prod')
  if ((purpose === 'prod') !== (capabilities.currentEnvironment === 'prod') || options.otherEnvironment?.purpose === purpose) throw new Error('comparison instance purpose conflicts')
  const now = () => new Date(capabilities.now()).toISOString()
  const read = async <T>(name: string, work: () => Promise<T>): Promise<Read<T>> => {
    try {
      const value = await capabilities.observe.run('control.version-comparison.source', { source: name }, work)
      return { status: 'ready', collectedAt: now(), value }
    }
    catch (error) { return { status: 'error', collectedAt: now(), message: message(error) } }
  }
  const unconfigured = (detail: string): VersionComparisonReadState => ({ status: 'unconfigured', collectedAt: now(), message: detail })
  const current = async (): Promise<EnvironmentRead> => {
    const [server, clients] = await Promise.all([
      read('current-server', async () => checkedComponents(await capabilities.serverComponents())),
      read('current-clients', async () => checkedNodes(await capabilities.publicNodes())),
    ])
    return { server, clients }
  }
  const other = async (): Promise<EnvironmentRead> => {
    if (!options.otherEnvironment) return { server: unconfigured('未配置另一环境 Control'), clients: unconfigured('未配置另一环境 Control') }
    const remote = options.otherEnvironment
    const token = await read('remote-credential', async () => {
      const value = (await readFile(remote.tokenFile, 'utf8')).trim()
      if (!value || /[\r\n]/.test(value)) throw new Error('remote Control token file is empty or invalid')
      return value
    })
    if (token.status !== 'ready') return { server: { status: token.status, collectedAt: token.collectedAt, message: token.message }, clients: { status: token.status, collectedAt: token.collectedAt, message: token.message } }
    const get = async (path: string): Promise<unknown> => {
      const response = await fetch(new URL(path, remote.url), { headers: { authorization: `Bearer ${token.value}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`remote Control read failed (${response.status})`)
      return response.json()
    }
    const identity = await read('remote-instance', async () => {
      const value = await get('/api/instance')
      if (!record(value) || value.purpose !== remote.purpose || value.channel !== (remote.purpose === 'prod' ? 'prod' : 'test')) throw new Error('remote instance purpose differs from configuration')
      return value
    })
    if (identity.status !== 'ready') { const state = { status: identity.status, collectedAt: identity.collectedAt, message: identity.message }; return { server: state, clients: state } }
    const [server, clients] = await Promise.all([
      read('remote-server', async () => { const value = await get('/api/server-overview?view=platform'); if (!record(value)) throw new Error('invalid remote server response'); return checkedComponents(value.components) }),
      read('remote-clients', async () => checkedNodes(await get('/api/nodes'))),
    ])
    return { server, clients }
  }
  const environment = (input: EnvironmentRead, selected: string[], catalog?: ReleaseCatalogSnapshot): ComparedEnvironment => {
    const client = (node: NodeState): ComparedClient => ({ id: node.id, hostname: node.hostname, platform: node.platform, health: node.health, lastSeenAt: node.lastSeenAt,
      components: versionComparisonComponents.filter(item => item.role === 'client').map(item => comparedInstallation(item.componentId, node.components.find(component => component.id === item.componentId), catalog)) })
    const state = ({ value: _, ...state }: Read<unknown>) => state
    return { status: input.server.status === 'ready' && input.clients.status === 'ready' ? 'ready' : input.server.status === 'unconfigured' && input.clients.status === 'unconfigured' ? 'unconfigured' : 'error', collectedAt: now(),
      server: { ...state(input.server), components: input.server.value ? versionComparisonComponents.filter(item => item.role === 'server').map(item => comparedInstallation(item.componentId, input.server.value!.find(component => component.id === item.componentId), catalog)) : [] },
      clients: { ...state(input.clients), available: (input.clients.value ?? []).map(node => ({ id: node.id, hostname: node.hostname, platform: node.platform, health: node.health, lastSeenAt: node.lastSeenAt })),
        selected: (input.clients.value ?? []).filter(node => selected.includes(node.id)).map(client), missingNodeIds: input.clients.value ? selected.filter(id => !input.clients.value!.some(node => node.id === id)) : [] } }
  }
  return async (branch: string, selectedNodeIds: string[]): Promise<VersionComparisonSnapshot> => {
    const [catalogRead, local, remote, sourceRead] = await Promise.all([
      read('catalog', async () => { const catalog = await capabilities.catalog(); return catalog ? { catalog, latest: latestComparisonReleases(catalog, 'test'), formal: latestComparisonReleases(catalog, 'prod') } : undefined }),
      current(), other(),
      options.sourceFile ? read('repository', async () => { const bytes = await readFile(sourceComparisonFile(options, branch)); if (bytes.length > 4 * 1024 * 1024) throw new Error('source comparison snapshot exceeds size limit'); return JSON.parse(bytes.toString('utf8')) as unknown }) : Promise.resolve({ ...unconfigured('尚未配置代码仓构建输入比较快照') } as Read<unknown>),
    ])
    const data = catalogRead.value
    const catalog: VersionComparisonSnapshot['catalog'] = catalogRead.status === 'ready' && !data ? unconfigured('发布目录未配置') : { status: catalogRead.status, collectedAt: catalogRead.collectedAt, ...(catalogRead.message ? { message: catalogRead.message } : {}), ...(data ? { revision: data.catalog.revision } : {}) }
    let source: VersionComparisonSnapshot['source'] = { status: sourceRead.status, collectedAt: sourceRead.collectedAt, ...(sourceRead.message ? { message: sourceRead.message } : {}) }
    if (sourceRead.status === 'ready') {
      const checked = await read('repository-validation', async () => {
        if (!data) throw new Error('发布目录不可用，无法核验源码比较基线')
        return checkedSourceComparison(sourceRead.value, branch, data.catalog, data.latest)
      })
      source = { status: checked.status, collectedAt: checked.value?.collectedAt ?? checked.collectedAt, ...(checked.message ? { message: checked.message } : {}), ...(checked.value ? { snapshot: checked.value } : {}) }
    }
    const localEnvironment = environment(local, selectedNodeIds, data?.catalog), remoteEnvironment = environment(remote, selectedNodeIds, data?.catalog)
    const result: VersionComparisonSnapshot = { schemaVersion: 2, collectedAt: now(), branch, currentEnvironment: capabilities.currentEnvironment, currentPurpose: purpose, selectedNodeIds,
      collection: { status: 'unconfigured' },
      catalog, source, components: versionComparisonComponents.map(item => ({ ...item, ...(data?.latest.has(item.componentId) ? { latest: projectedRelease(data.latest.get(item.componentId)!) } : {}),
        ...(data?.formal.has(item.componentId) ? { formal: projectedRelease(data.formal.get(item.componentId)!) } : {}),
        ...(source.snapshot?.components.find(component => component.componentId === item.componentId) ? { comparison: source.snapshot.components.find(component => component.componentId === item.componentId)! } : {}) })),
      environments: { dev: environment({ server: unconfigured('dev 未配置'), clients: unconfigured('dev 未配置') }, []), main: environment({ server: unconfigured('main 未配置'), clients: unconfigured('main 未配置') }, []), prod: environment({ server: unconfigured('prod 未配置'), clients: unconfigured('prod 未配置') }, []), [purpose]: localEnvironment, ...(options.otherEnvironment ? { [options.otherEnvironment.purpose]: remoteEnvironment } : {}) } }
    capabilities.observe.event('control.version-comparison.read', { branch, catalog: catalog.status, source: source.status, purpose, dev: result.environments.dev.status, main: result.environments.main.status, prod: result.environments.prod.status, selectedClients: selectedNodeIds.length, components: result.components.length })
    return result
  }
}
