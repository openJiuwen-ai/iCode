// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import type { PluginCliCommand, PluginCliScope } from '../../../shared/plugin-contracts/cli-contribution.js'
import { checkedCliScopeResolver, checkedPluginCliBinding, checkedPluginCliScope, pluginCliBindingFromHeader, scopedPluginCliInventory, scopedPluginCliValues } from '../../../shared/plugin-validation/cli-scope.js'
import { checkedCliContributions, checkedCliValues } from '../../../shared/plugin-validation/cli-contribution.js'
import { CliRegistry } from '../../../shared/cli/cli-registry.js'
import { checkPluginCall } from '../../../shared/plugin-validation/runtime-policy.js'

export function pluginCliInventory(manifests: Iterable<FeatureBundleManifest>): PluginCliCommand[] {
  const registry = new CliRegistry()
  const commands: PluginCliCommand[] = []
  for (const manifest of manifests) for (const contribution of checkedCliContributions(manifest.cliCommands)) {
    registry.register({
      definition: contribution.definition,
      owner: { componentId: manifest.id, version: manifest.version, effect: contribution.effect },
      execute: async () => ({ exitCode: 0, value: null }),
    })
    commands.push({ ...contribution, componentId: manifest.id, componentVersion: manifest.version })
  }
  return commands
}

export async function resolvePluginCliScope(manifests: Iterable<FeatureBundleManifest>, binding: unknown, call: (componentId: string, input: unknown) => Promise<unknown>, cachedInventory?: PluginCliCommand[]): Promise<PluginCliScope | undefined> {
  if (binding === undefined) return undefined
  const checked = typeof binding === 'string' ? pluginCliBindingFromHeader(binding) : checkedPluginCliBinding(binding), available = [...manifests]
  const owner = available.find(manifest => manifest.id === checked.componentId), resolver = owner?.cliScopeResolver
  checkedCliScopeResolver(resolver)
  if (!resolver) throw Object.assign(new Error('CLI scope Owner is missing or incompatible'), { status: 403 })
  const scope = checkedPluginCliScope(await call(checked.componentId, { action: resolver.action, reference: checked.reference }))
  if (scope.commands.some(grant => !resolver.commands.some(ref => ref.componentId === grant.componentId && ref.commandId === grant.commandId))) throw Object.assign(new Error('CLI scope exceeds its Owner declaration'), { status: 403 })
  const inventory = cachedInventory ?? pluginCliInventory(available)
  scopedPluginCliInventory(inventory, scope)
  for (const grant of scope.commands) {
    if (grant.componentId === owner!.id) continue
    const command = inventory.find(item => item.componentId === grant.componentId && item.id === grant.commandId)!
    checkPluginCall(owner!, command.componentId, available.find(manifest => manifest.id === command.componentId), { action: command.action })
  }
  return scope
}

export function resolvePluginCliCommand(manifests: Iterable<FeatureBundleManifest>, input: unknown, scope?: PluginCliScope, cachedInventory?: PluginCliCommand[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid plugin CLI request')
  const value = input as Record<string, unknown>
  if (Object.keys(value).sort().join(',') !== 'commandId,componentId,values') throw new Error('Invalid plugin CLI request fields')
  const inventory = cachedInventory ?? pluginCliInventory(manifests)
  const command = (scope ? scopedPluginCliInventory(inventory, scope) : inventory).find(v => v.componentId === value.componentId && v.id === value.commandId)
  if (!command) throw Object.assign(new Error('Plugin CLI command is unavailable in this scope'), scope ? { status: 403 } : {})
  const values = scope ? scopedPluginCliValues(scope, command.componentId, command.id, value.values as Record<string, unknown>, command) : value.values
  return { componentId: command.componentId, input: { action: command.action, values: checkedCliValues(command.definition, values) } }
}
