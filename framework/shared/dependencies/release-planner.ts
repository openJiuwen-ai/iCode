// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { releaseHost, type DependencyRelease, type ReleaseReference } from '../../../engineering/release/contracts/release-dependencies.js'
import { checkedDependencyDeclarations } from '../plugin-validation/declarations.js'
import { dependencySatisfied } from './dependencies.js'

export function releasePlanner<T extends DependencyRelease>(
  load: (reference: ReleaseReference) => Promise<T>,
  conflict: (message: string) => Error,
  selection: { targets: ReleaseReference[]; latest: (componentId: string) => Promise<ReleaseReference> },
) {
  const releases = new Map<string, T>()
  const visiting = new Set<string>()
  const targets = new Map<string, ReleaseReference>()
  for (const target of selection.targets) {
    if (targets.has(target.componentId)) throw conflict(`duplicate target for ${target.componentId}`)
    targets.set(target.componentId, target)
  }
  const add = async (reference: ReleaseReference): Promise<void> => {
    const existing = releases.get(reference.componentId)
    if (existing && existing.version !== reference.version) throw conflict(`dependency version conflict for ${reference.componentId}`)
    if (visiting.has(reference.componentId)) throw conflict(`dependency cycle for ${reference.componentId}`)
    const checkHost = (release: T) => {
      const host = releaseHost(release.hostApi)
      if (reference.host !== undefined && reference.host !== host) {
        throw conflict(`dependency host mismatch for ${reference.componentId}`)
      }
    }
    if (existing) { checkHost(existing); return }
    const release = await load(reference)
    if (release.componentId !== reference.componentId || release.version !== reference.version) throw conflict(`dependency release identity mismatch for ${reference.componentId}`)
    checkHost(release)
    for (const owner of releases.values()) for (const dependency of checkedDependencyDeclarations(owner.dependencies, owner.componentId)) {
      if (!dependency.optional || dependency.componentId !== release.componentId) continue
      const expectedHost = dependency.host ?? releaseHost(owner.hostApi)
      if (!dependencySatisfied(release.version, dependency.range) || expectedHost && releaseHost(release.hostApi) !== expectedHost) {
        throw conflict(`${owner.componentId}@${owner.version} has incompatible optional dependency ${release.componentId}@${release.version}`)
      }
    }
    releases.set(reference.componentId, release)
    visiting.add(reference.componentId)
    try {
      for (const dependency of checkedDependencyDeclarations(release.dependencies, release.componentId)) {
        if (dependency.optional && !releases.has(dependency.componentId)) continue
        const target = targets.get(dependency.componentId) ?? releases.get(dependency.componentId) ?? await selection.latest(dependency.componentId)
        if (target.componentId !== dependency.componentId || !dependencySatisfied(target.version, dependency.range)) {
          throw conflict(`${release.componentId}@${release.version} requires ${dependency.componentId}@${dependency.range}; selected ${target.version}`)
        }
        await add({ componentId: target.componentId, version: target.version, ...(dependency.host ? { host: dependency.host } : {}) })
        const actualHost = releaseHost(releases.get(target.componentId)!.hostApi)
        const requiredHost = dependency.host ?? releaseHost(release.hostApi)
        if (requiredHost && actualHost && requiredHost !== actualHost) throw conflict(`dependency host mismatch for ${dependency.componentId}`)
      }
    } finally {
      visiting.delete(reference.componentId)
    }
  }
  return { releases, add }
}
