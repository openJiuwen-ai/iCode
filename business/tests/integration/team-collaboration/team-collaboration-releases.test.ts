// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { releaseControlFixture } from '../../support/team-collaboration/release-control-fixture.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { flowTest, caseTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { migrate } from '../../../domain/team-collaboration/src/service/migrate.js'
import { registerReleaseModule } from '../../../domain/team-collaboration/src/service/releases/index.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'
import { releaseMigration, releaseAssociationMigration } from '../../../domain/team-collaboration/src/service/releases/migration.js'
import { summarizeUpgradeSnapshot } from '../../../domain/team-collaboration/src/client/releases/control.js'
import type { ControlObservation, ReleaseView, TaskReleaseSummary, VersionPlan, ReleaseSessionAssociation, ReleaseAssociationReceipt, ReleaseControlCapsule, ReleaseControlToolResult } from '../../../domain/team-collaboration/src/shared/releases/contract.js'
import { reject } from '../../../domain/team-collaboration/src/shared/releases/validation.js'
import { startTeamCollabDatabase, type TeamCollabTestDatabase } from '../../support/team-collaboration/team-collaboration-fixture.js'

let database: TeamCollabTestDatabase
let carrier: ReturnType<typeof observedTestContext>
let module: ReturnType<typeof registerReleaseModule>
const members = new Set(['owner', 'feature-owner', 'reader'])
const tasks: TaskReleaseSummary[] = [{ projectId: 'project-a', taskId: 'task-1', revision: 1, title: 'Feature task', status: 'confirmed', ownerId: 'feature-owner', resultIds: ['result-1'],confirmedResultIds:['result-1'] },
  { projectId: 'project-a', taskId: 'follow-up', revision: 1, title: 'Follow up', status: 'in-progress', ownerId: 'owner', resultIds: [],confirmedResultIds:[] }]
caseTest.before(async () => {
  database = await startTeamCollabDatabase()
  await migrate(database.database)
  await database.database.transaction(async tx => {
    await tx.query('DROP TABLE IF EXISTS release_session_requests,release_session_associations,release_events,release_operations,release_versions')
    for (const statement of [...releaseMigration.statements, ...releaseAssociationMigration.statements]) await tx.query(statement)
  })
  carrier = observedTestContext('release-module-test')
  module = registerReleaseModule(carrier.context, database.database, {
    guidance: await loadPackedReleaseGuidance('1.0.0-test'),
    async taskSummaries(projectId, ids) {
      return ids.map(id => tasks.find(task => task.projectId === projectId && task.taskId === id) ?? reject(404, 'task-not-found', 'task not in project'))
    },
  })
})
caseTest.after(async () => { await carrier?.context.fiber.dispose(); await database?.close() })
const call = (input: unknown, subject = 'owner') => module.call(input, { subject }, async (componentId, request) => {
  if (componentId !== 'project-management-server' || !['project.get', 'project.membership'].includes((request as { action: string }).action)) throw new Error('unexpected peer action')
  const projectId = (request as { projectId: string }).projectId
  if (!members.has(subject)) reject(403, 'project-access-denied', 'not a project member')
  if ((request as { action: string }).action === 'project.membership') return { contractVersion: 1, projectId, policy: 'team-members', subjects: (request as { subjects: string[] }).subjects.map(subject => ({ subject, eligible: projectId === 'project-a' && members.has(subject) })) }
  return { contractVersion: 1, project: { projectId }, permissions: { read: true, write: subject === 'owner' } }
})
const operation = (flow: Flow, action: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) => observedOperation(flow, () => carrier.records, { name: `collab.${action}`, componentId: 'team-collaboration-server', terminal }, body)
const plan = (): VersionPlan => ({ label: '1.0', goal: 'Ship the feature', targetAt: null, ownerId: 'owner', readiness: 'ready', preparation: 'External release references checked',
  features: [{ featureId: 'feature-1', title: 'Feature', impact: 'Selected client component', ownerId: 'feature-owner', tasks: [{ taskId: 'task-1', revision: 1 }] }] })
const fact = { provider: 'engineering' as const, recordId: 'build-42', url: 'https://example.test/releases/42', environment: 'test', releasedAt: '2026-10-20T00:00:00Z', components: [{ componentId: 'client-feature', version: '1.0.0' }] }
const base = (versionId: string, expectedRevision: number, operationId: string) => ({ projectId: 'project-a', versionId, expectedRevision, operationId })
const create = async (flow: Flow, versionId: string) => operation(flow, 'release.create', 'ok', async (assert: Assertions) => {
  const value = await call({ action: 'release.create', ...base(versionId, 0, `${versionId}-create`), plan: plan() }) as ReleaseView
  assert.equal(value.version.revision, 1)
})
const record = async (flow: Flow, versionId: string, revision = 1) => operation(flow, 'release.record', 'ok', async (assert: Assertions) => {
  const value = await call({ action: 'release.record', ...base(versionId, revision, `${versionId}-publish`), releaseId: 'release-1', fact }) as ReleaseView
  assert.equal(value.version.releases[0].planRevision, revision)
  assert.equal(value.version.releases[0].verification, 'actor-reported-reference')
})
const observation = (): ControlObservation => summarizeUpgradeSnapshot([{ id: 'client-1', health: 'healthy', lastSeenAt: '2026-10-20T11:59:30Z', components: [{ id: 'client-feature', version: '1.0.0', health: 'healthy' }] }],
  { observationId: 'observation-1', releaseId: 'release-1', featureIds: ['feature-1'], context: 'test', environment: 'test', mapping: { componentId: 'client-feature', version: '1.0.0', nodeIds: ['client-1'] }, window: { from: '2026-10-20T11:59:00Z', to: '2026-10-20T12:00:00Z' } },
  '2026-10-20T12:00:00Z', '2026-10-20T12:00:01Z', { version: '1.1.7', catalogRevision: 'a'.repeat(64), serverFingerprint: 'b'.repeat(64) })

flowTest('one version supports task planning, published scope history and current task revision changes', { category: 'business' }, async flow => {
  const id = 'history-version'
  await create(flow, id)
  await record(flow, id)
  await operation(flow, 'release.plan', 'ok', async (assert: Assertions) => {
    const changed = plan(); changed.label = '1.1'; changed.features = []
    const value = await call({ action: 'release.plan', ...base(id, 2, 'remove-scope'), plan: changed }) as ReleaseView
    assert.equal(value.version.plan.features.length, 0)
    assert.equal(value.version.releases[0].plan.features[0].tasks[0].taskId, 'task-1', 'published scope survives removal from future plan')
    assert.equal(value.version.releases[0].plan.label, '1.0')
    assert.equal(value.version.releases[0].missionPinning,'fixed')
    assert.deepEqual(value.version.releases[0].missions,[{missionId:'task-1',taskRevision:1,submissionIds:['result-1'],acceptance:'confirmed',evidence:'fixed-delivery-revision'}])
  })
  await operation(flow, 'release.task-versions', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.task-versions', projectId: 'project-a', taskId: 'task-1' }) as { versions: Array<{ versionId: string; planned: boolean; publishedIn: string[] }> }
    const found = result.versions.find(version => version.versionId === id)!
    assert.equal(found.planned, false); assert.deepEqual(found.publishedIn, ['release-1'])
  })
  await operation(flow, 'release.list', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.list', projectId: 'project-a', limit: 1 }) as { versions: Array<{ versionId: string; revision: number }>; total: number }
    assert.equal(result.versions.length, 1); assert.ok(result.total >= 1); assert.equal(result.versions[0].versionId, id); assert.equal(result.versions[0].revision, 3)
  })
  await operation(flow, 'release.history', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.history', projectId: 'project-a', versionId: id, limit: 2 }) as { events: Array<{ revision: number }>; total: number }
    assert.equal(result.total, 3); assert.deepEqual(result.events.map(event => event.revision), [3, 2])
  })
  tasks[0].revision = 2
  try {
    await operation(flow, 'release.get', 'ok', async (assert: Assertions) => {
      const value = await call({ action: 'release.get', projectId: 'project-a', versionId: id }) as ReleaseView
      assert.equal(value.taskSummaries[0].revision, 2)
      assert.equal(value.version.releases[0].plan.features[0].tasks[0].revision, 1, 'adopted published basis stays fixed')
      assert.deepEqual(value.staleTasks, [{ taskId: 'task-1', adoptedRevision: 1, currentRevision: 2, scope: 'release-1' }])
    })
    await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
      await assert.rejects(call({ action: 'release.plan', ...base(id, 3, 'stale-task'), plan: plan() }), { status: 409, code: 'task-revision-conflict' })
    })
  } finally { tasks[0].revision = 1 }
  await operation(flow,'release.record','ok',async(assert:Assertions)=>{
    const value=await call({action:'release.record',...base(id,3,'publish-empty-new-scope'),releaseId:'release-2',fact:{...fact,recordId:'build-43'}}) as ReleaseView
    assert.deepEqual(value.version.releases[1].missions,[],'historical tasks are not pinned into an unrelated new published scope')
    assert.deepEqual(value.version.releases[0].missions?.[0].submissionIds,['result-1'])
  })
})

flowTest('published feature Owner confirms explicit observations and preserves issue follow-up provenance', { category: 'business' }, async flow => {
  const id = 'owner-version'
  await create(flow, id); await record(flow, id)
  await operation(flow, 'release.observe', 'error', async (assert: Assertions) => {
    const old = observation(); old.startedAt = '2026-10-19T12:00:00Z'; old.collectedAt = '2026-10-19T12:00:01Z'; old.window = { from: '2026-10-19T11:00:00Z', to: '2026-10-19T12:00:00Z' }
    await assert.rejects(call({ action: 'release.observe', ...base(id, 2, 'before-release'), observation: old }), { status: 400, code: 'observation-time-invalid' })
  })
  await operation(flow, 'release.observe', 'error', async (assert: Assertions) => {
    const wrong = observation(); wrong.mapping.version = 'other-version'
    await assert.rejects(call({ action: 'release.observe', ...base(id, 2, 'wrong-component'), observation: wrong }), { status: 400, code: 'observation-mapping-invalid' })
  })
  await operation(flow, 'release.observe', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.observe', ...base(id, 2, 'unassigned-reader'), observation: observation() }, 'reader'), { status: 403, code: 'tracking-responsibility-required' })
  })
  await operation(flow, 'release.observe', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.observe', ...base(id, 2, 'observe'), observation: observation() }, 'feature-owner') as ReleaseView
    assert.equal(value.version.observations[0].counts?.matched, 1)
    assert.equal(value.version.observations[0].recordedBy, 'feature-owner')
    assert.equal(value.version.observations[0].verification, 'actor-submitted-cli-observation')
    assert.equal(value.version.confirmations.length, 0, 'observation never auto-confirms')
  })
  const confirmation = { confirmationId: 'confirm-1', releaseId: 'release-1', featureId: 'feature-1', observationId: 'observation-1', dimension: 'behavior', evidenceRefs: [{ evidenceId: 'manual-behavior', version: 1 }], conclusion: 'confirmed', note: 'Exact selected client upgraded; observed behavior verified by Owner' }
  await operation(flow, 'release.confirm', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.confirm', ...base(id, 3, 'admin-cannot-confirm'), confirmation }), { status: 403, code: 'feature-owner-required' })
  })
  await operation(flow, 'release.confirm', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.confirm', ...base(id, 3, 'upgrade-is-not-behavior'), confirmation: { ...confirmation, evidenceRefs: [] } }, 'feature-owner'), { status: 409, code: 'feature-evidence-required' })
  })
  await operation(flow, 'release.evidence', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.evidence', ...base(id, 3, 'manual-verification'), evidence: { evidenceId: 'manual-behavior', releaseId: 'release-1', featureId: 'feature-1', kind: 'manual-verification', dimension: 'behavior', statement: 'Owner manually opened the released feature on the selected client and checked the agreed scenario', performedAt: '2026-10-20T12:01:00Z', target: { description: 'Selected client, agreed feature scenario', componentId: 'client-feature', version: '1.0.0' }, references: [] } }, 'feature-owner') as ReleaseView
    assert.equal(value.version.evidence[0].recordedBy, 'feature-owner'); assert.equal(value.version.evidence[0].version, 1)
  })
  await operation(flow, 'release.confirm', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.confirm', ...base(id, 4, 'owner-confirm'), confirmation }, 'feature-owner') as ReleaseView
    assert.equal(value.version.confirmations[0].ownerId, 'feature-owner')
    assert.equal(value.version.confirmations[0].observationId, 'observation-1')
    assert.equal(value.version.confirmations[0].dimension, 'behavior'); assert.deepEqual(value.version.confirmations[0].evidenceRefs, [{ evidenceId: 'manual-behavior', version: 1 }])
    assert.equal(value.featureTracking[0].featureUsageMetric.state, 'unsupported')
  })
  await operation(flow, 'release.context', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.context', projectId: 'project-a', versionId: id }, 'stranger'), { status: 403, code: 'project-access-denied' })
  })
  await operation(flow, 'release.context', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.context', projectId: 'project-a', versionId: id, featureId: 'feature-1', releaseId: 'release-1' }, 'feature-owner') as { guidance: { componentId: string; nativeSkill: { reading: string } }; workMaterial: { featureId: string; releaseId: string; revision: number }; selection: { feature: { ownerId: string } } }
    assert.equal(result.workMaterial.featureId, 'feature-1'); assert.equal(result.workMaterial.releaseId, 'release-1'); assert.equal(result.workMaterial.revision, 5)
    assert.equal(result.selection.feature.ownerId, 'feature-owner')
    assert.equal(Object.hasOwn(result.guidance, 'text'), false); assert.equal(result.guidance.componentId, 'skill-teams-collaboration'); assert.equal(Object.hasOwn(result.guidance, 'sha256'), false); assert.equal(Object.hasOwn(result.guidance, 'version'), false); assert.equal(result.guidance.nativeSkill.reading, 'unverified')
  })
  await operation(flow, 'release.context', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.context', projectId: 'project-a', versionId: id, expectedVersionRevision: 4 }), { status: 409, code: 'version-basis-changed' })
  })
  await operation(flow, 'release.context', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.context', projectId: 'project-a', versionId: id, guidance: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' } }) as { workMaterial: { guidance: unknown } }
    assert.deepEqual(result.workMaterial.guidance, { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' })
  })
  await operation(flow, 'release.issue', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.issue', ...base(id, 5, 'foreign-follow-up'), issue: { issueId: 'issue-foreign', releaseId: 'release-1', featureId: 'feature-1', observationId: 'observation-1', evidenceRefs: [{ evidenceId: 'manual-behavior', version: 1 }], source: { provider: 'feedback', id: 'feedback-42', url: 'https://example.test/feedback/42' }, note: 'Follow-up issue', followUp: { taskId: 'foreign-task', revision: 1 } } }), { status: 404 })
  })
  await operation(flow, 'release.issue', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.issue', ...base(id, 5, 'follow-up'), issue: { issueId: 'issue-1', releaseId: 'release-1', featureId: 'feature-1', observationId: 'observation-1', evidenceRefs: [{ evidenceId: 'manual-behavior', version: 1 }], source: { provider: 'feedback', id: 'feedback-42', url: 'https://example.test/feedback/42' }, note: 'Follow-up issue', followUp: { taskId: 'follow-up', revision: 1 } } }, 'feature-owner') as ReleaseView
    assert.equal(value.version.issues[0].source.id, 'feedback-42'); assert.equal(value.version.issues[0].followUp?.taskId, 'follow-up')
    assert.equal(value.version.issues[0].observationId, 'observation-1')
  })
  const failed = observation(); failed.observationId = 'failed'; failed.state = 'failed'; failed.completeness = 'none'; failed.counts = null; failed.source.digest = null; failed.source.serverFingerprint = null; failed.diagnostic = 'control-query-failed'
  await operation(flow, 'release.observe', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.observe', ...base(id, 6, 'observe-failed'), observation: failed }) as ReleaseView
    assert.equal(value.version.observations[1].state, 'failed'); assert.equal(value.version.observations[1].counts, null)
  })
  await operation(flow, 'release.confirm', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.confirm', ...base(id, 7, 'failed-confirm'), confirmation: { ...confirmation, confirmationId: 'confirm-failed', observationId: 'failed', dimension: 'upgrade', evidenceRefs: [] } }, 'feature-owner'), { status: 409, code: 'observation-unavailable' })
  })
  await operation(flow, 'release.confirm', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.confirm', ...base(id, 7, 'confirm-upgrade-only'), confirmation: { ...confirmation, confirmationId: 'upgrade-confirmed', dimension: 'upgrade', evidenceRefs: [] } }, 'feature-owner') as ReleaseView
    assert.equal(value.version.confirmations[1].dimension, 'upgrade'); assert.equal(value.featureTracking[0].featureUsageMetric.state, 'unsupported')
    assert.equal(value.version.confirmations.filter(item => item.dimension === 'usage').length, 0, 'upgrade never creates a usage confirmation')
  })
})

flowTest('release mutations enforce project access, Owner membership, atomic replay and revision conflicts', { category: 'business' }, async flow => {
  const id = 'permissions-version'
  await create(flow, id)
  const command = { action: 'release.plan', ...base(id, 1, 'concurrent-idempotent'), plan: plan() }
  const results: ReleaseView[] = []
  await Promise.all([0, 1].map(() => operation(flow, 'release.plan', 'ok', async (assert: Assertions) => {
    const value = await call(command) as ReleaseView; results.push(value); assert.equal(value.version.revision, 2)
  })))
  await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
    assert.deepEqual(results[0], results[1], 'same operation has one committed result')
    await assert.rejects(call({ ...command, plan: { ...plan(), label: 'different' } }), { status: 409, code: 'operation-content-conflict' })
  })
  await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...command, operationId: 'stale-revision' }), { status: 409, code: 'revision-conflict' })
  })
  await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...command, operationId: 'nonmember-owner', expectedRevision: 2, plan: { ...plan(), ownerId: 'stranger' } }), { status: 403, code: 'owner-not-member' })
  })
  await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...command, operationId: 'foreign-scope', expectedRevision: 2, plan: { ...plan(), features: [{ ...plan().features[0], tasks: [{ taskId: 'foreign-task', revision: 1 }] }] } }), { status: 404 })
  })
  await operation(flow, 'release.get', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.get', projectId: 'project-b', versionId: id }), { status: 404 })
  })
  await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
    await assert.rejects(call(command, 'reader'), { status: 403, code: 'version-owner-required' })
  })
  members.delete('owner')
  try {
    await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
      await assert.rejects(call(command), { status: 403, code: 'project-access-denied' })
    })
  } finally { members.add('owner') }
  await operation(flow, 'release.get', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.get', projectId: 'project-a', versionId: id }) as ReleaseView
    assert.equal(value.version.revision, 2, 'rejected mutations and replay do not add revisions')
  })
})

flowTest('ordinary assigned version Owner may plan and release while unassigned members cannot alter scope', { category: 'business' }, async flow => {
  const id = 'ordinary-version-owner'
  await operation(flow, 'release.create', 'ok', async (assert: Assertions) => {
    const assigned = plan(); assigned.ownerId = 'reader'
    const value = await call({ action: 'release.create', ...base(id, 0, 'assign-ordinary-owner'), plan: assigned }) as ReleaseView
    assert.equal(value.version.plan.ownerId, 'reader')
  })
  await operation(flow, 'release.plan', 'ok', async (assert: Assertions) => {
    const assigned = plan(); assigned.ownerId = 'reader'; assigned.goal = 'Plan by assigned ordinary member'
    const value = await call({ action: 'release.plan', ...base(id, 1, 'ordinary-plan'), plan: assigned }, 'reader') as ReleaseView
    assert.equal(value.version.revision, 2)
  })
  await operation(flow, 'release.plan', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.plan', ...base(id, 2, 'feature-owner-cannot-change-version'), plan: plan() }, 'feature-owner'), { status: 403, code: 'version-owner-required' })
  })
  await operation(flow, 'release.record', 'ok', async (assert: Assertions) => {
    const value = await call({ action: 'release.record', ...base(id, 2, 'ordinary-publish-ref'), releaseId: 'release-1', fact }, 'reader') as ReleaseView
    assert.equal(value.version.releases[0].recordedBy, 'reader')
  })
})


flowTest('release work keeps one stable job with immutable attempts, original context and client-reported reconciliation', { category: 'business' }, async flow => {
  const versionId = 'stable-work-version'
  await create(flow, versionId)
  let context!: { principal: { subject: string }; workMaterial: { guidance: ReleaseAssociationReceipt['context']['guidance'] } }
  await operation(flow, 'release.context', 'ok', async (assert: Assertions) => {
    context = await call({ action: 'release.context', projectId: 'project-a', versionId }) as typeof context
    assert.equal(context.principal.subject, 'owner')
  })
  const target = { jobKind: 'plan-version' as const }
  const receipt = (requestId: string): ReleaseAssociationReceipt => ({ receiptSubject: 'owner', requestId, requestDigest: 'a'.repeat(64), materialsDigest: 'b'.repeat(64),
    localReference: { requestId }, mode: { kind: 'new' }, context: { versionRevision: 1, guidance: context.workMaterial.guidance, sha256: 'c'.repeat(64) }, launch: 'unknown' })
  const record = { action: 'release.association.record', ...base(versionId, 0, 'stable-root-record'), associationId: 'stable-job', target, receipt: receipt('work-one') }
  let first!: ReleaseSessionAssociation
  await operation(flow, 'release.association.record', 'ok', async (assert: Assertions) => {
    first = await call(record) as ReleaseSessionAssociation
    assert.equal(context.principal.subject, 'owner'); assert.equal(first.revision, 1); assert.equal(first.attempts.length, 1)
    assert.equal(first.attempts[0].snapshot.version.revision, 1); assert.equal(first.attempts[0].snapshot.version.plan.label, '1.0')
    assert.deepEqual(first.verification, { nativeSession: 'unverified', release: 'unverified', featureUsage: 'unverified' })
    assert.equal(first.attempts[0].evidence, 'client-reported'); assert.equal(first.clientNodeId, undefined)
  })
  await operation(flow, 'release.association.record', 'ok', async (assert: Assertions) => {
    assert.deepEqual(await call(record), first, 'identical operation replay returns its immutable result')
  })
  await operation(flow, 'release.plan', 'ok', async (assert: Assertions) => {
    const changed = plan(); changed.label = '2.0'
    assert.equal((await call({ action: 'release.plan', ...base(versionId, 1, 'work-plan-update'), plan: changed }) as ReleaseView).version.revision, 2)
  })
  const nextReceipt = receipt('work-two'); nextReceipt.mode = { kind: 'continue', associationId: 'stable-job', receiptId: 'work-one' }
  await operation(flow, 'release.association.record', 'ok', async (assert: Assertions) => {
    const second = await call({ ...record, expectedRevision: 1, operationId: 'work-continue', receipt: nextReceipt }) as ReleaseSessionAssociation
    assert.equal(second.attempts.length, 2); assert.deepEqual(second.attempts[0], first!.attempts[0])
    assert.equal(second.attempts[1].snapshot.version.plan.label, '1.0', 'explicit old revision retains exact old context after plan changes')
  })
  await operation(flow, 'release.association.list', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.association.list', projectId: 'project-a', versionId }) as { total: number; associations: Array<{ attemptCount: number }> }
    assert.equal(result.total, 1); assert.equal(result.associations[0].attemptCount, 2)
  })
  const reconcile = { action: 'release.association.reconcile', ...base(versionId, 2, 'work-reconcile'), associationId: 'stable-job',
    report: { reportId: 'reported-result', requestId: 'work-two', requestDigest: 'a'.repeat(64), materialsDigest: 'b'.repeat(64), launch: 'confirmed' } }
  await operation(flow, 'release.association.reconcile', 'ok', async (assert: Assertions) => {
    const result = await call(reconcile) as ReleaseSessionAssociation
    assert.equal(result.attempts[1].launch, 'unknown', 'initial attempt remains immutable')
    assert.equal(result.reports[0].launch, 'confirmed'); assert.equal(result.reports[0].evidence, 'client-reported'); assert.equal(result.verification.nativeSession, 'unverified')
  })
  await operation(flow, 'release.association.reconcile', 'ok', async (assert: Assertions) => {
    const replay = await call(reconcile) as ReleaseSessionAssociation
    assert.equal(replay.revision, 3); assert.equal(replay.reports.length, 1)
  })
  await operation(flow, 'release.association.get', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.association.get', projectId: 'project-a', versionId, associationId: 'stable-job' }) as ReleaseSessionAssociation
    assert.equal(result.attempts.length, 2); assert.equal(result.attempts[0].snapshot.version.revision, 1); assert.equal(result.reports.length, 1)
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...record, expectedRevision: 2, operationId: 'stale-association-revision', receipt: { ...nextReceipt, requestId: 'stale-request', localReference: { requestId: 'stale-request' } } }), { status: 409, code: 'revision-conflict' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...record, operationId: `${versionId}-create` }), { status: 409, code: 'operation-content-conflict' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...record, expectedRevision: 3, operationId: 'wrong-original', receipt: { ...receipt('work-three'), mode: { kind: 'continue', associationId: 'another-root', receiptId: 'work-two' } } }), { status: 409, code: 'continuation-conflict' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...record, associationId: 'second-root', operationId: 'rebind-request' }), { status: 409, code: 'request-already-associated' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...record, expectedRevision: 3, operationId: 'rebind-client', receipt: { ...nextReceipt, requestId: 'new-node-request', localReference: { requestId: 'new-node-request', clientNodeId: 'reported-node' } } }), { status: 409, code: 'client-reference-conflict' })
  })
  await operation(flow, 'release.association.reconcile', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...reconcile, expectedRevision: 3, operationId: 'bad-digest', report: { ...reconcile.report, reportId: 'other-report', materialsDigest: 'd'.repeat(64) } }), { status: 409, code: 'receipt-digest-conflict' })
  })
  await operation(flow, 'release.association.reconcile', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...reconcile, report: { ...reconcile.report, launch: 'failed' } }), { status: 409, code: 'operation-content-conflict' })
  })
})

flowTest('ordinary designated release workers own their local association and lose access when current responsibility is removed', { category: 'business' }, async flow => {
  const versionId = 'assigned-work-version'
  const assigned = plan(); assigned.ownerId = 'feature-owner'; assigned.participantIds = ['reader']
  await operation(flow, 'release.create', 'ok', async (assert: Assertions) => {
    assert.equal((await call({ action: 'release.create', ...base(versionId, 0, 'assigned-version-create'), plan: assigned }) as ReleaseView).version.revision, 1)
  })
  let context!: { principal: { subject: string }; workMaterial: { guidance: ReleaseAssociationReceipt['context']['guidance'] } }
  await operation(flow, 'release.context', 'ok', async (assert: Assertions) => {
    context = await call({ action: 'release.context', projectId: 'project-a', versionId }, 'reader') as typeof context
    assert.equal(context.principal.subject, 'reader')
  })
  const input = { action: 'release.association.record', ...base(versionId, 0, 'assigned-work-create'), associationId: 'assigned-work', target: { jobKind: 'plan-version' },
    receipt: { receiptSubject: 'reader', requestId: 'reader-work', requestDigest: 'a'.repeat(64), materialsDigest: 'b'.repeat(64), localReference: { requestId: 'reader-work', clientNodeId: 'reported-reader-client' },
      mode: { kind: 'new' }, context: { versionRevision: 1, guidance: context.workMaterial.guidance, sha256: 'c'.repeat(64) }, launch: 'not-started' } }
  await operation(flow, 'release.association.record', 'ok', async (assert: Assertions) => {
    assert.equal((await call(input, 'reader') as ReleaseSessionAssociation).actorId, 'reader')
  })
  await operation(flow, 'release.context', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.context', projectId: 'project-a', versionId }, 'owner'), { status: 403, code: 'work-responsibility-required' })
  })
  await operation(flow, 'release.association.get', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.association.get', projectId: 'project-a', versionId, associationId: 'assigned-work' }), { status: 403, code: 'association-actor-required' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...input, operationId: 'spoof-subject', associationId: 'spoof-root', receipt: { ...input.receipt, receiptSubject: 'owner' } }, 'reader'), { status: 403, code: 'receipt-subject-conflict' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ ...input, operationId: 'no-assignment', associationId: 'unassigned-root', receipt: { ...input.receipt, receiptSubject: 'owner' } }, 'owner'), { status: 403, code: 'work-responsibility-required' })
  })
  await operation(flow, 'release.plan', 'ok', async (assert: Assertions) => {
    assert.equal((await call({ action: 'release.plan', ...base(versionId, 1, 'remove-worker'), plan: plan() }) as ReleaseView).version.revision, 2)
  })
  await operation(flow, 'release.association.get', 'error', async (assert: Assertions) => {
    await assert.rejects(call({ action: 'release.association.get', projectId: 'project-a', versionId, associationId: 'assigned-work' }, 'reader'), { status: 403, code: 'work-responsibility-required' })
  })
  await operation(flow, 'release.association.record', 'error', async (assert: Assertions) => {
    await assert.rejects(call(input, 'reader'), { status: 403, code: 'work-responsibility-required' })
  })
  await operation(flow, 'release.association.list', 'ok', async (assert: Assertions) => {
    assert.equal((await call({ action: 'release.association.list', projectId: 'project-a', versionId }, 'reader') as { total: number }).total, 0)
  })
})


flowTest('installed release tool queries real Control outside the source tree and explicitly saves the same feature observation', { category: 'business', timeout: 180_000 }, async flow => {
  const id = 'installed-control-version'
  await create(flow, id); await record(flow, id)
  const fixture = await releaseControlFixture(flow)
  try {
    const request = { action: 'release.control-tool', projectId: 'project-a', versionId: id, expectedVersionRevision: 2, releaseId: 'release-1', featureId: 'feature-1',
      observationId: 'actual-control-query', context: 'release-test', componentId: 'client-feature', componentVersion: '1.0.0', nodeIds: [fixture.nodeId],
      window: { from: new Date(Date.parse(fixture.lastSeenAt) - 1_000).toISOString(), to: new Date().toISOString() } }
    let capsule!: ReleaseControlCapsule
    await operation(flow, 'release.control-tool', 'ok', async (assert: Assertions) => {
      capsule = await call(request, 'feature-owner') as ReleaseControlCapsule
      assert.equal(capsule.principal.subject, 'feature-owner'); assert.equal(capsule.input.projectId, 'project-a'); assert.equal(capsule.input.versionId, id)
      assert.equal(capsule.tool.id, 'release-control-upgrades'); assert.equal(capsule.tool.version, '1.0.0-test')
      assert.equal(createHash('sha256').update(capsule.tool.source).digest('hex'), capsule.tool.sha256)
      assert.deepEqual(capsule.input.query.featureIds, ['feature-1']); assert.equal(capsule.input.query.releaseId, 'release-1')
      assert.equal(capsule.input.query.environment, fact.environment); assert.equal(capsule.verification, 'client-reported')
    })
    await operation(flow, 'release.control-tool', 'error', async (assert: Assertions) => {
      await assert.rejects(call(request, 'reader'), { status: 403, code: 'work-responsibility-required' })
    })
    await operation(flow, 'release.control-tool', 'error', async (assert: Assertions) => {
      await assert.rejects(call({ ...request, componentVersion: '9.9.9' }), { status: 400, code: 'observation-mapping-invalid' })
    })
    await operation(flow, 'release.control-tool', 'error', async (assert: Assertions) => {
      await assert.rejects(call({ ...request, expectedVersionRevision: 1 }), { status: 409, code: 'version-basis-changed' })
    })
    const directory = join(fixture.root, 'detached-agent-job')
    await mkdir(directory)
    const entry = join(directory, 'collector.mjs'), input = join(directory, 'input.json'), output = join(directory, 'result.json')
    await writeFile(entry, capsule.tool.source, { mode: 0o600, flag: 'wx' })
    await writeFile(input, JSON.stringify(capsule.input), { mode: 0o600, flag: 'wx' })
    await promisify(execFile)(process.execPath, [entry, '--registry', fixture.registry, '--input', input, '--output', output], { cwd: directory,
      env: fixture.environment, timeout: 175_000, maxBuffer: 1024 * 1024 })
    const result = JSON.parse(await readFile(output, 'utf8')) as ReleaseControlToolResult
    await flow.precondition('The installed standalone bytes queried the actual isolated Control CLI and catalog', async (assert: Assertions) => {
      assert.equal(result.projectId, 'project-a'); assert.equal(result.versionId, id); assert.equal(result.verification, 'client-reported')
      assert.deepEqual(result.query, capsule.input.query); assert.equal(result.observation.state, 'available')
      assert.deepEqual(result.observation.counts, { matched: 1, different: 0, unknown: 0, missing: 0, total: 1 })
      assert.equal(result.observation.source.digest, fixture.sourceDigest); assert.equal(result.observation.source.cliVersion, fixture.cliVersion)
      assert.equal(result.observation.source.catalogRevision, fixture.catalogRevision)
      assert.deepEqual(result.observation.mapping.nodeIds, [fixture.nodeId]); assert.equal(result.observation.metric, 'component-version-snapshot')
      assert.equal(result.observation.releaseId, 'release-1'); assert.deepEqual(result.observation.featureIds, ['feature-1'])
      assert.equal(result.observation.source.serverFingerprint?.length, 64)
      assert.equal(JSON.stringify(result).includes(fixture.registry), false, 'private registry never enters the shared observation')
    })
    await operation(flow, 'release.observe', 'ok', async (assert: Assertions) => {
      const saved = await call({ action: 'release.observe', ...base(id, 2, 'save-actual-query'), observation: result.observation }, 'feature-owner') as ReleaseView
      assert.equal(saved.version.observations[0].source.digest, result.observation.source.digest)
      assert.equal(saved.version.observations[0].verification, 'actor-submitted-cli-observation')
    })
    await operation(flow, 'release.get', 'ok', async (assert: Assertions) => {
      const saved = await call({ action: 'release.get', projectId: 'project-a', versionId: id }, 'feature-owner') as ReleaseView
      assert.deepEqual(saved.version.observations[0].mapping, result.observation.mapping)
      assert.deepEqual(saved.featureTracking[0].upgradeObservationIds, ['actual-control-query'])
      assert.equal(saved.featureTracking[0].featureUsageMetric.state, 'unsupported')
    })
  } finally { await fixture.close() }
})

flowTest('release names and descriptions resolve within project pages without creating or changing a version', { category: 'business' }, async flow => {
  for (const [versionId, label, goal] of [['name-query-a', '专项发布', '修复目录查询'], ['name-query-b', '专项发布', '检查名称歧义']]) await operation(flow, 'release.create', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.create', ...base(versionId, 0, `create-${versionId}`), plan: { ...plan(), label, goal } }) as ReleaseView; assert.equal(result.version.revision, 1)
  })
  for (const [query, expected] of [['专项发布', 2], ['修复目录', 1], ['name-query-a', 1], ['%_not-a-wildcard', 0]] as const) await operation(flow, 'release.list', 'ok', async (assert: Assertions) => {
    const result = await call({ action: 'release.list', projectId: 'project-a', query, limit: 1 }) as { versions: Array<{ versionId: string; revision: number }>; total: number; offset: number; limit: number }
    assert.equal(result.total, expected); assert.equal(result.versions.length, Math.min(expected, 1)); assert.equal(result.offset, 0); assert.equal(result.limit, 1); if (expected) assert.equal(result.versions[0].revision, 1)
  })
  await operation(flow, 'release.list', 'ok', async (assert: Assertions) => { const result = await call({ action: 'release.list', projectId: 'project-a', query: '专项发布', offset: 1, limit: 1 }) as { versions: Array<{ versionId: string }>; total: number }; assert.equal(result.versions.length, 1); assert.equal(result.total, 2) })
  await operation(flow, 'release.list', 'ok', async (assert: Assertions) => { const result = await call({ action: 'release.list', projectId: 'project-b', query: '专项发布', limit: 10 }) as { versions: unknown[]; total: number }; assert.equal(result.total, 0); assert.equal(result.versions.length, 0) })
})
