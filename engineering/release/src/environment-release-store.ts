// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from '../contracts/main-candidate.js'
import type { ReleasePromotion } from '../contracts/environment-releases.js'
import type { NpmArtifactRegistry } from './npm-artifacts.js'
import { fetchNpmReleaseCatalog, commitNpmReleaseCatalog, CatalogContentionError } from './npm-release-catalog.js'
import { checkedMainCandidate, assertCurrentMainCandidate } from './main-candidate.js'
import { assertEnvironmentCandidate, checkedReleasePromotion } from './environment-releases.js'
import { isDeepStrictEqual } from 'node:util'

export async function registerMainRelease(registry: NpmArtifactRegistry, input: MainCandidate) {
  const candidate = checkedMainCandidate(input)
  assertCurrentMainCandidate(candidate)
  for (let contention = 0; contention < 3; contention++) {
    const previous = await fetchNpmReleaseCatalog(registry, undefined, { mainCandidateIds: [candidate.id], combinationIds: [candidate.combination.id] })
    if (!previous) throw new Error('publication catalog is unavailable')
    const catalog = structuredClone(previous.catalog)
    catalog.environmentReleases ??= { main: {}, prod: {} }
    const existing = catalog.environmentReleases.main[candidate.id]
    if (existing && !isDeepStrictEqual(existing, candidate)) throw new Error('main admission is immutable')
    catalog.environmentReleases.main[candidate.id] = candidate
    assertEnvironmentCandidate(candidate, catalog, 'main')
    if (existing) return previous
    try { return await commitNpmReleaseCatalog(registry, { previous, catalog }) }
    catch (error) {
      if (!(error instanceof CatalogContentionError) || contention === 2) throw error
    }
  }
  throw new Error('main admission catalog contention exhausted')
}

export async function promoteRelease(registry: NpmArtifactRegistry, promotion: ReleasePromotion) {
  const previous = await fetchNpmReleaseCatalog(registry, undefined, { mainCandidateIds: [promotion.candidateId], promotionIds: [promotion.candidateId] })
  if (!previous) throw new Error('publication catalog is unavailable')
  const catalog = structuredClone(previous.catalog), candidate = catalog.environmentReleases?.main[promotion.candidateId]
  if (!candidate) throw new Error('release has no trusted main admission')
  assertCurrentMainCandidate(candidate)
  assertEnvironmentCandidate(candidate, catalog, 'main')
  if (candidate.combination.members.some(m => catalog.withdrawn?.some(w => w.componentId === m.componentId && w.version === m.version))) throw new Error('cannot promote a withdrawn release')
  checkedReleasePromotion(promotion, candidate)
  const existing = catalog.environmentReleases!.prod[candidate.id]
  if (existing) {
    if (!isDeepStrictEqual(existing.mainAcceptance, promotion.mainAcceptance) || !isDeepStrictEqual(existing.releaseAcceptance, promotion.releaseAcceptance)
      || existing.deploymentId !== promotion.deploymentId) throw new Error('release already promoted with different evidence')
    return previous
  }
  catalog.environmentReleases!.prod[candidate.id] = promotion
  return commitNpmReleaseCatalog(registry, { previous, catalog })
}
