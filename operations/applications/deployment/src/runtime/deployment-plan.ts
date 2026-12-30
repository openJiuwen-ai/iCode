// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { assertDeploymentCandidateRelease } from '../candidate-admission.js'
import type { DeploymentCompatibilityWarning } from '../../contracts/deployment-compatibility.js'
import type { ComponentDependency } from '../../../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { DeploymentBaseline, FrozenDeploymentPlan, FrozenHostPlan } from '../../contracts/deployment-plan.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { checkReleaseUiMetadata, checkUiHostCompatibility, uiApiHostIdsFor } from '../../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility, checkReleaseClientHostContracts } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { latestComponentReleases, releaseHost, type ReleaseReference } from '../../../../../engineering/release/contracts/release-dependencies.js'

import { clientBootstrapContract } from '../../../../../engineering/release/contracts/client-install.js'
import { clientReleaseSupportsPlatform } from '../../../../../framework/client/installation/src/install-plan.js'
import { clientUpgradeSkipReason, retainedPlatformProvider } from './deployment-isolation.js'

const isHostComponent = (release: ReleaseManifest) => release.componentId === 'control-host' || release.componentId === 'business-host'
const roleOf = (release: ReleaseManifest) => isHostComponent(release) || releaseHost(release.hostApi) === 'service' ? 'server' : 'client'
const knownServiceHostApis = new Set(['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'])
const supportedLocalPluginHostApis = new Set(clientBootstrapContract.hostApis.filter(api => api !== 'skill-v1'))

function assertRetainedLocalPluginsCompatible(
  baseline: DeploymentBaseline,
  host: Pick<FrozenHostPlan, 'nodeId' | 'role' | 'isolated' | 'components'>,
  server: Pick<FrozenHostPlan, 'nodeId' | 'role' | 'isolated' | 'components'>,
  explicitTargetIds: ReadonlySet<string>,
): void {
  if (!baseline.localPlugins?.length) return
  const enabledHostReleases = host.components.filter(item => item.enabled).map(item => item.release)
  for (const local of baseline.localPlugins) {
    if (explicitTargetIds.has(local.componentId)) {
      throw new Error(`本地插件 ${local.componentId}@${local.version} 不能通过官方推送覆盖升级，请先卸载本地插件`)
    }
    checkInstallation(local.installation)
    const dependencies = checkedCatalogDependencyDeclarations(local.dependencies, local.componentId)
    if (!local.enabled) continue
    if (local.hostApi !== undefined && !supportedLocalPluginHostApis.has(local.hostApi)) {
      throw new Error(`本地插件 ${local.componentId}@${local.version} 声明的 hostApi (${local.hostApi}) 与目标版本不兼容`)
    }
    if (local.uiApi !== undefined && Number(local.uiApi) >= 5) {
      try {
        checkUiHostCompatibility([
          ...enabledHostReleases,
          { componentId: local.componentId, version: local.version, hostApi: local.hostApi ?? '6', uiApi: local.uiApi },
        ])
      } catch (error) {
        throw new Error(`本地插件 ${local.componentId}@${local.version} 与目标版本不兼容：${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }
    for (const dependency of dependencies) {
      const provider = dependency.host === 'service' ? server : host
      const actual = provider.components.find(member => member.release.componentId === dependency.componentId)
      const retained = retainedPlatformProvider(provider, dependency.componentId)
      const expectedHost = dependency.host ?? 'core'
      if (dependency.optional && !actual?.enabled && !retained?.installation.enabled) continue
      if (retained?.installation.enabled && dependencySatisfied(retained.installation.version, dependency.range) && expectedHost === 'core') continue
      if (actual?.enabled && dependencySatisfied(actual.release.version, dependency.range) && releaseHost(actual.release.hostApi) === expectedHost) continue
      throw new Error(`本地插件 ${local.componentId}@${local.version} 依赖与目标版本不兼容：需要 ${dependency.componentId}@${dependency.range}，目标版本为 ${actual?.release.version ?? retained?.installation.version ?? 'missing'}`)
    }
  }
}
function assertDeployableReleaseMetadata(release: ReleaseManifest): void {
  if (isHostComponent(release)) {
    if (release.hostApi !== 'server-host-v1') throw new Error(`unsupported Host API: ${release.componentId}/${release.hostApi ?? 'missing'}`)
  } else if (!releaseHost(release.hostApi)) {
    throw new Error(`unsupported host API: ${release.componentId}/${release.hostApi ?? 'missing'}`)
  }
  checkReleaseUiMetadata(release)
  checkReleaseClientHostContracts(release)
  if (release.tools?.length && !knownServiceHostApis.has(release.hostApi)) {
    throw new Error(`declared tools are supported only by Service feature components: ${release.componentId}/${release.hostApi}`)
  }
}
const referenceKey = (release: ReleaseReference) => `${release.componentId}@${release.version}`

export function deploymentPlanId(value: Omit<FrozenDeploymentPlan, 'id'>): string {
  return sha256(Buffer.from(JSON.stringify(value)))
}

export function hostPreparationId(plan: FrozenDeploymentPlan, nodeId: string): string {
  const host = plan.hosts.find(item => item.nodeId === nodeId)
  if (!host) throw new Error(`device not in deployment plan: ${nodeId}`)
  return sha256(Buffer.from(JSON.stringify({ planId: plan.id, host })))
}

export function hostTransactionComponents(host: FrozenHostPlan): FrozenHostPlan['components'] {
  if (host.transactionComponentIds === undefined) return host.components
  const ids = new Set(host.transactionComponentIds)
  if (ids.size !== host.transactionComponentIds.length || host.transactionComponentIds.some(id => typeof id !== 'string' || !id)
    || host.components.some(item => item.change && !ids.has(item.release.componentId))
    || [...ids].some(id => !host.components.some(item => item.release.componentId === id))) throw new Error(`invalid frozen host transaction scope: ${host.nodeId}`)
  return host.components.filter(item => ids.has(item.release.componentId))
}

export function hostTransactionOwnsWholeHost(host: FrozenHostPlan): boolean {
  return host.transactionComponentIds === undefined || host.components.some(item => item.change
    && item.release.componentId === 'client-core')
}

export function hostRequiredComponents(host: FrozenHostPlan): FrozenHostPlan['components'] {
  if (host.transactionComponentIds === undefined) return host.components
  if (host.validationMode === 'version') return hostTransactionComponents(host)
  if (!host.components.some(item => item.change && item.release.componentId === 'client-core')) return hostTransactionComponents(host)
  const required = new Set<string>(), pending = host.components.filter(item => item.change && item.enabled)
  while (pending.length) {
    const item = pending.pop()!
    if (required.has(item.release.componentId)) continue
    required.add(item.release.componentId)
    for (const dependency of checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)) {
      if (dependency.host === 'service') continue
      const provider = host.components.find(member => member.release.componentId === dependency.componentId)
      if (!provider?.enabled && dependency.optional) continue
      if (!provider?.enabled) throw new Error(`required local deployment provider is missing: ${dependency.componentId}`)
      pending.push(provider)
    }
  }
  return host.components.filter(item => required.has(item.release.componentId))
}

function versionUpgradePlan(input: Parameters<typeof analyzeDeploymentPlan>[0]): ReturnType<typeof analyzeDeploymentPlan> {
  if (input.scope !== 'client') throw new Error('version validation is limited to client upgrades')
  const exact = new Map(input.releases.map(release => [referenceKey(release), release]))
  const selected = new Set(input.nodeIds)
  const hosts: FrozenHostPlan[] = [{ nodeId: 'server', role: 'server', requiresConfirmation: false, transactionComponentIds: [], components: [] }]
  for (const baseline of input.baselines.filter(host => host.role === 'client' && selected.has(host.nodeId))) {
    const latest = new Map(latestComponentReleases(input.releases.filter(release => roleOf(release) === 'client'
      && (!baseline.platform || clientReleaseSupportsPlatform(release, baseline.platform))), compareReleaseVersions).map(release => [release.componentId, release]))
    const installed = new Map<string, { installation: NonNullable<DeploymentBaseline['components'][number]['installation']>; release?: ReleaseManifest }>()
    for (const item of baseline.components) installed.set(item.release.componentId, { installation: item.installation, release: item.release })
    for (const item of baseline.unrecorded ?? []) installed.set(item.componentId, { installation: item.installation })
    for (const item of baseline.isolated ?? []) if (item.installed?.installation) installed.set(item.componentId, { installation: item.installed.installation })
    for (const item of installed.values()) checkInstallation(item.installation)
    const targets = new Map<string, ReleaseManifest>()
    const add = (release: ReleaseManifest | undefined, id: string) => {
      if (!release) throw new Error(`eligible client upgrade release missing: ${id}`)
      assertDeployableReleaseMetadata(release)
      if (roleOf(release) !== 'client') throw new Error(`eligible client upgrade release missing: ${id}`)
      if (baseline.platform && !clientReleaseSupportsPlatform(release, baseline.platform)) throw new Error(`client release does not support device platform: ${baseline.nodeId}/${id}`)
      if (input.installedOnly && !installed.has(id)) throw new Error(`installed-only client batch cannot install new members: ${baseline.nodeId}/${id}`)
      const previous = installed.get(id)?.installation
      if (input.mainRollout && previous && compareReleaseVersions(release.version, previous.version) < 0) throw new Error(`installed-only client batch cannot downgrade: ${baseline.nodeId}/${id} ${previous.version} -> ${release.version}`)
      if (input.candidate) assertDeploymentCandidateRelease(input.candidate, release)
      targets.set(id, release)
    }
    if (input.allLatest) {
      const ids = input.mainRolloutComponentIds ?? [...installed].filter(([, item]) => !input.installedOnly || item.installation.enabled).map(([id]) => id)
      for (const id of ids) if (!input.candidate?.retirements?.some(item => item.componentId === id) && latest.has(id)) add(latest.get(id), id)
    }
    for (const target of [...input.targets, ...(input.hostTargets?.find(host => host.nodeId === baseline.nodeId)?.targets ?? [])]) add(exact.get(referenceKey(target)), target.componentId)
    for (const [id, release] of [...targets]) for (const dependency of release.dependencies ?? []) {
      if (dependency.host === 'service' || targets.has(dependency.componentId) || installed.has(dependency.componentId)) continue
      const eligible = input.releases.filter(candidate => candidate.componentId === dependency.componentId
        && roleOf(candidate) === 'client' && (!baseline.platform || clientReleaseSupportsPlatform(candidate, baseline.platform))
        && dependencySatisfied(candidate.version, dependency.range))
      const provider = eligible.reduce((highest, candidate) => compareReleaseVersions(candidate.version, highest.version) > 0 ? candidate : highest, eligible[0])
      if (!provider) throw new Error(`declared provider has no eligible release for this device: ${baseline.nodeId}/${dependency.componentId}`)
      if (input.candidate) {
        const selected = input.candidate.components.find(component => component.release.componentId === dependency.componentId)?.release
        if (!selected) throw new Error(`declared provider is not published in the candidate: ${dependency.componentId}`)
        assertDeploymentCandidateRelease(input.candidate, provider)
      }
      assertDeployableReleaseMetadata(provider)
      targets.set(dependency.componentId, provider)
    }
    const components: FrozenHostPlan['components'] = [...installed].flatMap(([id, item]) => item.release && !targets.has(id) ? [{ release: structuredClone(item.release), baseline: structuredClone(item.installation), enabled: item.installation.enabled, change: false }] : [])
    const ordered = new Set<string>()
    const visit = (id: string) => {
      if (ordered.has(id)) return
      ordered.add(id)
      const release = targets.get(id)!
      for (const dependency of release.dependencies ?? []) if (dependency.host !== 'service' && targets.has(dependency.componentId)) visit(dependency.componentId)
      const previous = installed.get(id)?.installation ?? null
      components.push({ release: structuredClone(release), baseline: structuredClone(previous), enabled: previous?.enabled ?? true,
        change: previous?.version !== release.version })
    }
    for (const id of targets.keys()) visit(id)
    const retirement = input.retirementTargets?.find(item => item.nodeId === baseline.nodeId)?.retirement
    const isolated = (baseline.isolated ?? []).filter(item => !targets.has(item.componentId))
    const explicitTargetIds = new Set([
      ...input.targets.map(target => target.componentId),
      ...(input.hostTargets?.find(host => host.nodeId === baseline.nodeId)?.targets.map(target => target.componentId) ?? []),
    ])
    assertRetainedLocalPluginsCompatible(
      baseline,
      { nodeId: baseline.nodeId, role: 'client', ...(isolated.length ? { isolated } : {}), components },
      hosts[0]!,
      explicitTargetIds,
    )
    const enabledReleases = components.filter(item => item.enabled).map(item => item.release)
    for (const release of enabledReleases) assertDeployableReleaseMetadata(release)
    checkClientHostContractCompatibility(enabledReleases)
    if (!retirement && !components.some(item => item.change)) continue
    hosts.push({ nodeId: baseline.nodeId, role: 'client', ...(baseline.platform ? { platform: baseline.platform } : {}), validationMode: 'version',
      ...(isolated.length ? { isolated: structuredClone(isolated) } : {}), ...(retirement ? { retirement: structuredClone(retirement) } : {}),
      requiresConfirmation: !input.autoConfirmCore && components.some(item => item.change),
      transactionComponentIds: components.filter(item => item.change).map(item => item.release.componentId), components })
  }
  const body: Omit<FrozenDeploymentPlan, 'id'> = { schemaVersion: 2, ...(input.candidate ? { candidateId: input.candidate.id } : {}), catalogRevision: input.catalogRevision,
    createdBy: input.createdBy, createdAt: input.createdAt, prepareDeadline: new Date(Date.parse(input.createdAt) + input.prepareTimeoutMs).toISOString(), hosts }
  return { plan: { ...body, id: deploymentPlanId(body) }, compatibilityWarnings: [] }
}

export function analyzeDeploymentPlan(input: {
  candidate?: MainCandidate
  clientValidationMode?: 'version'
  catalogRevision: string
  releases: ReleaseManifest[]
  baselines: DeploymentBaseline[]
  nodeIds: string[]
  targets: ReleaseReference[]
  allLatest?: boolean
  installedOnly?: boolean
  action?: 'rollback'
  mainRollout?: boolean
  latestTargets?: string[]
  mainRolloutComponentIds?: string[]
  enableTargets?: string[]
  autoConfirmCore?: boolean
  scope?: 'client' | 'server' | 'all'
  pluginIds?: string[]
  disableTargets?: string[]
  retirementTargets?: Array<{ nodeId: string; retirement: FrozenHostPlan['retirement'] }>
  hostTargets?: Array<{ nodeId: string; targets: ReleaseReference[] }>
  createdBy: string
  createdAt: string
  prepareTimeoutMs: number
}): { plan: FrozenDeploymentPlan; compatibilityWarnings: DeploymentCompatibilityWarning[] } {
  if (!/^[a-f0-9]{64}$/.test(input.catalogRevision) || !input.createdBy || !Number.isFinite(Date.parse(input.createdAt))
    || !Number.isSafeInteger(input.prepareTimeoutMs) || input.prepareTimeoutMs < 0 || input.prepareTimeoutMs > 86_400_000) throw new Error('invalid deployment plan identity or deadline')
  if (input.action !== undefined && (input.action !== 'rollback' || input.scope !== 'server' || input.targets.length !== 1
    || input.nodeIds.length || input.allLatest || input.installedOnly || input.pluginIds?.length || input.disableTargets?.length
    || input.hostTargets?.length || input.retirementTargets?.length)) throw new Error('invalid rollback deployment plan')
  if (input.scope !== undefined && !['client', 'server', 'all'].includes(input.scope)) throw new Error('invalid deployment scope')
  if (input.autoConfirmCore !== undefined && typeof input.autoConfirmCore !== 'boolean') throw new Error('invalid automatic Core confirmation')
  if (input.installedOnly && ((!input.allLatest && !input.hostTargets?.length) || input.scope !== 'client' || !input.candidate)) throw new Error('installed-only requires a candidate-bound client batch')
  input = { ...input, baselines: structuredClone(input.baselines) }
  for (const target of input.retirementTargets ?? []) {
    if (input.retirementTargets!.filter(item => item.nodeId === target.nodeId).length !== 1 || !target.retirement || !input.candidate && !input.disableTargets?.length || target.nodeId !== 'server' && !input.nodeIds.includes(target.nodeId)) throw new Error('invalid retirement host')
    const baseline = input.baselines.find(host => host.nodeId === target.nodeId)
    if (!baseline || Object.keys(target.retirement.installations).length !== target.retirement.retirements.length) throw new Error('invalid retirement scope')
    for (const declaration of target.retirement.retirements) {
      if (declaration.host !== (baseline.role === 'server' ? 'service' : 'core') || !(input.disableTargets?.includes(declaration.componentId) || input.candidate?.retirements?.some(item => isDeepStrictEqual(item, declaration)))) throw new Error('retirement differs from candidate declaration')
      const expected = target.retirement.installations[declaration.componentId]
      checkInstallation(expected ?? null)
      const recorded = baseline.components.find(item => item.release.componentId === declaration.componentId)
      const measured = baseline.role === 'client' && (input.clientValidationMode === 'version' || input.disableTargets?.includes(declaration.componentId))
        ? baseline.isolated?.find(item => item.componentId === declaration.componentId)?.installed : undefined
      const actual = recorded?.installation ?? measured?.installation
      if (!expected?.enabled || !actual || actual.enabled !== expected.enabled || actual.version !== expected.version || actual.digest !== expected.digest || actual.artifactSha256 !== expected.artifactSha256
        || !recorded && (measured?.id !== declaration.componentId || measured.version !== actual.version)) throw new Error('retirement installation changed')
      if (baseline.role === 'server') baseline.components = baseline.components.filter(item => item.release.componentId !== declaration.componentId)
      else if (recorded) actual.enabled = false
      else baseline.isolated = baseline.isolated!.filter(item => item.componentId !== declaration.componentId)
    }
  }
  const baselines = new Map(input.baselines.map(host => [host.nodeId, host]))
  if (baselines.size !== input.baselines.length || input.baselines.filter(host => host.role === 'server').length !== 1) throw new Error('deployment requires distinct devices and one server baseline')
  const server = input.baselines.find(host => host.role === 'server')!
  if (new Set(input.nodeIds).size !== input.nodeIds.length || input.nodeIds.some(id => baselines.get(id)?.role !== 'client')) throw new Error('invalid deployment client selection')
  const catalog = new Map(input.releases.map(release => [referenceKey(release), release]))
  if (catalog.size !== input.releases.length) throw new Error('duplicate deployment release identity')
  const latest = new Map(latestComponentReleases(input.releases, compareReleaseVersions).map(release => [release.componentId, release]))
  const deviceLatest = new Map(input.baselines.filter(host => input.allLatest && host.role === 'client' && host.platform).map(host => [host.nodeId,
    new Map(latestComponentReleases(input.releases.filter(release => clientReleaseSupportsPlatform(release, host.platform!)), compareReleaseVersions).map(release => [release.componentId, release]))]))
  const explicit = new Map(input.targets.map(ref => [ref.componentId, ref]))
  if (explicit.size !== input.targets.length || input.allLatest && input.targets.length) throw new Error('invalid or duplicate deployment targets')
  if (!input.allLatest && !input.targets.length && !input.retirementTargets?.length && !input.hostTargets?.some(host => host.targets.length) && !(input.pluginIds?.length && input.scope === 'server')) throw new Error('deployment targets are empty')
  if (input.mainRolloutComponentIds !== undefined && (!input.allLatest || !input.installedOnly || input.scope !== 'client' || !input.mainRolloutComponentIds.length || new Set(input.mainRolloutComponentIds).size !== input.mainRolloutComponentIds.length)) throw new Error('invalid frozen MAIN installed roots')
  if (input.latestTargets !== undefined && (!input.allLatest || input.scope !== 'server' || !input.latestTargets.length || new Set(input.latestTargets).size !== input.latestTargets.length || input.latestTargets.some(id => !/^[a-z][a-z0-9-]{0,127}$/.test(id)))) throw new Error('invalid latest deployment roots')
  if (input.enableTargets !== undefined && (input.allLatest || input.scope !== 'server' && !input.pluginIds?.length || !input.enableTargets.length || new Set(input.enableTargets).size !== input.enableTargets.length || input.enableTargets.some(id => !explicit.has(id)))) throw new Error('invalid explicit activation targets')
  const perHost = new Map((input.hostTargets ?? []).map(host => [host.nodeId, new Map(host.targets.map(target => [target.componentId, target]))]))
  if (perHost.size !== (input.hostTargets ?? []).length || (input.hostTargets ?? []).some(host => !baselines.has(host.nodeId) || perHost.get(host.nodeId)!.size !== host.targets.length)) throw new Error('invalid per-device deployment targets')
  if (input.clientValidationMode === 'version') return versionUpgradePlan(input)
  const chosen = (id: string, nodeId?: string): ReleaseManifest => {
    const exact = (nodeId ? perHost.get(nodeId)?.get(id) : undefined) ?? explicit.get(id)
    const release = exact ? catalog.get(referenceKey(exact)) : (nodeId && deviceLatest.has(nodeId) ? deviceLatest.get(nodeId)! : latest).get(id)
    if (!release) throw new Error(`eligible deployment release missing: ${id}`)
    return release
  }
  const hosts = new Map<string, FrozenHostPlan>()
  for (const baseline of input.baselines) {
    if (new Set(baseline.components.map(item => item.release.componentId)).size !== baseline.components.length) throw new Error(`duplicate installed component: ${baseline.nodeId}`)
    const ids = new Set(baseline.components.map(item => item.release.componentId))
    for (const item of baseline.unrecorded ?? []) {
      checkInstallation(item.installation)
      if (ids.has(item.componentId) || !item.installation?.artifactSha256 || item.dependencies === undefined) throw new Error(`invalid unrecorded installation: ${baseline.nodeId}/${item.componentId}`)
      ids.add(item.componentId)
      checkedCatalogDependencyDeclarations(item.dependencies, item.componentId)
    }
    for (const item of baseline.components) {
      if (item.release.version !== item.installation.version || item.release.sha256 !== item.installation.artifactSha256) throw new Error(`invalid installed baseline: ${baseline.nodeId}/${item.release.componentId}`)
      if (item.installation.enabled && (baseline.role === 'server' || input.nodeIds.includes(baseline.nodeId) || perHost.has(baseline.nodeId))) assertDeployableReleaseMetadata(item.release)
      if (roleOf(item.release) !== baseline.role) throw new Error(`invalid installed baseline: ${baseline.nodeId}/${item.release.componentId}`)
      checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)
    }
    hosts.set(baseline.nodeId, { nodeId: baseline.nodeId, role: baseline.role, ...(baseline.platform ? { platform: baseline.platform } : {}), requiresConfirmation: false, ...(input.retirementTargets?.find(item => item.nodeId === baseline.nodeId)?.retirement ? { retirement: structuredClone(input.retirementTargets.find(item => item.nodeId === baseline.nodeId)!.retirement) } : {}), ...(baseline.isolated?.length ? { isolated: structuredClone(baseline.isolated) } : {}),
      components: baseline.components.map(item => ({ release: structuredClone(item.release), baseline: structuredClone(item.installation), enabled: item.installation.enabled, change: false })) })
  }
  const skippedClients = new Set(input.baselines.filter(host => clientUpgradeSkipReason(host)).map(host => host.nodeId))
  const requestedHosts = new Set<string>([...input.nodeIds, ...perHost.keys()])
  const changed = new Set<string>()
  const incompatibleClients = new Set<string>()
  const warnedComponents = new Set<string>()
  const compatibilityWarnings: DeploymentCompatibilityWarning[] = []
  const warnClient = (host: FrozenHostPlan, item: FrozenHostPlan['components'][number], dependency: ComponentDependency, actualVersion: string | undefined, reason: string) => {
    incompatibleClients.add(host.nodeId)
    warnedComponents.add(`${host.nodeId}/${item.release.componentId}`)
    compatibilityWarnings.push({ nodeId: host.nodeId, componentId: item.release.componentId,
      affectedFeature: item.release.businessScope?.name ?? item.release.businessScope?.id ?? item.release.componentId,
      dependencyId: dependency.componentId, requiredRange: dependency.range, ...(actualVersion ? { actualVersion } : {}), reason })
  }
  const select = (nodeId: string, release: ReleaseManifest): boolean => {
    const host = hosts.get(nodeId)!
    if (skippedClients.has(nodeId)) return false
    assertDeployableReleaseMetadata(release)
    if (host.role !== roleOf(release)) throw new Error(`deployment host mismatch: ${nodeId}/${release.componentId}`)
    if (host.role === 'client' && host.platform && !clientReleaseSupportsPlatform(release, host.platform)) throw new Error(`client release does not support device platform: ${nodeId}/${release.componentId}`)
    const isolated = host.isolated?.find(item => item.componentId === release.componentId)
    if (isolated) throw new Error(`组件已隔离，不能单独升级：${nodeId}/${release.componentId}: ${isolated.reason}`)
    const previous = host.components.find(item => item.release.componentId === release.componentId)
    const activate = Boolean(input.latestTargets?.includes(release.componentId) || input.enableTargets?.includes(release.componentId))
    if (previous?.release.version === release.version && previous.release.sha256 === release.sha256 && (!activate || previous.enabled)) return false
    if (previous?.change && (explicit.has(release.componentId) || perHost.get(nodeId)?.has(release.componentId))) throw new Error(`conflicting explicit deployment target: ${release.componentId}`)
    const installed = previous?.baseline ?? baselines.get(nodeId)!.unrecorded?.find(item => item.componentId === release.componentId)?.installation ?? null
    const component = { release: structuredClone(release), baseline: structuredClone(installed), enabled: activate ? true : previous?.enabled ?? installed?.enabled ?? true,
      change: installed?.version !== release.version || installed?.artifactSha256 !== release.sha256 || activate && installed?.enabled === false }
    if (previous) host.components.splice(host.components.indexOf(previous), 1, component)
    else host.components.push(component)
    changed.add(nodeId)
    return true
  }
  for (const [nodeId, targets] of perHost) if (!skippedClients.has(nodeId)) for (const target of targets.values()) select(nodeId, chosen(target.componentId, nodeId))
  if (input.allLatest) {
    for (const host of hosts.values()) if (host.role === 'server' ? input.scope !== 'client' : input.scope !== 'server' && input.nodeIds.includes(host.nodeId)) {
      if (skippedClients.has(host.nodeId)) continue
      const targetIds = input.mainRolloutComponentIds ?? input.latestTargets ?? [...host.components.filter(item => !input.installedOnly || item.enabled).map(item => item.release.componentId), ...(baselines.get(host.nodeId)!.unrecorded ?? []).map(item => item.componentId)]
      for (const id of targetIds) if (!input.candidate?.retirements?.some(item => item.componentId === id)) select(host.nodeId, chosen(id, host.nodeId))
    }
  } else for (const target of input.targets) {
    for (const host of hosts.values()) if (host.role === 'server' || input.nodeIds.includes(host.nodeId)) {
      if (skippedClients.has(host.nodeId)) continue
      const isolated = host.isolated?.find(item => item.componentId === target.componentId)
      if (isolated) throw new Error(`组件已隔离，不能单独升级：${host.nodeId}/${target.componentId}: ${isolated.reason}`)
    }
    const release = chosen(target.componentId)
    assertDeployableReleaseMetadata(release)
    if (roleOf(release) === 'server') select(server.nodeId, release)
    else {
      if (!input.nodeIds.length) throw new Error('client targets require devices')
      for (const nodeId of input.nodeIds) select(nodeId, release)
    }
  }
  for (const baseline of input.baselines) for (const item of baseline.unrecorded ?? []) {
    if (!skippedClients.has(baseline.nodeId) && !hosts.get(baseline.nodeId)!.components.some(member => member.release.componentId === item.componentId)) throw new Error(`unrecorded installation requires a published target: ${baseline.nodeId}/${item.componentId}`)
  }
  const providerHost = (owner: FrozenHostPlan, dependency: ComponentDependency) => {
    const role = dependency.host === 'service' ? 'server' : dependency.host === 'core' ? 'client' : owner.role
    if (owner.role === 'server' && role === 'client') throw new Error('server component cannot depend on an individual client')
    return role === 'server' ? hosts.get(server.nodeId)! : owner
  }
  const absentOptional = (host: FrozenHostPlan, dependency: ComponentDependency) => dependency.optional
    && !host.components.some(item => item.release.componentId === dependency.componentId && item.enabled)
    && !retainedPlatformProvider(host, dependency.componentId)?.installation.enabled
    && !host.isolated?.some(item => item.componentId === dependency.componentId && item.installed?.installation?.enabled !== false)
  const keyOf = (nodeId: string, id: string) => `${nodeId}/${id}`
  const roots = new Set<string>()
  for (const host of hosts.values()) for (const item of host.components) {
    if (skippedClients.has(host.nodeId)) continue
    if (item.change || input.latestTargets?.includes(item.release.componentId) && host.role === 'server' || explicit.has(item.release.componentId) && (host.role === 'server' || input.nodeIds.includes(host.nodeId))
      || perHost.get(host.nodeId)?.has(item.release.componentId)) roots.add(keyOf(host.nodeId, item.release.componentId))
  }
  const fixed = (nodeId: string, id: string) => perHost.get(nodeId)?.has(id) || explicit.has(id) || Boolean(input.allLatest && roots.has(keyOf(nodeId, id)))
  type Conflict = { host: FrozenHostPlan; item: FrozenHostPlan['components'][number]; dependency: ComponentDependency; actualVersion?: string; reason: string; changesService?: boolean }
  const initialHosts = structuredClone(hosts)
  const seen = new Set<string>()
  const solve = (): Conflict | undefined => {
    const state = JSON.stringify([...hosts.values()].map(host => [host.nodeId, host.components.map(item => [item.release.componentId, item.release.version])]))
    if (seen.has(state)) {
      if (!lastConflict) throw new Error('deployment candidate search revisited its initial state')
      return { ...lastConflict, reason: 'deployment candidate choices repeat an incompatible selection' }
    }
    seen.add(state)
    for (const host of hosts.values()) for (const item of host.components) {
      if (warnedComponents.has(`${host.nodeId}/${item.release.componentId}`) || !item.enabled) continue
      for (const dependency of checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)) {
        const provider = providerHost(host, dependency)
        const actual = provider.components.find(member => member.release.componentId === dependency.componentId)
        if (!roots.has(keyOf(host.nodeId, item.release.componentId)) && !item.change && !actual?.change) continue
        const expectedHost = dependency.host ?? releaseHost(item.release.hostApi)
        const retained = retainedPlatformProvider(provider, dependency.componentId)
        if (absentOptional(provider, dependency)) continue
        if (retained?.installation.enabled && dependencySatisfied(retained.installation.version, dependency.range)
          && (!expectedHost || expectedHost === 'core')) continue
        if (actual?.enabled && dependencySatisfied(actual.release.version, dependency.range)
          && (!expectedHost || releaseHost(actual.release.hostApi) === expectedHost)) continue
        const matchingProviders = input.releases.filter(release => release.componentId === dependency.componentId && dependencySatisfied(release.version, dependency.range))
        const detail = actual && !actual.enabled ? `required provider is disabled: ${dependency.componentId}; `
          : matchingProviders.length && matchingProviders.every(release => roleOf(release) !== provider.role || expectedHost && releaseHost(release.hostApi) !== expectedHost)
            ? `deployment host mismatch: ${host.nodeId}/${dependency.componentId}; ` : ''
        const reason = detail + (!latest.has(dependency.componentId) && !actual && !retained
          ? `eligible deployment release missing: ${dependency.componentId}`
          : `${host.nodeId}/${item.release.componentId}@${item.release.version} requires ${dependency.componentId}@${dependency.range}; selected ${actual?.release.version ?? retained?.installation.version ?? 'missing'}; target ${latest.get(dependency.componentId)?.version ?? 'missing'}`)
        const conflict: Conflict = { host, item, dependency, actualVersion: actual?.release.version, reason,
          changesService: hosts.get(server.nodeId)!.components.some(member => member.change) }
        lastConflict = conflict
        const alternatives: Array<{ nodeId: string; release: ReleaseManifest }> = []
        const candidates = (owner: FrozenHostPlan, id: string) => {
          if (!input.allLatest) return []
          if (skippedClients.has(owner.nodeId) || fixed(owner.nodeId, id) || owner.isolated?.some(member => member.componentId === id)) return []
          const installed = baselines.get(owner.nodeId)!.components.find(member => member.release.componentId === id)
          if (installed && !installed.installation.enabled) return []
          return input.releases.filter(release => release.componentId === id && roleOf(release) === owner.role
            && (!owner.platform || clientReleaseSupportsPlatform(release, owner.platform))
            && (!installed || compareReleaseVersions(release.version, installed.release.version) > 0))
            .sort((a, b) => compareReleaseVersions(b.version, a.version))
        }
        for (const release of candidates(provider, dependency.componentId)) if (dependencySatisfied(release.version, dependency.range)
          && (!expectedHost || releaseHost(release.hostApi) === expectedHost)) alternatives.push({ nodeId: provider.nodeId, release })
        for (const release of candidates(host, item.release.componentId)) alternatives.push({ nodeId: host.nodeId, release })
        const failures: Conflict[] = []
        for (const alternative of alternatives) {
          const before = structuredClone(hosts)
          if (!select(alternative.nodeId, alternative.release)) continue
          const failure = solve()
          if (!failure) return
          failures.push(failure)
          hosts.clear(); for (const [id, value] of before) hosts.set(id, value)
        }
        if (failures.length) {
          const failure = failures.at(-1)!
          return { ...failure, reason: `${conflict.reason} -> ${[...new Set(failures.map(item => item.reason))].join('; ')}` }
        }
        return conflict
      }
    }
    const visiting = new Set<string>(), visited = new Set<string>()
    const acyclic = (host: FrozenHostPlan, item: FrozenHostPlan['components'][number]): Conflict | undefined => {
      const key = keyOf(host.nodeId, item.release.componentId)
      if (visited.has(key) || !item.enabled || incompatibleClients.has(host.nodeId)) return
      visiting.add(key)
      for (const dependency of checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)) {
        const provider = providerHost(host, dependency)
        const target = provider.components.find(member => member.release.componentId === dependency.componentId)
        if (!target || !roots.has(key) && !item.change && !target.change) continue
        if (visiting.has(keyOf(provider.nodeId, target.release.componentId))) return { host, item, dependency,
          actualVersion: target.release.version, reason: `deployment dependency cycle: ${key}/${dependency.componentId}` }
        const conflict = acyclic(provider, target)
        if (conflict) return conflict
      }
      visiting.delete(key); visited.add(key)
    }
    for (const host of hosts.values()) for (const item of host.components) {
      const conflict = acyclic(host, item)
      if (conflict) return conflict
    }
  }
  let lastConflict: Conflict | undefined
  while (true) {
    seen.clear()
    const failure = solve()
    if (!failure) break
    const serverChanged = hosts.get(server.nodeId)!.components.some(member => member.change)
    if (failure.host.role !== 'client' || !(serverChanged || failure.changesService) || failure.host.components.some(item => roots.has(keyOf(failure.host.nodeId, item.release.componentId)) && fixed(failure.host.nodeId, item.release.componentId))) throw new Error(failure.reason)
    warnClient(failure.host, failure.item, failure.dependency, failure.actualVersion, failure.reason)
    hosts.clear(); for (const [id, value] of structuredClone(initialHosts)) hosts.set(id, value)
  }
  changed.clear()
  for (const host of hosts.values()) if (host.retirement || host.components.some(item => item.change)) changed.add(host.nodeId)
  const serverHost = hosts.get(server.nodeId)!
  for (const host of hosts.values()) {
    if (host.role !== 'client' || skippedClients.has(host.nodeId) || incompatibleClients.has(host.nodeId)) continue
    if (!requestedHosts.has(host.nodeId) && !changed.has(host.nodeId)) continue
    const explicitTargetIds = new Set([...explicit.keys(), ...(perHost.get(host.nodeId)?.keys() ?? [])])
    assertRetainedLocalPluginsCompatible(baselines.get(host.nodeId)!, host, serverHost, explicitTargetIds)
  }
  const visiting = new Set<string>(), visited = new Set<string>()
  const ordered = new Map<string, FrozenHostPlan['components']>()
  const visitRetained = (host: FrozenHostPlan, id: string): void => {
    const key = `${host.nodeId}/${id}`
    if (visited.has(key)) return
    if (visiting.has(key)) throw new Error(`deployment dependency cycle: ${key}`)
    const retained = retainedPlatformProvider(host, id)
    if (!retained?.installation.enabled) throw new Error(`retained provider is unavailable: ${key}`)
    visiting.add(key)
    for (const dependency of retained.dependencies) {
      const provider = providerHost(host, dependency)
      const target = provider.components.find(member => member.release.componentId === dependency.componentId)
      if (absentOptional(provider, dependency)) continue
      if (target) {
        if (!target.enabled || !dependencySatisfied(target.release.version, dependency.range)
          || dependency.host && releaseHost(target.release.hostApi) !== dependency.host) throw new Error(`invalid retained provider dependency: ${key}/${dependency.componentId}`)
        visit(provider, target)
      } else {
        const next = retainedPlatformProvider(provider, dependency.componentId)
        if (!next?.installation.enabled || !dependencySatisfied(next.installation.version, dependency.range)
          || dependency.host === 'service') throw new Error(`invalid retained provider dependency: ${key}/${dependency.componentId}`)
        visitRetained(provider, dependency.componentId)
      }
    }
    visiting.delete(key); visited.add(key)
  }
  const visit = (host: FrozenHostPlan, item: FrozenHostPlan['components'][number]) => {
    const key = `${host.nodeId}/${item.release.componentId}`
    if (visited.has(key)) return
    if (visiting.has(key)) throw new Error(`deployment dependency cycle: ${key}`)
    visiting.add(key)
    if (item.enabled) for (const dependency of checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)) {
      const provider = providerHost(host, dependency)
      const target = provider.components.find(component => component.release.componentId === dependency.componentId)
      if (!roots.has(key) && !item.change && !target?.change) continue
      if (absentOptional(provider, dependency)) continue
      if (!target) {
        const retained = retainedPlatformProvider(provider, dependency.componentId)
        if (!retained?.installation.enabled || !dependencySatisfied(retained.installation.version, dependency.range)
          || dependency.host === 'service') throw new Error(`invalid final deployment dependency: ${key}/${dependency.componentId}`)
        visitRetained(provider, dependency.componentId)
      } else {
        if (!target.enabled || !dependencySatisfied(target.release.version, dependency.range)) throw new Error(`invalid final deployment dependency: ${key}/${dependency.componentId}`)
        visit(provider, target)
      }
    }
    visiting.delete(key); visited.add(key)
    const members = ordered.get(host.nodeId) ?? []
    members.push(item); ordered.set(host.nodeId, members)
  }
  for (const host of [...hosts.values()].filter(host => !skippedClients.has(host.nodeId) && !incompatibleClients.has(host.nodeId) && (changed.has(host.nodeId) || requestedHosts.has(host.nodeId) || host.role === 'server')).sort((a, b) => a.nodeId.localeCompare(b.nodeId))) {
    for (const item of [...host.components].sort((a, b) => a.release.componentId.localeCompare(b.release.componentId))) visit(host, item)
  }
  const transactionIds = new Map([...hosts.values()].map(host => [host.nodeId,
    new Set([...host.components.filter(item => item.change).map(item => item.release.componentId), ...Object.keys(host.retirement?.installations ?? {}).filter(() => host.role === 'client')])]))
  for (const host of hosts.values()) if (host.components.some(item => item.change && item.release.componentId === 'client-core')) {
    transactionIds.set(host.nodeId, new Set(host.components.map(item => item.release.componentId)))
  }
  let expanded = true
  while (expanded) {
    expanded = false
    for (const host of hosts.values()) for (const id of [...transactionIds.get(host.nodeId)!]) {
      const current = host.components.find(item => item.release.componentId === id)
      const previous = initialHosts.get(host.nodeId)?.components.find(item => item.release.componentId === id)
      if (host.role === 'client' && [current, previous].some(item => item?.enabled && Number(item.release.uiApi) >= 5)) {
        const scope = transactionIds.get(host.nodeId)!
        for (const providerId of new Set([current, previous].flatMap(item => item?.enabled && Number(item.release.uiApi) >= 5 ? uiApiHostIdsFor(item.release.uiApi) : []))) if (host.components.some(item => item.release.componentId === providerId) && !scope.has(providerId)) {
          scope.add(providerId); expanded = true
        }
      }
      const unrecorded = baselines.get(host.nodeId)!.unrecorded?.find(item => item.componentId === id)
      for (const dependencies of [current?.release.dependencies, previous?.release.dependencies, unrecorded?.dependencies]) {
        for (const dependency of checkedCatalogDependencyDeclarations(dependencies, id)) {
          const provider = providerHost(host, dependency)
          if (!provider.components.some(item => item.release.componentId === dependency.componentId)) continue
          const scope = transactionIds.get(provider.nodeId)!
          if (!scope.has(dependency.componentId)) { scope.add(dependency.componentId); expanded = true }
        }
      }
    }
  }
  const result = [...hosts.values()].filter(host => !skippedClients.has(host.nodeId) && !incompatibleClients.has(host.nodeId) && (changed.has(host.nodeId) || host.role === 'server')).map(host => {
    const components = ordered.get(host.nodeId) ?? []
    const enabledReleases = components.filter(item => item.enabled).map(item => item.release)
    if (changed.has(host.nodeId)) for (const release of enabledReleases) assertDeployableReleaseMetadata(release)
    if (host.role === 'client') {
      checkUiHostCompatibility(enabledReleases)
      checkClientHostContractCompatibility(enabledReleases)
    }
    const scope = transactionIds.get(host.nodeId)!
    return { ...host, components, transactionComponentIds: components.filter(item => scope.has(item.release.componentId)).map(item => item.release.componentId),
      requiresConfirmation: host.role === 'client' && !input.autoConfirmCore && host.components.some(item => item.change) }
  })
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  if (input.candidate) {
    for (const host of result) {
      const unrecorded = baselines.get(host.nodeId)?.unrecorded ?? []
      if (host.isolated?.length || unrecorded.some(installed => !host.components.some(item => item.release.componentId === installed.componentId
        && item.change && item.baseline?.version === installed.installation.version
        && item.baseline.artifactSha256 === installed.installation.artifactSha256))) throw new Error(`main cannot retain unproved installations: ${host.nodeId}`)
      for (const item of host.components) if (item.enabled || item.change) assertDeploymentCandidateRelease(input.candidate, item.release)
    }
    if (compatibilityWarnings.length) throw new Error('main candidate has incompatible clients')
  }
  if (input.installedOnly && result.some(host => host.role === 'server' && host.components.some(item => item.change))) throw new Error('installed-only client batch cannot change shared services')
  if (input.installedOnly) for (const host of result.filter(host => host.role === 'client')) for (const item of host.components) {
    if (item.change && !item.baseline) throw new Error(`installed-only client batch cannot install new members: ${host.nodeId}/${item.release.componentId}`)
    if (input.mainRollout && item.change && item.baseline && compareReleaseVersions(item.release.version, item.baseline.version) < 0) throw new Error(`installed-only client batch cannot downgrade: ${host.nodeId}/${item.release.componentId} ${item.baseline.version} -> ${item.release.version}`)
  }
  const content: Omit<FrozenDeploymentPlan, 'id'> = { schemaVersion: 2, ...(input.action ? { action: input.action } : {}), ...(input.candidate ? { candidateId: input.candidate.id } : {}), catalogRevision: input.catalogRevision, createdBy: input.createdBy, createdAt: input.createdAt,
    prepareDeadline: new Date(Date.parse(input.createdAt) + input.prepareTimeoutMs).toISOString(), hosts: result }
  return { plan: { ...content, id: deploymentPlanId(content) }, compatibilityWarnings }
}

export function createDeploymentPlan(input: Parameters<typeof analyzeDeploymentPlan>[0]): FrozenDeploymentPlan {
  return analyzeDeploymentPlan(input).plan
}
