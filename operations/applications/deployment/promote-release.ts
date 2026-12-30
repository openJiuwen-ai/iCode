// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { fileURLToPath } from 'node:url'
import { publicationEnabled } from '../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { assertEnvironmentCandidate } from '../../../engineering/release/src/environment-releases.js'
import { checkedMainCandidate } from '../../../engineering/release/src/main-candidate.js'
import { fetchNpmReleaseCatalog } from '../../../engineering/release/src/npm-release-catalog.js'
import { promoteRelease } from '../../../engineering/release/src/environment-release-store.js'
import { downloadActionsEvidence } from '../../../engineering/release/src/actions-evidence.js'
import { npmRegistryArguments } from '../../../engineering/release/npm-registry-config.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { assertPromotionAcceptance } from './acceptance/promotion.js'

export async function promote(candidateId: string, fullRun: number, fullAttempt: number, args: string[]) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  if (!Number.isSafeInteger(fullRun) || fullRun <= 0 || !Number.isSafeInteger(fullAttempt) || fullAttempt <= 0) throw new Error('exact positive acceptance run and attempt required')
  if (!/^[a-f0-9]{64}$/.test(candidateId)) throw new Error('exact release candidate ID required')
  const telemetry = setupTelemetry({ serviceName: 'release-promotion' })
  try {
    return await telemetry.observe.run('release.environment.promote', { candidateId, target: 'prod' }, async operation => {
      const mainIndex = args.indexOf('--main-run')
      if (mainIndex >= 0 && (args.filter(item => item === '--main-run').length !== 1 || !/^[1-9]\d*$/.test(args[mainIndex + 1] ?? '') || !/^[1-9]\d*$/.test(args[mainIndex + 2] ?? ''))) throw new Error('--main-run requires exact positive run and attempt')
      const registryArgs = args.filter((_value, index) => mainIndex < 0 || index < mainIndex || index > mainIndex + 2)
      const parsed = await npmRegistryArguments(registryArgs, telemetry.observe)
      if (!parsed.registry || parsed.args.length) throw new Error('explicit shared registry required')
      const current = await fetchNpmReleaseCatalog(parsed.registry, undefined, { mainCandidateIds: [candidateId], promotionIds: [candidateId] })
      const candidate = checkedMainCandidate(current?.catalog.environmentReleases?.main[candidateId])
      const existing = current!.catalog.environmentReleases?.prod[candidateId]
      if (existing) {
        assertEnvironmentCandidate(candidate, current!.catalog, 'prod')
        if (existing.releaseAcceptance.runId !== fullRun || existing.releaseAcceptance.attempt !== fullAttempt || mainIndex >= 0 && (existing.mainAcceptance.runId !== Number(args[mainIndex + 1]) || existing.mainAcceptance.attempt !== Number(args[mainIndex + 2]))) throw new Error('release already promoted with different evidence')
        operation.result({ candidateId, catalogRevision: current!.catalog.revision, reused: true })
        return { candidateId, combinationId: candidate.combination.id, catalogRevision: current!.catalog.revision, reused: true }
      }
      const mainRun = mainIndex >= 0 ? Number(args[mainIndex + 1]) : candidate.checks.runId
      const mainAttempt = mainIndex >= 0 ? Number(args[mainIndex + 2]) : candidate.checks.attempt
      const main = await downloadActionsEvidence({ runId: mainRun, attempt: mainAttempt, workflow: 'main-integration',
        artifactName: `main-acceptance-${mainRun}-${mainAttempt}`, fileName: 'acceptance.json', ...(mainIndex < 0 ? { sourceCommit: candidate.sourceCommit } : {}) })
      const full = await downloadActionsEvidence({ runId: fullRun, attempt: fullAttempt, workflow: 'release-acceptance', artifactName: `acceptance-proof-${fullRun}-${fullAttempt}`, fileName: 'acceptance-proof.json' })
      assertPromotionAcceptance(candidate, main.value, full.value, { main: main.reference, full: full.reference })
      const result = await promoteRelease(parsed.registry, { schemaVersion: 1, candidateId, combinationId: candidate.combination.id, target: 'prod', policy: 'main-and-cross-platform-v1',
        mainAcceptance: main.reference, releaseAcceptance: full.reference, deploymentId: main.value.planId, promotedAt: new Date().toISOString(),
        execution: { runId: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT), workflowSha: process.env.GITHUB_SHA!, actorId: process.env.GITHUB_ACTOR_ID! } })
      operation.result({ candidateId, catalogRevision: result.catalog.revision })
      return { candidateId, combinationId: candidate.combination.id, catalogRevision: result.catalog.revision }
    })
  } finally { await telemetry.shutdown() }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [id, run, attempt, ...args] = process.argv.slice(2)
  console.log(JSON.stringify(await promote(id!, Number(run), Number(attempt), args)))
}
