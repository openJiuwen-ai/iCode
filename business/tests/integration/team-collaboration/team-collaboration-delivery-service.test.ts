// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { registerReleaseModule } from '../../../domain/team-collaboration/src/service/releases/index.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'
import type { ReleaseAssociationResponse, ReleaseContextView } from '../../../domain/team-collaboration/contracts/releases.js'
import type { ReleaseCommand } from '../../../domain/team-collaboration/contracts/releases.js'
import type { WorkLaunchReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import { checkedWorkCommand } from '../../../foundation/agent-execution/src/client/work-validation.js'
import { collaborationWork } from '../../../domain/team-collaboration/src/client/work-launch.js'
import { createHash, randomUUID } from 'node:crypto'
import { caseTest, flowTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { checkedDeliveryCommand, type DeliveryCommand } from '../../../domain/team-collaboration/contracts/commands.js'
import type { AdoptionRecord, DeliveryArtifact, DeliveryResult, DeliveryTask, OperationReceipt, TaskContext, TaskNodeRecord, TaskWorkflowSnapshot, UploadedArtifact } from '../../../domain/team-collaboration/contracts/contract.js'
import { registerDeliveryModule, deliveryTraceName } from '../../../domain/team-collaboration/src/service/delivery/module.js'
import type { ConclusionRecord, FormationRecord, LegacyMigrationRecord, LegacyMigrationSnapshot } from '../../../domain/team-collaboration/src/shared/external-intake.js'
import { digestOf } from '../../../domain/team-collaboration/src/service/delivery/model.js'
import { artifactKey, type DeliveryProviders } from '../../../domain/team-collaboration/src/service/delivery/service.js'
import { createTeamCollabPool, resetAndSeedTeamCollab, startTeamCollabDatabase, type TeamCollabTestDatabase } from '../../support/team-collaboration/team-collaboration-fixture.js'

let database: TeamCollabTestDatabase
let carrier: ReturnType<typeof observedTestContext>
let missionGuidance:import('../../../domain/team-collaboration/contracts/contract.js').BusinessGuidance
let module: ReturnType<typeof registerDeliveryModule>
const members = new Set(['owner', 'alice', 'bob', 'reviewer', 'reader'])
const publication = { provider: 'collaboration-workflow', kind: 'template', id: 'development', version: '1', digest: 'a'.repeat(64) }
const agreement = { title: '共享交接', taskType: 'engineering', goal: '两名成员共同交付', scope: '当前项目', acceptanceCriteria: ['指定评审确认'], ownerId: 'owner', participantIds: ['alice', 'bob'], confirmerIds: ['reviewer'] }
const snapshot = (): TaskWorkflowSnapshot => ({ revision: 1, publication, digest: publication.digest, nodes: ['design', 'code'].map(nodeId => ({ nodeId, title: nodeId, purpose: '节点工作', specification: { ...publication, kind: 'standard', id: nodeId }, requiredInputIds: [], requiredOutputFields: ['conclusion'], outputFields: { conclusion: 'string' }, instructions: [] })), edges: [] })
const objects = new Map<string, { bytes: Buffer; contentType: string }>()
const storage: PluginObjectStorage = {
  limits: { capabilities: { createOnlyUpload: true, matchChangeTagDownload: true }, permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 60, maxUploadBytes: 20 * 1024 * 1024 },
  createUploadAccess: async input => ({ condition: input.condition, key: input.key, url: 'https://object-facility.invalid/upload', headers: {}, expiresAt: new Date(Date.now() + 60000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } }),
  createDownloadAccess: async input => ({ condition: input.condition, key: input.key, url: 'https://object-facility.invalid/download', headers: {}, expiresAt: new Date(Date.now() + 60000).toISOString(), successStatuses: [200], method: 'GET' }),
  stat: async ({ key }) => {
    const object = objects.get(key)
    return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: createHash('sha256').update(object.bytes).digest('hex') } : { found: false }
  },
  delete: async () => { throw new Error('delete is not granted') },
}
const providers = (actor: string): DeliveryProviders => ({
  intake: { authorizeCandidate: async () => { throw new Error('unsupported test port') }, reserveCandidate: async () => { throw new Error('unsupported test port') }, readConclusion: async () => { throw new Error('unsupported test port') }, inputReferences: async () => { throw new Error('unsupported test port') }, linkCandidate: async () => { throw new Error('unsupported test port') }, authorizeLegacy: async () => { throw new Error('unsupported test port') }, reserveLegacy: async () => { throw new Error('unsupported test port') }, linkLegacy: async () => { throw new Error('unsupported test port') } },
  projectAccess: async () => { if (!members.has(actor)) throw Object.assign(new Error('not a project member'), { status: 403 }); return { canManage: actor === 'owner' } },
  validateMembers: async (_projectId, userIds) => { if (userIds.some(id => !members.has(id))) throw Object.assign(new Error('assignee is not a project member'), { status: 422 }) },
  repositoryOptions: async () => [],
  bindRepository: async () => { throw new Error('unsupported test port') },
  resolveReference: async () => { throw new Error('unsupported test port') },
  validateInputs: async () => undefined,
  workflow: async () => snapshot(),
  editWorkflow: async () => snapshot(),
  reference: async (_projectId, reference) => {
    if (reference.provider !== 'repository') throw Object.assign(new Error('reference source unsupported'), { status: 503 })
    return { reference, name: '固定提交', location: 'https://github.com/example/repository/commit/abcdef' }
  },
})
caseTest.before(async () => {
  database = await startTeamCollabDatabase()
  const pool = createTeamCollabPool()
  try { await resetAndSeedTeamCollab(pool, database) } finally { await pool.end() }
  carrier = observedTestContext('team-collaboration-delivery')
  missionGuidance={id:'teams-collaboration',componentId:'skill-teams-collaboration'}
  module = registerDeliveryModule(carrier.context, database.database, storage, '1.0.0', missionGuidance)
})
caseTest.after(async () => { await carrier?.context.fiber.dispose(); await database?.close() })
const call = <T>(command: DeliveryCommand, actor = 'owner'): Promise<T> => module.call(command, { subject: actor }, providers(actor)) as Promise<T>
const checked = <T>(flow: Flow, command: DeliveryCommand, actor: string, terminal: 'ok' | 'error', inspect: (assert: Assertions, run: () => Promise<T>) => Promise<void>) => observedOperation(flow, () => carrier.records, { name: deliveryTraceName(command.action), componentId: 'team-collaboration-server', terminal }, assert => inspect(assert, () => call<T>(command, actor)))
const resultDraft = { summary: '完成交付并附上依据', fields: { conclusion: '符合约定' }, artifactIds: [], remainingIssues: [] }

flowTest('delivery PostgreSQL receipts recover concurrent duplicate creation and preserve both members handoffs', { category: 'business', timeout: 120000 }, async flow => {
  const create: DeliveryCommand = { action: 'delivery.task.create', projectId: 'project-one', operationId: 'create-shared', agreement, publication, inputs: [] }
  const ids: string[] = []
  await Promise.all([0, 1].map(() => checked<OperationReceipt>(flow, create, 'owner', 'ok', async (assert: Assertions, run) => {
    const receipt = await run(); ids.push(receipt.taskId!); assert.equal(receipt.state, 'succeeded')
  })))
  const taskId = ids[0]
  await checked<{ task: DeliveryTask }>(flow, { action: 'delivery.task.get', projectId: 'project-one', taskId }, 'reader', 'ok', async (assert: Assertions, run) => {
    const task = (await run()).task
    assert.equal(ids[0], ids[1]); assert.equal(task.nodes.length, 2)
    assert.equal((await database.database.query('SELECT id FROM tasks WHERE project_id = $1', ['project-one'])).rowCount, 1)
    assert.equal(task.artifacts.length, 0)
  })
  await checked(flow, { ...create, agreement: { ...agreement, title: '不同内容' } }, 'owner', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /different request/) })
  await checked(flow, { action: 'delivery.task.get', projectId: 'project-other', taskId }, 'reader', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /not found in project/) })
  await checked(flow, { action: 'delivery.task.get', projectId: 'project-one', taskId }, 'outsider', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /not a project member/) })
  const ref = { projectId: 'project-one', taskId, nodeId: 'design' }
  let context!: TaskContext
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'alice', 'ok', async (assert: Assertions, run) => { context = await run(); assert.equal(context.task.status, 'not-started') })
  const adoptionIds: Record<string, string> = {}
  for (const actor of ['alice', 'bob']) await checked<OperationReceipt>(flow, { action: 'inputs.adopt', ...ref, operationId: `adopt-${actor}`, expectedRevision: 0, basis: context.currentBasis }, actor, 'ok', async (assert: Assertions, run) => {
    const adoption = (await run()).result as { adoption: AdoptionRecord }; adoptionIds[actor] = adoption.adoption.adoptionId; assert.equal(adoption.adoption.actorId, actor)
  })
  await checked<OperationReceipt>(flow, { action: 'progress.add', ...ref, operationId: 'alice-progress', adoptionId: adoptionIds.alice, text: '设计方案已完成，交给 Bob 补充验证。', resultIds: [] }, 'alice', 'ok', async (assert: Assertions, run) => { assert.equal((await run()).state, 'succeeded') })
  await checked<OperationReceipt>(flow, { action: 'question.add', ...ref, operationId: 'bob-question', adoptionId: adoptionIds.bob, text: '补充异常场景确认。', resultIds: [] }, 'bob', 'ok', async (assert: Assertions, run) => { assert.equal((await run()).state, 'succeeded') })
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'bob', 'ok', async (assert: Assertions, run) => { context = await run(); assert.equal(context.adoptions.length, 2); assert.equal(context.contributions.length, 2); assert.notEqual(context.contributions[0].adoptionId, context.contributions[1].adoptionId) })
  let result!: DeliveryResult
  const submit: DeliveryCommand = { action: 'result.submit', ...ref, operationId: 'bob-submit', expectedRevision: context.node.revision, adoptionId: adoptionIds.bob, draft: resultDraft }
  await checked<OperationReceipt>(flow, submit, 'bob', 'ok', async (assert: Assertions, run) => { result = ((await run()).result as { result: DeliveryResult }).result; assert.equal(result.status, 'submitted'); assert.equal(result.actorId, 'bob') })
  const guidance = context.guidance
  module = registerDeliveryModule(carrier.context, database.database, storage, '1.0.0', guidance)
  await checked<OperationReceipt>(flow, { action: 'operation.get', projectId: 'project-one', operationId: 'bob-submit' }, 'bob', 'ok', async (assert: Assertions, run) => { assert.equal(((await run()).result as { result: DeliveryResult }).result.resultId, result.resultId) })
  await checked<OperationReceipt>(flow, submit, 'bob', 'ok', async (assert: Assertions, run) => { assert.equal(((await run()).result as { result: DeliveryResult }).result.resultId, result.resultId) })
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'reviewer', 'ok', async (assert: Assertions, run) => { context = await run(); assert.equal(context.node.status, 'awaiting-confirmation') })
  const decide: DeliveryCommand = { action: 'result.confirm', ...ref, operationId: 'confirm-result', expectedRevision: context.node.revision, resultId: result.resultId, resultVersion: result.version, expectedResultRevision: result.revision, comment: '完成独立核验' }
  await checked(flow, decide, 'owner', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /confirmer/) })
  await checked<OperationReceipt>(flow, decide, 'reviewer', 'ok', async (assert: Assertions, run) => { const saved = ((await run()).result as { result: DeliveryResult }).result; assert.equal(saved.confirmations[0].actorId, 'reviewer'); assert.equal(saved.status, 'confirmed') })
  await checked<OperationReceipt>(flow, decide, 'reviewer', 'ok', async (assert: Assertions, run) => { assert.equal(((await run()).result as { result: DeliveryResult }).result.confirmations.length, 1) })
})

flowTest('delivery node assignment assigns one node to different members while the rest of the workflow keeps its responsibility', { category: 'business', timeout: 120000 }, async flow => {
  let taskId = ''
  await checked<OperationReceipt>(flow, { action: 'delivery.task.create', projectId: 'assignment-project', operationId: 'create-assignment-task', agreement, publication, inputs: [] }, 'owner', 'ok', async (assert: Assertions, run) => { taskId = (await run()).taskId!; assert.ok(taskId) })
  const ref = { projectId: 'assignment-project', taskId, nodeId: 'design' }
  let context!: TaskContext
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'alice', 'ok', async (assert: Assertions, run) => {
    context = await run()
    assert.deepEqual(context.node.participantIds, ['alice', 'bob'])
    assert.deepEqual(context.node.confirmerIds, ['reviewer'])
    assert.equal(context.node.assignmentMode, 'task-default')
  })
  const revision = context.node.revision
  await checked(flow, { action: 'delivery.node.assign', ...ref, operationId: 'assign-by-participant', expectedRevision: revision, participantIds: ['alice'], confirmerIds: ['reviewer'] }, 'alice', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /task owner permission/) })
  await checked(flow, { action: 'delivery.node.assign', ...ref, operationId: 'assign-unknown-member', expectedRevision: revision, participantIds: ['outsider'], confirmerIds: ['reviewer'] }, 'owner', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /project member/) })
  await checked<OperationReceipt>(flow, { action: 'delivery.node.assign', ...ref, operationId: 'assign-design', expectedRevision: revision, participantIds: ['bob'], confirmerIds: ['reviewer'] }, 'owner', 'ok', async (assert: Assertions, run) => {
    const assigned = ((await run()).result as { node: TaskNodeRecord }).node
    assert.deepEqual(assigned.participantIds, ['bob'])
    assert.deepEqual(assigned.confirmerIds, ['reviewer'])
    assert.equal(assigned.assignmentMode, 'explicit')
    assert.equal(assigned.revision, revision + 1)
  })
  await checked(flow, { action: 'delivery.node.assign', ...ref, operationId: 'assign-stale-revision', expectedRevision: revision, participantIds: ['alice'], confirmerIds: ['reviewer'] }, 'owner', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /revision conflict/) })
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'bob', 'ok', async (assert: Assertions, run) => {
    const current = await run()
    assert.deepEqual(current.node.participantIds, ['bob'])
    assert.deepEqual(current.node.confirmerIds, ['reviewer'])
  })
  await checked<TaskContext>(flow, { action: 'context.get', projectId: 'assignment-project', taskId, nodeId: 'code' }, 'alice', 'ok', async (assert: Assertions, run) => {
    const other = await run()
    assert.deepEqual(other.node.participantIds, ['alice', 'bob'])
    assert.equal(other.node.assignmentMode, 'task-default')
  })
})

flowTest('delivery shared artifacts separate upload and submission and reject changed stored objects', { category: 'business', timeout: 120000 }, async flow => {
  let taskId = ''
  await checked<OperationReceipt>(flow, { action: 'delivery.task.create', projectId: 'artifact-project', operationId: 'create-artifact-task', agreement, publication, inputs: [] }, 'owner', 'ok', async (assert: Assertions, run) => { taskId = (await run()).taskId!; assert.ok(taskId) })
  const ref = { projectId: 'artifact-project', taskId, nodeId: 'code' }
  let context!: TaskContext; let adoptionId = ''; let artifact!: UploadedArtifact
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'alice', 'ok', async (assert: Assertions, run) => { context = await run(); assert.equal(context.results.length, 0) })
  await checked<OperationReceipt>(flow, { action: 'inputs.adopt', ...ref, operationId: 'adopt-upload', expectedRevision: 0, basis: context.currentBasis }, 'alice', 'ok', async (assert: Assertions, run) => { adoptionId = ((await run()).result as { adoption: AdoptionRecord }).adoption.adoptionId; assert.ok(adoptionId) })
  const bytes = Buffer.from('verified artifact')
  const upload: DeliveryCommand = { action: 'artifact.upload', ...ref, operationId: 'upload-file', name: 'result.txt', contentType: 'text/plain', sizeBytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }
  await checked<{ artifact: UploadedArtifact; receipt: OperationReceipt }>(flow, upload, 'alice', 'ok', async (assert: Assertions, run) => {
    const prepared = await run()
    artifact = prepared.artifact
    assert.equal(artifact.state, 'upload-pending')
    assert.equal('upload' in prepared, false, 'artifact.upload never exposes raw OBS upload access')
    const contentRef = { kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId }
    const descriptor = await module.uploadDescriptor(contentRef, 'alice', providers('alice'))
    assert.equal(descriptor.kind, 'upload'); assert.equal(descriptor.condition, 'create-only'); assert.equal(descriptor.sizeBytes, bytes.length); assert.equal(descriptor.sha256, upload.digest)
    await assert.rejects(module.uploadDescriptor(contentRef, 'bob', providers('bob')), /only the uploader/)
    await assert.rejects(module.uploadDescriptor({ ...contentRef, key: 'foreign' }, 'alice', providers('alice')), /invalid delivery artifact/)
  })
  await checked(flow, { action: 'artifact.complete', ...ref, operationId: 'complete-too-early', artifactId: artifact.artifactId }, 'alice', 'error', async (assert: Assertions, run) => { await assert.rejects(run, /declared size/) })
  await checked<TaskContext>(flow, { action: 'context.get', ...ref }, 'bob', 'ok', async (assert: Assertions, run) => {
    const task = (await database.database.query<{ delivery: DeliveryTask }>('SELECT delivery FROM tasks WHERE id = $1', [taskId])).rows[0].delivery
    objects.set(artifactKey(task, artifact), { bytes, contentType: 'text/plain' })
    assert.equal((await run()).results.length, 0)
  })
  await checked<OperationReceipt>(flow, { action: 'artifact.complete', ...ref, operationId: 'complete-upload', artifactId: artifact.artifactId }, 'alice', 'ok', async (assert: Assertions, run) => { artifact = ((await run()).result as { artifact: UploadedArtifact }).artifact; assert.equal(artifact.state, 'uploaded') })
  await checked<{ artifact: DeliveryArtifact }>(flow, upload, 'alice', 'ok', async (assert: Assertions, run) => {
    const replay = await run()
    assert.equal(replay.artifact.artifactId, artifact.artifactId)
    assert.equal('upload' in replay, false)
    await assert.rejects(module.uploadDescriptor({ kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId }, 'alice', providers('alice')), /pending uploaded artifact/)
  })
  const draft = { ...resultDraft, artifactIds: [artifact.artifactId] }
  await checked<OperationReceipt>(flow, { action: 'result.submit', ...ref, operationId: 'submit-upload', expectedRevision: context.node.revision, adoptionId, draft }, 'alice', 'ok', async (assert: Assertions, run) => { assert.equal(((await run()).result as { result: DeliveryResult }).result.draft.artifactIds[0], artifact.artifactId) })
  await checked<{ artifact: UploadedArtifact; contentReference: Record<string, unknown> }>(flow, { action: 'artifact.get', ...ref, artifactId: artifact.artifactId }, 'bob', 'ok', async (assert: Assertions, run) => {
    const got = await run()
    assert.equal('download' in got, false, 'artifact.get never exposes raw OBS download access')
    assert.deepEqual(got.contentReference, { kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId })
    const resolved = await module.resolve(got.contentReference, 'bob', providers('bob'))
    assert.equal(resolved.kind, 'object'); assert.equal(resolved.changeTag, artifact.changeTag); assert.equal(resolved.sha256, upload.digest); assert.equal(resolved.fileName, 'result.txt')
    await assert.rejects(module.resolve(got.contentReference, 'outsider', providers('outsider')), /not a project member/)
  })
  const saved = (await database.database.query<{ delivery: DeliveryTask }>('SELECT delivery FROM tasks WHERE id = $1', [taskId])).rows[0].delivery
  objects.set(artifactKey(saved, artifact), { bytes: Buffer.from('rewritten artifact'), contentType: 'text/plain' })
  await checked(flow, { action: 'artifact.get', ...ref, artifactId: artifact.artifactId }, 'bob', 'error', async (assert: Assertions, run) => {
    await assert.rejects(run, /changed after upload/)
    await assert.rejects(module.resolve({ kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId }, 'bob', providers('bob')), /changed after upload/)
  })
})

flowTest('delivery refuses unsupported storage before reserving an artifact and recovers the original operation after capability is supplied', { category: 'business', timeout: 120000 }, async flow => {
  const create: DeliveryCommand = { action: 'delivery.task.create', projectId: 'unsupported-storage-project', operationId: 'create-unsupported', agreement, publication, inputs: [] }
  let taskId = ''
  await checked<OperationReceipt>(flow, create, 'owner', 'ok', async (a: Assertions, run) => { taskId = (await run()).taskId!; a.ok(taskId) })
  const command: DeliveryCommand = { action: 'artifact.upload', projectId: create.projectId, taskId, nodeId: 'code', operationId: 'unsupported-upload', name: 'proof.txt', contentType: 'text/plain', sizeBytes: 5, digest: 'a'.repeat(64) }
  const unsupported = registerDeliveryModule(carrier.context, database.database, { ...storage, limits: { ...storage.limits, capabilities: undefined }, createUploadAccess: async () => { throw new Error('unsupported provider must not receive a signing request') } }, '1.0.0', { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' })
  await observedOperation(flow, () => carrier.records, { name: deliveryTraceName(command.action), componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(unsupported.call(command, { subject: 'alice' }, providers('alice')), /change-tag-bound downloads/)
  })
  await checked<{ task: DeliveryTask }>(flow, { action: 'delivery.task.get', projectId: create.projectId, taskId }, 'alice', 'ok', async (a: Assertions, run) => { a.deepEqual((await run()).task.artifacts, []) })
  await checked<OperationReceipt>(flow, { action: 'operation.get', projectId: create.projectId, operationId: command.operationId }, 'alice', 'ok', async (a: Assertions, run) => { a.equal((await run()).state, 'failed') })
  await checked<{ artifact: UploadedArtifact }>(flow, command, 'alice', 'ok', async (a: Assertions, run) => { a.equal((await run()).artifact.uploadCondition, 'create-only') })
})

flowTest('delivery shared artifacts work when createOnlyUpload is false while matchChangeTagDownload remains required', { category: 'business', timeout: 120000 }, async flow => {
  const plainStorage: PluginObjectStorage = {
    ...storage,
    limits: { ...storage.limits, capabilities: { createOnlyUpload: false, matchChangeTagDownload: true } },
  }
  const plainModule = registerDeliveryModule(carrier.context, database.database, plainStorage, '1.0.0', missionGuidance)
  const plainCall = <T>(command: DeliveryCommand, actor = 'owner'): Promise<T> => plainModule.call(command, { subject: actor }, providers(actor)) as Promise<T>
  const plainChecked = <T>(command: DeliveryCommand, actor: string, terminal: 'ok' | 'error', inspect: (assert: Assertions, run: () => Promise<T>) => Promise<void>) =>
    observedOperation(flow, () => carrier.records, { name: deliveryTraceName(command.action), componentId: 'team-collaboration-server', terminal }, assert => inspect(assert, () => plainCall<T>(command, actor)))
  let taskId = ''
  await plainChecked<OperationReceipt>({ action: 'delivery.task.create', projectId: 'plain-artifact-project', operationId: 'create-plain-artifact-task', agreement, publication, inputs: [] }, 'owner', 'ok', async (a: Assertions, run) => { taskId = (await run()).taskId!; a.ok(taskId) })
  const ref = { projectId: 'plain-artifact-project', taskId, nodeId: 'code' }
  let context!: TaskContext; let adoptionId = ''; let artifact!: UploadedArtifact
  await plainChecked<TaskContext>({ action: 'context.get', ...ref }, 'alice', 'ok', async (a: Assertions, run) => { context = await run(); a.equal(context.results.length, 0) })
  await plainChecked<OperationReceipt>({ action: 'inputs.adopt', ...ref, operationId: 'adopt-plain-upload', expectedRevision: 0, basis: context.currentBasis }, 'alice', 'ok', async (a: Assertions, run) => { adoptionId = ((await run()).result as { adoption: AdoptionRecord }).adoption.adoptionId; a.ok(adoptionId) })
  const bytes = Buffer.from('content-stream fenced delivery artifact')
  const upload: DeliveryCommand = { action: 'artifact.upload', ...ref, operationId: 'plain-upload-file', name: 'plain.txt', contentType: 'text/plain', sizeBytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }
  await plainChecked<{ artifact: UploadedArtifact; receipt: OperationReceipt }>(upload, 'alice', 'ok', async (a: Assertions, run) => {
    const prepared = await run()
    artifact = prepared.artifact
    a.equal(artifact.state, 'upload-pending')
    a.equal(artifact.uploadCondition, 'content-stream')
    const contentRef = { kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId }
    const descriptor = await plainModule.uploadDescriptor(contentRef, 'alice', providers('alice'))
    a.equal(descriptor.kind, 'upload'); a.equal(descriptor.condition, 'none'); a.equal(descriptor.sizeBytes, bytes.length); a.equal(descriptor.sha256, upload.digest)
    await a.rejects(plainModule.uploadDescriptor(contentRef, 'bob', providers('bob')), /only the uploader/)
  })
  const task = (await database.database.query<{ delivery: DeliveryTask }>('SELECT delivery FROM tasks WHERE id = $1', [taskId])).rows[0].delivery
  objects.set(artifactKey(task, artifact), { bytes, contentType: 'text/plain' })
  await plainChecked<OperationReceipt>({ action: 'artifact.complete', ...ref, operationId: 'plain-complete-upload', artifactId: artifact.artifactId }, 'alice', 'ok', async (a: Assertions, run) => {
    artifact = ((await run()).result as { artifact: UploadedArtifact }).artifact
    a.equal(artifact.state, 'uploaded'); a.equal(artifact.uploadCondition, 'content-stream'); a.ok(artifact.changeTag)
    await a.rejects(plainModule.uploadDescriptor({ kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId }, 'alice', providers('alice')), /pending uploaded artifact/)
  })
  const draft = { ...resultDraft, artifactIds: [artifact.artifactId] }
  await plainChecked<OperationReceipt>({ action: 'result.submit', ...ref, operationId: 'plain-submit-upload', expectedRevision: context.node.revision, adoptionId, draft }, 'alice', 'ok', async (a: Assertions, run) => { a.equal(((await run()).result as { result: DeliveryResult }).result.draft.artifactIds[0], artifact.artifactId) })
  await plainChecked<{ artifact: UploadedArtifact; contentReference: Record<string, unknown> }>({ action: 'artifact.get', ...ref, artifactId: artifact.artifactId }, 'bob', 'ok', async (a: Assertions, run) => {
    const got = await run()
    const resolved = await plainModule.resolve(got.contentReference, 'bob', providers('bob'))
    a.equal(resolved.kind, 'object'); a.equal(resolved.condition, undefined); a.equal(resolved.changeTag, artifact.changeTag); a.equal(resolved.sha256, upload.digest)
  })
  const noDownloadStorage: PluginObjectStorage = { ...storage, limits: { ...storage.limits, capabilities: { createOnlyUpload: true, matchChangeTagDownload: false } } }
  const noDownloadModule = registerDeliveryModule(carrier.context, database.database, noDownloadStorage, '1.0.0', missionGuidance)
  await observedOperation(flow, () => carrier.records, { name: deliveryTraceName('artifact.upload'), componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(noDownloadModule.call({ ...upload, operationId: 'no-download-upload' }, { subject: 'alice' }, providers('alice')), /change-tag-bound downloads/)
    await a.rejects(noDownloadModule.resolve({ kind: 'delivery-artifact', ...ref, artifactId: artifact.artifactId }, 'bob', providers('bob')), /change-tag-bound downloads/)
  })
})

flowTest('delivery keeps one business session and immutable attempts when the same native work continues', { category: 'business', timeout: 120000 }, async flow => {
  let taskId = '', associationId = ''
  await checked<OperationReceipt>(flow, { action: 'delivery.task.create', projectId: 'session-project', operationId: 'session-task', agreement, publication, inputs: [] }, 'owner', 'ok', async (a: Assertions, run) => { taskId = (await run()).taskId!; a.ok(taskId) })
  const ref = { projectId: 'session-project', taskId, nodeId: 'code' }
  const first: DeliveryCommand = { action: 'delivery.session.record', ...ref, operationId: 'record-first', requestId: 'launch-first', requestDigest: 'a'.repeat(64), materialsDigest: 'b'.repeat(64), receiptSubject: 'alice', localReference: { requestId: 'launch-first', clientNodeId: 'client-one' }, mode: { kind: 'new' }, agreementRevision: 1, workflowRevision: 1, launch: 'not-started', launchAssociation: 'not-recorded', observedAt: new Date().toISOString() }
  await checked<OperationReceipt>(flow, first, 'alice', 'ok', async (a: Assertions, run) => { const association = ((await run()).result as { association: { associationId: string } }).association; associationId = association.associationId; a.ok(associationId) })
  await checked<OperationReceipt>(flow, { action: 'delivery.agreement.update', projectId: ref.projectId, taskId, operationId: 'session-agreement-change', expectedRevision: 1, agreement: { ...agreement, title: 'Updated agreement' }, reason: 'Change after first staging' }, 'owner', 'ok', async (a: Assertions, run) => { a.equal((await run()).state, 'succeeded') })
  const continued: DeliveryCommand = { ...first, operationId: 'record-continue', requestId: 'launch-continue', requestDigest: 'c'.repeat(64), localReference: { requestId: 'launch-continue', clientNodeId: 'client-one' }, mode: { kind: 'continue', receiptId: 'launch-first', associationId } }
  await checked<OperationReceipt>(flow, continued, 'alice', 'ok', async (a: Assertions, run) => { a.equal(((await run()).result as { association: { associationId: string } }).association.associationId, associationId) })
  await checked(flow, { ...continued, operationId: 'record-wrong-node', nodeId: 'design', requestId: 'wrong-node', localReference: { requestId: 'wrong-node', clientNodeId: 'client-one' } }, 'alice', 'error', async (a: Assertions, run) => { await a.rejects(run, /original business session/) })
  await checked(flow, { ...continued, operationId: 'record-wrong-actor', requestId: 'wrong-actor', receiptSubject: 'bob', localReference: { requestId: 'wrong-actor', clientNodeId: 'client-one' } }, 'bob', 'error', async (a: Assertions, run) => { await a.rejects(run, /original business session/) })
  await checked(flow, { ...continued, operationId: 'record-switched-account', requestId: 'switched-account', localReference: { requestId: 'switched-account', clientNodeId: 'client-one' } }, 'bob', 'error', async (a: Assertions, run) => { await a.rejects(run, /another authenticated account/) })
  await checked<OperationReceipt>(flow, { ...continued, operationId: 'record-continue-replay' }, 'alice', 'ok', async (a: Assertions, run) => { a.equal((await run()).state, 'succeeded') })
  await checked<{ task: DeliveryTask }>(flow, { action: 'delivery.task.get', projectId: ref.projectId, taskId }, 'alice', 'ok', async (a: Assertions, run) => {
    const task = (await run()).task
    a.equal(task.sessions.length, 1); a.equal(task.sessions[0].attempts.length, 2)
    a.deepEqual(task.sessions[0].attempts.map(attempt => attempt.requestId), ['launch-first', 'launch-continue'])
    a.deepEqual(task.sessions[0].attempts.map(attempt => attempt.agreementRevision), [1, 1], 'repair preserves original receipt revisions after the current agreement changes')
    a.equal(task.agreement.revision, 2); a.equal(task.results.length, 0)
    a.equal(JSON.stringify(task.sessions).includes('sessionId'), false); a.equal(JSON.stringify(task.sessions).includes('cwd'), false)
  })
})

flowTest('delivery formation reconciles a lost reservation and partial source link without duplicating the formal task', { category: 'business', timeout: 120000 }, async flow => {
  const command: Extract<DeliveryCommand, { action: 'delivery.task.form' }> = { action: 'delivery.task.form', projectId: 'formation-project', operationId: 'form-once', candidateId: 'candidate-one', expectedCandidateRevision: 3, conclusionVersion: 2,
    responsibility: { ownerId: agreement.ownerId, participantIds: agreement.participantIds, confirmerIds: agreement.confirmerIds }, publication }
  const conclusion: ConclusionRecord = { ref: { candidateId: command.candidateId, version: 2 }, projectId: command.projectId, discussionId: 'discussion-one', inputs: [],
    body: { title: agreement.title, taskType: agreement.taskType, goal: agreement.goal, scope: agreement.scope, acceptance: agreement.acceptanceCriteria, openQuestions: [] }, submittedBy: 'owner', submittedAt: new Date().toISOString() }
  let reserved: FormationRecord | undefined, reserveCalls = 0, linkCalls = 0, readsForbidden = false, sourceReadable = true
  const peer = providers('owner')
  peer.intake = { ...peer.intake,
    authorizeCandidate: async () => { if (!sourceReadable) throw Object.assign(new Error('source permission revoked'), { status: 403 }) },
    readConclusion: async () => { if (readsForbidden) throw new Error('recovery must not read a newer conclusion'); return conclusion }, inputReferences: async () => [],
    reserveCandidate: async () => {
      reserveCalls++
      reserved ??= { operationId: command.operationId, revision: 1, candidate: { candidateId: command.candidateId, revision: 3 }, inputs: [], conclusion: conclusion.ref, state: 'reserved', reservedBy: 'owner' }
      if (reserveCalls === 1) throw new Error('reservation committed but its response was lost')
      return reserved
    },
    linkCandidate: async (_project, _candidate, _version, operationId, taskId) => {
      if (operationId !== command.operationId) throw new Error('link operation identity changed'); linkCalls++
      reserved = { ...reserved!, state: 'linked', task: { componentId: 'team-collaboration-server', projectId: command.projectId, taskId } }
      if (linkCalls === 1) throw new Error('link committed but its response was lost')
    },
  }
  const invoke = <T>(request: DeliveryCommand) => module.call(request, { subject: 'owner' }, peer) as Promise<T>
  const step = (request: DeliveryCommand, terminal: 'ok' | 'error', body: (a: Assertions) => Promise<void>) => observedOperation(flow, () => carrier.records, { name: deliveryTraceName(request.action), componentId: 'team-collaboration-server', terminal }, body)
  let taskId = ''
  await step(command, 'ok', async (a: Assertions) => { a.equal((await invoke<OperationReceipt>(command)).state, 'outcome-unknown') })
  await step(command, 'ok', async (a: Assertions) => { const result = await invoke<OperationReceipt>(command); a.equal(result.state, 'partial'); taskId = result.taskId!; a.ok(taskId) })
  readsForbidden = true
  await step(command, 'ok', async (a: Assertions) => { const result = await invoke<OperationReceipt>(command); a.equal(result.state, 'succeeded'); a.equal(result.taskId, taskId) })
  await step(command, 'ok', async (a: Assertions) => { a.equal((await invoke<OperationReceipt>(command)).taskId, taskId); a.equal(reserveCalls, 2); a.equal(linkCalls, 2) })
  await checked<{ tasks: unknown[] }>(flow, { action: 'delivery.task.list', projectId: command.projectId }, 'owner', 'ok', async (a: Assertions, run) => { a.equal((await run()).tasks.length, 1) })
  const other = { ...command, operationId: 'another-formation' }
  await step(other, 'error', async (a: Assertions) => { await a.rejects(invoke(other), /another operation/) })
  sourceReadable = false
  await step(command, 'error', async (a: Assertions) => { await a.rejects(invoke(command), /permission revoked/) })
})

flowTest('legacy import keeps old completion and local path as authorized history and never as a new accepted deliverable', { category: 'business', timeout: 120000 }, async flow => {
  const command: Extract<DeliveryCommand, { action: 'delivery.legacy.import' }> = { action: 'delivery.legacy.import', projectId: 'legacy-project', operationId: 'import-legacy', legacyTaskId: 'legacy-one', expectedStatusVersion: 7, agreement, publication }
  const at = new Date().toISOString()
  const snapshot: LegacyMigrationSnapshot = { provider: 'requirement-intake-server', task: { taskId: 'legacy-one', category: 'B', candidateId: 'legacy-candidate', teamId: 'legacy-team', requirementVersion: 'old-version', status: 'done', statusVersion: 7,
    deliveryEvidence: ['/home/private/old-result.txt'], acceptance: { decidedBy: 'reviewer', outcome: 'done', decidedAt: at }, createdAt: at, updatedAt: at },
    candidate: { candidateId: 'legacy-candidate', batchId: 'legacy-batch', source: { channel: 'feishu', chatId: 'chat-one' }, title: 'Old completed request', evidence: [], extractionRevision: '1', status: 'confirmed', createdAt: at, updatedAt: at },
    source: { sourceKey: 'source-one', channel: 'feishu', chatId: 'chat-one', teamId: 'legacy-team', timeZone: 'Asia/Shanghai', confirmers: ['owner'], acceptors: ['reviewer'], categoryARepos: [], otherAppMessages: 'exclude' },
    batch: { batchId: 'legacy-batch', snapshotDigest: 'a'.repeat(64), policyVersion: '1', businessDate: '2026-10-20' }, authority: { subject: 'owner', policy: 'legacy-team-member-and-source-confirmer', checkedAt: at } }
  const migration: LegacyMigrationRecord = { operationId: command.operationId, projectId: command.projectId, legacyTaskId: command.legacyTaskId, migrationRevision: 1, state: 'reserved', snapshotDigest: digestOf(snapshot), snapshot, reservedBy: 'owner', reservedAt: at, reserveParameterDigest: 'b'.repeat(64) }
  const peer = providers('owner'); let linkCalls = 0, sourceReadable = true
  peer.intake = { ...peer.intake, authorizeLegacy: async () => { if (!sourceReadable) throw Object.assign(new Error('legacy source permission revoked'), { status: 403 }) },
    reserveLegacy: async () => migration, linkLegacy: async () => { if (++linkCalls === 1) throw new Error('legacy link response lost') } }
  const invoke = <T>(request: DeliveryCommand) => module.call(request, { subject: 'owner' }, peer) as Promise<T>
  let taskId = ''
  await observedOperation(flow, () => carrier.records, { name: deliveryTraceName(command.action), componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const first = await invoke<OperationReceipt>(command); a.equal(first.state, 'partial'); taskId = first.taskId!; a.ok(taskId)
  })
  await observedOperation(flow, () => carrier.records, { name: deliveryTraceName(command.action), componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const recovered = await invoke<OperationReceipt>(command); a.equal(recovered.state, 'succeeded'); a.equal(recovered.taskId, taskId)
  })
  await checked<{ task: DeliveryTask }>(flow, { action: 'delivery.task.get', projectId: command.projectId, taskId }, 'owner', 'ok', async (a: Assertions, run) => {
    const task = (await run()).task; a.equal(task.origin?.kind, 'legacy-task'); a.equal(task.results.length, 0); a.equal(task.artifacts.length, 0); a.equal(task.sessions.length, 0)
    a.equal(JSON.stringify(task).includes('/home/private'), false)
  })
  const origin: DeliveryCommand = { action: 'delivery.origin.get', projectId: command.projectId, taskId }
  await observedOperation(flow, () => carrier.records, { name: deliveryTraceName(origin.action), componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const raw = await invoke<{ snapshot: { legacy: LegacyMigrationRecord } }>(origin); a.equal(raw.snapshot.legacy.snapshot.task.status, 'done'); a.deepEqual(raw.snapshot.legacy.snapshot.task.deliveryEvidence, ['/home/private/old-result.txt'])
  })
  sourceReadable = false
  await observedOperation(flow, () => carrier.records, { name: deliveryTraceName(origin.action), componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => { await a.rejects(invoke(origin), /permission revoked/) })
})

flowTest('prepared task requests remain discoverable after unknown start and refresh and reconcile without another launch', { category: 'business', timeout: 120000 }, async flow => {
  const witness = bindObservedOperation(flow, () => carrier.records, { name: deliveryTraceName('delivery.session.list'), componentId: 'team-collaboration-server', terminal: 'ok', checkpoints: { indexed: { event: 'operation.completed', attributes: { name: deliveryTraceName('delivery.session.list') } } } })
  await witness.checkpoint('indexed', async (a: Assertions) => {
    const ownerPeer = providers('owner')
    ownerPeer.workflow = async () => {
      const value = snapshot()
      value.providerDocument = { nodes: value.nodes.map(node => ({ id: node.nodeId, standard: { id: node.nodeId, version: '1' } })), standards: value.nodes.map(node => ({ id: node.nodeId, version: '1', skills: [{ kind: 'repository', repositoryId: 'primary', path: '.agents/skills/retired', required: true, sha256: 'a'.repeat(64) }] })) }
      return value
    }
    const created = await module.call({ action: 'delivery.task.create', projectId: 'launch-index-project', operationId: 'launch-index-task', agreement, publication, inputs: [] }, { subject: 'owner' }, ownerPeer) as OperationReceipt
    const selection = { kind: 'task-node' as const, projectId: 'launch-index-project', taskId: created.taskId!, nodeId: 'code' }
    const forward = (command: DeliveryCommand | ReleaseCommand) => module.call(command, { subject: 'alice' }, providers('alice'))
    const work = await forward({ action: 'delivery.work.get', projectId: selection.projectId, taskId: selection.taskId, nodeId: selection.nodeId }) as Record<string, unknown>
    a.equal('skillRequirements' in work, false, 'historical bindings never become new launch dependencies')
    const receipts = new Map<string, WorkLaunchReceipt>(); let starts = 0, tick = 0
    const time = () => `2026-10-21T00:00:00.${String(++tick).padStart(3, '0')}Z`
    const e = async (_target: string, input: unknown): Promise<WorkLaunchReceipt> => {
      a.equal(_target, 'agent-management')
      const command = checkedWorkCommand(input)
      a.deepEqual(command.expectedAuthority, { subject: 'alice', serviceBinding: 'https://teams.example/' })
      if (command.action === 'work.prepare') {
        a.deepEqual(command.context.skills, [], 'even historical node bindings cannot trigger Skill preparation')
        const at = time(), saved: WorkLaunchReceipt = { contractVersion: 1, requestId: command.intent.requestId, authority: command.expectedAuthority, localReference: { requestId: command.intent.requestId, clientNodeId: 'client-one' },
          intent: command.intent, context: command.context, requestSha256: digestOf({ intent: command.intent, context: command.context }), preparation: 'ready', skills: [], launch: 'not-started', materials: { sha256: digestOf(command.context), delivery: 'not-staged', submitted: 'unverified', read: 'unverified', adopted: 'unverified', composerCurrent: 'unverified' }, association: { status: 'not-recorded' }, diagnostics: [], createdAt: at, updatedAt: at }
        receipts.set(saved.requestId, saved); return structuredClone(saved)
      }
      const saved = receipts.get(command.requestId); if (!saved) throw new Error('original E request not found')
      if (command.action === 'work.start') {
        const task = (await database.database.query<{ delivery: DeliveryTask }>('SELECT delivery FROM tasks WHERE id=$1', [selection.taskId])).rows[0].delivery
        const indexed = task.sessions.find(session => session.attempts.some(attempt => attempt.requestId === command.requestId))
        a.ok(indexed, 'the durable business attempt exists before start')
        a.ok(indexed.reports.some(report => report.requestId === command.requestId && report.launch === 'unknown'), 'uncertainty is saved before the external terminal request')
        starts++; saved.launch = 'unknown'; saved.updatedAt = time()
      }
      if (command.action === 'work.reconcile') {
        saved.launch = 'confirmed'; saved.native = { ...saved.intent.owner, sessionId: 'full-native-one', cwd: '/local/project' }; saved.materials.delivery = 'composer-staged'; saved.updatedAt = time()
      }
      if (command.action === 'work.association') { saved.association = command.association; saved.updatedAt = time() }
      return structuredClone(saved)
    }
    const prepare = { action: 'collaboration.work.prepare' as const, selection, requestId: 'indexed-launch', directory: { bindingId: 'local-checkout', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local' as const }, configuration: {}, mode: { kind: 'new' as const } }
    const first = await collaborationWork(prepare, e, forward, 'https://teams.example')
    a.ok(first && typeof first === 'object' && 'association' in first && first.association)
    await a.rejects(collaborationWork({ ...prepare, owner: { ...prepare.owner, instanceId: '/another/icode' } }, e, forward, 'https://teams.example'), /different launch intent/)
    await a.rejects(collaborationWork({ ...prepare, directory: { ...prepare.directory, expectedRevision: 2 } }, e, forward, 'https://teams.example'), /different launch intent/)
    a.equal(starts, 0)
    await collaborationWork({ action: 'collaboration.work.start', selection, requestId: prepare.requestId }, e, forward, 'https://teams.example')
    const refreshed = await forward({ action: 'delivery.session.list', projectId: selection.projectId, taskId: selection.taskId }) as { sessions: DeliveryTask['sessions']; states: Array<{ attempts: Array<{ requestId: string; launch: string }> }>; needsReconciliationCount: number }
    a.equal(refreshed.sessions.length, 1); a.equal(refreshed.states[0].attempts[0].launch, 'unknown'); a.equal(refreshed.needsReconciliationCount, 1)
    const originalRequest = refreshed.sessions[0].attempts[0].requestId
    await collaborationWork({ action: 'collaboration.work.reconcile', selection, requestId: originalRequest }, e, forward, 'https://teams.example')
    a.equal(starts, 1, 'refresh and reconciliation never repeat native start')
    const failedPrepare = { ...prepare, requestId: 'unindexed-launch' }
    const failingForward = (command: DeliveryCommand | ReleaseCommand) => command.action === 'delivery.session.record' && command.requestId === failedPrepare.requestId ? Promise.reject(new Error('business write connection failed')) : forward(command)
    const failed = await collaborationWork(failedPrepare, e, failingForward, 'https://teams.example')
    a.ok(failed && typeof failed === 'object' && 'state' in failed); a.equal(failed.state, 'partial')
    await a.rejects(collaborationWork({ action: 'collaboration.work.start', selection, requestId: failedPrepare.requestId }, e, forward, 'https://teams.example'), /indexed before start/)
    a.equal(starts, 1)
    const final = await witness.run(() => forward({ action: 'delivery.session.list', projectId: selection.projectId, taskId: selection.taskId })) as { sessions: DeliveryTask['sessions']; states: Array<{ attempts: Array<{ launch: string; launchAssociation: string }> }>; needsReconciliationCount: number }
    a.equal(final.sessions.length, 1); a.equal(final.sessions[0].attempts.length, 1)
    a.equal(final.states[0].attempts[0].launch, 'confirmed'); a.equal(final.states[0].attempts[0].launchAssociation, 'not-recorded'); a.equal(final.needsReconciliationCount, 1)
  })
})

flowTest('release work attachment saves original guidance and version basis while later reconciliation stays on the stable root', { category: 'business', timeout: 120000 }, async flow => {
  const witness = bindObservedOperation(flow, () => carrier.records, { name: 'collab.release.association.get', componentId: 'team-collaboration-server', terminal: 'ok', checkpoints: { saved: { event: 'operation.completed', attributes: { name: 'collab.release.association.get' } } } })
  await witness.checkpoint('saved', async (a: Assertions) => {
    const release = registerReleaseModule(carrier.context, database.database, { guidance: await loadPackedReleaseGuidance('1.0.0'), taskSummaries: async () => [] })
    const projectId = `release-work-${randomUUID()}`
    const peer = async (_target: string, input: unknown) => {
      const command = input as { action: string; projectId: string; subjects?: string[] }
      if (command.action === 'project.membership') return { contractVersion: 1, projectId: command.projectId, policy: 'team-members', subjects: command.subjects!.map(subject => ({ subject, eligible: ['owner', 'alice'].includes(subject) })) }
      return { contractVersion: 1, project: { projectId: command.projectId }, permissions: { read: true, write: true } }
    }
    const plan = { label: 'Client release', goal: 'Initial goal', targetAt: null, ownerId: 'alice', readiness: 'ready' as const, preparation: 'Explicit owner', features: [] }
    await release.call({ action: 'release.create', projectId, versionId: 'version-one', expectedRevision: 0, operationId: 'release-work-create', plan }, { subject: 'owner' }, peer)
    const forward = (command: DeliveryCommand | ReleaseCommand) => release.call(command, { subject: 'alice' }, peer)
    const selection = { kind: 'release' as const, projectId, versionId: 'version-one', jobKind: 'plan-version' as const }
    let savedReceipt: WorkLaunchReceipt | undefined, starts = 0, tick = 0
    const time = () => `2026-10-21T00:00:01.${String(++tick).padStart(3, '0')}Z`
    const e = async (_target: string, value: unknown): Promise<WorkLaunchReceipt> => {
      a.equal(_target, 'agent-management'); const command = checkedWorkCommand(value)
      if (command.action === 'work.prepare') {
        a.deepEqual(command.context.skills, [], 'even historical node bindings cannot trigger Skill preparation')
        const at = time(); savedReceipt = { contractVersion: 1, requestId: command.intent.requestId, authority: command.expectedAuthority, localReference: { requestId: command.intent.requestId }, intent: command.intent, context: command.context,
          requestSha256: digestOf({ intent: command.intent, context: command.context }), preparation: 'ready', skills: [], launch: 'not-started', materials: { sha256: digestOf(command.context), delivery: 'not-staged', submitted: 'unverified', read: 'unverified', adopted: 'unverified', composerCurrent: 'unverified' }, association: { status: 'not-recorded' }, diagnostics: [], createdAt: at, updatedAt: at }
      }
      if (!savedReceipt) throw new Error('release E request not prepared')
      if (command.action === 'work.start') { starts++; savedReceipt.launch = 'unknown'; savedReceipt.updatedAt = time() }
      if (command.action === 'work.reconcile') { savedReceipt.launch = 'confirmed'; savedReceipt.native = { ...savedReceipt.intent.owner, sessionId: 'release-native-one', cwd: '/local/project' }; savedReceipt.updatedAt = time() }
      if (command.action === 'work.association') { savedReceipt.association = command.association; savedReceipt.updatedAt = time() }
      return structuredClone(savedReceipt)
    }
    await collaborationWork({ action: 'collaboration.work.prepare', selection, requestId: 'release-launch', owner: { adapterId: 'chrys', instanceId: '/local/icode', environment: 'local' }, directory: { bindingId: 'local-checkout', expectedRevision: 1 }, configuration: {}, mode: { kind: 'new' }, association: { associationId: 'release-session-one', expectedRevision: 0 } }, e, forward, 'https://teams.example')
    const indexed = await forward({ action: 'release.association.get', projectId: selection.projectId, versionId: selection.versionId, associationId: 'release-session-one' }) as ReleaseAssociationResponse
    await a.rejects(collaborationWork({ action: 'collaboration.work.get', selection: { ...selection, jobKind: 'prepare-release' }, requestId: 'release-launch', associationId: indexed.associationId }, e, forward, 'https://teams.example'), /differs from its durable index/)
    a.equal(starts, 0)
    a.equal(indexed.attempts.length, 1); a.equal(indexed.attempts[0].launch, 'not-started'); a.equal(indexed.attempts[0].context.versionRevision, 1)
    const current = await forward({ action: 'release.context', projectId: selection.projectId, versionId: selection.versionId }) as ReleaseContextView
    a.deepEqual(indexed.attempts[0].context.guidance, current.workMaterial.guidance)
    a.equal('text' in indexed.attempts[0].context.guidance, false, 'guidance ref must not contain the full packaged body')
    await forward({ action: 'release.plan', projectId: selection.projectId, versionId: selection.versionId, expectedRevision: 1, operationId: 'release-work-update', plan: { ...plan, goal: 'Changed after preparation' } })
    const request = { selection, requestId: 'release-launch', associationId: indexed.associationId }
    await collaborationWork({ action: 'collaboration.work.start', ...request }, e, forward, 'https://teams.example')
    await collaborationWork({ action: 'collaboration.work.reconcile', ...request }, e, forward, 'https://teams.example')
    const final = await witness.run(() => forward({ action: 'release.association.get', projectId: selection.projectId, versionId: selection.versionId, associationId: indexed.associationId })) as ReleaseAssociationResponse
    a.equal(starts, 1); a.equal(final.attempts.length, 1); a.equal(final.associationId, indexed.associationId)
    a.equal(final.attempts[0].snapshot.version.revision, 1); a.equal(final.attempts[0].snapshot.version.plan.goal, 'Initial goal')
    a.equal(final.reports.at(-1)!.launch, 'confirmed'); a.equal(final.verification.nativeSession, 'unverified')
    a.equal(JSON.stringify(final).includes('release-native-one'), false); a.equal(JSON.stringify(final).includes('/local/'), false)
  })
})

flowTest('Mission keeps discussion identity and immutable resource versions across submission and source permission changes', { category: 'business', timeout:120000 }, async flow=>{
  const {registerMissionModule}=await import('../../../domain/team-collaboration/src/service/mission.js')
  const missions=registerMissionModule(carrier.context,database.database,missionGuidance)
  const projectId='mission-version-proof',missionId='015c0313-9205-484b-aeb5-4ac7ca505e89',resourceId='115c0313-9205-484b-aeb5-4ac7ca505e89'
  let sourceAllowed=true
  const source={provider:'requirement-intake',kind:'input',id:'restricted-message',revision:'1',digest:'c'.repeat(64),scope:{sourceId:'restricted-source'}}
  const p={...providers('owner'),validateInputs:async(_projectId:string,inputs:import('../../../domain/team-collaboration/contracts/contract.js').InputReference[])=>{if(!sourceAllowed&&inputs.some(input=>input.id===source.id))throw Object.assign(new Error('source access revoked'),{status:403})}}
  const invoke=async(command:unknown)=>missions.call(command,'owner',p) as Promise<any>
  const observeMission=(command:unknown,terminal:'ok'|'error',inspect:(assert:Assertions,run:()=>Promise<any>)=>Promise<void>)=>observedOperation(flow,()=>carrier.records,{name:'collab.mission.call',componentId:'team-collaboration-server',terminal},assert=>inspect(assert,()=>invoke(command)))
  let type:any
  await observeMission({action:'mission.type.publish',projectId,operationId:'publish-design-type',definition:{kind:'resource',id:'design',version:'1',title:'Design',sections:['overview','application'],requiredSections:['overview'],instructions:['Read exact approved versions']}},'ok',async(assert:Assertions,run)=>{type=(await run()).result.reference;assert.equal(type.kind,'resource-type')})
  await observeMission({action:'mission.create',projectId,missionId,operationId:'start-discussion',title:'T104 data scenario',goal:'Prove a stable Mission',ownerId:'owner',participantIds:['alice'],sources:[source]},'ok',async(assert:Assertions,run)=>{const result=(await run()).result;assert.equal(result.missionId,missionId);assert.equal(result.origin,'mission')})
  await observeMission({action:'mission.overview',projectId,missionId},'ok',async(assert:Assertions,run)=>{const view=await run();assert.equal(view.formalAgreement,'not-confirmed');assert.equal(view.guidance.read.action,'mission.work');assert.equal(view.guidance.text,undefined)})
  await observeMission({action:'mission.work',projectId,missionId},'ok',async(assert:Assertions,run)=>{const result=await run();assert.equal(result.guidance.text,undefined);assert.deepEqual(result.guidance,missionGuidance)})
  const save=(expectedRevision:number,content:string,operationId:string)=>({action:'mission.resource.save',projectId,missionId,operationId,resourceId,expectedRevision,title:'Design',type,summary:content,sections:[{id:'overview',title:'Overview',content},{id:'application',title:'Local application',content:'Keep existing files and show conflicts'}],basedOn:[]})
  let d2:any
  await observeMission(save(0,'D1','save-d1'),'ok',async(assert:Assertions,run)=>{assert.equal((await run()).result.resource.draft.version,1)})
  await observeMission(save(1,'D2 approved basis','save-d2'),'ok',async(assert:Assertions,run)=>{d2=(await run()).result.resource.draft;assert.equal(d2.version,2)})
  const resourceInput={provider:'team-collaboration',kind:'resource-version',id:resourceId,revision:'2',digest:d2.digest}
  await checked(flow,{action:'delivery.task.create',projectId,operationId:'reject-unknown-resource',agreement,publication,inputs:[{...resourceInput,id:'615c0313-9205-484b-aeb5-4ac7ca505e89'}],missionId,expectedMissionRevision:1},'owner','error',async(assert:Assertions,run)=>{await assert.rejects(run,/resource version not found in Mission/)})
  await checked<OperationReceipt>(flow,{action:'delivery.task.create',projectId,operationId:'confirm-same-mission',agreement,publication,inputs:[resourceInput],missionId,expectedMissionRevision:1},'owner','ok',async(assert:Assertions,run)=>{const receipt=await run();assert.equal(receipt.taskId,missionId)})
  await checked(flow,{action:'delivery.task.create',projectId,operationId:'duplicate-formal-mission',agreement,publication,inputs:[],missionId,expectedMissionRevision:2},'owner','error',async(assert:Assertions,run)=>{await assert.rejects(run,/already has a formal delivery agreement/)})
  await observedOperation(flow,()=>carrier.records,{name:'collab.mission.call',componentId:'team-collaboration-server',terminal:'ok'},async(assert:Assertions)=>{
    const result=await missions.call(save(2,'D3 unsubmitted draft','save-d3'),'bob',providers('bob')) as any
    assert.equal(result.result.resource.draft.version,3,'formal delivery participation authorizes Mission resources even when the lightweight discussion participants predate it')
  })
  await observeMission({action:'mission.resource.get',projectId,missionId,resource:d2,sectionIds:['overview']},'ok',async(assert:Assertions,run)=>{const result=await run();assert.equal(result.sections[0].content,'D2 approved basis');assert.equal(result.complete,false);assert.deepEqual(result.notReturned,['application']);assert.equal(result.adoption,'not-recorded')})
  await observeMission(save(1,'stale replacement','stale-save'),'error',async(assert:Assertions,run)=>{await assert.rejects(run,/revision conflict/)})
  await observeMission({action:'mission.resources',projectId,missionId,limit:1},'ok',async(assert:Assertions,run)=>{const page=await run();assert.equal(page.items.length,1);assert.equal(page.items[0].draft.version,3);assert.equal(page.complete,true)})
  let nextCursor:string|null=null,count=0
  await observeMission({action:'mission.changes',projectId,missionId,limit:1},'ok',async(assert:Assertions,run)=>{const page=await run();assert.equal(page.complete,false);assert.ok(page.nextCursor);nextCursor=page.nextCursor;count+=page.items.length})
  while(nextCursor)await observeMission({action:'mission.changes',projectId,missionId,limit:1,cursor:nextCursor},'ok',async(assert:Assertions,run)=>{const page=await run();nextCursor=page.nextCursor;count+=page.items.length;if(!nextCursor)assert.ok(count>=5);else assert.equal(page.complete,false)})
  let missionType:any
  await observeMission({action:'mission.type.publish',projectId,operationId:'publish-release-policy',definition:{kind:'mission',id:'released-feature',version:'1',title:'Released feature',sections:[],requiredSections:[],instructions:[],completion:{delivery:true,release:true,observation:true}}},'ok',async(assert:Assertions,run)=>{missionType=(await run()).result.reference;assert.equal(missionType.kind,'mission-type')})
  await observeMission({action:'mission.type.set',projectId,missionId,operationId:'select-release-policy',expectedRevision:2,type:missionType,reason:'Discussion now has an explicit delivery policy'},'ok',async(assert:Assertions,run)=>{const m=(await run()).result;assert.equal(m.revision,3);assert.deepEqual(m.type,missionType)})
  await observeMission({action:'mission.lifecycle.set',projectId,missionId,operationId:'close-too-early',expectedRevision:3,lifecycle:'closed',reason:'Must not bypass delivery and release'},'error',async(assert:Assertions,run)=>{await assert.rejects(run,/current Mission delivery must be confirmed/)})
  sourceAllowed=false
  await observeMission({action:'mission.resource.get',projectId,missionId,resource:d2},'error',async(assert:Assertions,run)=>{await assert.rejects(run,/source access revoked/)})
  await observeMission({action:'mission.resources',projectId,missionId,limit:1},'error',async(assert:Assertions,run)=>{await assert.rejects(run,/source access revoked/)})
})

flowTest('Mission data scenario retains D2 through parallel preparation, V1 rework and C2 acceptance', {category:'business',timeout:120000},async flow=>{
  const {registerMissionModule}=await import('../../../domain/team-collaboration/src/service/mission.js')
  const missions=registerMissionModule(carrier.context,database.database,missionGuidance),projectId='t104-mission-data'
  let missionId='',definitionRef:any,designRef:any
  const resourceId='215c0313-9205-484b-aeb5-4ac7ca505e89'
  const workflow=():TaskWorkflowSnapshot=>({revision:1,publication,digest:publication.digest,nodes:['design','develop','test-prep','verify','accept'].map(nodeId=>({nodeId,title:nodeId,purpose:'Mission data scenario',specification:{...publication,kind:'standard',id:nodeId},requiredInputIds:[],requiredOutputFields:['conclusion'],outputFields:{conclusion:'string'},instructions:[],...(nodeId==='design'?{outputResources:{design:{type:definitionRef,required:true}}}:{})})),edges:[['design','develop'],['design','test-prep'],['develop','verify'],['test-prep','verify'],['verify','accept']].map(([from,to])=>({from,to,kind:'dependency'}))})
  const p={...providers('owner'),workflow:async()=>workflow(),discussion:async()=>({contractVersion:1,subject:'owner',discussion:{discussionId:'discussion-t104',projectId,revision:1,inputs:[],background:'T104 data scenario: configuration handoff',expectedOutput:'A2',status:'discussing',createdBy:'owner',createdAt:new Date().toISOString()},inputs:[],sources:[],guidance:{id:'teams-collaboration',componentId:'skill-teams-collaboration'},workContext:{summary:'T104 data',sources:[],basis:[],guidance:[],reads:[],returns:[],skills:[]},callback:{componentId:'requirement-intake',action:'collaboration.discussion.submit',discussionId:'discussion-t104',expectedRevision:1}} as any)}
  const m=async(command:any,inspect?:(a:Assertions,result:any)=>void)=>{
    let result:any
    await observedOperation(flow,()=>carrier.records,{name:'collab.mission.call',componentId:'team-collaboration-server',terminal:'ok'},async(assert:Assertions)=>{result=await missions.call(command,'owner',p);assert.ok(result);inspect?.(assert,result)})
    return result
  }
  const d=async(command:DeliveryCommand,actor='owner')=>{
    let result:any
    await observedOperation(flow,()=>carrier.records,{name:deliveryTraceName(command.action),componentId:'team-collaboration-server',terminal:'ok'},async(assert:Assertions)=>{result=await module.call(command,{subject:actor},{...p,...providers(actor),workflow:async()=>workflow()});assert.ok(result)})
    return result
  }
  const created=await m({action:'mission.create',projectId,missionId:randomUUID(),title:'T104 data scenario',goal:'Configuration handoff',ownerId:'owner',participantIds:['alice','bob'],sources:[],operationId:'t104-mission'})
  missionId=created.result.missionId
  definitionRef=(await m({action:'mission.type.publish',projectId,operationId:'t104-resource-type',definition:{kind:'resource',id:'design',version:'1',title:'Design',sections:['overview'],requiredSections:['overview'],instructions:[]}})).result.reference
  await d({action:'delivery.task.create',projectId,operationId:'t104-a2',missionId,expectedMissionRevision:created.result.revision,agreement:{...agreement,title:'T104 data scenario',acceptanceCriteria:['AC1','AC2','AC3','AC4','AC5','AC6']},publication,inputs:[]})
  let sequence=0
  const context=async(nodeId:string,actor='alice')=>(await d({action:'context.get',projectId,taskId:missionId,nodeId},actor)) as TaskContext
  const adopt=async(nodeId:string,extra:any[]=[])=>{const view=await context(nodeId);return (await d({action:'inputs.adopt',projectId,taskId:missionId,nodeId,operationId:'adopt-'+(++sequence),expectedRevision:view.adoptions.filter(a=>a.actorId==='alice').at(-1)?.revision??0,basis:{...view.currentBasis,inputs:[...view.currentBasis.inputs,...extra]}},'alice')).result.adoption}
  const submit=async(nodeId:string,adoption:any,label:string,resources?:Record<string,any>)=>{const view=await context(nodeId);return (await d({action:'result.submit',projectId,taskId:missionId,nodeId,operationId:'submit-'+(++sequence),expectedRevision:view.node.revision,adoptionId:adoption.adoptionId,draft:{summary:label,fields:{conclusion:label},artifactIds:[],remainingIssues:[],...(resources?{resources}:{})}},'alice')).result.result}
  const decide=async(nodeId:string,result:any,confirmed:boolean)=>{const view=await context(nodeId,'reviewer');return d({action:confirmed?'result.confirm':'result.request-changes',projectId,taskId:missionId,nodeId,operationId:'decision-'+(++sequence),expectedRevision:view.node.revision,resultId:result.resultId,resultVersion:result.version,expectedResultRevision:result.revision,comment:confirmed?'Scenario accepted':'Scenario needs changes'},'reviewer')}
  const save=async(version:number,label:string)=>(await m({action:'mission.resource.save',projectId,missionId,resourceId,expectedRevision:version,operationId:'save-'+label,title:'Design',type:definitionRef,summary:label,sections:[{id:'overview',title:'Overview',content:label}],basedOn:[]})).result.resource.draft
  const designAdoption=await adopt('design')
  const d1=await save(0,'D1'),sd1=await submit('design',designAdoption,'D1',{design:d1});await decide('design',sd1,false)
  designRef=await save(1,'D2');const sd2=await submit('design',designAdoption,'D2',{design:designRef});await decide('design',sd2,true)
  const development=await adopt('develop'),preparation=await adopt('test-prep')
  await m({action:'mission.required',projectId,missionId,nodeId:'develop',adoptionId:development.adoptionId,limit:1},(a:Assertions,result)=>{a.equal(result.complete,true);a.deepEqual(result.items[0].resources.design,designRef);a.equal(result.adoption,'not-changed')})
  await save(2,'D3-draft')
  const c1=await submit('develop',development,'C1'),p1=await submit('test-prep',preparation,'P1');await decide('develop',c1,true);await decide('test-prep',p1,true)
  const verification=await adopt('verify'),v1=await submit('verify',verification,'V1 AC4 failed');await decide('verify',v1,false)
  const failedRef=(await d({action:'result.get',projectId,taskId:missionId,resultId:v1.resultId},'alice')).inputReference
  const devView=await context('develop')
  await d({action:'delivery.node.reopen',projectId,taskId:missionId,nodeId:'develop',operationId:'t104-rework',expectedRevision:devView.node.revision,reason:'V1 AC4 failure'})
  const fixBasis=await adopt('develop',[failedRef]),c2=await submit('develop',fixBasis,'C2');await decide('develop',c2,true)
  let requiredCursor=''
  await m({action:'mission.required',projectId,missionId,nodeId:'develop',adoptionId:fixBasis.adoptionId,limit:1},(a:Assertions,result)=>{a.equal(result.complete,false);requiredCursor=result.nextCursor;a.equal(result.total,2)})
  await m({action:'mission.required',projectId,missionId,nodeId:'develop',adoptionId:fixBasis.adoptionId,limit:1,cursor:requiredCursor},(a:Assertions,result)=>{a.equal(result.complete,true);a.equal(result.items[0].input.id,v1.resultId)})
  const verify2=await adopt('verify'),v2=await submit('verify',verify2,'V2 AC1-AC6 passed');await decide('verify',v2,true)
  const acceptance=await adopt('accept'),accepted=await submit('accept',acceptance,'A-accept-1');await decide('accept',accepted,true)
  await observedOperation(flow,()=>carrier.records,{name:deliveryTraceName('delivery.task.get'),componentId:'team-collaboration-server',terminal:'ok'},async(assert:Assertions)=>{
    const result=await module.call({action:'delivery.task.get',projectId,taskId:missionId},{subject:'owner'},p) as {task:DeliveryTask}
    assert.equal(result.task.taskId,missionId);assert.equal(result.task.results.find(r=>r.resultId===sd1.resultId)?.status,'changes-requested')
    assert.deepEqual(result.task.results.find(r=>r.resultId===sd2.resultId)?.draft.resources?.design,designRef)
    assert.equal(result.task.results.find(r=>r.resultId===v1.resultId)?.status,'changes-requested');assert.equal(result.task.nodes.find(n=>n.nodeId==='accept')?.status,'confirmed')
    assert.ok(fixBasis.basis.inputs.some((i:any)=>i.id===v1.resultId));assert.ok(development.basis.inputs.some((i:any)=>i.id===sd2.resultId))
  })
})

flowTest('Mission discussion mappings retain distinct evidence and personal work resumes its original association', {category:'business',timeout:120000},async flow=>{
  const {registerMissionModule}=await import('../../../domain/team-collaboration/src/service/mission.js')
  const missions=registerMissionModule(carrier.context,database.database,missionGuidance),projectId='mission-personal-work'
  const workId='315c0313-9205-484b-aeb5-4ac7ca505e89'
  let sourceId='discussion-one',background='First source observation',missionId=''
  let firstOrigin:any
  const p={...providers('owner'),discussion:async()=>({contractVersion:1,subject:'owner',discussion:{discussionId:sourceId,projectId,revision:1,inputs:[],background,expectedOutput:'Research',candidate:{candidateId:'shared-candidate',revision:1},status:'discussing',createdBy:'owner',createdAt:'2026-10-21T00:00:00.000Z'},inputs:[],sources:[],guidance:{id:'teams-collaboration',componentId:'skill-teams-collaboration'},workContext:{summary:'Research',sources:[],basis:[],guidance:[],reads:[],returns:[],skills:[]},callback:{componentId:'requirement-intake',action:'collaboration.discussion.submit',discussionId:sourceId,expectedRevision:1}} as any)}
  const adoptionProviders={...p,conclusion:async()=>({ref:{candidateId:'shared-candidate',version:1},projectId,discussionId:sourceId,inputs:[],body:{title:'Adopted task',goal:'Research',scope:background,acceptance:['Traceable'],openQuestions:[],taskType:'research'},submittedBy:'owner',submittedAt:'2026-10-21T00:00:00.000Z'})}
  const run=async(command:any,terminal:'ok'|'error',check:(a:Assertions,result:()=>Promise<any>)=>Promise<void>)=>observedOperation(flow,()=>carrier.records,{name:'collab.mission.call',componentId:'team-collaboration-server',terminal},a=>check(a,()=>missions.call(command,'owner',adoptionProviders)))
  const adopt=(id:string,expectedMissionRevision=0)=>({action:'mission.discussion.adopt',projectId,discussionId:sourceId,expectedRevision:1,operationId:id,missionId:missionId||'715c0313-9205-484b-aeb5-4ac7ca505e89',expectedMissionRevision,adoptionId:id==='first-source'?'815c0313-9205-484b-aeb5-4ac7ca505e89':'915c0313-9205-484b-aeb5-4ac7ca505e89',conclusion:{candidateId:'shared-candidate',version:1},title:'Explicit adopted task',adoptedScope:background,decision:'User decided to proceed',ownerId:'owner',participantIds:[]})
  const first=adopt('first-source')
  await run(first,'ok',async(a:Assertions,invoke)=>{missionId=(await invoke()).result.missionId;a.ok(missionId)})
  await run({action:'mission.origins',projectId,missionId,limit:100},'ok',async(a:Assertions,invoke)=>{firstOrigin=(await invoke()).items.find((o:any)=>o.kind==='discussion-adoption');a.equal(firstOrigin.revision,1)})
  sourceId='discussion-two';background='Second discussion explicitly adopted into the existing Mission'
  await run(adopt('second-source',1),'ok',async(a:Assertions,invoke)=>{a.equal((await invoke()).result.missionId,missionId)})
  await run({action:'mission.origins',projectId,missionId,limit:100},'ok',async(a:Assertions,invoke)=>{a.equal((await invoke()).items.length,2)})
  await run({action:'mission.origin.get',projectId,missionId,origin:firstOrigin},'ok',async(a:Assertions,invoke)=>{a.equal((await invoke()).snapshot.discussion.discussionId,'discussion-one')})
  await run({action:'mission.discussion.ensure',projectId,discussionId:sourceId,expectedRevision:1,operationId:'implicit-source'},'error',async(a:Assertions,invoke)=>{await a.rejects(invoke,/explicitly adopt/)})
  const attempt={requestId:'work-origin',requestDigest:'b'.repeat(64),localReference:{requestId:'work-origin',clientNodeId:'local-node'},mode:{kind:'new'},launch:'not-started',association:{status:'not-recorded'},observedAt:'2026-10-21T00:00:01.000Z'}
  const write=(expectedRevision:number,observation:any,operationId:string)=>({action:'mission.work.record',projectId,missionId,workId,expectedRevision,intent:'Research the existing Mission',attempt:observation,operationId})
  await run(write(0,attempt,'reserve-work'),'ok',async(a:Assertions,invoke)=>{a.equal((await invoke()).result.work.revision,1)})
  const confirmed={...attempt,launch:'confirmed',association:{status:'saved',id:workId},observedAt:'2026-10-21T00:00:02.000Z'}
  await run(write(1,confirmed,'associate-work'),'ok',async(a:Assertions,invoke)=>{a.equal((await invoke()).result.work.attempts.length,1)})
  const continued={...attempt,requestId:'work-resume',localReference:{...attempt.localReference,requestId:'work-resume'},mode:{kind:'continue',receiptId:'work-origin',associationId:workId},observedAt:'2026-10-21T00:00:03.000Z'}
  await run(write(2,continued,'resume-work'),'ok',async(a:Assertions,invoke)=>{const w=(await invoke()).result.work;a.equal(w.workId,workId);a.equal(w.attempts.length,2);a.equal(w.attempts[0].association.id,workId);a.equal(w.attempts[1].mode.receiptId,'work-origin')})
  await run(write(3,{...continued,requestId:'wrong-resume',localReference:{requestId:'wrong-resume'},mode:{...continued.mode,receiptId:'unconfirmed-receipt'}},'wrong-resume'),'error',async(a:Assertions,invoke)=>{await a.rejects(invoke,/confirmed original association/)})
  await run(write(3,{...confirmed,association:{status:'saved',id:'415c0313-9205-484b-aeb5-4ac7ca505e89'}},'wrong-association'),'error',async(a:Assertions,invoke)=>{await a.rejects(invoke,/this work identity/)})
  await run({action:'mission.works',projectId,missionId,limit:1},'ok',async(a:Assertions,invoke)=>{const page=await invoke();a.equal(page.items[0].attemptCount,2);a.equal(page.complete,true);a.equal(JSON.stringify(page).includes('local-node'),false)})
})

caseTest('Mission CLI declarations preserve generic write guards and bind the original operation identity', {category:'unit',reason:'Checks the published CLI manifest and JSON mapper; business persistence and source permissions are covered by Mission flow scenarios.'},async()=>{
  const assert:Assertions=(await import('../../../../engineering/testing/flow-test.js')).checkpoint
  const {checkedCliContributions}=await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const {missionCliContributions,executeMissionCli}=await import('../../../domain/team-collaboration/src/client/mission-cli.js')
  const {deliveryCliContributions,mapDeliveryCli}=await import('../../../domain/team-collaboration/src/client/delivery-cli.js')
  const {releaseCliContributions}=await import('../../../domain/team-collaboration/src/client/releases/cli.js')
  const {projectWorkCliContributions}=await import('../../../domain/team-collaboration/src/client/project-work-cli.js')
  assert.equal(checkedCliContributions([...deliveryCliContributions,...releaseCliContributions,...missionCliContributions,...projectWorkCliContributions]).length,64)
  let command:any
  const forward=async(c:any)=>{command=c;return {state:'succeeded'}}
  const body={projectId:'cli-project',missionId:'515c0313-9205-484b-aeb5-4ac7ca505e89',title:'CLI Mission',goal:'Preserve operation identity',ownerId:'owner',participantIds:[],sources:[]}
  assert.equal((await executeMissionCli({action:'mission.cli.write',values:{kind:'create',input:JSON.stringify(body),'operation-id':'cli-original'}},forward)).status,'ok')
  assert.equal(command.operationId,'cli-original')
  const formal={project:body.projectId,mission:body.missionId,'expected-mission-revision':1,'operation-id':'formal-same-mission',agreement:JSON.stringify(agreement),publication:JSON.stringify(publication),inputs:'[]'}
  const mapped=checkedDeliveryCommand(mapDeliveryCli('delivery.task.create',formal))
  assert.equal((mapped as any).missionId,body.missionId);assert.equal((mapped as any).expectedMissionRevision,1)
  const {'expected-mission-revision':_revision,...incomplete}=formal
  assert.throws(()=>checkedDeliveryCommand(mapDeliveryCli('delivery.task.create',incomplete)),/Mission revision|missionId|fields|revision/i)
  assert.equal((await executeMissionCli({action:'mission.cli.write',values:{kind:'create',input:JSON.stringify({...body,operationId:'different'}),'operation-id':'cli-original'}},forward)).status,'rejected')
  assert.equal((await executeMissionCli({action:'mission.cli.write',values:{kind:'create',input:JSON.stringify(body)}},forward)).status,'rejected')
  assert.equal((await executeMissionCli({action:'mission.overview',values:{input:JSON.stringify({projectId:body.projectId,missionId:body.missionId})}},forward)).status,'ok')
})

caseTest('Mission CLI public help supplies a valid resource save envelope and rejects guessed wrappers', {category:'unit',reason:'Uses the example actually shipped in the command manifest as input to the production mapper; malformed alternatives must never reach the business owner.'},async()=>{
  const assert:Assertions=(await import('../../../../engineering/testing/flow-test.js')).checkpoint
  const {missionCliContributions,executeMissionCli}=await import('../../../domain/team-collaboration/src/client/mission-cli.js')
  const help=missionCliContributions.find(c=>c.id==='mission-write')!.definition.options!.find(o=>o.name==='input')!.description
  const example=JSON.parse(help.slice(help.indexOf('Example resource.save JSON: ')+'Example resource.save JSON: '.length))
  let forwarded=0, saved:any
  const forward=async(c:any)=>{forwarded++;saved=c;return {state:'succeeded'}}
  const request=(body:any)=>({action:'mission.cli.write',values:{kind:'resource.save',input:JSON.stringify(body),'operation-id':'help-example-save'}})
  assert.equal((await executeMissionCli(request(example),forward)).status,'ok')
  assert.equal(saved.action,'mission.resource.save');assert.deepEqual(saved.sections,example.sections);assert.deepEqual(saved.type,example.type)
  const {projectId,missionId,expectedRevision,...resource}=example
  assert.equal((await executeMissionCli(request({projectId,missionId,expectedRevision,resource}),forward)).status,'rejected')
  assert.equal((await executeMissionCli(request({...example,type:{id:example.type.id}}),forward)).status,'rejected')
  assert.equal(forwarded,1,'invalid field structures must not be forwarded')
})
