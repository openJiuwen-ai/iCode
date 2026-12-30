// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import { fetchNpmReleaseCatalog, type CatalogSelection, type NpmCatalogRevision } from '../../../../engineering/release/src/npm-release-catalog.js'

type Registry = Parameters<typeof fetchNpmReleaseCatalog>[0]
type FetchCatalog = (registry: Registry, pinnedVersion?: string, selection?: CatalogSelection) => Promise<NpmCatalogRevision | undefined>

export async function fetchCandidateCatalog(
  registry: Registry,
  candidate: MainCandidate,
  selection: CatalogSelection = {},
  fetchCatalog: FetchCatalog = fetchNpmReleaseCatalog,
): Promise<NpmCatalogRevision> {
  const baselineId = candidate.combination.baselineId
  const combinationIds = [...new Set([...(selection.combinationIds ?? []), candidate.combination.id, ...(baselineId ? [baselineId] : [])])]
  const base: CatalogSelection = {
    ...selection,
    mainCandidateIds: [...new Set([...(selection.mainCandidateIds ?? []), candidate.id])],
    promotionIds: [...new Set([...(selection.promotionIds ?? []), candidate.id])],
    combinationIds,
  }
  const initial = await fetchCatalog(registry, undefined, base)
  if (!initial) throw new Error('candidate catalog is unavailable')
  if (!baselineId) return initial
  const baseline = initial.catalog.combinations[baselineId]
  const baselineMembers: Array<{ componentId: string; version: string }> = baseline?.members ?? []
  const platform = initial.catalog.platform as Record<string, unknown> | undefined
  const bootstrap = initial.catalog.bootstrap as Record<string, unknown> | undefined
  const missing = baselineMembers.filter(member => member.componentId === 'platform' ? !platform?.[member.version]
    : member.componentId === 'bootstrap' ? !bootstrap?.[member.version]
      : !initial.catalog.releases[member.componentId]?.[member.version])
  if (!missing.length) return initial
  const expanded = await fetchCatalog(registry, undefined, { ...base, releases: [...(selection.releases ?? []), ...missing] })
  if (!expanded) throw new Error('candidate baseline catalog is unavailable')
  return expanded
}
