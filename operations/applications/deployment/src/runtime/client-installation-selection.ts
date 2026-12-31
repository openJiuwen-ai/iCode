// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InstallArtifact, ClientInstallPlan, ReinstallComponent } from '../../../../../framework/client/installation/contracts/install-plan.js'
import { checkedReinstallComponents, releaseInstallArtifact, installArtifactRelease, checkedInstallArtifact } from '../../../../../framework/client/installation/src/install-plan.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import { releasePlanner } from '../../../../../framework/shared/dependencies/release-planner.js'
import { clientPlatformIds, isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedClientBootstrapContract, clientInstallSupportsPlatform, clientInstallPlatforms, type ClientInstallPlatform, type ClientBootstrapContract } from '../../../../../engineering/release/contracts/client-install.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { latestComponentReleases, releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { checkUiHostCompatibility } from '../../../../../engineering/release/contracts/ui-api.js'
import { checkClientHostContractCompatibility } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import type { PluginRetirement } from '../../../../../engineering/release/contracts/plugin-retirement.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { releaseAllowed, type DeploymentEnvironment } from '../../contracts/deployment-policy.js'
import { expandRequiredCompanionPlugins } from '../environment-plugins.js'

const isTrustedInstallPublisher = (release: Pick<ReleaseManifest, 'publisher' | 'sourceKind'>): boolean =>
  release.publisher === 'icode-teams-official'
  || (release.sourceKind === 'teams'
    && typeof release.publisher === 'string'
    && /^@teams-private-[a-z0-9][a-z0-9-]{0,63}\/plugins$/.test(release.publisher))

export function compatibleReinstallReleases(candidates: ReleaseManifest[], roots: string[], installed: ReinstallComponent[]): ReleaseManifest[] {
  checkedReinstallComponents(installed)
  const actual = new Map(installed.map(item => [item.componentId, item]))
  const retained = installed.filter(item => item.enabled && !candidates.some(candidate => candidate.componentId === item.componentId))
  const enabledInstalledIds = installed.filter(item => item.enabled && !retained.includes(item)).map(item => item.componentId)
  const seedIds = [...new Set([...roots.filter(id => actual.get(id)?.enabled !== false), ...enabledInstalledIds])]
  const companionIds = expandRequiredCompanionPlugins(seedIds, candidates).filter(id =>
    !seedIds.includes(id)
    && actual.get(id)?.enabled !== false
    && candidates.some(candidate => candidate.componentId === id))
  const required = new Set([...seedIds, ...companionIds])
  const choices = (id: string) => candidates.filter(item => item.componentId === id
    && (!actual.has(id) || compareReleaseVersions(item.version, actual.get(id)!.version) >= 0))
    .sort((a, b) => !roots.includes(id) && actual.get(id)?.version === a.version ? -1
      : !roots.includes(id) && actual.get(id)?.version === b.version ? 1 : compareReleaseVersions(b.version, a.version))
  let conflict = 'no compatible reinstall combination'
  let attempts = 0
  const search = (selected: Map<string, ReleaseManifest>, remaining: Set<string>): Map<string, ReleaseManifest> | undefined => {
    if (++attempts > 10_000 || remaining.size > 256) throw new Error('reinstall planning search limit exceeded')
    const constraints = new Map<string, Array<{ owner: string; range: string }>>()
    for (const release of [...selected.values(), ...retained]) for (const dependency of checkedCatalogDependencyDeclarations(release.dependencies, release.componentId)) {
      if (dependency.host === 'service') continue
      const list = constraints.get(dependency.componentId) ?? []
      list.push({ owner: release.componentId, range: dependency.range }); constraints.set(dependency.componentId, list)
      if (!dependency.optional && !retained.some(item => item.componentId === dependency.componentId)) remaining.add(dependency.componentId)
    }
    for (const release of retained) if ((constraints.get(release.componentId) ?? []).some(dependency => !dependencySatisfied(release.version, dependency.range))) { conflict = `retained plugin dependency conflict: ${release.componentId}`; return undefined }
    for (const [id, release] of selected) if ((constraints.get(id) ?? []).some(dependency => !dependencySatisfied(release.version, dependency.range))) {
      conflict = `reinstall dependency conflict: ${id}@${release.version}`; return undefined
    }
    const id = [...remaining].find(id => !selected.has(id))
    if (id !== undefined && actual.get(id)?.enabled === false) {
      conflict = `reinstall dependency is disabled: ${id}`
      return undefined
    }
    if (id === undefined) {
      const declarations = new Map([...selected.values(), ...retained].map(item => [item.componentId, item.dependencies ?? []]))
      const active = new Set<string>(), visited = new Set<string>()
      const acyclic = (id: string): boolean => {
        if (active.has(id)) { conflict = `reinstall dependency cycle: ${id}`; return false }
        if (visited.has(id)) return true
        active.add(id)
        for (const dependency of declarations.get(id) ?? []) if (dependency.host !== 'service' && !acyclic(dependency.componentId)) return false
        active.delete(id); visited.add(id); return true
      }
      if (![...declarations.keys()].every(acyclic)) return undefined
      return selected
    }
    conflict = `no compatible reinstall release: ${id}`
    for (const candidate of choices(id)) if ((constraints.get(id) ?? []).every(dependency => dependencySatisfied(candidate.version, dependency.range))) {
      const next = new Map(selected); next.set(id, candidate)
      const result = search(next, new Set(remaining))
      if (result) return result
    }
    return undefined
  }
  const result = search(new Map(), required)
  if (!result) throw new Error(conflict)
  return [...result.values()]
}

export function defaultClientReleases(releases: ReleaseManifest[], platform: string, defaultComponentIds: string[], hostApis?: string[]): ReleaseManifest[] {
  return latestComponentReleases(releases.filter(release => {
    if (release.clientInstall === undefined || !clientInstallSupportsPlatform(release.clientInstall, platform)) return false
    return releaseHost(release.hostApi) === 'core' && isTrustedInstallPublisher(release) && release.type === 'feature' && release.businessScope?.role !== 'server'
      && defaultComponentIds.includes(release.componentId)
      && (!hostApis || hostApis.includes(release.hostApi))
  }), compareReleaseVersions)
}

export async function createClientInstallPlan(input: {
  environment: DeploymentEnvironment
  platform: ClientInstallPlatform
  version: string
  bootstrap: ClientBootstrapContract
  releases: ReleaseManifest[]
  runtimes: InstallArtifact[]
  defaultComponentIds: string[]
  disabledComponentIds: string[]
  installed?: ReinstallComponent[]
  reinstallTargets?: string[]
  retirements?: PluginRetirement[]
}): Promise<ClientInstallPlan> {
  const { environment, platform, version } = input
  if (!['prod', 'test'].includes(environment) || !clientInstallPlatforms.includes(platform)) throw new Error('invalid install target')
  if (!releaseAllowed(environment, version)) throw new Error('invalid install product version')
  const contract = checkedClientBootstrapContract(input.bootstrap)
  const catalog = new Map<string, ReleaseManifest>()
  const candidates: ReleaseManifest[] = []
  for (const release of input.releases) {
    const key = `${release.componentId}@${release.version}`
    if (catalog.has(key)) throw new Error(`duplicate install release: ${key}`)
    catalog.set(key, release)
    if (release.clientInstall === undefined || !clientInstallSupportsPlatform(release.clientInstall, platform)) continue
    if (!isTrustedInstallPublisher(release) || release.type !== 'feature' || release.businessScope?.role === 'server'
      || !contract.hostApis.includes(release.hostApi) || !releaseAllowed(environment, release.version)) continue
    candidates.push(release)
  }
  if (!input.installed) for (const id of input.defaultComponentIds) if (!input.releases.some(release => release.componentId === id)) throw new Error(`default install component is unavailable in the eligible catalog: ${id}`)
  if (input.installed) {
    checkedReinstallComponents(input.installed)
    const coreRetirements = checkedPluginRetirements((input.retirements ?? []).filter(item => item.host === 'core'), new Set())
    const retiredIds = new Set(coreRetirements.map(item => item.componentId))
    const appliedRetirements = coreRetirements
      .filter(item => input.installed!.some(installed => installed.enabled && installed.componentId === item.componentId))
      .sort((a, b) => a.componentId.localeCompare(b.componentId))
    const blocked = input.installed.find(item => item.enabled && !retiredIds.has(item.componentId) && input.disabledComponentIds.includes(item.componentId))
    if (blocked) throw new Error(`reinstall retains an environment-disabled plugin: ${blocked.componentId}; disable it through Control before reinstalling`)
    const reinstallInventory = input.installed.map(item => retiredIds.has(item.componentId) ? { ...item, enabled: false } : item)
    const compatible = input.releases.filter(release => !retiredIds.has(release.componentId) && releaseAllowed(environment, release.version) && isTrustedInstallPublisher(release)
      && (isClientPlatformId(release.componentId) || release.type === 'skill' && release.hostApi === 'skill-v1' || release.type === 'feature' && release.businessScope?.role !== 'server'
        && release.clientInstall !== undefined && clientInstallSupportsPlatform(release.clientInstall, platform) && contract.hostApis.includes(release.hostApi)))
    const enabledInstalledIds = reinstallInventory.filter(item => item.enabled && compatible.some(candidate => candidate.componentId === item.componentId)).map(item => item.componentId)
    const enabledWithCompanions = new Set([
      ...enabledInstalledIds,
      ...expandRequiredCompanionPlugins(enabledInstalledIds, compatible).filter(id =>
        reinstallInventory.find(item => item.componentId === id)?.enabled !== false
        && compatible.some(candidate => candidate.componentId === id)),
    ])
    const coveredCapabilities = new Set(latestComponentReleases(compatible.filter(release => enabledWithCompanions.has(release.componentId)), compareReleaseVersions)
      .flatMap(release => release.clientInstall?.capabilities ?? []))
    const missingCapabilities = contract.requiredCapabilities.filter(capability => !coveredCapabilities.has(capability))
    const defaultEligible = missingCapabilities.length
      ? defaultClientReleases(candidates.filter(release => !retiredIds.has(release.componentId) && !input.disabledComponentIds.includes(release.componentId)), platform, input.defaultComponentIds, contract.hostApis)
      : []
    const capabilityRoots = defaultEligible
      .filter(release => (release.clientInstall?.capabilities ?? []).some(capability => missingCapabilities.includes(capability)))
      .map(release => release.componentId)
    const selected = compatibleReinstallReleases(compatible, [...clientPlatformIds, ...capabilityRoots], reinstallInventory)
    const plan = await createClientInstallPlan({
      ...input,
      installed: undefined,
      defaultComponentIds: [],
      reinstallTargets: selected.filter(release => release.type === 'feature' || release.type === 'skill').map(release => release.componentId),
      releases: selected,
      retirements: appliedRetirements.length ? appliedRetirements : undefined,
    })
    const retained = reinstallInventory.filter(item => item.enabled && !plan.artifacts.some(artifact => artifact.componentId === item.componentId))
    checkUiHostCompatibility([...plan.artifacts.filter(artifact => artifact.type !== 'runtime'), ...retained])
    checkClientHostContractCompatibility([...plan.artifacts.filter(artifact => artifact.type !== 'runtime'), ...retained])
    return plan
  }
  const latest = new Map(latestComponentReleases(input.releases.filter(release => releaseAllowed(environment, release.version)), compareReleaseVersions).map(release => [release.componentId, release]))
  const { releases, add } = releasePlanner(async reference => {
    const release = catalog.get(`${reference.componentId}@${reference.version}`)
    if (!release) throw new Error(`install dependency missing: ${reference.componentId}@${reference.version}`)
    if (!isTrustedInstallPublisher(release) || !releaseAllowed(environment, release.version)) throw new Error(`install release is not allowed: ${reference.componentId}`)
    if (release.type === 'platform') {
      if (!isClientPlatformId(release.componentId)) throw new Error(`unknown install platform component: ${release.componentId}`)
    } else if (release.type === 'skill') {
      if (release.hostApi !== 'skill-v1' || !contract.hostApis.includes('skill-v1') || release.tools?.length) throw new Error('incompatible Skill installation release')
    } else {
      if (release.type !== 'feature' || release.businessScope?.role === 'server' || !contract.hostApis.includes(release.hostApi)
        || !release.clientInstall || !clientInstallSupportsPlatform(release.clientInstall, platform)) throw new Error(`incompatible install dependency: ${reference.componentId}`)
    }
    if (input.disabledComponentIds.includes(release.componentId)) throw new Error(`install component disabled by environment: ${release.componentId}`)
    releaseInstallArtifact(release)
    if (release.runtimePlatform !== undefined && release.runtimePlatform !== platform) throw new Error(`incompatible install runtime platform: ${release.componentId}`)
    return { ...release, dependencies: (release.dependencies ?? []).filter(dependency =>
      ['core', 'resource'].includes(dependency.host ?? releaseHost(release.hostApi) ?? '')) }
  }, message => new Error(message), { targets: [...latest.values()], latest: async componentId => {
    const release = latest.get(componentId)
    if (!release) throw new Error(`install dependency missing: ${componentId}`)
    return release
  } })
  const platformReleases = new Map(latestComponentReleases(input.releases.filter(release =>
    isClientPlatformId(release.componentId) && releaseAllowed(environment, release.version)), compareReleaseVersions)
    .map(release => [release.componentId, release]))
  for (const id of clientPlatformIds) {
    const release = platformReleases.get(id)
    if (!release) throw new Error(`install platform component missing: ${id}`)
    if (release.type !== 'platform') throw new Error(`invalid install platform component type: ${id}`)
    await add(release)
  }
  for (const release of (input.installed === undefined && input.reinstallTargets ? input.releases.filter(release => input.reinstallTargets!.includes(release.componentId)) : defaultClientReleases(candidates, platform, input.defaultComponentIds, contract.hostApis)).sort((a, b) => a.componentId.localeCompare(b.componentId))) await add(release)
  const capabilities = new Set([...releases.values()].flatMap(release => release.clientInstall?.capabilities ?? []))
  for (const capability of contract.requiredCapabilities) if (!capabilities.has(capability)) throw new Error(`required install capability missing: ${capability}`)
  const artifacts: InstallArtifact[] = [...releases.values()].map(selected => {
    const release = catalog.get(`${selected.componentId}@${selected.version}`)!
    return releaseInstallArtifact(release)
  })
  checkUiHostCompatibility(artifacts.map(installArtifactRelease))
  checkClientHostContractCompatibility(artifacts.map(installArtifactRelease))
  for (const runtime of input.runtimes) {
    checkedInstallArtifact(runtime)
    if (runtime.type !== 'runtime' || !releaseAllowed(environment, runtime.version) || artifacts.some(item => item.componentId === runtime.componentId)) throw new Error('invalid install runtime')
    artifacts.push(runtime)
  }
  for (const runtime of contract.requiredRuntimes) if (!artifacts.some(item => item.type === 'runtime' && item.componentId === runtime)) throw new Error(`required install runtime missing: ${runtime}`)
  artifacts.sort((a, b) => a.componentId.localeCompare(b.componentId))
  const retirements = input.retirements?.length
    ? checkedPluginRetirements(input.retirements, new Set(artifacts.map(item => item.componentId)))
    : undefined
  if (retirements?.some(item => item.host !== 'core')) throw new Error('invalid client install plan retirements')
  const content = JSON.parse(JSON.stringify({
    schemaVersion: 2 as const,
    environment,
    platform,
    version,
    artifacts,
    ...(retirements ? { retirements } : {}),
  })) as Omit<ClientInstallPlan, 'planId'>
  return { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
}
