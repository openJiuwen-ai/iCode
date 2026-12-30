// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { MainCandidate } from '../contracts/main-candidate.js'
import { checkedMainCandidate, hasStableMainVersions, assertCurrentMainCandidate, hasCurrentMainCandidateContract } from './main-candidate.js'
import { assertEnvironmentCandidate } from './environment-releases.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import { isDeepStrictEqual } from 'node:util'

export function selectLatestMainRelease(catalog: ReleaseCatalogSnapshot, retained?: MainCandidate): MainCandidate {
  if (retained) {
    checkedMainCandidate(retained)
    assertEnvironmentCandidate(retained, catalog, 'main')
    assertCurrentMainCandidate(retained)
    return structuredClone(retained)
  }
  const candidates = Object.values(catalog.environmentReleases?.main ?? {}).filter(candidate => hasStableMainVersions(candidate) && candidate.combination.projectDefault
    && ['all', 'catalog'].includes(candidate.combination.scope) && ['main', 'refs/heads/main'].includes(candidate.combination.source.ref))
    .sort((a, b) => compareReleaseVersions(b.combination.version!, a.combination.version!) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
  const latest = candidates[0]
  if (!latest) throw new Error('main has no completed full release or component catalog')
  const sameVersion = candidates.filter(candidate => candidate.combination.version === latest.combination.version)
  for (const other of sameVersion) {
    if (other.combination.id !== latest.combination.id || !isDeepStrictEqual(other.retirements ?? [], latest.retirements ?? [])) throw new Error('latest main version has conflicting complete releases')
  }
  const selected = sameVersion.find(hasCurrentMainCandidateContract) ?? latest
  assertEnvironmentCandidate(selected, catalog, 'main')
  assertCurrentMainCandidate(selected)
  return structuredClone(selected)
}

export function selectRegisteredMainPublication(catalog: ReleaseCatalogSnapshot, candidate: MainCandidate): MainCandidate | undefined {
  checkedMainCandidate(candidate)
  const matches = Object.values(catalog.environmentReleases?.main ?? {}).filter(item => item.sourceCommit === candidate.sourceCommit
    && item.combination.id === candidate.combination.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  for (const existing of matches) {
    assertEnvironmentCandidate(existing, catalog, 'main')
    const proof = (value: MainCandidate) => ({ versionSelection: value.versionSelection, retirements: value.retirements ?? [],
      components: value.components.map(({ release, inputs }) => ({ release, inputs })).sort((a, b) => a.release.componentId.localeCompare(b.release.componentId)) })
    if (!isDeepStrictEqual(proof(existing), proof(candidate))) throw new Error('repeated main publication differs from its admitted component proofs')
  }
  const current = matches.find(hasCurrentMainCandidateContract)
  if (current) assertCurrentMainCandidate(current)
  return current && structuredClone(current)
}

export function selectDeclaredMainVersion(componentId: string, version: string, history: Record<string, unknown>, withdrawn: Array<{ componentId: string; version: string }> = []): 'build' | 'reuse' {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error(`invalid declared stable version: ${componentId}`)
  if (Object.keys(history).filter(item => !item.includes('-')).some(item => compareReleaseVersions(item, version) > 0)) throw new Error(`component declaration is older than published history: ${componentId}@${version}`)
  if (withdrawn.some(item => item.componentId === componentId && item.version === version)) throw new Error(`declared component version was withdrawn: ${componentId}@${version}`)
  return Object.hasOwn(history, version) ? 'reuse' : 'build'
}
