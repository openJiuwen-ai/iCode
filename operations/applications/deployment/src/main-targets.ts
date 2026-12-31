// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { EnvironmentPlugins } from '../contracts/environment-plugins.js'
import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { pluginInstallSelection } from './runtime/plugin-selection.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ReleaseWithdrawal } from '../../../../engineering/release/contracts/artifacts.js'
import type { DevicePlatform } from '../../../devices/contracts/device-platform.js'
import { isolateInstallations } from './delivery/installation-isolation.js'
import { analyzeDeploymentPlan } from './runtime/deployment-plan.js'
import { assertEnvironmentDeploymentAllowed, dynamicPluginCatalogFromReleases, resolveEnvironmentPlugins } from './environment-plugins.js'
import { pluginRetirementTargets } from './plugin-retirement.js'

export function mainEnvironmentRetirements(candidate: MainCandidate, policy: EnvironmentPlugins): Pick<MainCandidate, 'retirements' | 'components'> {
  const retirements = [...candidate.retirements ?? []]
  const catalog = dynamicPluginCatalogFromReleases(candidate.components.map(item => item.release))
  for (const plugin of catalog.filter(item => policy.disabled.includes(item.id))) for (const [componentId, host] of [[plugin.client, 'core'], [plugin.service, 'service']] as const) {
    if (componentId && !retirements.some(item => item.componentId === componentId)) retirements.push({ componentId, host, action: 'disable', reason: 'explicit environment plugin disable' })
  }
  return { retirements, components: candidate.components }
}

export async function assertMainEnvironmentInstallations(candidate: MainCandidate, policy: EnvironmentPlugins, role: 'server' | 'client', components: ComponentState[]) {
  const disabled = new Set(mainEnvironmentRetirements(candidate, policy).retirements!.map(item => item.componentId))
  if (components.some(item => disabled.has(item.id) && item.installation?.enabled)) throw new Error(`required ${role} plugin disable has not completed`)
  assertMainTargetInstallations(candidate, await mainEnvironmentTargets(candidate, policy, role, components), components)
}

export async function mainEnvironmentTargets(candidate: MainCandidate, policy: EnvironmentPlugins, role: 'server' | 'client', installed: ComponentState[]) {
  const releases = candidate.components.map(item => item.release)
  const belongs = (id: string) => {
    const release = releases.find(item => item.componentId === id)
    return release && (role === 'server' ? release.hostApi === 'server-host-v1' || releaseHost(release.hostApi) === 'service' : ['core', 'resource'].includes(releaseHost(release.hostApi) ?? ''))
  }
  const catalog = dynamicPluginCatalogFromReleases(releases)
  const disabled = new Set([
    ...catalog.filter(plugin => policy.disabled.includes(plugin.id)).flatMap(plugin => [plugin.client, plugin.service].filter(Boolean)),
    ...policy.disabled.flatMap(id => id.endsWith('-server') ? [id] : [id, `${id}-server`]),
  ])
  for (const retirement of candidate.retirements ?? []) disabled.add(retirement.componentId)
  const required = role === 'server' ? ['control-host', 'business-host'] : releases.filter(item => isClientPlatformId(item.componentId)).map(item => item.componentId)
  if (role === 'client' && !required.includes('client-core')) throw new Error('candidate has no client Core')
  const enabledPluginIds = catalog
    .filter(plugin => !policy.disabled.includes(plugin.id) && !(plugin.service !== undefined && policy.disabled.includes(plugin.service)))
    .filter(plugin => !(plugin.client && disabled.has(plugin.client)) && !(plugin.service && disabled.has(plugin.service)))
    .map(plugin => plugin.id)
  const resolvedPolicy = resolveEnvironmentPlugins(policy, releases)
  const defaults = enabledPluginIds.length ? (await pluginInstallSelection(enabledPluginIds, releases, resolvedPolicy.policy)).targets : []
  const ids = new Set([...required, ...defaults.filter(item => belongs(item.componentId)).map(item => item.componentId)])
  for (const component of installed) {
    if (!component.installation) throw new Error(`environment installation has no identity: ${component.id}`)
    if (component.installation.enabled && !disabled.has(component.id)) ids.add(component.id)
  }
  return [...ids].sort().map(componentId => {
    if (disabled.has(componentId) || !belongs(componentId)) throw new Error(`required ${role} component is disabled or outside candidate: ${componentId}`)
    const release = releases.find(item => item.componentId === componentId)!
    return { componentId, version: release.version }
  })
}

export function mainPreflightReleases(catalogReleases: Record<string, Record<string, ReleaseManifest>>, installed: ReleaseManifest[] = [],
  withdrawn: ReleaseWithdrawal[] = [], channel?: 'test' | 'prod'): ReleaseManifest[] {
  const blocked = (release: ReleaseManifest) => channel !== undefined && withdrawn.some(item =>
    item.componentId === release.componentId && item.version === release.version &&
    (item.channel === channel || channel === 'prod' && item.channel === 'test'))
  const releases = new Map<string, ReleaseManifest>()
  for (const versions of Object.values(catalogReleases)) for (const release of Object.values(versions)) if (!blocked(release)) releases.set(`${release.componentId}@${release.version}`, release)
  for (const release of installed) if (!blocked(release)) releases.set(`${release.componentId}@${release.version}`, release)
  return [...releases.values()]
}
export async function preflightMainEnvironment(input: {
  candidate: MainCandidate; policy: EnvironmentPlugins; releases: ReleaseManifest[]; catalogRevision: string
  server: ComponentState[]; clients: Array<{ id: string; health?: string; lastSeenAt?: string; platform?: DevicePlatform; components: ComponentState[] }>; validationNodeIds?: string[]
}) {
  const { candidate, policy } = input
  pluginRetirementTargets(mainEnvironmentRetirements(candidate, policy), input.server, 'service')
  const targets = await mainEnvironmentTargets(candidate, policy, 'server', input.server)
  const selected = new Set(targets.map(item => `${item.componentId}@${item.version}`))
  const disabled = new Set(mainEnvironmentRetirements(candidate, policy).retirements!.filter(item => item.host === 'service').map(item => item.componentId))
  const releases = candidate.components.map(item => item.release)
  const baselines = isolateInstallations([{ nodeId: 'server', role: 'server', components: input.server.filter(item => !disabled.has(item.id)) }],
    input.releases, releases, new Set(), selected)
  const analyzed = analyzeDeploymentPlan({ candidate, catalogRevision: input.catalogRevision, releases, baselines, nodeIds: [], targets,
    enableTargets: targets.map(item => item.componentId), scope: 'server', createdBy: 'main-environment-preflight', createdAt: new Date().toISOString(), prepareTimeoutMs: 180_000 })
  assertEnvironmentDeploymentAllowed(analyzed.plan, policy)
  return { targets, plan: analyzed.plan, dedicated: [] }
}

export function assertMainTargetInstallations(candidate: MainCandidate, targets: Array<{ componentId: string; version: string }>, components: ComponentState[]) {
  if (new Set(components.map(item => item.id)).size !== components.length) throw new Error('duplicate environment installation identity')
  for (const target of targets) {
    const release = candidate.components.find(item => item.release.componentId === target.componentId)?.release
    const actual = components.find(item => item.id === target.componentId)
    if (!release || release.version !== target.version || !actual?.installation?.enabled || actual.health !== 'healthy'
      || actual.version !== target.version || actual.installation.version !== target.version || actual.installation.artifactSha256 !== release.sha256) throw new Error(`required environment installation missing or differs: ${target.componentId}`)
  }
}
