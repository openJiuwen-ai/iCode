// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dependencySatisfied } from '../../../shared/dependencies/dependencies.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { checkedCatalogDependencyDeclarations } from '../../../shared/plugin-validation/declarations.js'

type Component = { id: string; version: string; dependencies?: ReleaseManifest['dependencies'] }
export type UpdateCandidate = Component & { phase: 'preparing' | 'ready' | 'applying' | 'completed' | 'failed' }
export interface UpdatePlanSnapshot {
  installed: Component[]
  available: Array<Pick<ComponentState, 'id' | 'version' | 'health'>>
  candidates: UpdateCandidate[]
  unverified: ReadonlySet<string>
}
export interface UpdateGroup {
  componentIds: string[]
  requiresConfirmation: boolean
  blockedReason?: string
}

export function localUpdateDependencies(dependencies: ReleaseManifest['dependencies'], componentId: string) {
  return checkedCatalogDependencyDeclarations(dependencies, componentId).filter(dependency => dependency.host !== 'service')
}

export function updateCombinationError(snapshot: UpdatePlanSnapshot, updates: Component[]): string | undefined {
  const versions = new Map(snapshot.available.map(item => [item.id, item.version]))
  const components = new Map(snapshot.installed.map(item => [item.id, item]))
  for (const update of updates) {
    versions.set(update.id, update.version)
    components.set(update.id, update)
  }
  const changing = new Set(updates.map(item => item.id))
  for (const component of components.values()) {
    for (const dependency of localUpdateDependencies(component.dependencies, component.id)) {
      if (!changing.has(component.id) && !changing.has(dependency.componentId)) continue
      if (!versions.has(dependency.componentId) && dependency.optional) continue
      if (!dependencySatisfied(versions.get(dependency.componentId), dependency.range)) {
        return `${component.id}@${component.version} requires ${dependency.componentId}@${dependency.range}`
      }
    }
  }
}

export function calculateUpdateGroup(snapshot: UpdatePlanSnapshot, componentIds: string[]): UpdateGroup {
  const result: UpdateGroup = { componentIds: [...componentIds], requiresConfirmation: componentIds.includes('client-core') }
  const updates: UpdateCandidate[] = []
  for (const id of componentIds) {
    const candidate = snapshot.candidates.find(item => item.id === id)
    if (!candidate || candidate.phase !== 'ready') return { ...result, blockedReason: `${id} candidate is ${candidate?.phase ?? 'missing'}` }
    updates.push(candidate)
  }
  const incompatible = updateCombinationError(snapshot, updates)
  if (incompatible) return { ...result, blockedReason: incompatible }
  const available = new Map(snapshot.available.map(item => [item.id, item]))
  for (const candidate of updates) {
    for (const dependency of localUpdateDependencies(candidate.dependencies, candidate.id)) {
      if (componentIds.includes(dependency.componentId)) continue
      const provider = available.get(dependency.componentId)
      const pending = snapshot.candidates.find(item => item.id === dependency.componentId && dependencySatisfied(item.version, dependency.range))
      if (!provider && !pending && dependency.optional && !snapshot.unverified.has(dependency.componentId)) continue
      if (provider?.health !== 'healthy' || snapshot.unverified.has(dependency.componentId)
        || pending && ['applying', 'failed'].includes(pending.phase)) {
        return { ...result, blockedReason: `${candidate.id}@${candidate.version} requires healthy ${dependency.componentId}@${dependency.range}` }
      }
    }
  }
  return result
}

export function automaticUpdateGroups(snapshot: UpdatePlanSnapshot): UpdateGroup[] {
  const ready = snapshot.candidates.filter(item => item.phase === 'ready' && item.id !== 'client-core')
  const installed = new Map(snapshot.installed.map(item => [item.id, item]))
  const neighbors = new Map(ready.map(item => [item.id, new Set<string>()]))
  for (const candidate of ready) {
    for (const dependency of [...localUpdateDependencies(candidate.dependencies, candidate.id),
      ...localUpdateDependencies(installed.get(candidate.id)?.dependencies, candidate.id)]) {
      if (!neighbors.has(dependency.componentId)) continue
      neighbors.get(candidate.id)!.add(dependency.componentId)
      neighbors.get(dependency.componentId)!.add(candidate.id)
    }
  }
  const visited = new Set<string>()
  const groups: UpdateGroup[] = []
  for (const seed of ready) {
    if (visited.has(seed.id)) continue
    const ids = new Set<string>(), queue = [seed.id]
    while (queue.length) {
      const id = queue.pop()!
      if (ids.has(id)) continue
      ids.add(id); visited.add(id)
      queue.push(...neighbors.get(id)!)
    }
    groups.push(calculateUpdateGroup(snapshot, ready.filter(item => ids.has(item.id)).map(item => item.id)))
  }
  return groups
}
