// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { DeliveryIntakeProvider } from '../../../domain/team-collaboration/src/service/delivery/intake.js'
import { checkedDeliveryCommand } from '../../../domain/team-collaboration/contracts/commands.js'
import type { DeliveryResult, TaskWorkflowSnapshot } from '../../../domain/team-collaboration/contracts/contract.js'
import { adoptInputs, basisChanges, contextView, createTask, currentBasis, decideResult, nodeRecord, reopenNodes, reviseWorkflow, submitResult, updateAgreement } from '../../../domain/team-collaboration/src/service/delivery/model.js'

const publication = { provider: 'collaboration-workflow', kind: 'template', id: 'development', version: '1', digest: 'a'.repeat(64) }
const agreement = { title: '共享交付', taskType: 'engineering', goal: '两名成员共同完成交付', scope: '当前项目', acceptanceCriteria: ['完成验证并明确确认'], ownerId: 'owner', participantIds: ['alice', 'bob'], confirmerIds: ['reviewer'] }
const workflow = (): TaskWorkflowSnapshot => ({
  revision: 1, publication, digest: 'b'.repeat(64),
  nodes: ['design', 'code', 'accept'].map(nodeId => ({ nodeId, title: nodeId, purpose: '交付工作', specification: { ...publication, kind: 'node', id: nodeId }, requiredInputIds: [], requiredOutputFields: ['conclusion'], instructions: [] })),
  edges: [{ from: 'design', to: 'accept', kind: 'dependency' }, { from: 'code', to: 'accept', kind: 'dependency' }],
})
const newTask = () => createTask('task-one', 'project-one', agreement, workflow(), [], 'owner')
const draft = { summary: '实现与验证结果', fields: { conclusion: '通过' }, artifactIds: [], remainingIssues: [] }
const confirm = (task: ReturnType<typeof newTask>, result: DeliveryResult) => decideResult(task, result.nodeId, 'reviewer', nodeRecord(task, result.nodeId).revision, result.resultId, result.version, result.revision, 'confirmed', '符合约定')

caseTest('delivery participants retain separate adoption histories and reject another actor basis', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const task = newTask()
  const alice = adoptInputs(task, 'design', 'alice', 0, currentBasis(task, 'design'))
  const bob = adoptInputs(task, 'design', 'bob', 0, currentBasis(task, 'design'))
  const aliceAgain = adoptInputs(task, 'design', 'alice', 1, currentBasis(task, 'design'))
  assert.equal(task.adoptions.length, 3)
  assert.equal(alice.revision, 1)
  assert.equal(bob.revision, 1)
  assert.equal(aliceAgain.revision, 2)
  assert.throws(() => submitResult(task, 'design', 'bob', nodeRecord(task, 'design').revision, alice.adoptionId, draft), /current actor adoption/)
  const result = submitResult(task, 'design', 'alice', nodeRecord(task, 'design').revision, alice.adoptionId, draft)
  assert.equal(result.adoptionId, alice.adoptionId)
  assert.deepEqual(result.basis, alice.basis)
  assert.notEqual(result.adoptionId, aliceAgain.adoptionId)
  assert.throws(() => adoptInputs(task, 'design', 'outsider', 0, currentBasis(task, 'design')), /participation/)
})

caseTest('parallel delivery nodes submit independently while same node and result revisions conflict precisely', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const task = newTask()
  const designRevision = nodeRecord(task, 'design').revision
  const codeRevision = nodeRecord(task, 'code').revision
  const alice = adoptInputs(task, 'design', 'alice', 0, currentBasis(task, 'design'))
  const bob = adoptInputs(task, 'code', 'bob', 0, currentBasis(task, 'code'))
  const design = submitResult(task, 'design', 'alice', designRevision, alice.adoptionId, draft)
  const code = submitResult(task, 'code', 'bob', codeRevision, bob.adoptionId, draft)
  assert.equal(task.results.length, 2)
  assert.equal(nodeRecord(task, 'accept').status, 'waiting')
  assert.throws(() => submitResult(task, 'design', 'alice', designRevision, alice.adoptionId, draft), /node revision conflict/)
  assert.throws(() => decideResult(task, 'design', 'owner', nodeRecord(task, 'design').revision, design.resultId, design.version, design.revision, 'confirmed', '管理员代签'), /designated confirmer/)
  confirm(task, design)
  assert.equal(nodeRecord(task, 'accept').status, 'waiting')
  confirm(task, code)
  assert.equal(nodeRecord(task, 'accept').status, 'ready')
  assert.throws(() => decideResult(task, 'design', 'reviewer', nodeRecord(task, 'design').revision, design.resultId, design.version, 1, 'confirmed', '过期重试'), /result revision conflict/)
  const basis = currentBasis(task, 'accept')
  assert.equal(basis.inputs.length, 2)
  const accept = adoptInputs(task, 'accept', 'alice', 0, basis)
  assert.equal(accept.basis.inputs[0].kind, 'result')
})

caseTest('rework and new upstream submissions preserve old result confirmations and adopted content', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const task = newTask()
  const designAdoption = adoptInputs(task, 'design', 'alice', 0, currentBasis(task, 'design'))
  const design = submitResult(task, 'design', 'alice', nodeRecord(task, 'design').revision, designAdoption.adoptionId, draft)
  confirm(task, design)
  const codeAdoption = adoptInputs(task, 'code', 'bob', 0, currentBasis(task, 'code'))
  confirm(task, submitResult(task, 'code', 'bob', nodeRecord(task, 'code').revision, codeAdoption.adoptionId, draft))
  const acceptedBasis = adoptInputs(task, 'accept', 'bob', 0, currentBasis(task, 'accept'))
  const oldBasis = structuredClone(acceptedBasis.basis)
  const originalConfirmation = structuredClone(design.confirmations)
  reopenNodes(task, ['design'])
  assert.equal(nodeRecord(task, 'accept').status, 'rework')
  assert.equal(design.status, 'confirmed')
  assert.deepEqual(design.confirmations, originalConfirmation)
  assert.deepEqual(acceptedBasis.basis, oldBasis)
  assert.ok(basisChanges(task, 'accept', acceptedBasis.basis).includes('upstream:design'))
  assert.throws(() => submitResult(task, 'accept', 'bob', nodeRecord(task, 'accept').revision, acceptedBasis.adoptionId, draft), /adopted contract/)
  const revised = submitResult(task, 'design', 'alice', nodeRecord(task, 'design').revision, designAdoption.adoptionId, { ...draft, summary: '修订后的设计' })
  confirm(task, revised)
  assert.equal(revised.version, 2)
  assert.equal(task.results.filter(item => item.nodeId === 'design').length, 2)
  assert.ok(basisChanges(task, 'accept', oldBasis).includes('upstream:design'), 'historical results remain readable, but the current required upstream must be adopted')
  assert.deepEqual(acceptedBasis.basis, oldBasis)
})

caseTest('workflow revisions retain retired node history and keep unrelated node bases valid', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const task = newTask()
  const adopted = adoptInputs(task, 'code', 'bob', 0, currentBasis(task, 'code'))
  const result = submitResult(task, 'code', 'bob', nodeRecord(task, 'code').revision, adopted.adoptionId, draft)
  confirm(task, result)
  const oldConfirmation = structuredClone(result.confirmations)
  const revised = workflow(); revised.revision = 2; revised.nodes[0].title = '设计补充评审'; revised.nodes[0].instructions.push('补充接口兼容性评审')
  const affected = reviseWorkflow(task, revised, 'owner', '更新设计环节要求')
  assert.ok(affected.includes('design'))
  assert.equal(affected.includes('code'), false)
  assert.equal(nodeRecord(task, 'code').status, 'confirmed')
  assert.deepEqual(basisChanges(task, 'code', adopted.basis), [])
  const removed = structuredClone(revised); removed.revision = 3; removed.nodes = removed.nodes.filter(node => node.nodeId !== 'code'); removed.edges = removed.edges.filter(edge => edge.from !== 'code')
  reviseWorkflow(task, removed, 'owner', '移除环节并保留历史')
  assert.equal(nodeRecord(task, 'code').status, 'retired')
  assert.equal(task.results[0].resultId, result.resultId)
  assert.deepEqual(result.confirmations, oldConfirmation)
  assert.equal(task.workflowHistory.length, 3)
  assert.equal(task.workflowHistory[0].workflow.nodes[0].title, 'design')
  assert.throws(() => contextView(task, 'code', 'bob'), /current workflow/)
})

caseTest('delivery command boundaries reject identity spoofing, local artifacts and ambiguous writes', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const ref = { projectId: 'project-one', taskId: '00000000-0000-4000-8000-000000000001', nodeId: 'code' }
  assert.deepEqual(checkedDeliveryCommand({ action: 'context.get', ...ref }), { action: 'context.get', ...ref })
  assert.throws(() => checkedDeliveryCommand({ action: 'context.get', ...ref, actorId: 'owner' }), /fields/)
  assert.throws(() => checkedDeliveryCommand({ action: 'result.submit', ...ref, adoptionId: 'a', draft, operationId: 's' }), /fields/)
  assert.throws(() => checkedDeliveryCommand({ action: 'artifact.upload', ...ref, name: '/Users/me/result.md', contentType: 'text/plain', sizeBytes: 10, digest: 'a'.repeat(64), operationId: 'upload' }), /file name/)
  assert.throws(() => checkedDeliveryCommand({ action: 'result.submit', ...ref, adoptionId: 'a', draft: { ...draft, file: '/local/result' }, operationId: 's', expectedRevision: 1 }), /fields/)
  assert.throws(() => checkedDeliveryCommand({ action: 'progress.add', ...ref, adoptionId: 'a', text: '文'.repeat(800000), resultIds: [], operationId: 'large' }), /capacity/)
  const reserved = { provider: 'team-collaboration', kind: 'result', id: 'nonexistent-result', revision: '1', digest: 'a'.repeat(64) }
  assert.throws(() => checkedDeliveryCommand({ action: 'delivery.task.create', projectId: ref.projectId, operationId: 'create-reserved', agreement, publication, inputs: [reserved] }), /reserved graph-generated/)
  assert.throws(() => checkedDeliveryCommand({ action: 'delivery.inputs.update', projectId: ref.projectId, taskId: ref.taskId, operationId: 'update-reserved', expectedRevision: 1, inputs: [reserved], reason: 'Cannot import graph results' }), /reserved graph-generated/)
  assert.doesNotThrow(() => checkedDeliveryCommand({ action: 'inputs.adopt', ...ref, operationId: 'adopt-graph-result', expectedRevision: 0, basis: { agreementRevision: 1, workflowRevision: 1, specification: publication, inputs: [reserved] } }), 'basis parsing retains graph refs; the state machine verifies their actual identity')
})

caseTest('conditional delivery branches propagate non-required work through an all join', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const graph = workflow()
  graph.nodes = ['decision', 'build', 'skip', 'merge'].map(nodeId => ({ ...graph.nodes[0], nodeId, title: nodeId }))
  graph.edges = [
    { from: 'decision', to: 'build', kind: 'conditional', condition: { nodeId: 'decision', output: 'conclusion', equals: 'build' } },
    { from: 'decision', to: 'skip', kind: 'conditional', condition: { nodeId: 'decision', output: 'conclusion', equals: 'skip' } },
    { from: 'build', to: 'merge', kind: 'dependency' }, { from: 'skip', to: 'merge', kind: 'dependency' },
  ]
  const task = createTask('conditional-task', 'project-one', agreement, graph, [], 'owner')
  const adoption = adoptInputs(task, 'decision', 'alice', 0, currentBasis(task, 'decision'))
  confirm(task, submitResult(task, 'decision', 'alice', nodeRecord(task, 'decision').revision, adoption.adoptionId, { ...draft, fields: { conclusion: 'build' } }))
  assert.equal(nodeRecord(task, 'build').status, 'ready')
  assert.equal(nodeRecord(task, 'skip').status, 'not-required')
  assert.equal(nodeRecord(task, 'merge').status, 'waiting')
  const build = adoptInputs(task, 'build', 'bob', 0, currentBasis(task, 'build'))
  confirm(task, submitResult(task, 'build', 'bob', nodeRecord(task, 'build').revision, build.adoptionId, draft))
  assert.equal(nodeRecord(task, 'merge').status, 'ready')
  assert.deepEqual(contextView(task, 'merge', 'alice').missingInputs, [])
})

caseTest('optional conditional outputs are inactive when omitted and match only an explicit equal value', { category: 'unit', reason: 'Optional outputs are legitimate C definitions; missing values must not enter canonical JSON equality or block confirmed-task reads.' }, () => {
  for (const route of [undefined, 'build', 'skip']) {
    const graph = workflow(); graph.nodes = graph.nodes.slice(0, 2)
    graph.nodes[0].outputFields = { conclusion: 'string', route: 'string' }
    graph.edges = [{ from: 'design', to: 'code', kind: 'conditional', condition: { nodeId: 'design', output: 'route', equals: 'build' } }]
    const task = createTask('optional-task', 'project-one', agreement, graph, [], 'owner')
    const adopted = adoptInputs(task, 'design', 'alice', 0, currentBasis(task, 'design'))
    const result = submitResult(task, 'design', 'alice', nodeRecord(task, 'design').revision, adopted.adoptionId, { ...draft, fields: { conclusion: 'complete', ...(route === undefined ? {} : { route }) } })
    confirm(task, result)
    assert.equal(contextView(task, 'code', 'bob').node.status, route === 'build' ? 'ready' : 'not-required')
    assert.equal(result.status, 'confirmed')
  }
})

caseTest('any join adopts one confirmed branch and retains that basis as another branch completes', { category: 'unit', reason: 'D 独立交付状态机与合同，验证不可变依据、对象并发和确认权限；不替代跨插件宿主联调。' }, () => {
  const graph = workflow(); graph.nodes[2].join = 'any'
  const task = createTask('any-task', 'project-one', agreement, graph, [], 'owner')
  const design = adoptInputs(task, 'design', 'alice', 0, currentBasis(task, 'design'))
  confirm(task, submitResult(task, 'design', 'alice', nodeRecord(task, 'design').revision, design.adoptionId, draft))
  assert.equal(nodeRecord(task, 'accept').status, 'ready')
  const accept = adoptInputs(task, 'accept', 'alice', 0, currentBasis(task, 'accept'))
  assert.equal(accept.basis.inputs.length, 1)
  const code = adoptInputs(task, 'code', 'bob', 0, currentBasis(task, 'code'))
  confirm(task, submitResult(task, 'code', 'bob', nodeRecord(task, 'code').revision, code.adoptionId, draft))
  assert.deepEqual(basisChanges(task, 'accept', accept.basis), [])
  const result = submitResult(task, 'accept', 'alice', nodeRecord(task, 'accept').revision, accept.adoptionId, draft)
  assert.equal(result.basis.inputs.length, 1)
})

caseTest('display-only agreement and node edits preserve valid results while semantic changes reach older adopted revisions', {category:'unit',reason:'Impact is computed from actual adopted meaning across metadata-only revisions, rather than reopening every node or overlooking revision-one work.'},()=>{
  const task=newTask(),adopted=adoptInputs(task,'design','alice',0,currentBasis(task,'design'))
  const result=submitResult(task,'design','alice',nodeRecord(task,'design').revision,adopted.adoptionId,draft);confirm(task,result)
  updateAgreement(task,{...agreement,title:'Renamed',dueAt:'2026-12-01T00:00:00Z'})
  assert.equal(nodeRecord(task,'design').status,'confirmed');assert.deepEqual(basisChanges(task,'design',adopted.basis),[])
  const renamed=workflow();renamed.revision=2;renamed.nodes[0].title='Display name only'
  assert.deepEqual(reviseWorkflow(task,renamed,'owner','Rename'),[]);assert.equal(nodeRecord(task,'design').status,'confirmed');assert.deepEqual(basisChanges(task,'design',adopted.basis),[])
  updateAgreement(task,{...agreement,title:'Renamed',scope:'Changed business scope'})
  assert.equal(nodeRecord(task,'design').status,'rework');assert.equal(nodeRecord(task,'code').status,'ready');assert.ok(basisChanges(task,'design',adopted.basis).includes('agreement'))
})

caseTest('delivery intake rejects a conclusion from a different project', {
  category: 'unit', reason: 'A matching candidate and version cannot substitute for project identity.',
}, async () => {
  const conclusion = { projectId: 'other', ref: { candidateId: 'candidate', version: 1 }, body: 'ready', inputs: [] }
  const intake = new DeliveryIntakeProvider(async () => conclusion, 'actor')
  await assert.rejects(intake.readConclusion('project', 'candidate', 1), /invalid candidate conclusion response/)
  assert.deepEqual(await intake.readConclusion('other', 'candidate', 1), conclusion)
})
