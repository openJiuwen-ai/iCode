// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import type { TaskNodeContext, TaskReceipt, TaskView, TaskTypePreview } from '../../../domain/team-collaboration/contracts/task-kernel.js'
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

async function conditionalTask(f: Awaited<ReturnType<typeof taskTypeChangeFixture>>, requiredTail: 'next' | 'hold') {
  const scope = { projectId: f.projectId, taskId: randomUUID() }
  let view!: TaskView
  const check = (inspect: (a: Assertions, current: TaskView) => void) => f.invoke<TaskView>('task.view.get', { scope }, async (a: Assertions, run) => {
    view = await run()
    inspect(a, view)
  })
  const node = (id: string) => view.nodes.find(item => item.nodeId === id)!
  const command = <T extends object>(id: string, input: T) => ({
    scope: { ...scope, nodeId: id }, operationId: randomUUID(), input,
    expected: { ...expected(view), nodeRevision: node(id).revision, roundId: node(id).round.roundId },
  })
  const write = async (action: string, request: Record<string, unknown>, subject = 'type-owner') => {
    await f.invoke<TaskReceipt>(action, request, async (a: Assertions, run) => { a.equal((await run()).state, 'committed') }, subject)
    await check((a: Assertions, current) => a.equal(current.task.taskId, scope.taskId))
  }
  const stale = (action: string, request: Record<string, unknown>) => f.invoke(action, request, async (a: Assertions, run) => {
    await a.rejects(run, { status: 409, code: 'basis-changed' })
  }, 'type-owner', 'error')
  await write('task.create', { scope, operationId: randomUUID(), input: { title: 'Branch policy', goal: 'Check the active branch', scope: 'Conditional flow', completionCriteria: 'Verified', typeKey: 'default' } })
  const root = view.nodes[0], source = root.nodeId
  const extra = ['branch', 'next', 'hold'].map(nodeId => ({ nodeId, title: nodeId, required: nodeId === 'branch' || nodeId === requiredTail, ownerId: 'type-owner', impact: 'keep' }))
  await write('task.flow.apply', { scope, operationId: randomUUID(), expected: expected(view), input: {
    reason: 'Route by the owner declaration', expectedNodes: [{ nodeId: source, nodeRevision: root.revision, roundId: root.round.roundId }],
    nodes: [...view.flow.nodes, ...extra], edges: [
      { id: 'choose', from: source, to: 'branch', kind: 'conditional', condition: { nodeId: source, output: 'enabled', equals: true } },
      { id: 'follow', from: 'branch', to: 'next', kind: 'dependency' },
      { id: 'wait', from: source, to: 'hold', kind: 'dependency' },
    ],
  } })
  const resultId = (id: string) => `result-${id}-${node(id).round.roundNo}`
  const submit = (id: string) => write('result.submit', { scope: { ...scope, nodeId: id }, operationId: randomUUID(), input: {
    resultId: resultId(id), roundId: node(id).round.roundId, text: 'Verified', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision,
  } })
  const complete = (id: string, final = false) => command(id, {
    reason: 'Checked', resultRefs: [{ resultId: resultId(id), version: 1 }], ...(final ? { taskGoalAchieved: true } : {}),
    ...(view.flow.nodes.find(n => n.nodeId === id)?.nodeType === 'task-analysis' ? { analysisConfirmation: { flowRevision: view.task.flowRevision } } : {}),
  })
  await submit(source)
  await write('node.complete', complete(source))
  const decide = (id: 'branch' | 'next', applicable: boolean) => {
    const from = node(id === 'branch' ? source : 'branch'), edgeId = id === 'branch' ? 'choose' : 'follow'
    const { roundId, decisionId, applicabilityDecisionId } = from.round
    return command(id, {
      decisionId: randomUUID(), verdict: applicable ? 'applicable' : 'not-applicable', reason: 'Checked the current branch',
      prerequisites: [{ edgeId, roundId, nodeRevision: from.revision, decisionId: decisionId ?? applicabilityDecisionId }],
      assessments: id === 'branch' ? [{ edgeId, sourceRoundId: roundId, sourceNodeRevision: from.revision, sourceDecisionId: decisionId, declaredValue: applicable }] : [],
      ...(id === 'next' && requiredTail === 'next' ? { taskGoalAchieved: true } : {}),
    })
  }
  const retype = async (typeKey = 'bug') => {
    const before = view
    await f.invoke<TaskReceipt>('task.type.change', { scope, ...change(view, typeKey) }, async (a: Assertions, run) => { a.equal((await run()).data.task.typeKey, typeKey) })
    await check((a: Assertions, after) => {
      a.deepEqual(after.flow, before.flow)
      a.equal(after.task.policyRevision, before.task.policyRevision + 1)
    })
  }
  return { scope, command, node, submit, complete, decide, write, stale, retype, check }
}

flowTest('a fresh policy revision 2 assessment allows start, completion and unconditional downstream work', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'next')
  await task.retype()
  await task.write('node.applicability.decide', task.decide('branch', true))
  await task.write('node.start', task.command('branch', {}))
  await task.check((a: Assertions) => a.equal(task.node('branch').round.state, 'in-progress'))
  await task.submit('branch')
  const requestId = randomUUID()
  await task.write('node.action.request', task.command('branch', { ...task.complete('branch').input, kind: 'complete', requestId }), 'type-member')
  await task.write('node.action.decide', task.command('branch', { requestId, decision: 'accept', reason: 'Verified the active branch' }))
  await task.check((a: Assertions) => a.equal(task.node('branch').round.state, 'completed'))
  await task.submit('next')
  await task.write('node.complete', task.complete('next', true))
  await task.check((a: Assertions, view) => { a.equal(view.task.status, 'completed'); a.equal(view.task.policyRevision, 2) })
})

flowTest('a fresh inapplicability decision propagates to a required successor and closes the retained flow', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'next')
  await task.retype()
  await task.write('node.applicability.decide', task.decide('branch', false))
  await task.write('node.applicability.decide', task.decide('next', false))
  await task.check((a: Assertions, view) => {
    a.equal(view.task.status, 'completed')
    a.equal(view.summary.notApplicableRequiredNodeCount, 2)
  })
  await f.invoke('task.decision.get', { scope: task.scope, input: { decisionId: task.node('next').round.applicabilityDecisionId } }, async (a: Assertions, run) => {
    const { decision } = await run() as { decision: { body: { policyRevision: number; sources: { predecessor: { decisionId: string } }[] } } }
    a.equal(decision.body.policyRevision, 2)
    a.equal(decision.body.sources[0].predecessor.decisionId, task.node('branch').round.applicabilityDecisionId)
  })
})

flowTest('retained branches reject earlier assessments for start and completion until the owner reassesses', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'next')
  await task.write('node.applicability.decide', task.decide('branch', true))
  const oldId = task.node('branch').round.applicabilityDecisionId
  await task.retype()
  await task.stale('node.start', task.command('branch', {}))
  await task.submit('branch')
  await task.stale('node.complete', task.complete('branch'))
  const reassess = task.decide('branch', true)
  await Promise.all([0, 1].map(() => f.invoke<TaskReceipt>('node.applicability.decide', reassess, async (a: Assertions, run) => {
    a.equal((await run()).data.node!.round.applicabilityDecisionId, reassess.input.decisionId)
  })))
  await f.invoke('task.decision.get', { scope: task.scope, input: { decisionId: oldId } }, async (a: Assertions, run) => {
    const { decision } = await run() as { decision: { active: boolean; body: { policyRevision: number } } }
    a.equal(decision.active, false)
    a.equal(decision.body.policyRevision, 1)
  })
  await task.retype('feature')
  await task.stale('node.complete', task.complete('branch'))
  await task.write('node.applicability.decide', task.decide('branch', true))
  await task.write('node.complete', task.complete('branch'))
  await task.check((a: Assertions, view) => { a.equal(view.task.policyRevision, 3); a.equal(task.node('branch').round.state, 'completed') })
})

flowTest('old inapplicability cannot supply evidence for a successor after a retained type change', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'next')
  await task.write('node.applicability.decide', task.decide('branch', false))
  await task.retype()
  await task.stale('node.applicability.decide', task.decide('next', false))
  await task.write('node.applicability.decide', task.decide('branch', false))
  await task.write('node.applicability.decide', task.decide('next', false))
  await task.check((a: Assertions, view) => a.equal(view.task.status, 'completed'))
})

flowTest('an old required inapplicability decision cannot silently close the task via the last unconditional node', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'hold')
  await task.write('node.applicability.decide', task.decide('branch', false))
  await task.retype()
  await task.submit('hold')
  await task.stale('node.complete', task.complete('hold', true))
  await task.check((a: Assertions, view) => {
    a.equal(view.task.status, 'in-progress')
    a.equal(view.nodes.find(n => n.nodeId === 'hold')!.round.state, 'pending')
  })
  await task.write('node.applicability.decide', task.decide('branch', false))
  await task.write('node.complete', task.complete('hold', true))
  await task.check((a: Assertions, view) => a.equal(view.task.status, 'completed'))
})

flowTest('retained policy changes stop stale conditional handoff until a new assessment', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'next')
  const upstream = (count: number) => f.invoke<TaskNodeContext>('node.context.get', { scope: { ...task.scope, nodeId: 'branch' } }, async (a: Assertions, run) => {
    a.equal((await run()).work.upstreamResults!.length, count)
  })
  await task.write('node.applicability.decide', task.decide('branch', true))
  await upstream(1)
  await task.retype()
  await upstream(0)
  await task.write('node.applicability.decide', task.decide('branch', true))
  await upstream(1)
})

flowTest('completed conditional work needs explicit reopening when its assessment predates the policy', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const f = await taskTypeChangeFixture(flow); t.after(() => f.close())
  const task = await conditionalTask(f, 'hold')
  await task.write('node.applicability.decide', task.decide('branch', true))
  await task.submit('branch')
  await task.write('node.complete', task.complete('branch'))
  await task.retype()
  await task.submit('hold')
  await task.stale('node.complete', task.complete('hold', true))
  await task.stale('node.start', task.command('next', {}))
  await task.write('node.reopen', task.command('branch', { reason: 'Reassess for the new policy' }))
  await task.write('node.applicability.decide', task.decide('branch', true))
  await task.submit('branch')
  await task.write('node.complete', task.complete('branch'))
  await task.write('node.complete', task.complete('hold', true))
  await task.check((a: Assertions, view) => a.equal(view.task.status, 'completed'))
})
