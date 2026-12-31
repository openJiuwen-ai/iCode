// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import { latestComponentReleases, releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkReleaseUiMetadata } from '../../../../../engineering/release/contracts/ui-api.js'
import { checkReleaseClientHostContracts } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import { clientReleaseSupportsPlatform } from '../../../../../framework/client/installation/src/install-plan.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { isDeepStrictEqual } from 'node:util'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import { hasClientUpdateCapability, isControlPushEligibleNode } from '../../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds, REMOTE_HEADLESS_ROLLOUT_ERROR } from '../../../../devices/src/remote-headless.js'
import type { ClientUpdateInput } from '../../contracts/client-update.js'
import type { FrozenDeploymentPlan, FrozenHostPlan } from '../../contracts/deployment-plan.js'
import type { DeploymentSelection, StoredDeploymentExecution, StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'
import {
  assertEnvironmentComponentsAllowed,
  assertEnvironmentDeploymentAllowed,
  expandRequiredCompanionPlugins,
  resolveEnvironmentPlugins,
} from '../environment-plugins.js'
import { pluginRetirementReplacements, pluginRetirementTargets } from '../plugin-retirement.js'
import { clientUpgradeSkipReason, isLocalPluginComponent } from '../runtime/deployment-isolation.js'
import {
  admissionSelection,
  buildClientUpdateServerQuery,
  buildServerComponentQuery,
  candidateReleaseIds,
  computeUsageHosts,
  deploymentBaselineNodes,
  errorMessage,
  isChangingHost,
  isServerRelease,
  isTerminalPhase,
  snapshotNodesIdentity,
  type CatalogReleaseReference,
} from './deployment-analysis.js'
import { buildFrozenDeploymentPlan, resolveDeploymentBaselines, type BaselineReader } from './deployment-baselines.js'

export interface ClientAdmissionDependencies extends BaselineReader {
  withStore<T>(work: () => Promise<T>): Promise<T>
  assertNotHeld(): void
  snapshotNodes(): StoredNode[]
  currentNodes(): StoredNode[]
  executions(): StoredDeploymentExecution[]
  previews(): StoredDeploymentPreview[]
  environmentPlugins(): EnvironmentPlugins
  prepareTimeoutMs: number
  timestamp(): string
  catalog(references?: CatalogReleaseReference[], selection?: 'current' | 'immutable'): Promise<{ candidate?: MainCandidate; revision: string; releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[] }>
  assertClientAdmission?(candidate: MainCandidate, selection: DeploymentSelection): Promise<void>
  assertClientAdmissionCurrent?(candidate: MainCandidate, selection: DeploymentSelection): void
  checkPluginUsage?(hosts: Array<{ nodeId: string; releases: ReleaseManifest[] }>): Promise<void>
  observe?: ObserveService
}

export async function selectClientUpdateTargets(
  deps: Pick<ClientAdmissionDependencies, 'catalog'> & Partial<Pick<ClientAdmissionDependencies, 'environmentPlugins'>>,
  nodeIds: string[],
  targets: ClientUpdateInput['targets'],
  allLatest: boolean,
) {
  const catalog = await deps.catalog(allLatest ? undefined : targets, 'current')
  const disabledComponents = deps.environmentPlugins
    ? new Set(resolveEnvironmentPlugins(deps.environmentPlugins(), catalog.releases).disabledComponents)
    : new Set<string>()
  const releases = allLatest
    ? latestComponentReleases(catalog.releases.filter(release => !isServerRelease(release) && !disabledComponents.has(release.componentId)), compareReleaseVersions)
    : targets.map(target => {
      const release = catalog.releases.find(item => item.componentId === target.componentId && item.version === target.version)
      if (!release || isServerRelease(release)) throw new HttpError(409, 'client update selection requires eligible client releases')
      return release
    })
  if (!releases.length) throw new HttpError(409, 'client update selection has no eligible releases')
  return {
    nodeIds: [...nodeIds],
    targets: releases.map(({ componentId, version }) => ({ componentId, version })),
  }
}

function canReplaceClientComponentWithoutHistory(
  component: StoredNode['components'][number],
  targetIds: ReadonlySet<string>,
): boolean {
  if (!component.installation || !component.installation.artifactSha256 || component.installation.version !== component.version) return false
  if (isLocalPluginComponent(component) || !targetIds.has(component.id)) return false
  if (component.type === 'feature' || component.type === 'skill') return true
  return component.type === 'platform' && isClientPlatformId(component.id) && component.health === 'healthy'
}

export function isExternalSignedFeedRelease(release: Pick<ReleaseManifest, 'npmArtifact' | 'sourceKind' | 'publisher'>): boolean {
  return release.npmArtifact === undefined
    && release.sourceKind === 'teams'
    && typeof release.publisher === 'string'
    && /^@[a-z0-9][a-z0-9._-]*\/plugins$/.test(release.publisher)
}

function resolveDeviceTargets(
  node: StoredNode,
  selection: DeploymentSelection,
  input: ClientUpdateInput,
  admittedReleases: ReleaseManifest[],
  candidate: MainCandidate | undefined,
  environmentPlugins: EnvironmentPlugins,
): { targets: CatalogReleaseReference[]; deferredExternalFeeds?: string[]; deferredTargets?: CatalogReleaseReference[]; missingProviderError?: string } {
  const policy = resolveEnvironmentPlugins(environmentPlugins, admittedReleases)
  const disabledComponents = new Set(policy.disabledComponents)
  const retiredCoreIds = new Set([
    ...(candidate?.retirements ?? []),
    ...(input.testRetirements ?? []),
  ].filter(item => item.host === 'core').map(item => item.componentId))
  const disabledInstalledIds = new Set(
    node.components
      .filter(component => component.installation?.enabled === false)
      .map(component => component.id),
  )
  const bulkSelection = selection.targets.length > 1 || input.productReleaseId !== undefined
  const targets = selection.targets.filter(target => {
    if (disabledComponents.has(target.componentId) || retiredCoreIds.has(target.componentId)) return false
    if (bulkSelection && disabledInstalledIds.has(target.componentId)) return false
    if (!bulkSelection) return true
    const matched = admittedReleases.find(release => release.componentId === target.componentId && release.version === target.version)
    return !matched || clientReleaseSupportsPlatform(matched, node.platform)
  })
  const applyCapabilityGate = (resolved: CatalogReleaseReference[]): { targets: CatalogReleaseReference[]; deferredExternalFeeds?: string[]; deferredTargets?: CatalogReleaseReference[]; missingProviderError?: string } => {
    if (!resolved.length || hasClientUpdateCapability(node, 'external-feeds')) return { targets: resolved }
    const resolvedById = new Map<string, { target: CatalogReleaseReference; release: ReleaseManifest }>()
    const deferredIds = new Set<string>()
    for (const target of resolved) {
      const matched = admittedReleases.find(release => release.componentId === target.componentId && release.version === target.version)
      if (!matched) continue
      resolvedById.set(target.componentId, { target, release: matched })
      if (isExternalSignedFeedRelease(matched)) {
        deferredIds.add(target.componentId)
      }
    }
    if (!deferredIds.size) return { targets: resolved }
    const enabledInstalledById = new Map(
      node.components
        .filter(component => component.installation?.enabled && !isLocalPluginComponent(component))
        .map(component => [component.id, component] as const),
    )
    let expanded = true
    while (expanded) {
      expanded = false
      for (const deferredId of [...deferredIds]) {
        const installed = enabledInstalledById.get(deferredId)
        if (!installed) continue
        for (const dep of checkedCatalogDependencyDeclarations(installed.dependencies, installed.id)) {
          if (dep.host === 'service' || deferredIds.has(dep.componentId)) continue
          const providerTarget = resolvedById.get(dep.componentId)
          if (providerTarget && !dependencySatisfied(providerTarget.release.version, dep.range)) {
            deferredIds.add(dep.componentId)
            expanded = true
          }
        }
      }
      for (const target of resolved) {
        if (deferredIds.has(target.componentId)) continue
        const matched = resolvedById.get(target.componentId)?.release
        if (!matched) continue
        for (const dep of checkedCatalogDependencyDeclarations(matched.dependencies, matched.componentId)) {
          if (dep.host === 'service' || !deferredIds.has(dep.componentId)) continue
          const installedProvider = enabledInstalledById.get(dep.componentId)
          if (!dep.optional || installedProvider) {
            deferredIds.add(target.componentId)
            expanded = true
            break
          }
        }
      }
    }
    const deferredExternalFeeds = [...deferredIds].sort()
    const deferredTargets = resolved.filter(target => deferredIds.has(target.componentId))
    const nonExternal = resolved.filter(target => !deferredIds.has(target.componentId))
    if (!nonExternal.length) {
      return {
        targets: [],
        missingProviderError: `client daemon requires external-feeds capability before installing external signed feed plugins: ${node.id} (${deferredExternalFeeds.join(', ')})`,
      }
    }
    return { targets: nonExternal, deferredExternalFeeds, deferredTargets }
  }
  if (!targets.length) return applyCapabilityGate(targets)
  for (let index = 0; index < targets.length; index++) {
    const consumer = admittedReleases.find(release => release.componentId === targets[index]!.componentId && release.version === targets[index]!.version)
    if (!consumer) continue
    for (const dependency of checkedCatalogDependencyDeclarations(consumer.dependencies, consumer.componentId)) {
      if (dependency.optional || dependency.host === 'service' || targets.some(target => target.componentId === dependency.componentId) || node.components.some(component => component.id === dependency.componentId && component.installation)) continue
      const host = dependency.host ?? releaseHost(consumer.hostApi)
      const provider = admittedReleases.filter(release =>
        release.componentId === dependency.componentId && !isServerRelease(release)
        && clientReleaseSupportsPlatform(release, node.platform) && dependencySatisfied(release.version, dependency.range)
        && (!host || releaseHost(release.hostApi) === host)).sort((a, b) => compareReleaseVersions(b.version, a.version))[0]
      if (!provider) return { targets: [], missingProviderError: `declared provider has no eligible release for this device: ${node.id}/${dependency.componentId}` }
      targets.push({ componentId: provider.componentId, version: provider.version })
    }
    for (const companionId of expandRequiredCompanionPlugins([consumer.componentId], admittedReleases)) {
      if (companionId === consumer.componentId || disabledComponents.has(companionId) || retiredCoreIds.has(companionId)) continue
      if (targets.some(target => target.componentId === companionId) || node.components.some(component => component.id === companionId && component.installation)) continue
      const requested = selection.targets.find(target => target.componentId === companionId)
      if (!requested) continue
      const companion = admittedReleases.find(release =>
        release.componentId === requested.componentId && release.version === requested.version
        && !isServerRelease(release) && clientReleaseSupportsPlatform(release, node.platform))
      if (!companion) continue
      targets.push({ componentId: companion.componentId, version: companion.version })
    }
  }
  return applyCapabilityGate(targets)
}

export async function admitProtocolOneClientUpdate(deps: ClientAdmissionDependencies, input: ClientUpdateInput, actor: AdminActor) {
  const startedAt = performance.now()
  const selection: DeploymentSelection = { scope: 'client', nodeIds: input.nodeIds, targets: input.targets }
  const nodes = await deps.withStore(async () => {
    deps.assertNotHeld()
    assertControlPushEligibleNodeIds(selection.nodeIds, deps.currentNodes())
    return deps.snapshotNodes()
  })
  const hasUnresolvedLegacyWork = (nodeId: string) =>
    deps.executions().some(execution => execution.hosts.some(status => status.nodeId === nodeId && !isTerminalPhase(status.phase)))
    || deps.previews().some(preview => preview.authorizedAt && !preview.childPlanId && !preview.withdrawnAt && !preview.supersededBy
      && !preview.error && preview.selection.nodeIds.includes(nodeId) && !preview.repairedNodeIds?.includes(nodeId))
  const nodeError = (nodeId: string) => {
    const node = nodes.find(item => item.id === nodeId)
    if (!node) return `client is missing or no longer eligible: ${nodeId}`
    if (!isControlPushEligibleNode(node)) return REMOTE_HEADLESS_ROLLOUT_ERROR
    if (node.clientUpdateProtocol !== 1) return `client requires protocol 1 bootstrap: ${nodeId}`
    if (!node.components.some(item => item.id === 'client-core' && item.installation?.enabled)) return `client Core is missing or disabled: ${nodeId}`
    try {
      for (const component of node.components) {
        if (component.installation) {
          checkInstallation(component.installation)
          checkedCatalogDependencyDeclarations(component.dependencies, component.id)
        }
      }
    } catch (error) {
      return `client installation facts are invalid: ${nodeId}: ${errorMessage(error)}`
    }
    if (hasUnresolvedLegacyWork(nodeId)) return `client has unresolved legacy deployment work; reconcile before protocol 1 delivery: ${nodeId}`
    return undefined
  }
  const initialCatalogStartedAt = performance.now()
  let catalog = await deps.catalog(selection.targets, 'immutable')
  const initialCatalogMs = Math.round(performance.now() - initialCatalogStartedAt)
  if (selection.targets.length === 1 && input.productReleaseId === undefined) {
    assertEnvironmentComponentsAllowed(selection.targets.map(item => item.componentId), deps.environmentPlugins())
  }
  for (const target of selection.targets) {
    const release = catalog.releases.find(item => item.componentId === target.componentId && item.version === target.version)
    if (!release || isServerRelease(release)) throw new HttpError(409, `eligible client publication is missing: ${target.componentId}@${target.version}`)
    if (!releaseHost(release.hostApi)) throw new HttpError(422, `unsupported host API: ${release.componentId}/${release.hostApi}`)
    try { checkReleaseUiMetadata(release); checkReleaseClientHostContracts(release) } catch (error) { throw new HttpError(422, errorMessage(error)) }
    if (catalog.candidate && !catalog.candidate.components.some(item => item.release.componentId === target.componentId && item.release.version === target.version)) {
      throw new HttpError(409, 'client target is outside the admitted candidate')
    }
  }
  if (catalog.candidate) await deps.assertClientAdmission?.(catalog.candidate, selection)
  const relevantNodes = deploymentBaselineNodes(selection, catalog.baselineReleases, nodes)
  const eligibleNodes = relevantNodes.filter(node => !nodeError(node.id))
  const serviceQuery = () => {
    const releases = [...catalog.baselineReleases, ...catalog.releases]
    return catalog.candidate
      ? buildServerComponentQuery(eligibleNodes, releases, candidateReleaseIds(selection, catalog.releases))
      : buildClientUpdateServerQuery(eligibleNodes, releases, input.targets)
  }
  const observed = await deps.serverComponents({ componentIds: serviceQuery().componentIds })
  const initialAdmittedReleases = catalog.releases.filter(release =>
    (!selection.targets.some(target => target.componentId === release.componentId)
      || selection.targets.some(target => target.componentId === release.componentId && target.version === release.version))
    && (!catalog.candidate || catalog.candidate.components.some(item => item.release.componentId === release.componentId && item.release.version === release.version)))
  const skippedReplacedKeys = new Set<string>()
  const retainedClientRefs: CatalogReleaseReference[] = []
  for (const node of eligibleNodes) {
    const resolved = resolveDeviceTargets(node, selection, input, initialAdmittedReleases, catalog.candidate, deps.environmentPlugins())
    const targetIds = new Set(resolved.targets.map(item => item.componentId))
    for (const component of node.components) {
      if (!component.installation || isLocalPluginComponent(component) || !['feature', 'platform', 'skill'].includes(component.type)) continue
      if (canReplaceClientComponentWithoutHistory(component, targetIds)) {
        skippedReplacedKeys.add(`${component.id}@${component.installation.version}`)
        continue
      }
      retainedClientRefs.push({ componentId: component.id, version: component.installation.version })
    }
  }
  const distinctCatalogRefs = [...new Map([
    ...selection.targets,
    ...observed.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version })),
    ...retainedClientRefs,
  ].map(item => [`${item.componentId}@${item.version}`, item] as const)).values()]
  const distinctRetainedClientRefCount = new Set(retainedClientRefs.map(item => `${item.componentId}@${item.version}`)).size
  const fullCatalogStartedAt = performance.now()
  const current = await deps.catalog(distinctCatalogRefs, 'immutable')
  const fullCatalogMs = Math.round(performance.now() - fullCatalogStartedAt)
  if (current.revision !== catalog.revision || current.candidate?.id !== catalog.candidate?.id) {
    throw new HttpError(409, 'publication catalog changed during client admission')
  }
  catalog = current
  const planStartedAt = performance.now()
  const server = await deps.serverComponents(serviceQuery())
  const plans: FrozenDeploymentPlan[] = []
  const hosts: Array<{ nodeId: string; releases: ReleaseManifest[]; desiredReleases?: ReleaseManifest[]; deferredExternalFeeds?: string[]; deferredReleases?: ReleaseManifest[]; retirement?: FrozenHostPlan['retirement']; error?: string }> = []
  const admittedReleases = catalog.releases.filter(release =>
    (!selection.targets.some(target => target.componentId === release.componentId)
      || selection.targets.some(target => target.componentId === release.componentId && target.version === release.version))
    && (!catalog.candidate || catalog.candidate.components.some(item => item.release.componentId === release.componentId && item.release.version === release.version)))
  for (const nodeId of selection.nodeIds) {
    try {
      const rejected = nodeError(nodeId)
      if (rejected) throw new HttpError(409, rejected)
      const node = nodes.find(item => item.id === nodeId)!
      const resolvedTargets = resolveDeviceTargets(node, selection, input, admittedReleases, catalog.candidate, deps.environmentPlugins())
      if (resolvedTargets.missingProviderError) throw new HttpError(409, resolvedTargets.missingProviderError)
      const targets = resolvedTargets.targets
      if (!targets.length) { hosts.push({ nodeId, releases: [] }); continue }
      for (const target of targets) {
        const release = admittedReleases.find(item => item.componentId === target.componentId && item.version === target.version)!
        if (!releaseHost(release.hostApi)) throw new HttpError(422, `unsupported host API: ${release.componentId}/${release.hostApi}`)
        try { checkReleaseUiMetadata(release); checkReleaseClientHostContracts(release) } catch (error) { throw new HttpError(422, errorMessage(error)) }
        if (!clientReleaseSupportsPlatform(release, node.platform)) throw new HttpError(409, `client release does not support device platform: ${nodeId}/${target.componentId}`)
      }
      const perDevice = {
        ...selection,
        nodeIds: [nodeId],
        targets,
        ...(input.testRetirements ? { disableTargets: input.testRetirements.map(item => item.componentId) } : {}),
      }
      const actual = await resolveDeploymentBaselines(deps, [node], catalog.baselineReleases, admittedReleases, new Set(), candidateReleaseIds(perDevice, admittedReleases), perDevice, server, {
        replaceClientTargetsWithoutHistory: true,
        ...(resolvedTargets.deferredExternalFeeds?.length ? { deferredClientComponentIds: new Set(resolvedTargets.deferredExternalFeeds) } : {}),
      })
      const targetIds = new Set(targets.map(target => target.componentId))
      const retirementSource = catalog.candidate ?? (input.testRetirements ? {
        retirements: input.testRetirements,
        components: admittedReleases.filter(release => targetIds.has(release.componentId)).map(release => ({ release })),
      } : undefined)
      const retirementMembers = retirementSource ? pluginRetirementTargets(retirementSource, node.components, 'core', targetIds) : []
      const replacements = retirementMembers.length ? pluginRetirementReplacements(retirementSource!, node.components, targetIds) : {}
      const retirementTargets = retirementMembers.length ? [{
        nodeId,
        retirements: structuredClone(retirementSource!.retirements!.filter(item => retirementMembers.some(member => member.id === item.componentId))),
        installations: Object.fromEntries(retirementMembers.map(item => [item.id, structuredClone(item.installation!)])),
        ...(Object.keys(replacements).length ? { replacements } : {}),
      }] : undefined
      const { plan, compatibilityWarnings } = buildFrozenDeploymentPlan(
        { createdBy: actor.userId, catalogRevision: catalog.revision, releaseSnapshotId: '', selection: perDevice, hostTargets: [], retirementTargets },
        actual,
        admittedReleases,
        { candidate: catalog.candidate, createdAt: deps.timestamp(), prepareTimeoutMs: deps.prepareTimeoutMs, environmentPlugins: deps.environmentPlugins() },
      )
      if (compatibilityWarnings.length) throw new HttpError(409, compatibilityWarnings.map(item => item.reason).join('; '))
      if (plan.hosts.some(host => host.role === 'server' && isChangingHost(host) || host.role === 'client' && host.nodeId !== nodeId && isChangingHost(host))) {
        throw new HttpError(409, 'client update cannot change Service or another device')
      }
      const baseline = actual.find(item => item.nodeId === nodeId)
      const host = plan.hosts.find(item => item.nodeId === nodeId)
      const reason = (baseline && clientUpgradeSkipReason(baseline)) ?? (host && clientUpgradeSkipReason(host))
      if (reason) throw new HttpError(409, reason)
      if (catalog.candidate) await deps.assertClientAdmission?.(catalog.candidate, admissionSelection(perDevice, plan))
      await deps.checkPluginUsage?.(computeUsageHosts(plan))
      plans.push(plan)
      const deferredReleases = (resolvedTargets.deferredTargets ?? [])
        .map(target => admittedReleases.find(release => release.componentId === target.componentId && release.version === target.version))
        .filter((release): release is ReleaseManifest => Boolean(release))
      hosts.push({
        nodeId,
        releases: host?.components.filter(item => item.change && item.enabled).map(item => item.release) ?? [],
        desiredReleases: host?.components.filter(item => item.enabled && (item.change || targets.some(target => target.componentId === item.release.componentId))).map(item => item.release)
          ?? targets.filter(target => node.components.some(item => item.id === target.componentId && item.installation?.enabled)).map(target => catalog.releases.find(item => item.componentId === target.componentId && item.version === target.version)!),
        ...(resolvedTargets.deferredExternalFeeds?.length ? { deferredExternalFeeds: resolvedTargets.deferredExternalFeeds, deferredReleases } : {}),
        ...(host?.retirement ? { retirement: host.retirement } : {}),
      })
    } catch (error) {
      if (input.validation) throw error
      hosts.push({ nodeId, releases: [], error: errorMessage(error) })
    }
  }
  const assertCurrent = async () => {
    deps.assertNotHeld()
    if (!isDeepStrictEqual(snapshotNodesIdentity(relevantNodes), snapshotNodesIdentity(deploymentBaselineNodes(selection, catalog.baselineReleases, deps.snapshotNodes())))) {
      throw new HttpError(409, 'client installations changed during admission')
    }
    for (const nodeId of hosts.filter(host => !host.error).map(host => host.nodeId)) {
      const node = deps.currentNodes().find(item => item.id === nodeId)
      if (node && !isControlPushEligibleNode(node)) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
      if (!node || node.clientUpdateProtocol !== 1 || ['revoked', 'uninstalled'].includes(node.lifecycle ?? '')) {
        throw new HttpError(409, 'client eligibility changed during admission')
      }
      if (hasUnresolvedLegacyWork(nodeId)) throw new HttpError(409, `client has unresolved legacy deployment work; reconcile before protocol 1 delivery: ${nodeId}`)
    }
    for (const plan of plans) {
      assertEnvironmentDeploymentAllowed(plan, deps.environmentPlugins())
      if (catalog.candidate) deps.assertClientAdmissionCurrent?.(catalog.candidate, admissionSelection(selection, plan))
      await deps.checkPluginUsage?.(computeUsageHosts(plan))
    }
  }
  deps.observe?.event('control.client_update.admit', {
    deviceCount: selection.nodeIds.length,
    eligibleDeviceCount: eligibleNodes.length,
    targetCount: selection.targets.length,
    distinctBaselineRefCount: distinctCatalogRefs.length,
    retainedClientBaselineRefCount: distinctRetainedClientRefCount,
    skippedReplacedBaselineRefCount: skippedReplacedKeys.size,
    initialCatalogMs,
    fullCatalogMs,
    planMs: Math.round(performance.now() - planStartedAt),
    totalMs: Math.round(performance.now() - startedAt),
  })
  return {
    catalogRevision: catalog.revision,
    ...(catalog.candidate ? { candidateId: catalog.candidate.id } : {}),
    releases: catalog.releases,
    baselineReleases: catalog.baselineReleases,
    hosts,
    assertCurrent,
  }
}
