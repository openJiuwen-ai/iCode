// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency, PluginScope } from '../plugin-contracts/declarations.js'
import { hasDefinedExtensionContract, hasMatchingExtensionContract, type PluginExtensionsDeclaration } from '../plugin-contracts/extensions.js'
import { PluginError } from '../plugin-contracts/plugins.js'
import { dependencySatisfied } from '../dependencies/dependencies.js'
import { checkedDependencyDeclarations, checkPluginScope, checkedPeerActions, checkedHostDispatch, checkedDispatchActions } from './declarations.js'

export interface DependencyProvider { id: string; version: string; health?: string }

export function checkDependencies(value: unknown, installed: DependencyProvider[], ownId: string): void {
  for (const item of checkedDependencyDeclarations(value, ownId)) {
    const providers = installed.filter(component => component.id === item.componentId)
    if (item.optional && providers.length === 0) continue
    if (providers.length !== 1 || !dependencySatisfied(providers[0]!.version, item.range) || providers[0]!.health && providers[0]!.health !== 'healthy') {
      throw new PluginError('INCOMPATIBLE_DEPENDENCY', `requires ${item.componentId}@${item.range}`)
    }
  }
}

export function checkPluginCall(caller: { id: string; sourceKind?: 'teams' | 'third-party'; pluginScope?: PluginScope; dependencies?: ComponentDependency[]; extensions?: PluginExtensionsDeclaration }, targetId: string,
  target: { id: string; version: string; sourceKind?: 'teams' | 'third-party'; pluginScope?: PluginScope; peerActions?: string[]; extensions?: PluginExtensionsDeclaration } | undefined, operation?: { action: unknown }): void {
  if (typeof targetId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(targetId)) throw new PluginError('INVALID_DEPENDENCY', 'invalid plugin target id')
  const dependency = checkedDependencyDeclarations(caller.dependencies, caller.id).find(dependency => dependency.componentId === targetId)
  if (!dependency) {
    if (target && target.id === targetId && hasMatchingExtensionContract(caller.extensions, target.extensions)) {
      checkPluginScope(caller.pluginScope)
      checkPluginScope(target.pluginScope)
      if (!caller.pluginScope || !target.pluginScope) throw new PluginError('UNDECLARED_PLUGIN_SCOPE', 'peer calls require declared ownership for both plugins')
      const definesMatch = hasDefinedExtensionContract(caller.extensions, target.extensions)
      if (caller.sourceKind === 'third-party' && (!definesMatch || target.sourceKind !== 'third-party')) {
        throw new PluginError('FORBIDDEN_DEPENDENCY', `third-party plugin ${caller.id} cannot call ${targetId} via extensions`)
      }
      const sameOfficialScope = caller.sourceKind !== 'third-party'
        && target.sourceKind !== 'third-party'
        && caller.pluginScope.id === target.pluginScope.id
      const exported = checkedPeerActions(target.peerActions)
      if (!sameOfficialScope) {
        if (!exported.length) {
          throw new PluginError('FORBIDDEN_DEPENDENCY', `plugin ${targetId} must declare peerActions for cross-scope extension calls`)
        }
        if (operation !== undefined && (typeof operation.action !== 'string' || !exported.includes(operation.action))) {
          throw new PluginError('FORBIDDEN_DEPENDENCY', `plugin ${caller.id} cannot call ${targetId} outside its declared actions`)
        }
      }
      return
    }
    throw new PluginError('UNDECLARED_DEPENDENCY', `plugin ${caller.id} did not declare dependency ${targetId}`)
  }
  if (!target || target.id !== targetId || !dependencySatisfied(target.version, dependency.range)) throw new PluginError('INCOMPATIBLE_DEPENDENCY', `requires ${targetId}@${dependency.range}`)
  checkPluginScope(caller.pluginScope)
  checkPluginScope(target.pluginScope)
  const source = caller.pluginScope, destination = target.pluginScope
  if (!source || !destination) throw new PluginError('UNDECLARED_PLUGIN_SCOPE', 'peer calls require declared ownership for both plugins')
  const crossesBusiness = source.layer === 'business' && destination.layer === 'business' && source.id !== destination.id
  if (crossesBusiness) {
    const exported = checkedPeerActions(target.peerActions), requested = checkedPeerActions(dependency.actions)
    if (requested.length && requested.every(action => exported.includes(action)) && (operation === undefined || typeof operation.action === 'string' && requested.includes(operation.action))) return
  }
  if (source.layer === 'platform' ? destination.layer !== 'platform' : crossesBusiness) throw new PluginError('FORBIDDEN_DEPENDENCY', `plugin ${caller.id} cannot call ${targetId} across the declared ownership boundary`)
  if (destination.layer === 'platform' && dependency.actions !== undefined) {
    const requested = checkedPeerActions(dependency.actions)
    const exported = checkedPeerActions(target.peerActions)
    if ((exported.length && !requested.every(action => exported.includes(action)))
      || (operation !== undefined && (typeof operation.action !== 'string' || !requested.includes(operation.action)))) {
      throw new PluginError('FORBIDDEN_DEPENDENCY', `plugin ${caller.id} cannot call ${targetId} outside its declared actions`)
    }
  }
}

export function checkHealth(value: unknown): void {
  if (value !== true) throw new PluginError('UNHEALTHY_PLUGIN', 'plugin health check must return true')
}

export function checkHostDispatch(requester: { id: string; hostDispatch?: boolean; sourceKind?: 'teams' | 'third-party' },
  target: { id: string; dispatchActions?: string[]; sourceKind?: 'teams' | 'third-party' } | undefined, input: unknown, targetId?: string): void {
  if (requester.sourceKind === 'third-party') throw new PluginError('FORBIDDEN_DISPATCH', `third-party plugin ${requester.id} cannot use host dispatch`)
  if (checkedHostDispatch(requester.hostDispatch) !== true) throw new PluginError('FORBIDDEN_DISPATCH', `plugin ${requester.id} did not declare the host dispatch capability`)
  const action = (input as { action?: unknown } | null | undefined)?.action
  const opened = checkedDispatchActions(target?.dispatchActions)
  if (!target) throw new PluginError('FORBIDDEN_DISPATCH', `plugin ${targetId ?? 'target'} did not open the requested dispatch action (target plugin is not installed or active)`)
  if (typeof action !== 'string' || !opened.includes(action)) throw new PluginError('FORBIDDEN_DISPATCH', `plugin ${target.id} did not open the requested dispatch action${typeof action === 'string' ? ` (${action})` : ''}`)
}

export function pluginDependencyError(caller: Parameters<typeof checkPluginCall>[0], lookup: (id: string) => Parameters<typeof checkPluginCall>[2], calledTargets?: ReadonlySet<string>, rejectedTarget?: string): string | undefined {
  for (const target of new Set([...calledTargets ?? [], ...(rejectedTarget === undefined ? [] : [rejectedTarget])])) {
    const provider = lookup(target)
    if (!provider && checkedDependencyDeclarations(caller.dependencies, caller.id).some(item => item.componentId === target && item.optional)) continue
    try { checkPluginCall(caller, target, provider) } catch (error) { return error instanceof Error ? error.message : String(error) }
  }
}
