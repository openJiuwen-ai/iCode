// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { PluginRetirement } from '../../../../engineering/release/contracts/plugin-retirement.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import { checkInstallation } from '../../../../framework/shared/installation/component-operation.js'
import { checkedCatalogDependencyDeclarations } from '../../../../framework/shared/plugin-validation/declarations.js'

export type PluginRetirementCandidate = {
  retirements?: PluginRetirement[]
  components: Array<{ release: Pick<ReleaseManifest, 'componentId' | 'dependencies'> }>
  replacements?: Record<string, ComponentDependency[]>
}

export function pluginRetirementTargets(candidate: PluginRetirementCandidate, components: ComponentState[], host: 'core' | 'service', planTargetIds?: ReadonlySet<string>): ComponentState[] {
  if (new Set(components.map(item => item.id)).size !== components.length) throw new Error('duplicate retirement installation')
  const declared = new Set((candidate.retirements ?? []).filter(item => item.host === host).map(item => item.componentId))
  const targets = components.filter(item => declared.has(item.id))
  for (const item of targets) {
    checkInstallation(item.installation ?? null)
    if (item.type !== 'feature' || !item.installation || item.version !== item.installation.version || !item.installation.artifactSha256
      || item.extensionType !== undefined && item.extensionType !== 'native') throw new Error(`retirement requires a verified native feature installation: ${item.id}`)
  }
  const enabled = targets.filter(item => item.installation!.enabled), selected = new Set(enabled.map(item => item.id))
  const declaredRelease = new Map(candidate.components.map(item => [item.release.componentId, item.release.dependencies]))
  const frozen = new Map(Object.entries(candidate.replacements ?? {}))
  for (const component of components.filter(item => item.installation?.enabled)) {
    const replacement = frozen.get(component.id), declaredDependencies = declaredRelease.get(component.id)
    const governs = planTargetIds === undefined || planTargetIds.has(component.id) || replacement !== undefined
    const dependencies = checkedCatalogDependencyDeclarations(governs && replacement !== undefined ? replacement
      : governs && declaredDependencies !== undefined ? declaredDependencies : component.dependencies, component.id)
    for (const dependency of dependencies) {
      if (!dependency.optional && (dependency.host === undefined || dependency.host === host) && selected.has(dependency.componentId) && !selected.has(component.id)) {
        throw new Error(`enabled consumer prevents retirement: ${component.id} requires ${dependency.componentId}`)
      }
    }
  }
  const ordered: ComponentState[] = [], visiting = new Set<string>(), visited = new Set<string>()
  const visit = (item: ComponentState) => {
    if (visiting.has(item.id)) throw new Error('plugin retirement dependency cycle')
    if (visited.has(item.id)) return
    visiting.add(item.id)
    for (const consumer of enabled) if (consumer.dependencies?.some(dep => dep.componentId === item.id
      && (dep.host === undefined || dep.host === host))) visit(consumer)
    visiting.delete(item.id); visited.add(item.id); ordered.push(item)
  }
  for (const item of enabled) visit(item)
  return structuredClone(ordered)
}

export function pluginRetirementReplacements(candidate: { retirements?: PluginRetirement[]; components: Array<{ release: Pick<ReleaseManifest, 'componentId' | 'dependencies'> }> }, components: ComponentState[], planTargetIds?: ReadonlySet<string>): Record<string, ComponentDependency[]> {
  const declaredRelease = new Map(candidate.components.map(item => [item.release.componentId, item.release.dependencies]))
  const retired = new Set((candidate.retirements ?? []).map(item => item.componentId))
  const replacements: Record<string, ComponentDependency[]> = {}
  for (const component of components.filter(item => item.installation?.enabled)) {
    if (planTargetIds !== undefined && !planTargetIds.has(component.id)) continue
    const dependencies = declaredRelease.get(component.id)
    if (dependencies === undefined) continue
    const current = checkedCatalogDependencyDeclarations(component.dependencies, component.id)
    if (!current.some(dependency => retired.has(dependency.componentId))) continue
    const next = checkedCatalogDependencyDeclarations(dependencies, component.id)
    if (JSON.stringify(next) !== JSON.stringify(current)) replacements[component.id] = structuredClone(next)
  }
  return replacements
}

export function assertRetiredInstallation(before: ComponentState, after: ComponentState | undefined): void {
  const a = before.installation, b = after?.installation
  if (!a || !b || b.enabled || after!.version !== before.version || b.version !== a.version
    || b.digest !== a.digest || b.artifactSha256 !== a.artifactSha256) throw new Error(`retirement did not preserve the disabled installation: ${before.id}`)
}
