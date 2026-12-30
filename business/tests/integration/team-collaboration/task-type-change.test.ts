// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import type { TaskReceipt, TaskView, TaskTypePreview } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import { defaultTaskTypes } from '../../../domain/team-collaboration/contracts/default-task-types.js'
import { taskTypeChangeFixture } from '../../support/team-collaboration/task-type-change-fixture.js'

const rejected = (code: string) => (error: unknown) => (error as { code?: string }).code === code
const expected = (view: TaskView) => ({ taskRevision: view.task.revision })
const change = (view: TaskView, typeKey = 'bug') => ({ operationId: randomUUID(), expected: expected(view), input: { typeKey, reason: 'Correct the task classification' } })
const adoption = (preview: TaskTypePreview, confirmRetirement?: boolean) => ({ operationId: randomUUID(), expected: { taskRevision: preview.taskRevision }, input: { typeKey: preview.typeKey, reason: 'Explicitly adopt the configured default flow', configuration: preview.configuration, defaultTemplate: { ...preview.defaultTemplate, ...(confirmRetirement ? { confirmRetirement: true } : {}) } } })

flowTest('task type changes preserve identity, work, materials, sources, sessions and immutable creation basis', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const scope = { projectId: f.projectId, taskId: randomUUID() }
  let before!: TaskView, after!: TaskView, receipt!: TaskReceipt, contextBefore: unknown
  await f.invoke('task.create', { scope, operationId: randomUUID(), input: { title: 'Existing task', goal: 'Fix the reported behavior', scope: 'Reported behavior', completionCriteria: 'Verified result', typeKey: 'default' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.typeKey, 'default') })
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { before = await run() as TaskView; a.equal(before.task.status, 'not-started') })
  const nodeScope = { ...scope, nodeId: before.nodes[0].nodeId }, roundId = before.nodes[0].round.roundId
  await f.invoke('progress.append', { scope: nodeScope, operationId: randomUUID(), input: { entryId: 'progress', roundId, text: 'Existing investigation', requirementRevision: 1, flowRevision: 1 } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') }, 'type-member')
  await f.invoke('result.submit', { scope: nodeScope, operationId: randomUUID(), input: { resultId: 'result', roundId, text: 'Original result', requirementRevision: 1, flowRevision: 1 } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') }, 'type-member')
  await f.invoke('task.material.reference', { scope, operationId: randomUUID(), input: { materialId: 'material', version: 1, name: 'Evidence', kind: 'url', url: 'https://example.org/evidence' } }, async (a: Assertions, run) => { a.ok(await run()) }, 'type-member')
  await f.invoke('task.material.publish', { scope, operationId: randomUUID(), input: { materialId: 'material', version: 1 } }, async (a: Assertions, run) => { a.ok(await run()) }, 'type-member')
  await f.invoke('task.session.link', {scope:{...nodeScope,linkId:'session'},operationId:'session-context',sessionId:'project-session',roundId},async(a:Assertions,run)=>{a.equal((await run() as any).roundId,roundId)}, 'type-member')
  await f.invoke('task.source.attach', { scope, operationId: randomUUID(), input: { linkId: 'source', connectionId: 'fixture-connection', sourceRef: { provider: 'github', instance: 'https://api.github.com', repositoryId: '123', kind: 'issue', number: 1 }, shareScope: 'project-members', adoptedScope: 'Existing reported problem', reason: 'Explicitly share the issue' } }, async (a: Assertions, run) => { a.equal((await run() as any).state, 'committed') }, 'type-member')
  await f.invoke('task.context.get', { scope }, async (a: Assertions, run) => { const value = await run() as any; contextBefore = value.work; a.equal(value.task.started, false); a.equal(value.work.recentProgress.length, 1); a.equal(value.work.materials.length, 1); a.equal(value.work.sourceLinks.length, 1) })
  const command = change(before)
  await f.invoke('task.type.change', { scope, ...command }, async (a: Assertions, run) => { receipt = await run() as TaskReceipt; a.equal(receipt.data.task.typeKey, 'bug'); a.equal(receipt.data.task.typeName, '问题修复'); a.equal(receipt.data.task.taskId, before.task.taskId); a.equal(receipt.data.task.displayKey, before.task.displayKey) })
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { after = await run() as TaskView; a.deepEqual(after.flow, before.flow); a.deepEqual(after.nodes, before.nodes); a.deepEqual(after.requirement, before.requirement); a.deepEqual(after.task.templateRef, before.task.templateRef); a.equal(after.task.status, 'not-started'); a.equal(after.task.policyRevision, 2); a.equal(after.policy.configuration?.type.typeId, 'bug'); a.equal(after.policy.configuration?.type.name, '问题修复') })
  await f.invoke('task.context.get', { scope }, async (a: Assertions, run) => { const value = await run() as any; a.deepEqual(value.work, contextBefore); a.equal(value.policy.revision, 2) })
  await f.invoke('task.template.get', { scope }, async (a: Assertions, run) => { a.deepEqual((await run() as any).template.templateRef, before.task.templateRef) })
  await f.invoke('task.session.list', { scope: nodeScope, after: '' }, async (a: Assertions, run) => { a.equal((await run() as any).sessions[0].scope.linkId, 'session') }, 'type-member')
  await f.invoke('content.get', { scope, input: { kind: 'result', id: 'result' } }, async (a: Assertions, run) => { const result = await run() as any; a.equal(result.content.body.text, 'Original result'); a.equal(result.content.roundId, roundId) })
  await f.invoke('task.list', { scope: { projectId: f.projectId }, input: { limit: 20 } }, async (a: Assertions, run) => { const tasks = (await run() as any).tasks; a.equal(tasks.length, 1); a.equal(tasks[0].typeKey, 'bug'); a.equal(tasks[0].taskId, scope.taskId) })
  await f.invoke('task.changes.list', { scope, input: { cursor: before.snapshotCursor, limit: 200 } }, async (a: Assertions, run) => { const changes = (await run() as any).changes; a.equal(changes.filter((item: any) => item.kind === 'task.type.change').length, 1); a.equal(changes.at(-1).reference.requiresFullView, true) })
  await f.invoke('task.type.change', { scope, ...change(after, 'feature') }, async (a: Assertions, run) => { await a.rejects(run, rejected('permission-denied')) }, 'type-member', 'error')
  await f.invoke('task.type.change', { scope, ...change(after) }, async (a: Assertions, run) => { await a.rejects(run, rejected('permission-denied')) }, 'visitor', 'error')
  await f.invoke('task.type.change', { scope, ...change(after, 'disabled') }, async (a: Assertions, run) => { await a.rejects(run, rejected('NOT_FOUND')) }, 'type-owner', 'error')
  await f.invoke('task.type.change', { scope, ...change(before, 'feature') }, async (a: Assertions, run) => { await a.rejects(run, rejected('revision-conflict')) }, 'type-owner', 'error')
  await f.store.replaceApplication('type-owner', randomUUID(), { scopeKind: 'project', scopeId: f.projectId, expectedRevision: 0, inherited: false, entries: [] })
  await f.invoke('task.type.change', { scope, ...command }, async (a: Assertions, run) => { a.deepEqual(await run(), receipt); a.equal((await f.database.query("SELECT count(*)::int AS count FROM task_kernel_versions WHERE task_id=$1 AND kind='policy'", [scope.taskId])).rows[0].count, 2) })
  await f.invoke('task.type.change', { scope, ...command, input: { ...command.input, reason: 'Different payload' } }, async (a: Assertions, run) => { await a.rejects(run, rejected('operation-conflict')) }, 'type-owner', 'error')
})

flowTest('explicit type template adoption reviews real records, preserves downstream history and rolls back atomically', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const scope = { projectId: f.projectId, taskId: randomUUID() }
  let initial!: TaskView, view!: TaskView, preview!: TaskTypePreview
  await f.invoke('task.create', { scope, operationId: randomUUID(), input: { title: 'Unstarted adoption', goal: 'Correct behavior', scope: 'Reported behavior', completionCriteria: 'Verified', typeKey: 'default' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') })
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { initial = await run() as TaskView; a.equal(initial.task.flowRevision, 1) })
  await f.invoke('task.type.preview', { scope, input: { typeKey: 'bug' } }, async (a: Assertions, run) => { preview = await run() as TaskTypePreview; a.equal(preview.hasExecutionRecords, false); a.equal(preview.retiringNodes.length, 1) })
  const atomic = adoption(preview)
  f.failReceipt(atomic.operationId)
  await f.invoke('task.type.change', { scope, ...atomic }, async (a: Assertions, run) => { await a.rejects(run, /injected receipt commit failure/) }, 'type-owner', 'error')
  f.failReceipt()
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { const value = await run() as TaskView; a.deepEqual({ ...value, snapshotCursor: '' }, { ...initial, snapshotCursor: '' }) })
  await f.invoke('operation.get', { scope: { projectId: f.projectId }, input: { operationId: atomic.operationId } }, async (a: Assertions, run) => { await a.rejects(run, rejected('not-found')) }, 'type-owner', 'error')
  const concurrentReceipts: TaskReceipt[] = []
  await Promise.all([0, 1].map(() => f.invoke('task.type.change', { scope, ...atomic }, async (a: Assertions, run) => { const value = await run() as TaskReceipt; concurrentReceipts.push(value); a.equal(value.data.task.flowRevision, 2) })))
  await f.invoke('task.type.change', { scope, ...atomic }, async (a: Assertions, run) => { a.deepEqual(concurrentReceipts[0], concurrentReceipts[1]); a.equal((await run() as TaskReceipt).data.task.flowRevision, 2); a.equal((await f.database.query("SELECT count(*)::int AS count FROM task_kernel_versions WHERE task_id=$1 AND kind='template'", [scope.taskId])).rows[0].count, 2) })
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { view = await run() as TaskView; a.equal(view.task.taskId, initial.task.taskId); a.equal(view.task.typeKey, 'bug'); a.equal(view.task.status, 'not-started'); a.deepEqual(view.task.templateRef, initial.task.templateRef); a.deepEqual(view.flow.templateRef, preview.templateRef); a.deepEqual(view.nodes.map(node => [node.nodeId, node.title]).sort(), preview.flow.nodes.map(node => [node.nodeId, node.title]).sort()); a.deepEqual(view.flow.edges, preview.flow.edges); a.ok(!view.nodes.some(node => node.nodeId === initial.nodes[0].nodeId)) })
  await f.invoke('node.context.get', { scope: { ...scope, nodeId: initial.nodes[0].nodeId } }, async (a: Assertions, run) => { const old = await run() as any; a.equal(old.node.active, false); a.deepEqual(old.templateNode.templateRef, initial.task.templateRef) })
  await f.invoke('node.context.get', { scope: { ...scope, nodeId: view.nodes[0].nodeId } }, async (a: Assertions, run) => { a.deepEqual((await run() as any).templateNode.templateRef, preview.templateRef) })
  const basis = view.nodes.map(node => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })), first = view.flow.nodes.find(node => !view.flow.edges.some(edge => edge.to === node.nodeId))!.nodeId
  await f.invoke('task.flow.apply', { scope, operationId: randomUUID(), expected: expected(view), input: { reason: 'Add dependent work', expectedNodes: basis, nodes: [...view.flow.nodes, { nodeId: 'successor', title: 'Downstream', required: true, ownerId: 'type-owner', impact: 'keep' }, { nodeId: 'remaining', title: 'Remaining', required: true, ownerId: 'type-owner', impact: 'keep' }], edges: [...view.flow.edges, { id: 'upstream-successor', from: first, to: 'successor', kind: 'dependency' }, { id: 'upstream-remaining', from: first, to: 'remaining', kind: 'dependency' }] } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') })
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { view = await run() as TaskView; a.ok(view.nodes.some(node => node.nodeId === 'successor')) })
  for (const nodeId of [first, 'successor']) {
    const node = view.nodes.find(item => item.nodeId === nodeId)!
    await f.invoke('result.submit', { scope: { ...scope, nodeId }, operationId: randomUUID(), input: { resultId: `result-${nodeId}`, roundId: node.round.roundId, text: 'Reviewed result', requirementRevision: 1, flowRevision: view.task.flowRevision } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
    await f.invoke('node.complete', { scope: { ...scope, nodeId }, operationId: randomUUID(), expected: { ...expected(view), nodeRevision: node.revision, roundId: node.round.roundId }, input: { resultRefs: [{ resultId: `result-${nodeId}`, version: 1 }], reason: 'Review complete', ...(nodeId === first ? { analysisConfirmation: { flowRevision: view.task.flowRevision } } : {}) } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.round.state, 'completed') })
    await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { view = await run() as TaskView; a.equal(view.task.status, 'in-progress') })
  }
  const completed = view.nodes.filter(node => node.round.state === 'completed')
  await f.invoke('node.reopen', { scope: { ...scope, nodeId: first }, operationId: randomUUID(), expected: { ...expected(view), nodeRevision: view.nodes.find(node => node.nodeId === first)!.revision, roundId: view.nodes.find(node => node.nodeId === first)!.round.roundId }, input: { reason: 'Cannot bypass downstream' } }, async (a: Assertions, run) => { await a.rejects(run, rejected('conditions-unmet')) }, 'type-owner', 'error')
  await f.invoke('task.type.preview', { scope, input: { typeKey: 'feature' } }, async (a: Assertions, run) => { preview = await run() as TaskTypePreview; a.equal(preview.hasExecutionRecords, true); a.equal(preview.retiringNodes.filter(node => node.round.state === 'completed').length, 2) })
  await f.invoke('task.type.change', { scope, ...adoption(preview) }, async (a: Assertions, run) => { await a.rejects(run, rejected('confirmation-required')) }, 'type-owner', 'error')
  await f.invoke('task.type.change', { scope, ...adoption(preview, true) }, async (a: Assertions, run) => { const result = await run() as TaskReceipt; a.equal(result.data.task.typeKey, 'feature'); a.equal(result.data.task.status, 'in-progress') })
  for (const node of completed) await f.invoke('node.get', { scope: { ...scope, nodeId: node.nodeId }, input: { roundId: node.round.roundId } }, async (a: Assertions, run) => { const old = await run() as any; a.equal(old.node.active, false); a.equal(old.node.round.decisionId, node.round.decisionId); a.equal(old.node.round.state, 'completed') })
  await f.invoke('task.decisions.list', { scope, input: { limit: 200 } }, async (a: Assertions, run) => { const items = (await run() as any).items; a.equal(items.filter((item: any) => item.kind === 'task-type-change').length, 2); a.ok(items.filter((item: any) => item.kind === 'flow-retire').length >= completed.length) })
})

flowTest('type adoption rejects stale records and configuration while members propose and Owners decide', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const scope = { projectId: f.projectId, taskId: randomUUID() }, bug = defaultTaskTypes.find(type => type.id === 'bug')!
  let view!: TaskView, preview!: TaskTypePreview
  await f.invoke('task.create', { scope, operationId: randomUUID(), input: { title: 'Type proposal', goal: 'Keep existing work', completionCriteria: 'Verified', typeKey: 'default' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.typeKey, 'default') })
  await f.invoke('task.type.preview', { scope, input: { typeKey: 'bug' } }, async (a: Assertions, run) => { preview = await run() as TaskTypePreview; a.equal(preview.hasExecutionRecords, false) })
  const retiringNode = preview.retiringNodes[0]
  await f.invoke('progress.append', { scope: { ...scope, nodeId: retiringNode.nodeId }, operationId: randomUUID(), input: { entryId: 'late-progress', roundId: retiringNode.round.roundId, text: 'Progress without starting a node', requirementRevision: 1, flowRevision: 1 } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.started, false) }, 'type-member')
  await f.invoke('task.type.change', { scope, ...adoption(preview, true) }, async (a: Assertions, run) => { await a.rejects(run, rejected('revision-conflict')) }, 'type-owner', 'error')
  await f.invoke('task.type.preview', { scope, input: { typeKey: 'bug' } }, async (a: Assertions, run) => { preview = await run() as TaskTypePreview; a.equal(preview.hasExecutionRecords, true); a.equal(preview.taskRevision, 1) })
  await f.invoke('task.type.change', { scope, ...adoption(preview) }, async (a: Assertions, run) => { await a.rejects(run, rejected('confirmation-required')) }, 'type-owner', 'error')
  const bugRevision = await f.templates.read(f.projectId,'type-owner','bug'), changed=JSON.parse(bugRevision.source);changed.title='问题处理'
  await f.templates.publish(f.projectId,'type-owner',{source:JSON.stringify(changed),expectedRevision:bugRevision.revision})
  await f.invoke('task.type.change', { scope, ...adoption(preview, true) }, async (a: Assertions, run) => { await a.rejects(run, rejected('basis-changed')) }, 'type-owner', 'error')
  await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { view = await run() as TaskView; a.equal(view.task.typeKey,'default') })
  const proposal = { ...change(view), input:{...change(view).input,proposalId:'member-type-proposal'} }
  await f.invoke('task.type.propose',{scope,...proposal},async(a:Assertions,run)=>{a.equal((await run() as TaskReceipt).state,'committed')},'type-member')
  await f.invoke('task.change.decide',{scope,operationId:randomUUID(),expected:expected(view),input:{proposalId:'member-type-proposal',decision:'accept',reason:'Reviewed'}},async(a:Assertions,run)=>{a.equal((await run() as TaskReceipt).data.task.typeName,'问题处理')})
  await f.invoke('task.view.get',{scope},async(a:Assertions,run)=>{view=await run() as TaskView;a.equal(view.policy.configuration?.type.typeId,'bug')})
  const source=JSON.parse(bugRevision.source);source.id='incident';source.title='事故处理'
  await f.templates.publish(f.projectId,'type-owner',{source:JSON.stringify(source),expectedRevision:0})
  const custom=change(view,'incident')
  await f.invoke('task.type.change',{scope,...custom},async(a:Assertions,run)=>{a.equal((await run() as TaskReceipt).data.task.typeName,'事故处理')})
  await f.invoke('task.type.preview',{scope,input:{typeKey:'incident'}},async(a:Assertions,run)=>{preview=await run() as TaskTypePreview;a.equal(preview.typeName,'事故处理');a.equal(preview.templateRef.id,'incident')})
  await f.invoke('task.type.change',{scope,...adoption(preview,true)},async(a:Assertions,run)=>{a.equal((await run() as TaskReceipt).data.task.typeKey,'incident')})
  await f.invoke('task.view.get',{scope},async(a:Assertions,run)=>{view=await run() as TaskView;a.equal(view.policy.configuration?.type.name,'事故处理');a.equal(view.flow.templateRef?.id,'incident')})
  await f.invoke('task.cancel', { scope, operationId: randomUUID(), expected: expected(view), input: { reason: 'Closed task must stay closed' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'cancelled') })
  await f.invoke('task.type.change', { scope, operationId: randomUUID(), expected: { taskRevision: view.task.revision + 1 }, input: { typeKey: 'incident', reason: 'No implicit reopen' } }, async (a: Assertions, run) => { await a.rejects(run, rejected('revision-conflict')) }, 'type-owner', 'error')
})

flowTest('pending tasks with results, sessions, decisions or node operations require retirement review and completed tasks stay closed', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  for (const evidence of ['result', 'session', 'assignment', 'decision', 'complete'] as const) {
    const scope = { projectId: f.projectId, taskId: randomUUID() }
    let view!: TaskView, preview!: TaskTypePreview
    await f.invoke('task.create', { scope, operationId: randomUUID(), input: { title: `${evidence} evidence`, goal: 'Actual recorded work', scope: 'The recorded task work', completionCriteria: 'Evidence retained', typeKey: 'default' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.started, false) })
    await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { view = await run() as TaskView; a.equal(view.nodes.length, 1) })
    const node = view.nodes[0], nodeScope = { ...scope, nodeId: node.nodeId }, nodeExpected = { ...expected(view), nodeRevision: node.revision, roundId: node.round.roundId }
    if (evidence === 'result' || evidence === 'complete') await f.invoke('result.submit', { scope: nodeScope, operationId: randomUUID(), input: { resultId: 'result', roundId: node.round.roundId, text: 'Work is recorded while still pending', requirementRevision: 1, flowRevision: 1 } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') })
    if (evidence === 'session') await f.invoke('task.session.link', {scope:{...nodeScope,linkId:randomUUID()},operationId:randomUUID(),sessionId:'project-session',roundId:node.round.roundId},async(a:Assertions,run)=>{a.equal((await run() as any).roundId,node.round.roundId)})
    if (evidence === 'assignment') await f.invoke('node.assign', { scope: nodeScope, operationId: randomUUID(), expected: nodeExpected, input: { ownerId: 'type-member', reason: 'Existing handoff' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.ownerId, 'type-member') })
    if (evidence === 'decision') {
      const requestId = randomUUID()
      await f.invoke('task.action.request', { scope, operationId: randomUUID(), expected: expected(view), input: { requestId, kind: 'cancel', reason: 'Proposed cancellation' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') }, 'type-member')
      await f.invoke('task.action.decide', { scope, operationId: randomUUID(), expected: expected(view), input: { requestId, decision: 'reject', reason: 'Continue the existing task' } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') })
    }
    if (evidence === 'complete') {
      await f.invoke('node.complete', { scope: nodeScope, operationId: randomUUID(), expected: nodeExpected, input: { resultRefs: [{ resultId: 'result', version: 1 }], reason: 'Whole task verified', taskGoalAchieved: true } }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'completed') })
      await f.invoke('task.type.change', { scope, operationId: randomUUID(), expected: { taskRevision: 2 }, input: { typeKey: 'bug', reason: 'Must not implicitly reopen' } }, async (a: Assertions, run) => { await a.rejects(run, rejected('revision-conflict')) }, 'type-owner', 'error')
      continue
    }
    await f.invoke('task.view.get', { scope }, async (a: Assertions, run) => { view = await run() as TaskView; a.equal(view.task.status, 'not-started'); a.equal(view.task.started, false) })
    await f.invoke('task.type.preview', { scope, input: { typeKey: 'bug' } }, async (a: Assertions, run) => { preview = await run() as TaskTypePreview; a.equal(preview.hasExecutionRecords, true, evidence) })
    await f.invoke('task.type.change', { scope, ...adoption(preview) }, async (a: Assertions, run) => { await a.rejects(run, rejected('confirmation-required')) }, 'type-owner', 'error')
    await f.invoke('task.type.change', { scope, ...adoption(preview, true) }, async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.status, 'not-started') })
  }
})
