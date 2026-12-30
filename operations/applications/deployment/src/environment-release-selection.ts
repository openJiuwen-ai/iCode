// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { releasePlanner } from '../../../../framework/shared/dependencies/release-planner.js'
import { validateReleaseSet } from '../../../../engineering/release/validation/release-set.js'
import type { EnvironmentPlugins } from '../contracts/environment-plugins.js'
import { assertEnvironmentComponentsAllowed, dynamicPluginCatalogFromReleases, resolveEnvironmentPlugins } from './environment-plugins.js'

export function mainReleasePolicy(releases: ReleaseManifest[], input: EnvironmentPlugins): EnvironmentPlugins {
  const { policy } = resolveEnvironmentPlugins(input)
  if (policy.disabled.length) throw new Error('MAIN deploys all archived plugins; remove plugins.disabled from the MAIN configuration')
  const ids = new Set(releases.map(release => release.componentId))
  for (const release of releases) {
    if (release.type !== 'feature') continue
    for (const dependency of release.dependencies ?? []) {
      if (!dependency.optional && !ids.has(dependency.componentId)) {
        throw new Error(`MAIN plugin has no archived component: ${dependency.componentId}`)
      }
    }
  }
  const plugins = dynamicPluginCatalogFromReleases(releases)
  return {
    defaults: plugins.map(plugin => plugin.id),
    disabled: [],
    config: policy.config,
    ...(policy.secrets ? { secrets: policy.secrets } : {}),
  }
}

export async function selectEnvironmentReleases(releases: ReleaseManifest[], policy: EnvironmentPlugins, all = false): Promise<ReleaseManifest[]> {
  const catalog = dynamicPluginCatalogFromReleases(releases)
  const { defaultComponents } = resolveEnvironmentPlugins(policy, catalog)
  const ids = new Set(defaultComponents)
  for (const id of ids) if (!releases.some(release => release.componentId === id)) throw new Error(`default plugin has no archived component: ${id}`)
  const infrastructure = new Set(['control-host', 'business-host', 'control-cli', 'server-runtime', 'server-install', 'server-deployment'])
  const roots = all ? releases : releases.filter(release => ids.has(release.componentId) || infrastructure.has(release.componentId)
    || releaseHost(release.hostApi) === 'core' && release.type === 'platform')
  const archive = new Map(releases.map(release => [release.componentId, release]))
  const archived = (componentId: string) => {
    const release = archive.get(componentId)
    if (!release) throw new Error(`required archived provider is missing: ${componentId}`)
    return release
  }
  const closure = releasePlanner(async target => {
    const release = archived(target.componentId)
    if (release.version !== target.version) throw new Error(`frozen archived provider differs: ${target.componentId}`)
    return release
  }, message => new Error(message), { targets: roots, latest: async componentId => archived(componentId) })
  for (const root of roots) await closure.add(root)
  const selected = releases.filter(release => closure.releases.has(release.componentId))
  validateReleaseSet(selected)
  assertEnvironmentComponentsAllowed(selected.map(release => release.componentId), policy, catalog)
  return selected
}
