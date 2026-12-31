// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import type { ActionsEvidenceReference } from '../../../../engineering/release/contracts/environment-releases.js'
import { checkedActionsEvidence } from '../../../../engineering/release/src/environment-releases.js'
import { accountGroupsOperations } from './account-groups.js'

export function assertPromotionAcceptance(candidate: MainCandidate, main: any, full: any, references: { main: ActionsEvidenceReference; full: ActionsEvidenceReference }): void {
  checkedActionsEvidence(references.main); checkedActionsEvidence(references.full)
  if (references.main.artifactName !== `main-acceptance-${references.main.runId}-${references.main.attempt}` || main?.schemaVersion !== 1 || main.status !== 'accepted'
    || main.candidateId !== candidate.id || main.sourceCommit !== candidate.sourceCommit
    || !isDeepStrictEqual(main.publication, candidate.publication) || !isDeepStrictEqual(main.catalog, candidate.catalog)
    || main.combinationId !== candidate.combination.id || !/^[a-f0-9]{64}$/.test(main.planId)
    || !/^[a-f0-9]{64}$/.test(main.deploymentCatalogRevision) || !Number.isFinite(Date.parse(main.acceptedAt))
    || typeof main.client?.nodeId !== 'string' || !main.client.nodeId
    || !Array.isArray(main.operations) || main.operations.length !== accountGroupsOperations.length
    || !accountGroupsOperations.every(expected => main.operations.some((o: any) => o.componentId === expected.componentId && o.name === expected.name
      && typeof o.operationId === 'string' && o.operationId && /^[a-f0-9]{32}$/.test(o.traceId) && /^[a-f0-9]{64}$/.test(o.evidenceSha256)))) throw new Error('main acceptance does not prove this exact release and deployment')
  for (const components of [main.server, main.client?.components]) {
    if (!Array.isArray(components) || !components.length) throw new Error('main acceptance installation evidence is missing')
    for (const component of components) {
      if (!component.installation) throw new Error('main acceptance installation identity is missing')
      if (!component.installation.enabled) continue
      const member = candidate.components.find(m => m.release.componentId === component.id)?.release
      if (!member || component.version !== member.version || component.installation.version !== member.version
        || component.installation.artifactSha256 !== member.sha256) throw new Error('main acceptance installation differs from release')
    }
  }
  if (full?.schema !== 1 || full.kind !== 'published-candidate-acceptance' || full.promotionEligible !== true
    || full.repository !== references.full.repository || String(full.run) !== String(references.full.runId)
    || String(full.attempt) !== String(references.full.attempt) || full.harness !== references.full.workflowSha
    || full.target !== candidate.sourceCommit || !full.lanes?.linux || !full.lanes?.windows || !full.lanes?.server
    || !full.evidence || !Object.keys(full.evidence).length) throw new Error('complete trusted Linux, Windows and server acceptance is required')
  const target = full.publications?.[1]
  if (full.publications?.length !== 2 || target?.mode !== 'candidate' || target.sourceCommit !== candidate.sourceCommit
    || target.combinationId !== candidate.combination.id || target.catalogRevision !== candidate.catalog.revision
    || !isDeepStrictEqual(target.catalogRef, candidate.catalog.reference) || target.registry !== candidate.catalog.reference.registry
    || target.publication?.repository !== candidate.repository || target.publication.run !== candidate.publication.runId
    || target.publication.attempt !== candidate.publication.attempt || target.publication.workflowHead !== candidate.publication.workflowSha) throw new Error('release acceptance targets different immutable publication bytes')
  if (full.candidatePublications?.schema !== 1 || full.candidatePublications.kind !== 'published-candidate-pair'
    || !isDeepStrictEqual([...(full.candidatePublications.inventories?.target ?? [])].sort(), candidate.combination.members.map(m => m.componentId).sort())) throw new Error('release acceptance source inventory is missing')
  if (full.candidatePublications?.target?.combinationId !== candidate.combination.id) throw new Error('release acceptance combination proof is missing')
  const proofs = full.candidatePublications.members
  if (!Array.isArray(proofs) || proofs.length !== candidate.combination.members.length) throw new Error('release acceptance member proof is missing')
  for (const m of candidate.combination.members) {
    const proof = proofs.find((p: any) => p.componentId === m.componentId)
    if (!proof || Object.entries(m).some(([key, value]) => key !== 'publicationBatch' && !isDeepStrictEqual(proof[key], value))) throw new Error('release acceptance member digest differs')
  }
}
