// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkContentStreamHostDeclaration } from '../../../framework/shared/plugin-contracts/content-stream.js'
import type { PluginScope } from '../../../framework/shared/plugin-contracts/declarations.js'
import { checkedPluginHostContracts, derivePluginHostContracts } from './client-host-contracts.js'
import type { ReleaseManifest } from './releases.js'
import { checkedReleaseTools } from './release-tools.js'
import { PluginError } from '../../../framework/shared/plugin-contracts/plugins.js'
import { ALLOWED_DEPENDENCY_KEYS, checkedActivationPolicy, checkedCatalogDependencyDeclarations, checkedDependencyDeclarations, checkPluginScope, checkedHostDispatch, checkedDispatchActions, checkedHostIdentity, checkedHostOnlyActions, checkedPluginCapabilities, checkedRemoteDelegatedActions, checkedRemoteDelegation, checkedScheduleDeclarations, checkedStartupPolicy } from '../../../framework/shared/plugin-validation/declarations.js'
import { checkObjectStorageHostDeclaration } from '../../../framework/shared/plugin-validation/object-storage.js'

export { checkedReleaseTools } from './release-tools.js'

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalJson(entry)]),
    )
  }
  return value
}

function unknownDependencyFields(dependency: unknown): Record<string, unknown> {
  const entries = Object.entries(dependency as Record<string, unknown>)
    .filter(([key, value]) => !ALLOWED_DEPENDENCY_KEYS.has(key) && value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, canonicalJson(value)] as const)
  return Object.fromEntries(entries)
}

export function checkPluginReleaseDependencies(
  artifactDependencies: unknown,
  release: Pick<ReleaseManifest, 'componentId' | 'dependencies'>,
  options: { allowUnknownFields?: boolean } = {},
): void {
  const validate = options.allowUnknownFields ? checkedCatalogDependencyDeclarations : checkedDependencyDeclarations
  const dependencies = validate(artifactDependencies, release.componentId)
  const published = validate(release.dependencies, release.componentId)
  const byId = new Map(published.map(item => [item.componentId, item]))
  if (dependencies.length !== published.length || dependencies.some(item => {
    const other = byId.get(item.componentId)
    const actions = item.actions ?? []
    const publishedActions = other?.actions ?? []
    const initialization = item.initializationActions
    const publishedInitialization = other?.initializationActions
    return !other || item.range !== other.range || item.host !== other.host || item.optional !== other.optional || item.activation !== other.activation
      || actions.length !== publishedActions.length || actions.some(action => !publishedActions.includes(action))
      || (initialization === undefined) !== (publishedInitialization === undefined)
      || initialization !== undefined && (initialization.length !== publishedInitialization?.length || initialization.some(action => !publishedInitialization.includes(action)))
      || (options.allowUnknownFields && JSON.stringify(unknownDependencyFields(item)) !== JSON.stringify(unknownDependencyFields(other)))
  })) throw new PluginError('INVALID_DEPENDENCY', 'release dependencies do not match the plugin artifact')
}

export function checkPluginReleaseMetadata(artifact: { pluginScope?: PluginScope; dependencies?: unknown; hostDispatch?: unknown; dispatchActions?: unknown; hostOnlyActions?: unknown; remoteDelegatedActions?: unknown; hostIdentity?: unknown; remoteDelegation?: unknown; capabilities?: unknown; tools?: unknown; sourceKind?: unknown; runtimePlatform?: unknown; hostApi?: unknown; uiApi?: unknown; objectStorage?: unknown; contentStream?: unknown; startup?: unknown; activation?: unknown; schedules?: unknown }, release: Pick<ReleaseManifest, 'componentId' | 'dependencies' | 'sourceKind' | 'runtimePlatform' | 'tools' | 'uiApi' | 'startup' | 'hostContracts'>): void {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw new PluginError('INVALID_DEPENDENCY', 'plugin artifact metadata is missing')
  checkContentStreamHostDeclaration(artifact)
  checkObjectStorageHostDeclaration(artifact)
  if (checkedStartupPolicy(artifact.startup) !== release.startup) throw new PluginError('INVALID_DEPENDENCY', 'release startup policy differs from the plugin artifact')
  checkedActivationPolicy(artifact.activation)
  checkedScheduleDeclarations(artifact.schedules)
  if ((release.uiApi !== undefined || Number(artifact.uiApi) >= 5) && artifact.uiApi !== release.uiApi) throw new PluginError('INVALID_DEPENDENCY', 'release UI API differs from the plugin artifact')
  if (artifact.hostApi === '6' && artifact.sourceKind === undefined) throw new PluginError('INVALID_DEPENDENCY', 'host API 6 requires plugin source kind')
  if (artifact.sourceKind !== undefined && !['teams', 'third-party'].includes(String(artifact.sourceKind))) throw new PluginError('INVALID_DEPENDENCY', 'invalid plugin source kind')
  if (artifact.sourceKind !== release.sourceKind) throw new PluginError('INVALID_DEPENDENCY', 'release source kind differs from the plugin artifact')
  if (artifact.runtimePlatform !== undefined && (typeof artifact.runtimePlatform !== 'string' || !/^(darwin|linux|win32)-(arm64|x64)$/.test(artifact.runtimePlatform))) throw new PluginError('INVALID_DEPENDENCY', 'invalid plugin runtime platform')
  if (artifact.runtimePlatform !== release.runtimePlatform) throw new PluginError('INVALID_DEPENDENCY', 'release runtime platform differs from the plugin artifact')
  checkPluginScope(artifact.pluginScope)
  checkedHostDispatch(artifact.hostDispatch)
  checkedDispatchActions(artifact.dispatchActions)
  const hostOnlyActions = checkedHostOnlyActions(artifact.hostOnlyActions)
  checkedRemoteDelegatedActions(artifact.remoteDelegatedActions, { sourceKind: artifact.sourceKind, pluginScope: artifact.pluginScope })
  const hostIdentity = checkedHostIdentity(artifact.hostIdentity, { sourceKind: artifact.sourceKind, pluginScope: artifact.pluginScope, hostOnlyActions })
  const remoteDelegation = checkedRemoteDelegation(artifact.remoteDelegation, { sourceKind: artifact.sourceKind, pluginScope: artifact.pluginScope })
  const expectedHostContracts = derivePluginHostContracts({ hostIdentity, remoteDelegation })
  const publishedHostContracts = checkedPluginHostContracts(release.hostContracts, release.componentId)
  if (JSON.stringify(expectedHostContracts) !== JSON.stringify(publishedHostContracts)) {
    throw new PluginError('INVALID_DEPENDENCY', 'release host contracts differ from the plugin artifact')
  }
  checkedPluginCapabilities(artifact.capabilities)
  checkPluginReleaseDependencies(artifact.dependencies, release)
  const tools = checkedReleaseTools(artifact.tools)
  const publishedTools = checkedReleaseTools(release.tools)
  if (JSON.stringify(tools) !== JSON.stringify(publishedTools)) throw new PluginError('INVALID_DEPENDENCY', 'release tools do not match the plugin artifact')

}
