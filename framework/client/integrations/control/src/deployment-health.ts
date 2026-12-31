// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FrozenHostPlan } from '../../../../../operations/applications/deployment/contracts/deployment-plan.js'
import { isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import { checkedCatalogDependencyDeclarations } from '../../../../shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../../shared/dependencies/dependencies.js'
import type { ComponentState } from '../../../../shared/component-contracts/component-state.js'

export type DeploymentHealthReason = 'changed' | 'dependency' | 'dependent' | 'shared-core'

export function deploymentHealthFacts(host: FrozenHostPlan) {
  const members = new Map<string, { version: string; enabled: boolean; dependencies: ComponentState['dependencies']; retained: boolean }>(
    host.components.map(member => [member.release.componentId, { version: member.release.version, enabled: member.enabled,
      dependencies: member.release.dependencies, retained: false }]))
  for (const member of host.isolated ?? []) if (member.installed) members.set(member.componentId, {
    version: member.installed.version, enabled: member.installed.installation?.enabled === true,
    dependencies: member.installed.dependencies, retained: true,
  })
  return members
}

export function deploymentHealthImpact(host: FrozenHostPlan): Map<string, DeploymentHealthReason> {
  const members = deploymentHealthFacts(host)
  const impact = new Map<string, DeploymentHealthReason>()
  const required = host.components.filter(member => member.change).map(member => member.release.componentId)
  for (const id of required) impact.set(id, 'changed')

  const pending = [...required]
  while (pending.length) {
    const componentId = pending.pop()!
    const owner = members.get(componentId)
    if (!owner) throw new Error(`local deployment required component is missing: ${componentId}`)
    if (owner.retained && owner.dependencies === undefined) throw new Error(`local deployment retained declarations are missing: ${componentId}`)
    for (const dependency of checkedCatalogDependencyDeclarations(owner.dependencies, componentId)) {
      if (dependency.host === 'service') continue
      const provider = members.get(dependency.componentId)
      if (dependency.optional && !provider?.enabled) continue
      if (!provider) throw new Error(`local deployment required component is missing: ${dependency.componentId}`)
      if (!provider.enabled) throw new Error(`local deployment required component is disabled: ${dependency.componentId}`)
      if (!dependencySatisfied(provider.version, dependency.range)) throw new Error(`local deployment dependency is incompatible: ${componentId} requires ${dependency.componentId}@${dependency.range}`)
      if (!impact.has(dependency.componentId)) {
        impact.set(dependency.componentId, 'dependency')
        pending.push(dependency.componentId)
      }
    }
  }

  let expanded = true
  while (expanded) {
    expanded = false
    for (const [id, member] of members) {
      if (!member.enabled || impact.has(id)) continue
      const declarations = member.retained ? Array.isArray(member.dependencies) ? member.dependencies : [] : checkedCatalogDependencyDeclarations(member.dependencies, id)
      const consumesImpacted = declarations
        .some(dependency => dependency && dependency.host !== 'service' && impact.has(dependency.componentId))
      if (consumesImpacted) { checkedCatalogDependencyDeclarations(member.dependencies, id); impact.set(id, 'dependent'); expanded = true }
    }
  }

  if (host.components.some(member => member.change && member.release.componentId === 'client-core')) {
    for (const [id, member] of members) {
      if (member.enabled && !isClientPlatformId(id) && !impact.has(id)) impact.set(id, 'shared-core')
    }
  }
  if (host.stagedUpdate?.phase === 'platform') for (const id of host.stagedUpdate.deferredComponentIds ?? []) impact.delete(id)
  return impact
}
