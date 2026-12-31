// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertEnvironmentCandidate } from '../../../../../engineering/release/src/environment-releases.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedClientBootstrapContract, checkedClientInstallPolicy, clientBootstrapArchiveNames, type ClientInstallPlatform } from '../../../../../engineering/release/contracts/client-install.js'
import { clientArchiveUrl } from '../../../../../engineering/release/src/artifact-archive.js'
import { createClientInstallPlan } from './client-installation-selection.js'
import type { ReinstallComponent } from '../../../../../framework/client/installation/contracts/install-plan.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { releaseAllowed, type DeploymentEnvironment } from '../../contracts/deployment-policy.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { isClientInstallMaterial } from '../../../../../engineering/release/contracts/client-platform.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'
import { resolveEnvironmentPlugins } from '../environment-plugins.js'
import { selectProductRelease } from '../../../../../engineering/release/src/product-release.js'
import { declaredPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid install catalog object')
  return value as Record<string, unknown>
}
const string = (value: unknown) => {
  if (typeof value !== 'string' || !value) throw new Error('invalid install catalog string')
  return value
}

const isTrustedTeamsFeedRelease = (release: { sourceKind?: unknown; publisher?: unknown }): boolean =>
  release.sourceKind === 'teams'
  && typeof release.publisher === 'string'
  && /^@teams-private-[a-z0-9][a-z0-9-]{0,63}\/plugins$/.test(release.publisher)

export class InstallPlanUnavailableError extends Error {}

export async function bootstrapInstallPlan(snapshot: ReleaseCatalogSnapshot, environment: DeploymentEnvironment, platform: ClientInstallPlatform, origin: string, observe: ObserveService, plugins: EnvironmentPlugins, reinstall?: { components: ReinstallComponent[]; inventorySha256: string }, transportOnly = false, serviceComponents: ComponentState[] = [],
  readServiceCatalog?: (references: Array<{ componentId: string; version: string }>) => Promise<ReleaseCatalogSnapshot>) {
  return observe.run('installation.plan.create', { environment, platform }, async operation => {
  if (environment === 'prod' && !snapshot.productionConfirmation) {
    const candidate = snapshot.selectedRelease && snapshot.environmentReleases?.main[snapshot.selectedRelease.candidateId]
    if (!candidate || candidate.combination.id !== snapshot.selectedRelease!.combinationId) throw new Error('prod client installation requires a frozen promoted release')
    assertEnvironmentCandidate(candidate, snapshot, 'prod')
  }
  if (!/^[a-f0-9]{64}$/.test(snapshot.revision)) throw new Error('valid catalog revision is required')
  if (!snapshot.install || !Array.isArray(snapshot.install.runtimes)) throw new Error('verified client install catalog is required')
  const proofs = object(snapshot.install.artifacts)
  const download = (raw: unknown) => {
    const value = object(raw)
    const digest = string(value.sha256)
    if (!Number.isSafeInteger(value.size) || Number(value.size) <= 0 || object(proofs[digest]).size !== value.size) throw new Error('install artifact has no matching Archive verification')
    return { url: clientArchiveUrl(origin, digest), size: Number(value.size), sha256: digest }
  }
  const product = selectProductRelease(snapshot, 'client')
  if (product) {
    for (const componentId of ['platform', 'bootstrap'] as const) {
      const materials = product.product.materials?.filter(member => member.componentId === componentId)
      if (materials?.length !== 1) throw new Error(`client product requires one frozen ${componentId} material`)
      const material = materials[0]!
      const raw = snapshot[componentId][material.version]
      if (!raw || !releaseAllowed(environment, material.version)) throw new Error(`client product ${componentId} material is unavailable`)
      const digest = sha256(Buffer.from(JSON.stringify(raw)))
      if (object(raw).version !== material.version || digest !== material.sha256 || digest !== material.metadataSha256) throw new Error(`client product ${componentId} material differs from its frozen identity`)
    }
  }
  const bootstrapVersion = product ? product.product.materials!.find(member => member.componentId === 'bootstrap')!.version
    : Object.keys(snapshot.bootstrap).filter(version => releaseAllowed(environment, version)).sort((a, b) => compareReleaseVersions(b, a))[0]
  if (!bootstrapVersion) throw new InstallPlanUnavailableError(`No complete client installation package is published for ${environment}; publish client-full before installing`)
  const version = bootstrapVersion
  const bootstrap = object(snapshot.bootstrap[bootstrapVersion])
  if (bootstrap.schemaVersion !== 1 || bootstrap.version !== bootstrapVersion || bootstrap.maturity !== (bootstrapVersion.includes('-') ? 'prerelease' : 'stable')) throw new Error('invalid bootstrap identity')
  const platforms = object(bootstrap.platforms)
  if (!Object.hasOwn(platforms, platform)) throw new InstallPlanUnavailableError(`Client installation package ${version} does not support ${platform}; publish client-full for this platform`)
  const contract = checkedClientBootstrapContract(object(bootstrap.bom).bootstrap)
  const releases: ReleaseManifest[] = []
  const catalogReleases: ReleaseManifest[] = []
  for (const [componentId, versions] of Object.entries(snapshot.releases)) for (const [releaseVersion, raw] of Object.entries(versions)) {
    const value = object(raw)
    if (value.componentId !== componentId || value.version !== releaseVersion) throw new Error('install release identity mismatch')
    if (!releaseAllowed(environment, releaseVersion) || (snapshot.withdrawn ?? []).some(item => item.channel === environment && item.componentId === componentId && item.version === releaseVersion)) continue
    catalogReleases.push(value as unknown as ReleaseManifest)
    if (!isClientInstallMaterial({ ...value, componentId })) continue
    if (value.clientInstall !== undefined) checkedClientInstallPolicy(value.clientInstall)
    if (value.publisher !== 'icode-teams-official' && !isTrustedTeamsFeedRelease(value)) continue
    const artifact = download(value)
    if (!['platform', 'feature', 'skill'].includes(string(value.type))) throw new Error('invalid client release type')
    string(value.hostApi)
    checkedCatalogDependencyDeclarations(value.dependencies, componentId)
    const scope = value.businessScope === undefined ? undefined : object(value.businessScope)
    if (scope) {
      if (!['client', 'server'].includes(string(scope.role))) throw new Error('invalid install business role')
      string(scope.id); if (scope.name !== undefined) string(scope.name); string(scope.owner)
    }
    releases.push({ ...value, artifact: artifact.url } as unknown as ReleaseManifest)
  }
  const candidate = snapshot.selectedRelease ? snapshot.environmentReleases?.main[snapshot.selectedRelease.candidateId] : undefined
  const coreRetirements = (candidate ? (candidate.retirements ?? []) : declaredPluginRetirements()).filter(item => item.host === 'core')
  const installReleases = product
    ? releases.filter(release =>
      product.members.some(member => member.componentId === release.componentId && member.version === release.version && member.sha256 === release.sha256)
      || isTrustedTeamsFeedRelease(release))
    : releases
  const eligibleServiceReleases = catalogReleases.filter(release =>
    release.type === 'feature'
    && (release.businessScope?.role === 'server' || releaseHost(release.hostApi) === 'service')
    && (release.publisher === 'icode-teams-official' || isTrustedTeamsFeedRelease(release))
    && (!snapshot.productionConfirmation
      || (isTrustedTeamsFeedRelease(release) && !release.version.includes('-'))
      || snapshot.productionConfirmation.versions[release.componentId] === release.version))
  const policyCatalogReleases = [...installReleases, ...eligibleServiceReleases]
  const policy = transportOnly ? resolveEnvironmentPlugins(plugins) : resolveEnvironmentPlugins(plugins, policyCatalogReleases)
  const components = transportOnly ? { schemaVersion: 2 as const, environment, platform, version, artifacts: [], planId: '' } : await createClientInstallPlan({ environment, platform, version, bootstrap: contract, releases: installReleases, runtimes: [], defaultComponentIds: policy.defaultClientComponents, disabledComponentIds: policy.disabledComponents, ...(reinstall ? { installed: reinstall.components, retirements: coreRetirements } : {}) })
  const retiredIds = new Set((components.retirements ?? []).map(item => item.componentId))
  if (!transportOnly) {
    const retained = reinstall?.components.filter(item => item.enabled && !retiredIds.has(item.componentId) && !components.artifacts.some(artifact => artifact.componentId === item.componentId)) ?? []
    const pending: Array<{ componentId: string; range?: string; optional?: true }> = [...components.artifacts, ...retained]
      .flatMap(item => checkedCatalogDependencyDeclarations(item.dependencies, item.componentId).filter(dependency => dependency.host === 'service'))
    if (!reinstall) pending.push(...policy.defaultServiceComponents.map(componentId => ({ componentId })))
    const required = new Set(pending.map(item => item.componentId))
    const references: Array<{ componentId: string; version: string }> = []
    for (const id of required) {
      const actual = serviceComponents.find(item => item.id === id)
      if (!actual?.installation?.enabled) continue
      references.push({ componentId: actual.id, version: actual.version })
      for (const dependency of checkedCatalogDependencyDeclarations(actual.dependencies, actual.id)) required.add(dependency.componentId)
    }
    const serviceCatalog = readServiceCatalog && references.length ? await readServiceCatalog(references) : snapshot
    const visited = new Set<string>()
    while (pending.length) {
      const dependency = pending.shift()!
      const actual = serviceComponents.find(item => item.id === dependency.componentId)
      if (dependency.optional && (!actual || actual.installation?.enabled === false)) continue
      if (policy.disabledComponents.includes(dependency.componentId)) throw new InstallPlanUnavailableError(`Shared dependency is disabled by environment: ${dependency.componentId}`)
      const release = actual && serviceCatalog.releases[actual.id]?.[actual.version] as ReleaseManifest | undefined
      if (!actual?.installation?.enabled || actual.health !== 'healthy' || actual.installation.version !== actual.version
        || dependency.range !== undefined && !dependencySatisfied(actual.version, dependency.range) || !release || !releaseAllowed(environment, release.version)
        || snapshot.productionConfirmation && !(isTrustedTeamsFeedRelease(release) && !release.version.includes('-')) && snapshot.productionConfirmation.versions[actual.id] !== actual.version
        || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi)
        || release.sha256 !== actual.installation.artifactSha256
        || serviceCatalog.withdrawn?.some(item => item.channel === environment && item.componentId === actual.id && item.version === actual.version)) {
        throw new InstallPlanUnavailableError(`Shared service is not ready: ${dependency.componentId}${dependency.range === undefined ? '' : `@${dependency.range}`}; an authorized environment administrator must prepare it`)
      }
      if (visited.has(actual.id)) continue
      visited.add(actual.id)
      const dependencies = checkedCatalogDependencyDeclarations(release.dependencies, release.componentId)
      if (dependencies.some(item => item.host === 'core')) throw new Error(`shared service cannot depend on an individual client: ${actual.id}`)
      pending.push(...dependencies)
    }
  }
  if (environment === 'prod' && !transportOnly) {
    const retained = reinstall?.components.find(item => item.enabled && !retiredIds.has(item.componentId) && !components.artifacts.some(artifact => artifact.componentId === item.componentId))
    if (retained) throw new Error(`production reinstall would retain a plugin outside the promoted release: ${retained.componentId}`)
  }
  const files = object(object(platforms[platform]).files)
  const { app: appFile, node: runtimeFile } = clientBootstrapArchiveNames(platform, files)
  const nodeVersion = string(bootstrap.nodeVersion)
  compareReleaseVersions(nodeVersion, nodeVersion)
  const { planId: _, ...content } = components
  const binding = snapshot.productionConfirmation ? { confirmationId: snapshot.productionConfirmation.id } : snapshot.selectedRelease
  const plan = { ...content, ...(product ? { productRelease: product } : {}), ...(transportOnly ? { bootstrapOnly: true as const } : {}), catalogRevision: snapshot.revision, ...(binding ? { release: binding } : {}), ...(reinstall ? { reinstallBaseline: reinstall.inventorySha256 } : {}), transport: { app: { fileName: appFile, ...download(files[appFile]) }, node: { fileName: runtimeFile, version: nodeVersion, ...download(files[runtimeFile]) } } }
  const result = { ...plan, planId: sha256(Buffer.from(JSON.stringify(plan))) }
  operation.event('installation.plan.created', { environment, platform, catalogRevision: result.catalogRevision, planId: result.planId, artifacts: result.artifacts.length })
  return result
  })
}
