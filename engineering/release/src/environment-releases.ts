// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationRepository } from '../registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { isDeepStrictEqual } from 'node:util'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { MainCandidate } from '../contracts/main-candidate.js'
import type { ActionsEvidenceReference, ReleaseEnvironment, ReleasePromotion } from '../contracts/environment-releases.js'
import { sha256 } from './releases.js'
import { checkedMainCandidate, assertCandidateRelease, assertStableMainVersions, hasStableMainVersions, assertCurrentMainCandidate, hasCurrentMainCandidateContract } from './main-candidate.js'
import type { ReleaseManifest } from '../contracts/releases.js'

const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const commit = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s)
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
export function checkedActionsEvidence(e: ActionsEvidenceReference): void {
  if (!e || e.repository !== publicationRepository || !positive(e.runId) || !positive(e.attempt)
    || !commit(e.workflowSha) || !positive(e.artifactId) || !digest(e.sha256) || typeof e.artifactName !== 'string' || !e.artifactName) throw new Error('invalid Actions evidence reference')
}
export function checkedReleasePromotion(p: ReleasePromotion, c: MainCandidate): void {
  if (!p || p.schemaVersion !== 1 || p.target !== 'prod' || p.policy !== 'main-and-cross-platform-v1'
    || p.candidateId !== c.id || p.combinationId !== c.combination.id || !digest(p.deploymentId)
    || !Number.isFinite(Date.parse(p.promotedAt)) || !positive(p.execution?.runId) || !positive(p.execution.attempt)
    || !commit(p.execution.workflowSha) || !/^[1-9]\d*$/.test(p.execution.actorId)) throw new Error('invalid production promotion')
  checkedActionsEvidence(p.mainAcceptance); checkedActionsEvidence(p.releaseAcceptance)
  if (p.mainAcceptance.artifactName !== `main-acceptance-${p.mainAcceptance.runId}-${p.mainAcceptance.attempt}`
    || p.releaseAcceptance.artifactName !== `acceptance-proof-${p.releaseAcceptance.runId}-${p.releaseAcceptance.attempt}`) throw new Error('promotion evidence identity differs')
}

export function assertEnvironmentCandidate(c: MainCandidate, catalog: ReleaseCatalogSnapshot, environment: 'main' | 'prod'): void {
  checkedMainCandidate(c)
  assertStableMainVersions(c)
  if (!isDeepStrictEqual(catalog.environmentReleases?.main[c.id], c)) throw new Error('release has no trusted main admission')
  if (!isDeepStrictEqual(catalog.combinations[c.combination.id], c.combination)) throw new Error('admitted combination differs from catalog')
  for (const member of c.combination.members) {
    if (catalog.withdrawn?.some(w => (w.channel === 'test' || environment === 'prod') && w.componentId === member.componentId && w.version === member.version)) throw new Error(`admitted member missing or withdrawn: ${member.componentId}`)
    if (['platform', 'bootstrap'].includes(member.componentId)) {
      const value = (member.componentId === 'platform' ? catalog.platform : catalog.bootstrap)[member.version]
      const hash = value && sha256(Buffer.from(JSON.stringify(value)))
      if (!hash || hash !== member.sha256 || hash !== member.metadataSha256) throw new Error('admitted bootstrap document digest differs')
    } else {
      const release = catalog.releases[member.componentId]?.[member.version] as ReleaseManifest
      assertCandidateRelease(c, release)
    }
  }
  if (environment === 'prod') {
    const promotion = catalog.environmentReleases?.prod[c.id]
    if (!promotion) throw new Error('release has not been promoted to prod')
    checkedReleasePromotion(promotion, c)
  }
}

export function checkedEnvironmentReleases(catalog: ReleaseCatalogSnapshot): void {
  const entries = catalog.environmentReleases
  if (entries === undefined) return
  if (!entries || Object.keys(entries).sort().join() !== 'main,prod' || !entries.main || !entries.prod
    || Array.isArray(entries.main) || Array.isArray(entries.prod) || typeof entries.main !== 'object' || typeof entries.prod !== 'object') throw new Error('invalid environment release catalog')
  for (const [id, candidate] of Object.entries(entries.main)) {
    if (checkedMainCandidate(candidate).id !== id || !isDeepStrictEqual(catalog.combinations[candidate.combination.id], candidate.combination)) throw new Error('main admission does not match immutable combination')
  }
  for (const [id, promotion] of Object.entries(entries.prod)) {
    const candidate = entries.main[id]
    if (!candidate) throw new Error('promotion has no main admission')
    checkedReleasePromotion(promotion, candidate)
  }
}

export function environmentReleaseView(catalog: ReleaseCatalogSnapshot, environment: ReleaseEnvironment) {
  if (environment === 'dev') return Object.values(catalog.combinations).filter(c => !c.members.some(m => catalog.withdrawn?.some(w => w.channel === 'test' && w.componentId === m.componentId && w.version === m.version)))
  return retainedEnvironmentReleaseView(catalog, environment).filter(candidate => {
    if (!hasCurrentMainCandidateContract(candidate)) return false
    assertCurrentMainCandidate(candidate)
    return true
  })
}

export function retainedEnvironmentReleaseView(catalog: ReleaseCatalogSnapshot, environment: 'main' | 'prod'): MainCandidate[] {
  return Object.values(catalog.environmentReleases?.main ?? {}).filter(c => {
    if (!hasStableMainVersions(c)) return false
    if (environment === 'prod' && !catalog.environmentReleases?.prod[c.id]) return false
    if (c.combination.members.some(m => catalog.withdrawn?.some(w => (w.channel === 'test' || environment === 'prod') && w.componentId === m.componentId && w.version === m.version))) return false
    assertEnvironmentCandidate(c, catalog, environment)
    return true
  })
}
