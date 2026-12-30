// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertEnvironmentCandidate } from '../../../../engineering/release/src/environment-releases.js'
import { assertCurrentMainCandidate } from '../../../../engineering/release/src/main-candidate.js'
import { nonDeploymentReleaseComponentIds } from '../../../../engineering/release/src/release-request.js'
import type { CatalogSelection } from '../../../../engineering/release/src/npm-release-catalog.js'
import { loadDeploymentCandidate, assertDeploymentCandidateRelease } from './candidate-admission.js'
import { checkedDeploymentPolicy, type DeploymentPolicy } from '../contracts/deployment-policy.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { releaseAllowed, type DeploymentEnvironment } from '../contracts/deployment-policy.js'

export async function deploymentCatalog(capabilities: {
  policy?: DeploymentPolicy
  environment: DeploymentEnvironment
  remoteCatalog(selection?: CatalogSelection): Promise<ReleaseCatalogSnapshot | undefined>
  references?: CatalogSelection['releases']
  retainedExecution?: boolean
  listReleases(captured?: ReleaseCatalogSnapshot): Promise<ReleaseManifest[]>
  loadRelease(componentId: string, version: string, captured: ReleaseCatalogSnapshot): Promise<{ manifest: ReleaseManifest }>
  localCatalogRevision(releases: ReleaseManifest[]): string
}) {
  const policy = checkedDeploymentPolicy(capabilities.environment, capabilities.policy)
  const candidate = await loadDeploymentCandidate(policy)
  const captured = await capabilities.remoteCatalog({ releases: capabilities.references,
    ...(policy.purpose !== 'dev' && !candidate && capabilities.references?.length ? { includeCurrent: false } : {}),
    ...(candidate ? { includeCurrent: false, mainCandidateIds: [candidate.id], promotionIds: [candidate.id] } : {}) })
  const releases = await capabilities.listReleases(captured)
  const baselineReleases = captured ? await Promise.all(Object.entries(captured.releases).flatMap(([componentId, versions]) =>
    Object.keys(versions).filter(version => releaseAllowed(capabilities.environment, version)).map(async version =>
      (await capabilities.loadRelease(componentId, version, captured)).manifest))) : releases
  if (candidate) {
    if (!captured) throw new Error('main requires a trusted npm catalog')
    assertEnvironmentCandidate(candidate, captured, policy.purpose as 'main' | 'prod')
    if (!capabilities.retainedExecution) assertCurrentMainCandidate(candidate)
    const selected: ReleaseManifest[] = []
    for (const { release } of candidate.components.filter(item => !nonDeploymentReleaseComponentIds.has(item.release.componentId))) {
      const current = releases.find(item => item.componentId === release.componentId && item.version === release.version)
      if (!current) throw new Error(`main candidate member is missing or withdrawn: ${release.componentId}`)
      assertDeploymentCandidateRelease(candidate, current)
      selected.push(current)
    }
    return { releases: selected, baselineReleases, revision: captured.revision, candidate, captured }
  }
  return { releases, baselineReleases, revision: captured?.revision ?? capabilities.localCatalogRevision(releases), ...(captured ? { captured } : {}) }
}
