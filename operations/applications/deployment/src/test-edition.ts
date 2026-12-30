// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { latestComponentReleases, releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions, isReleaseVersion } from '../../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { pluginCatalog } from '../../../../engineering/release/contracts/plugin-catalog.generated.js'
import type { PluginRetirement } from '../../../../engineering/release/contracts/plugin-retirement.js'
import { pluginPackageName } from '../../../../engineering/release/src/private-plugins.js'
import { releaseComponentIds } from '../../../../engineering/release/src/release-request.js'
import { checkedServerReleases } from '../../../../engineering/release/src/server-release-selection.js'
import type { EnvironmentPlugins } from '../contracts/environment-plugins.js'
import { parseBusinessYaml, type BusinessYaml } from '../install/business/yaml-config.js'
import { resolveEnvironmentPlugins } from './environment-plugins.js'
import { selectEnvironmentReleases } from './environment-release-selection.js'

export const testEditions = ['oss', 'full'] as const
export type TestEdition = typeof testEditions[number]
export interface TestEditionScope {
  edition: TestEdition
  repository: string
  scope: string
  components: Array<{ pluginId: string; componentId: string; host: 'core' | 'service'; ownershipHandoff: boolean; version?: string; sha256?: string }>
}

export function checkedTestScope(value: unknown, edition: TestEdition) {
  const scope = value as TestEditionScope
  const id = /^[a-z][a-z0-9-]{0,127}$/
  if (!scope || !testEditions.includes(edition) || scope.edition !== edition || !Array.isArray(scope.components) || !scope.components.length
    || new Set(scope.components.map(item => item?.componentId)).size !== scope.components.length
    || new Set(scope.components.map(item => item?.pluginId + '/' + item?.host)).size !== scope.components.length
    || scope.components.some(item => item?.version !== undefined || item?.sha256 !== undefined) && (edition !== 'full'
      || scope.components.some(item => typeof item?.version !== 'string' || !isReleaseVersion(item.version) || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)))
    || scope.components.some(item => !item || typeof item.componentId !== 'string' || !id.test(item.componentId)
      || typeof item.ownershipHandoff !== 'boolean' || typeof item.pluginId !== 'string' || !id.test(item.pluginId) || !['core', 'service'].includes(item.host)
      || releaseComponentIds.includes(item.componentId) || releaseComponentIds.includes(item.pluginId))) throw new Error('invalid or overlapping TEST extension inventory')
  pluginPackageName({ repository: scope.repository, scope: scope.scope })
  return scope
}

export function testDeploymentYaml(source: string, scope?: TestEditionScope, environment: NodeJS.ProcessEnv = process.env) {
  if (scope?.edition === 'oss') {
    let input: BusinessYaml
    try { input = load(source, { schema: JSON_SCHEMA }) as BusinessYaml } catch { throw new Error('invalid TEST deployment YAML') }
    const extensions = new Set(scope.components.flatMap(item => [item.pluginId, item.componentId]))
    if (input?.artifacts) delete input.artifacts.feeds
    for (const key of ['defaults', 'disabled'] as const) {
      if (Array.isArray(input?.plugins?.[key])) input.plugins[key] = input.plugins[key].filter(id => !extensions.has(id))
    }
    for (const values of [input?.plugins?.config, input?.plugins?.secrets, input?.storage?.bindings, input?.deployment?.targets]) {
      if (values && typeof values === 'object') for (const id of extensions) delete values[id]
    }
    if (Array.isArray(input?.runtime?.seedFiles)) input.runtime.seedFiles = input.runtime.seedFiles.filter(item => !extensions.has(item?.componentId))
    if (Array.isArray(input?.migrations) && input.migrations.length) {
      input.migrations = input.migrations.filter(item => !extensions.has(item?.componentId))
      if (!input.migrations.length) delete input.migrationRepository
    }
    source = dump(input)
  }
  const yaml = parseBusinessYaml(source, environment)
  if (yaml.environment !== 'test' || yaml.purpose !== 'dev' || yaml.candidateFile || yaml.productionArchive) throw new Error('TEST delivery requires purpose=dev, environment=test')
  const feeds = yaml.artifacts.feeds ?? []
  if (scope?.edition === 'full') {
    if (feeds.length !== 1 || feeds[0]!.sourceKind !== 'teams' || feeds[0]!.repository !== scope.repository || feeds[0]!.scope !== scope.scope) {
      throw new Error('full TEST requires the exact official extension feed')
    }
  } else if (feeds.length) throw new Error('TEST extension feed requires an explicit full inventory')
  return yaml
}

export function disabledTestPlugins(plugins: EnvironmentPlugins) {
  const retirements: PluginRetirement[] = []
  for (const plugin of pluginCatalog) {
    if (!plugins.disabled.includes(plugin.id) && !(plugin.service && plugins.disabled.includes(plugin.service))) continue
    if (plugin.client) retirements.push({ componentId: plugin.client, host: 'core', action: 'disable', reason: 'Disabled by TEST environment policy' })
    if (plugin.service) retirements.push({ componentId: plugin.service, host: 'service', action: 'disable', reason: 'Disabled by TEST environment policy' })
  }
  return retirements
}

export async function selectTestEdition(main: ReleaseManifest[], plugins: EnvironmentPlugins, scope: TestEditionScope, signed: ReleaseManifest[]) {
  const mainIds = new Set(releaseComponentIds)
  if (main.some(release => !mainIds.has(release.componentId) || !release.npmArtifact)) throw new Error('TEST base selection outside the main component inventory')
  if (scope.edition === 'oss' && signed.length) throw new Error('OSS cannot select extensions')
  const publisher = pluginPackageName({ repository: scope.repository, scope: scope.scope })
  const latest = latestComponentReleases(signed, compareReleaseVersions)
  const extensions: ReleaseManifest[] = []
  const retirements = disabledTestPlugins(plugins)
  const available = new Set(latest.map(item => item.componentId))
  const required = new Set(scope.components.filter(item => item.ownershipHandoff || item.version || available.has(item.componentId)).map(item => item.pluginId))
  const disabled = new Set(scope.components.filter(item => plugins.disabled.includes(item.componentId) || plugins.disabled.includes(item.pluginId)).map(item => item.pluginId))
  for (const { componentId, pluginId, host, version, sha256 } of scope.components) {
    if (scope.edition === 'oss' || disabled.has(pluginId) || !required.has(pluginId)) {
      retirements.push({ componentId, host, action: 'disable', reason: 'Outside the selected TEST edition or disabled by the environment policy' })
      continue
    }
    const release = version ? signed.find(item => item.componentId === componentId && item.version === version)
      : latest.find(item => item.componentId === componentId)
    if (!release || version && release.sha256 !== sha256 || release.npmArtifact || release.publisher !== publisher || release.source?.ref !== scope.repository
      || release.businessScope?.id !== pluginId || releaseHost(release.hostApi) !== host) throw new Error(`missing or mismatched signed TEST extension: ${componentId}`)
    extensions.push(release)
  }
  const candidates = [...main, ...extensions]
  const { disabledComponents } = resolveEnvironmentPlugins(plugins, candidates)
  const enabled = candidates.filter(item => !disabledComponents.includes(item.componentId))
  const releases = checkedServerReleases(await selectEnvironmentReleases(enabled, plugins, true), scope.edition === 'full')
  return { releases, retirements }
}

export function assertTestInventory(role: 'client' | 'server', releases: ReleaseManifest[], components: unknown) {
  if (!Array.isArray(components)) throw new Error(`TEST ${role} inventory missing`)
  const expected = new Map(releases.filter(item => role === 'client' ? ['core', 'resource'].includes(releaseHost(item.hostApi) ?? '')
    : item.hostApi === 'server-host-v1' || releaseHost(item.hostApi) === 'service').map(item => [item.componentId, item.version]))
  const enabled = components.filter(item => item.installation?.enabled === true)
  if (!expected.size || expected.size !== enabled.length || new Set(enabled.map(item => item.id)).size !== expected.size
    || enabled.some(item => !expected.has(item.id) || expected.get(item.id) !== item.version || item.health !== 'healthy')) throw new Error(`TEST ${role} inventory differs from the frozen edition`)
}
