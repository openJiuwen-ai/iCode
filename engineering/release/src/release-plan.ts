// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedCatalogDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../framework/shared/dependencies/dependencies.js'
import { releaseHost, type DependencyRelease } from '../contracts/release-dependencies.js'
import { validateReleaseSet } from '../validation/release-set.js'

export function resolveReleaseDependencies<T extends DependencyRelease>(roots: T[], candidates: T[]): T[] {
  const selected = new Map(roots.map(release => [release.componentId, release]))
  if (selected.size !== roots.length) throw new Error('duplicate publication target')
  let conflict = 'publication dependencies have no compatible selection'
  const search = (members: Map<string, T>): Map<string, T> | undefined => {
    for (const release of members.values()) for (const dependency of checkedCatalogDependencyDeclarations(release.dependencies, release.componentId)) {
      const expectedHost = dependency.host ?? releaseHost(release.hostApi)
      const compatible = (provider: T) => dependencySatisfied(provider.version, dependency.range)
        && (!expectedHost || releaseHost(provider.hostApi) === expectedHost)
      const provider = members.get(dependency.componentId)
      if (provider) {
        if (compatible(provider)) continue
        conflict = `${release.componentId}@${release.version} requires ${dependency.componentId}@${dependency.range}; selected ${provider.version}`
        return
      }
      if (dependency.optional) continue
      conflict = `${release.componentId}@${release.version} requires ${dependency.componentId}@${dependency.range}; no compatible published provider`
      for (const candidate of candidates.filter(item => item.componentId === dependency.componentId && compatible(item))) {
        const next = new Map(members); next.set(candidate.componentId, candidate)
        const result = search(next)
        if (result) return result
      }
      return
    }
    const visiting = new Set<string>(), visited = new Set<string>()
    const acyclic = (id: string): boolean => {
      if (visiting.has(id)) { conflict = `release set dependency cycle: ${id}`; return false }
      if (visited.has(id)) return true
      visiting.add(id)
      for (const dependency of checkedCatalogDependencyDeclarations(members.get(id)!.dependencies, id)) if (members.has(dependency.componentId) && !acyclic(dependency.componentId)) return false
      visiting.delete(id); visited.add(id)
      return true
    }
    return [...members.keys()].every(acyclic) ? members : undefined
  }
  const result = search(selected)
  if (!result) throw new Error(conflict)
  const releases = [...result.values()]
  validateReleaseSet(releases)
  return releases
}
