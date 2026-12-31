// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedCatalogDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../../framework/shared/dependencies/dependencies.js'
import { releaseHost, type DependencyRelease } from '../contracts/release-dependencies.js'

export function validateReleaseSet(releases: DependencyRelease[]): void {
  const byId = new Map(releases.map(release => [release.componentId, release]))
  if (byId.size !== releases.length) throw new Error('release set contains duplicate component identities')
  const visited = new Set<string>(), visiting = new Set<string>()
  const visit = (release: DependencyRelease) => {
    if (visited.has(release.componentId)) return
    if (visiting.has(release.componentId)) throw new Error(`release set dependency cycle: ${release.componentId}`)
    visiting.add(release.componentId)
    for (const dependency of checkedCatalogDependencyDeclarations(release.dependencies, release.componentId)) {
      const provider = byId.get(dependency.componentId)
      if (!provider && dependency.optional) continue
      if (!provider || !dependencySatisfied(provider.version, dependency.range)) throw new Error(`${release.componentId}@${release.version} requires ${dependency.componentId}@${dependency.range}; latest ${provider?.version ?? 'missing'}`)
      const expectedHost = dependency.host ?? releaseHost(release.hostApi)
      if (expectedHost && releaseHost(provider.hostApi) !== expectedHost) throw new Error(`release set dependency host mismatch: ${release.componentId}/${dependency.componentId}`)
      visit(provider)
    }
    visiting.delete(release.componentId); visited.add(release.componentId)
  }
  for (const release of releases) visit(release)
}
