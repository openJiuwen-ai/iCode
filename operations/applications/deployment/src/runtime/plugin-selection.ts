// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { latestComponentReleases, releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { releasePlanner } from '../../../../../framework/shared/dependencies/release-planner.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { assertEnvironmentComponentsAllowed, dynamicPluginCatalogFromReleases } from '../environment-plugins.js'
import type { EnvironmentPlugins } from '../../contracts/environment-plugins.js'

export function deploymentPlugins(releases: ReleaseManifest[]) {
  const raw = new Map<string, { id: string; client?: string; service?: string }>()
  for (const release of releases) {
    if (release.type !== 'feature') continue
    const side = release.businessScope?.role === 'server' || releaseHost(release.hostApi) === 'service' ? 'service' : 'client'
    const id = release.businessScope?.id ?? (side === 'service' ? release.componentId.replace(/-server$/, '') : release.componentId)
    const plugin = raw.get(id) ?? { id }
    if (plugin[side] && plugin[side] !== release.componentId) throw new Error('conflicting plugin component: ' + id)
    plugin[side] = release.componentId
    raw.set(id, plugin)
  }
  const plugins = new Map<string, { id: string; client?: string; service?: string }>()
  for (const entry of dynamicPluginCatalogFromReleases(releases)) {
    plugins.set(entry.id, {
      id: entry.id,
      ...(entry.client ? { client: entry.client } : {}),
      ...(entry.service ? { service: entry.service } : {}),
    })
  }
  return plugins
}

export async function pluginInstallSelection(ids: string[], releases: ReleaseManifest[], policy: EnvironmentPlugins, options?: { clientOnly: boolean; services: ComponentState[]; serverOnly?: boolean }) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('select unique plugin IDs')
  const plugins = deploymentPlugins(releases)
  const catalog = dynamicPluginCatalogFromReleases(releases)
  const roots = ids.flatMap(id => {
    const plugin = plugins.get(id)
    if (!plugin) throw new Error(`unknown plugin: ${id}`)
    if (options?.clientOnly && !plugin.client) throw new Error(`plugin requires an environment administrator deployment: ${id}`)
    return [plugin.client, ...(options?.clientOnly ? [] : [plugin.service])].filter((id): id is string => id !== undefined)
  })
  const latest = new Map(latestComponentReleases(releases, compareReleaseVersions).map(release => [release.componentId, release]))
  if (options?.clientOnly) for (const [id, candidate] of latest) if (releaseHost(candidate.hostApi) === 'service') {
    const actual = options.services.find(item => item.id === id)
    const current = actual?.installation?.enabled && actual.health === 'healthy' && actual.version === actual.installation.version
      ? releases.find(item => item.componentId === id && item.version === actual.version && item.sha256 === actual.installation!.artifactSha256) : undefined
    if (current) latest.set(id, current)
    else latest.delete(id)
  }
  const checkAllowed = (componentIds: string[]) => {
    assertEnvironmentComponentsAllowed(componentIds, policy)
    for (const componentId of componentIds) {
      const entry = catalog.find(item => item.client === componentId || item.service === componentId)
      if (entry && (policy.disabled.includes(entry.id) || (entry.service !== undefined && policy.disabled.includes(entry.service)))) {
        throw new HttpError(409, `component is disabled by environment plugin policy: ${componentId}`)
      }
    }
  }
  const eligible = async (id: string) => {
    checkAllowed([id])
    const release = latest.get(id)
    if (!release) throw new Error(`eligible plugin component is unavailable: ${id}; shared dependencies require an authorized environment administrator`)
    return release
  }
  const planner = releasePlanner(async reference => {
    checkAllowed([reference.componentId])
    const release = releases.find(item => item.componentId === reference.componentId && item.version === reference.version)
    if (!release) throw new Error(`eligible plugin dependency is unavailable: ${reference.componentId}@${reference.version}`)
    return release
  }, message => new Error(message), { targets: [...latest.values()], latest: eligible })
  for (const id of roots) await planner.add(await eligible(id))
  const selected = [...planner.releases.values()]
  checkAllowed(selected.map(item => item.componentId))
  const enableTargets = roots.filter(id => !options?.serverOnly || releaseHost(latest.get(id)!.hostApi) === 'service')
  return { targets: selected.filter(release => !options?.serverOnly || releaseHost(release.hostApi) === 'service').map(({ componentId, version }) => ({ componentId, version })), ...(enableTargets.length ? { enableTargets } : {}) }
}
