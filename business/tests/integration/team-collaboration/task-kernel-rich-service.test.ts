// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import Ajv from 'ajv'
import { ddl as workflowDdl, invokeWorkflow } from '../../../domain/collaboration-workflow/src/service/store.js'
import { ProjectTemplateStore } from '../../../domain/collaboration-workflow/src/service/project-templates.js'
import { executeTaskKernelCli, taskKernelCliContributions } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { TaskCliTransitionGuard } from '../../../domain/team-collaboration/src/client/task-transition-guard.js'
import { builtinSkillGuidance } from '../../../domain/team-collaboration/src/service/releases/pack.js'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ObjectStorageError, type PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { caseTest, checkpoint as assert, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { startTeamCollabDatabase } from '../../support/team-collaboration/team-collaboration-fixture.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { builtinTemplate } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { trialCreateInput } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import type { TaskListPage, TaskListSummary, TaskNodeContext, TaskReceipt, TaskTemplateRead, TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { configuredTaskFixture } from '../../support/team-collaboration/configured-task-fixture.js'
import { TaskConfigurationStore } from '../../../domain/team-collaboration/src/service/task-configuration-store.js'
import { canonical, normalizeFlow } from '../../../domain/team-collaboration/src/service/task-kernel-flow.js'

async function taskCreationFixture(flow: import('../../../../engineering/testing/flow-test.js').Flow, t: Pick<import('node:test').TestContext, 'after'>) {
  const fixture = await startTeamCollabDatabase(), carrier = observedTestContext('configured-task-creation')
  const directory = await mkdtemp(join(tmpdir(), 'task-configured-storage-'))
  const gateway = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { local: { provider: 'fs', root: join(directory, 'objects'), basePrefix: 'task-configured/' } }, bindings: { 'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 } } })
  t.after(async () => { await carrier.context.fiber.dispose(); await gateway.close(); await fixture.close(); await rm(directory, { recursive: true, force: true }) })
  const target = await gateway.provision('team-collaboration-server', { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 })
  let sequence = 0
  const storageCall = async <T>(method: string, input: unknown): Promise<T> => { const result = await target.handle(++sequence, method, [input]); if (result.ok === false) throw new ObjectStorageError(result.error.code, result.error.message); return result.value as T }
  const objectStorage: PluginObjectStorage = { limits: target.limits, createUploadAccess: input => storageCall('storage.createUploadAccess', input), createDownloadAccess: input => storageCall('storage.createDownloadAccess', input), stat: input => storageCall('storage.stat', input), delete: input => storageCall('storage.delete', input) }
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0', TASK_DELIVERY_GUIDANCE: await builtinSkillGuidance('teams-collaboration'), RELEASE_TRACKING_GUIDANCE_BUNDLE: await loadPackedReleaseGuidance('1.0.0') })
  const { default: setup } = await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context, { database: fixture.database, dataDir: directory, objectStorage })
  for (const statement of workflowDdl) await fixture.database.query(statement)
  const projectTemplates = new ProjectTemplateStore(fixture.database)
  const service = carrier.context.get('team-collaboration-server') as { call(input: unknown, principal: unknown, peer: unknown): Promise<unknown> }
  const peer = (subject: string) => async (component: string, raw: unknown) => {
    const request = raw as { action: string; snapshotId?:string; projectId?: string; memberIds?: string[]; userIds?: string[]; template?: { id: string; version: string }; source?: string; manifest?: typeof initialTaskTemplates[number]['manifest'] }
    if (component === 'account-access-server' && request.action === 'lookup-employees') return request.userIds!.map(id => ({ id, username: id }))
    if (component === 'project-management-server' && request.action === 'project.access.resolve') return { contractVersion: 1, subject, projectId: request.projectId, projectRevision: 1, teamId, membershipRevision: 1, businessOwnerId: 'owner', visibility: 'team', access: 'member', rolesRevision: 0, roleIds: subject === 'owner' ? ['owner'] : ['member'], capabilities: subject === 'owner' ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'], permissions: { read: true, contribute: true, manage: subject === 'owner', loadContext: true } }
    if (component === 'project-management-server' && request.action === 'project.members.check') return { contractVersion: 1, subject, projectId: request.projectId, projectRevision: 1, membershipRevision: 1, members: request.memberIds!.map(userId => ({ userId, eligible: true })) }
    if (component === 'project-blueprint-server' && request.action === 'project.blueprint.get') return { contractVersion: 1, subject, projectId: request.projectId, blueprint: null, permissions: { read: true, publish: false } }
    if (component === 'team-groups-server' && request.action === 'can-write') return { revision: 1, allowed: subject === 'owner', role: subject === 'owner' ? 'owner' : 'member', capabilities: [] }
    if(component==='collaboration-workflow-server'&&request.action==='trial.snapshot.read'){
      const item=initialTaskTemplates.find(item=>item.typeKey==='feature')!
      return {contractVersion:1,snapshotId:request.snapshotId,projectId:request.projectId,teamId,source:item.source,manifest:item.manifest}
    }
    if (component === 'collaboration-workflow-server') return invokeWorkflow(carrier.context.observe,'test',fixture.database,raw,{subject},peer(subject))
    throw new Error(`unexpected peer action ${component}:${request.action}`)
  }
  const invoke = async <T>(action: string, command: Record<string, unknown>, inspect: (a: Assertions, run: () => Promise<T>) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => {
    const trace = action.startsWith('task.configuration.') ? `collab.${action}` : `collab.task.${action}`
    await observedOperation(flow, () => carrier.records, { name: trace, componentId: 'team-collaboration-server', terminal }, async a => inspect(a, () => service.call({ contractVersion: 1, action, ...command }, { subject: 'owner' }, peer('owner')) as Promise<T>))
  }
  const runId = randomUUID(), teamId = `team-${runId}`, projectA = `project-a-${runId}`, projectB = `project-b-${runId}`, taskA = randomUUID(), taskB = randomUUID()
  return { invoke, runId, teamId, projectA, projectB, taskA, taskB, projectTemplates, fixture, carrier, service, peer }
}

flowTest('task creation distinguishes a persisted task from a rejected creation', {
  category: 'business', timeout: 120000, feature: { id: 'collaboration-task-create', actor: 'user', trigger: 'interactive' },
}, async (flow, t) => {
  const { invoke, projectA, taskA, runId } = await taskCreationFixture(flow, t)
  const scope = { projectId: projectA, taskId: taskA }
  const input = { title: '工作', goal: '完成事项', scope: '本任务事项', completionCriteria: '有结果', ownerId: 'member', typeKey: 'default' }
  await invoke('task.create', { scope, operationId: 'create-' + runId, input }, async (check: Assertions, run) => {
    const receipt = await run() as { data: TaskView }
    check.equal(receipt.data.task.taskId, taskA)
  })
  await invoke('task.create', { scope, operationId: 'duplicate-' + runId, input }, async (check: Assertions, run) => {
    await check.rejects(run())
  }, 'error')
})

flowTest('configured task creation pins the adopted version and respects project overrides', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { invoke, runId, teamId, projectA, projectB, taskA, taskB, projectTemplates, fixture, carrier, service, peer } = await taskCreationFixture(flow, t)
  let viewA!: TaskView, viewB!: TaskView
  await invoke('task.create', { scope: { projectId: projectA, taskId: taskA }, operationId: `default-${runId}`, input: { title: '工作', goal: '完成事项', scope: '本任务事项', completionCriteria: '有结果', ownerId: 'member', typeKey: 'default' } }, async (a: Assertions, run: () => Promise<unknown>) => { await run(); a.ok(true) })
  await invoke('task.view.get', { scope: { projectId: projectA, taskId: taskA } }, async (a: Assertions, run: () => Promise<unknown>) => {
    viewA = await run() as TaskView
    a.equal(viewA.nodes[0].title, '直接处理'); a.equal(viewA.flow.nodes[0].nodeType, undefined); a.equal(viewA.task.templateRef?.kind, 'project'); a.equal(viewA.task.typeName, '通用任务')
    a.equal(viewA.task.ownerId, 'member'); a.equal(viewA.nodes[0].ownerId, 'member')
    const saved = await fixture.database.query<{ created_by: string }>('SELECT created_by FROM task_kernel_tasks WHERE id=$1', [taskA])
    a.equal(saved.rows[0].created_by, 'owner')
  })
  await invoke('task.list', { scope: { projectId: projectA }, input: { limit: 10, ownerId: 'member' } }, async (a: Assertions, run: () => Promise<unknown>) => { a.ok((await run() as { tasks: Array<{ taskId: string }> }).tasks.some(task => task.taskId === taskA)) })
  await invoke('node.context.get', { scope: { projectId: projectA, taskId: taskA, nodeId: viewA.nodes[0].nodeId } }, async (a: Assertions, run: () => Promise<unknown>) => { const context = await run() as { templateNode: { standard: { guidance: string[]; completion: string[] } } }; a.match(context.templateNode.standard.guidance.join('\n'), /直接完成文档修订/); a.match(context.templateNode.standard.completion.join('\n'), /基础检查通过/) })
  const nodeScope = { projectId: projectA, taskId: taskA, nodeId: viewA.nodes[0].nodeId }, resultId = `result-${runId}`
  const nodeExpected = () => ({ taskRevision: viewA.task.revision, nodeRevision: viewA.nodes[0].revision, roundId: viewA.nodes[0].round.roundId })
  await invoke('node.action.request', { scope: nodeScope, operationId: `request-start-${runId}`, expected: nodeExpected(), input: { requestId: `start-${runId}`, kind: 'start', reason: '请求开始' } }, async (a: Assertions, run: () => Promise<unknown>) => { await run(); a.ok(true) })
  await invoke('task.view.get', { scope: { projectId: projectA, taskId: taskA } }, async (a: Assertions, run: () => Promise<unknown>) => { viewA = await run() as TaskView; a.equal(viewA.task.status, 'not-started') })
  await invoke('node.assign', { scope: nodeScope, operationId: `handoff-${runId}`, expected: nodeExpected(), input: { ownerId: 'owner', reason: '交接后旧申请待清理' } }, async (a: Assertions, run: () => Promise<unknown>) => { await run(); a.ok(true) })
  await invoke('task.view.get', { scope: { projectId: projectA, taskId: taskA } }, async (a: Assertions, run: () => Promise<unknown>) => { viewA = await run() as TaskView; a.equal(viewA.nodes[0].ownerId, 'owner') })
  await invoke('node.action.decide', { scope: nodeScope, operationId: `accept-old-${runId}`, expected: nodeExpected(), input: { requestId: `start-${runId}`, decision: 'accept', reason: '尝试接受旧申请' } }, async (a: Assertions, run: () => Promise<unknown>) => { await a.rejects(run, /request is stale/) }, 'error')
  await invoke('node.action.decide', { scope: nodeScope, operationId: `reject-old-${runId}`, expected: nodeExpected(), input: { requestId: `start-${runId}`, decision: 'reject', reason: '交接使申请失效' } }, async (a: Assertions, run: () => Promise<unknown>) => {
    await run()
    const saved = await fixture.database.query<{ status: string }>('SELECT status FROM task_kernel_requests WHERE task_id=$1 AND id=$2', [taskA, `start-${runId}`])
    a.equal(saved.rows[0].status, 'rejected')
  })
  await invoke('result.submit', { scope: nodeScope, operationId: `result-${runId}`, input: { resultId, roundId: viewA.nodes[0].round.roundId, text: '事项已完成', requirementRevision: 1, flowRevision: 1 } }, async (a: Assertions, run: () => Promise<unknown>) => { await run(); a.ok(true) })
  await invoke('task.view.get', { scope: { projectId: projectA, taskId: taskA } }, async (a: Assertions, run: () => Promise<unknown>) => { viewA = await run() as TaskView; a.equal(viewA.task.status, 'not-started') })
  const completeInput = { resultRefs: [{ resultId, version: 1 }], reason: '已核对结果' }, expected = { taskRevision: viewA.task.revision, nodeRevision: viewA.nodes[0].revision, roundId: viewA.nodes[0].round.roundId }
  await invoke('node.complete', { scope: nodeScope, operationId: `unconfirmed-${runId}`, expected, input: completeInput }, async (a: Assertions, run: () => Promise<unknown>) => { await a.rejects(run, /whole task goal/) }, 'error')
  await invoke('node.complete', { scope: nodeScope, operationId: `confirmed-${runId}`, expected, input: { ...completeInput, taskGoalAchieved: true } }, async (a: Assertions, run: () => Promise<unknown>) => { await run(); a.ok(true) })
  await invoke('task.view.get', { scope: { projectId: projectA, taskId: taskA } }, async (a: Assertions, run: () => Promise<unknown>) => { const result = await run() as TaskView; a.equal(result.task.status, 'completed') })
  const feature = initialTaskTemplates.find(item => item.typeKey === 'feature')!
  const checkGraph = async (projectId: string, taskId: string, item: typeof feature, source = 'project-template') => {
    let view!: TaskView
    const scope = { projectId, taskId }
    await invoke('task.view.get', { scope }, async (a: Assertions, run) => {
      view = await run() as TaskView
      a.equal(view.nodes.length, item.manifest.nodes.length)
      a.deepEqual(view.flow.nodes.map(node => node.title), item.manifest.nodes.map(node => node.title))
      a.ok(view.flow.nodes.every(node => node.required && node.join === 'all'))
      const current = view.task.purpose === 'template-trial' ? {revision:item.revision,source:item.source,manifest:item.manifest} : await projectTemplates.read(projectId,'owner',item.typeKey)
      a.equal(view.task.templateRef?.kind, view.task.purpose === 'template-trial' ? 'shared' : 'project')
      a.equal(view.task.templateRef?.manifestSha256, current.manifest.manifestSha256)
      a.equal(view.task.templateRef && 'version' in view.task.templateRef ? view.task.templateRef.version : undefined, view.task.purpose === 'template-trial' ? item.version : String(current.revision))
      a.equal(view.policy.configuration?.source, view.task.purpose === 'template-trial' ? undefined : source)
      a.equal(view.policy.configuration?.type.typeRevision, view.task.purpose === 'template-trial' ? undefined : current.revision)
      const ids = new Map(view.task.templateRef!.nodeMapping.map(node => [node.templateNodeId, node.nodeId]))
      a.deepEqual(view.flow.edges, item.manifest.edges.map(edge => ({ ...edge, from:ids.get(edge.from), to:ids.get(edge.to), ...(edge.condition ? { condition: { ...edge.condition, nodeId: ids.get(edge.condition.nodeId)! } } : {}) })))
    })
    await invoke('task.template.get', { scope }, async (a: Assertions, run) => { const saved = await run() as TaskTemplateRead; const fixed=view.task.purpose==='template-trial'?item:await projectTemplates.read(projectId,'owner',item.typeKey);a.equal(saved.template.source,fixed.source);a.equal(canonical(saved.template.manifest),canonical(fixed.manifest)) })
    const currentDefinition=view.task.purpose==='template-trial'?item.manifest:(await projectTemplates.read(projectId,'owner',item.typeKey)).manifest
    for (const node of currentDefinition.nodes) {
      const nodeId = view.task.templateRef!.nodeMapping.find(mapping => mapping.templateNodeId === node.id)!.nodeId
      await invoke('node.context.get', { scope:{...scope,nodeId} }, async (a: Assertions, run) => { const context = await run() as TaskNodeContext; a.equal(canonical(context.templateNode?.node),canonical(node)); a.equal(canonical(context.templateNode?.standard),canonical(currentDefinition.standards.find(standard => standard.id === node.standard.id && standard.version === node.standard.version))) })
    }
    return view
  }
  for (const item of initialTaskTemplates.filter(item => item.typeKey !== 'default')) {
    const taskId = item.typeKey === 'feature' ? taskB : randomUUID(), scope = {projectId:projectB,taskId}
    await invoke('task.create', { scope, operationId:`${item.typeKey}-${runId}`, input:{title:item.typeName,goal:'实现目标',scope:'实现范围',completionCriteria:'通过验收',typeKey:item.typeKey} }, async (a: Assertions, run) => { await run(); a.ok(true) })
    const created = await checkGraph(projectB, taskId, item)
    if (item.typeKey === 'feature') viewB = created
    const fixed = builtinTemplate(teamId, projectB, item.manifest.id, item.version)!, trialId = randomUUID()
    await invoke('task.create', { scope:{projectId:projectB,taskId:trialId}, operationId:`trial-${item.typeKey}-${runId}`, input:{...trialCreateInput(fixed,'试运行','测试目标与输入','测试完成标准','owner',item.typeKey,undefined,true),scope:'隔离试运行'} }, async (a: Assertions, run) => { await run(); a.ok(true) })
    let trial=await checkGraph(projectB, trialId, item)
    for(const [index,definition] of item.manifest.nodes.entries()){
      const node=trial.nodes.find(node=>node.nodeId===trial.task.templateRef!.nodeMapping.find(mapping=>mapping.templateNodeId===definition.id)!.nodeId)!
      const trialScope={projectId:projectB,taskId:trialId,nodeId:node.nodeId},resultId=`trial-result-${node.nodeId}`,final=index===trial.nodes.length-1
      const expected={taskRevision:trial.task.revision,nodeRevision:node.revision,roundId:node.round.roundId}
      await invoke('result.submit',{scope:trialScope,operationId:`trial-submit-${trialId}-${index}`,input:{resultId,roundId:node.round.roundId,text:'核对试运行成果',requirementRevision:1,flowRevision:1}},async(a:Assertions,run)=>{await run();a.ok(true)})
      const input={...(index===0?{analysisConfirmation:{flowRevision:1}}:{}),resultRefs:[{resultId,version:1}],reason:'核对试运行完成条件'}
      if(final)await invoke('node.complete',{scope:trialScope,operationId:`trial-unconfirmed-${trialId}`,expected,input},async(a:Assertions,run)=>{await a.rejects(run,/whole task goal/)},'error')
      await invoke('node.complete',{scope:trialScope,operationId:`trial-complete-${trialId}-${index}`,expected,input:{...input,...(final?{taskGoalAchieved:true}:{})}},async(a:Assertions,run)=>{await run();a.ok(true)})
      await invoke('task.view.get',{scope:{projectId:projectB,taskId:trialId}},async(a:Assertions,run)=>{trial=await run() as TaskView;a.equal(trial.task.status,final?'completed':'in-progress')})
    }
    await invoke('task.view.get', {scope:{projectId:projectB,taskId:trialId}}, async (a: Assertions, run) => { const trial = await run() as TaskView; a.equal(trial.task.purpose,'template-trial'); a.equal(trial.requirement.goal,'测试目标与输入'); a.equal(trial.requirement.completionCriteria,'测试完成标准') })
  }
  const snapshotId=randomUUID(),snapshotTrialId=randomUUID(),snapshotScope={projectId:projectB,taskId:snapshotTrialId}
  const candidateInput=trialCreateInput({snapshotId,manifest:feature.manifest},'候选草稿试运行','核对候选模板','留下结果','owner','default',undefined,true)
  await invoke('task.create',{scope:snapshotScope,operationId:`snapshot-${runId}`,input:candidateInput},async(a:Assertions,run)=>{const receipt=await run() as {data:{task:{typeName:string}}};a.equal(receipt.data.task.typeName,feature.manifest.title)})
  await invoke('task.view.get',{scope:snapshotScope},async(a:Assertions,run)=>{const value=await run() as TaskView;a.equal(value.task.templateRef?.kind,'draft-snapshot');a.equal(value.task.templateRef?.id,feature.manifest.id);a.equal(value.policy.configuration,undefined)})
  await invoke('task.create',{scope:{projectId:projectB,taskId:randomUUID()},operationId:`disabled-trial-${runId}`,input:{...candidateInput,templateRef:{...candidateInput.templateRef,manifestSha256:'0'.repeat(64)}}},async(a:Assertions,run)=>{await a.rejects(run,/fixed basis/)},'error')
  const featureNodeIds = feature.manifest.nodes.map(node => viewB.task.templateRef!.nodeMapping.find(mapping => mapping.templateNodeId === node.id)!.nodeId)
  const readB = async () => invoke('task.view.get', { scope:{projectId:projectB,taskId:taskB} }, async (a: Assertions, run) => { viewB = await run() as TaskView; a.equal(viewB.task.taskId,taskB) })
  const expectedB = (nodeId: string) => { const node = viewB.nodes.find(node => node.nodeId === nodeId)!; return {taskRevision:viewB.task.revision,nodeRevision:node.revision,roundId:node.round.roundId} }
  for (const nodeId of featureNodeIds.slice(1)) {
    await invoke('node.start', { scope:{projectId:projectB,taskId:taskB,nodeId}, operationId:`early-${nodeId}`, expected:expectedB(nodeId), input:{} }, async (a: Assertions, run) => { await a.rejects(run,(error:unknown) => (error as {code?:string}).code === 'conditions-unmet') }, 'error')
  }
  for (const [index,nodeId] of featureNodeIds.entries()) {
    const scope = {projectId:projectB,taskId:taskB,nodeId}, resultId = `result-${nodeId}`, final = index === featureNodeIds.length - 1
    await invoke('node.start', {scope,operationId:`start-${nodeId}`,expected:expectedB(nodeId),input:{}}, async (a: Assertions, run) => { await run(); a.ok(true) })
    await readB()
    await invoke('result.submit', {scope,operationId:`submit-${nodeId}`,input:{resultId,roundId:expectedB(nodeId).roundId,text:`完成${feature.manifest.nodes[index].title}`,requirementRevision:1,flowRevision:1}}, async (a: Assertions, run) => { await run(); a.ok(true) })
    await readB()
    const input = {...(index===0?{analysisConfirmation:{flowRevision:1}}:{}),resultRefs:[{resultId,version:1}],reason:'已核对本节点完成标准'}
    if (index === 0) {
      await invoke('node.complete', {scope,operationId:`analysis-missing-${runId}`,expected:expectedB(nodeId),input:{resultRefs:[{resultId,version:1}],reason:'仅写文本'}}, async (a: Assertions, run) => { await a.rejects(run,/显式确认当前后续流程/) }, 'error')
      await invoke('node.complete', {scope,operationId:`analysis-stale-${runId}`,expected:expectedB(nodeId),input:{analysisConfirmation:{flowRevision:2},resultRefs:[{resultId,version:1}],reason:'旧流程确认'}}, async (a: Assertions, run) => { await a.rejects(run,/后续流程已变化/) }, 'error')
    }
    if (final) await invoke('node.complete', {scope,operationId:`unconfirmed-${nodeId}`,expected:expectedB(nodeId),input}, async (a: Assertions, run) => { await a.rejects(run,/whole task goal/) }, 'error')
    await invoke('node.complete', {scope,operationId:`complete-${nodeId}`,expected:expectedB(nodeId),input:{...input,...(final ? {taskGoalAchieved:true} : {})}}, async (a: Assertions, run) => { await run(); a.ok(true) })
    await invoke('task.view.get', {scope:{projectId:projectB,taskId:taskB}}, async (a: Assertions, run) => { viewB = await run() as TaskView; a.equal(viewB.nodes.find(node => node.nodeId === nodeId)!.round.state,'completed'); a.equal(viewB.task.status,final ? 'completed' : 'in-progress') })
  }
  const priorFeature = await projectTemplates.read(projectB,'owner','feature')
  const revised = JSON.parse(priorFeature.source); revised.title = '需求交付'
  await projectTemplates.publish(projectB,'owner',{source:JSON.stringify(revised),expectedRevision:priorFeature.revision})
  const upgradedTaskId = randomUUID()
  await invoke('task.create', {scope:{projectId:projectB,taskId:upgradedTaskId},operationId:`upgraded-task-${runId}`,input:{title:'新版项目任务',goal:'实现',completionCriteria:'验收',templateId:'feature'}}, async (a: Assertions, run) => {await run();a.ok(true)})
  await checkGraph(projectB,upgradedTaskId,feature)
  await invoke('task.view.get',{scope:{projectId:projectB,taskId:taskB}},async(a:Assertions,run)=>{const oldView=await run() as TaskView;a.equal(oldView.task.templateRef?.kind === 'project' && oldView.task.templateRef.version,'1');a.equal(oldView.task.displayTypeName,'需求交付')})
  await projectTemplates.softDelete(projectB,'owner',{templateId:'feature',clearDefault:true})
  await invoke('task.create', { scope: { projectId: projectB, taskId: randomUUID() }, operationId: `disabled-${runId}`, input: { title: '工作', goal: '完成事项', scope: '本任务事项', completionCriteria: '有结果' } }, async (a: Assertions, run) => { await a.rejects(run, /默认任务模板/) }, 'error')
  await invoke('task.view.get', { scope: { projectId: projectB, taskId: taskB } }, async (a: Assertions, run: () => Promise<unknown>) => { const result = await run() as TaskView; a.equal(result.nodes.length,3); a.equal(result.task.status,'completed') })
  await invoke('task.create', { scope: { projectId: projectA, taskId: randomUUID() }, operationId: `unaffected-${runId}`, input: { title: '另一工作', goal: '完成事项', scope: '本任务事项', completionCriteria: '有结果' } }, async (a: Assertions, run: () => Promise<unknown>) => { await run(); a.ok(true) })
})

flowTest('rich task flows persist scoped requirements, enforce dependencies and protect template trials', {category:'business',timeout:120000}, async (flow,t) => {
  const fixture=await startTeamCollabDatabase(), carrier=observedTestContext('task-kernel-rich-service')
  const directory=await mkdtemp(join(tmpdir(),'task-rich-storage-'))
  const gateway=new PluginObjectStorageGateway({schemaVersion:1,stores:{local:{provider:'fs',root:join(directory,'objects'),basePrefix:'task-rich/'}},bindings:{'team-collaboration-server':{store:'local',permissions:['upload','download','stat'],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60}}})
  t.after(async()=>{await carrier.context.fiber.dispose();await gateway.close();await fixture.close();await rm(directory,{recursive:true,force:true})})
  const target=await gateway.provision('team-collaboration-server',{permissions:['upload','download','stat'],maxUploadBytes:20*1024*1024,maxAccessTtlSeconds:60})
  let sequence=0
  const storageCall=async <T>(method:string,input:unknown):Promise<T>=>{const result=await target.handle(++sequence,method,[input]);if(result.ok===false)throw new ObjectStorageError(result.error.code,result.error.message);return result.value as T}
  const objectStorage:PluginObjectStorage={limits:target.limits,createUploadAccess:input=>storageCall('storage.createUploadAccess',input),createDownloadAccess:input=>storageCall('storage.createDownloadAccess',input),stat:input=>storageCall('storage.stat',input),delete:input=>storageCall('storage.delete',input)}
  Object.assign(globalThis,{BUNDLE_VERSION:'1.0.0',TASK_DELIVERY_GUIDANCE:await builtinSkillGuidance('teams-collaboration'),RELEASE_TRACKING_GUIDANCE_BUNDLE:await loadPackedReleaseGuidance('1.0.0')})
  const {default:setup}=await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context,{database:fixture.database,dataDir:directory,objectStorage})
  const service=carrier.context.get('team-collaboration-server') as {call(input:unknown,principal:unknown,peer:unknown):Promise<unknown>}
  const projectId='rich-flow-project-'+randomUUID(), taskId=randomUUID(), trialId=randomUUID(), trialOperation=`trial-${trialId}`
  const digest='a'.repeat(64), standard={id:'standard',version:'1.0.0',purpose:'work',roles:{responsible:[],participants:[],confirmers:[]},inputs:{goal:{type:'string',required:true,description:'task goal'}},outputs:{result:{type:'string',required:true,description:'result'}},configuration:{mode:{type:'string',required:true,description:'mode'}},guidance:['Do work'],completion:['Review'],confirmation:['Confirm'],display:{icon:'',fields:[]}}
  const manifest={schemaVersion:1,id:'template',title:'Template',taskTypes:['feature'],standards:[standard],nodes:[{id:'first',title:'First',standard:{id:'standard',version:'1.0.0'},configuration:{mode:'careful'},join:'all',inputs:{goal:{kind:'task',field:'goal'}}},{id:'second',title:'Second',standard:{id:'standard',version:'1.0.0'},configuration:{mode:'careful'},join:'any',inputs:{goal:{kind:'task',field:'goal'}}}],edges:[{id:'template-edge',from:'first',to:'second',kind:'dependency',label:'requires'}],source:{language:'collaboration-ts-v1',sha256:'b'.repeat(64)},manifestSha256:digest}
  const published={contractVersion:1,projectId,teamId:'team',template:{id:'template',version:'1.0.0'},revision:1,source:'fixture source',manifest,publishedBy:'owner',publishedAt:'2026-01-01T00:00:00Z'}
  const testTeam = `rich-team-${taskId}`, shared = new Map<string, any>()
  published.teamId = testTeam
  const names: Record<string,string> = { default:'通用任务', feature:'功能开发', bug:'问题修复' }
  const defaults = initialTaskTemplates.map(item => ({ id:item.typeKey, name:names[item.typeKey]!, template:{ id:item.manifest.id, version:item.version, manifestSha256:item.manifest.manifestSha256 } }))
  const peer=(subject:string,member=true,provider=true)=>async (component:string,raw:unknown)=>{
    const input=raw as {action:string;memberIds?:string[];userIds?:string[]}
    if(component==='account-access-server' && input.action==='lookup-employees')return input.userIds!.map(id=>({id,username:id==='owner'?'Task Owner':id}))
    if (component==='project-management-server' && input.action==='project.access.resolve') return {contractVersion:1,subject,projectId,projectRevision:1,teamId:testTeam,membershipRevision:member?1:0,businessOwnerId:'owner',visibility:'public',access:member?'member':'public',rolesRevision:0,roleIds:!member?[]:subject==='owner'?['owner']:['member'],capabilities:!member?[]:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:member,manage:member&&subject==='owner',loadContext:member}}
    if (component==='project-management-server' && input.action==='project.members.check') return {contractVersion:1,subject,projectId,projectRevision:1,membershipRevision:1,members:input.memberIds!.map(userId=>({userId,eligible:true}))}
    if (component==='project-blueprint-server' && input.action==='project.blueprint.get') return {contractVersion:1,subject,projectId,blueprint:null,permissions:{read:true,publish:false}}
    if (component==='collaboration-workflow-server' && !provider) throw Object.assign(new Error('provider unavailable'),{code:'INCOMPATIBLE_DEPENDENCY'})
    if (component==='collaboration-workflow-server' && input.action==='project.template.read') {const value=shared.get((raw as any).templateId);return {...value,id:(raw as any).templateId,projectId,revision:1,deletedAt:null}}
    if (component==='collaboration-workflow-server' && input.action==='project.template.list') return {contractVersion:1,projectId,templates:[...shared.entries()].map(([id,value])=>({projectId,id,title:value.manifest.title,latestRevision:1,manifestSha256:digest,isDefault:false,deletedAt:null,updatedBy:'owner',updatedAt:'2026-01-01T00:00:00Z'}))}
    if (component==='collaboration-workflow-server' && input.action==='shared.template.read') return shared.get((raw as any).template.id)
    if (component==='collaboration-workflow-server' && input.action==='template.read') return published
    if (component==='collaboration-workflow-server' && input.action==='definition.validate') return {valid:true,diagnostics:[],manifest:(raw as any).manifest}
    throw new Error('unexpected provider action')
  }
  const schemas = new Ajv({ allErrors: true })
  const outputDocs = Object.assign({}, ...taskKernelCliContributions.map(item => item.documentation?.actions))
  const invoke=async <T>(action:string,scope:Record<string,string>,extra:Record<string,unknown>,terminal:'ok'|'error',inspect:(a:Assertions,run:()=>Promise<T>)=>Promise<void>,subject='owner',member=true,provider=true) => {
    const taskInput = extra.input as any
    if (action === 'task.create' && taskInput?.flow && !taskInput.templateRef) {
      const id = `rich.${scope.taskId}`, flow = normalizeFlow(taskInput.flow.nodes, taskInput.flow.edges)
      const standards = flow.nodes.map(n => ({...standard,id:`standard.${n.nodeId}`,guidance:n.instructions ? [n.instructions] : [],completion:[],confirmation:[],inputs:{},outputs:{}}))
      const fixed = {...manifest,id,standards,nodes:flow.nodes.map(n=>({id:n.nodeId,title:n.title,standard:{id:`standard.${n.nodeId}`,version:'1.0.0'},configuration:{},join:n.join,inputs:{}})),edges:flow.edges,manifestSha256:digest}
      shared.set(id,{contractVersion:1,template:{id,version:'1.0.0'},revision:1,ownerId:'owner',source:'fixture source',manifest:fixed,publishedAt:'2026-01-01T00:00:00Z'})
      extra = {...extra,input:{...taskInput,templateRef:{kind:'project',id,version:'1',manifestSha256:digest,nodeMapping:flow.nodes.map(n=>({templateNodeId:n.nodeId,nodeId:n.nodeId}))}}}
      delete (extra.input as any).typeKey
    }
    const command={contractVersion:1,action,scope,...extra}
    await observedOperation(flow,()=>carrier.records,{name:`collab.task.${action}`,componentId:'team-collaboration-server',terminal},async (a:Assertions)=>inspect(a,async()=>{const value=await service.call(command,{subject},peer(subject,member,provider)) as T; const doc=outputDocs[action]; if(doc){const valid=schemas.validate(doc.outputSchema,{status:'ok',value}); a.equal(valid,true,`${action}: ${schemas.errorsText()}`)} return value}))
  }
  const scope={projectId,taskId}, node=(id:string)=>({...scope,nodeId:id})
  const richNodes=[{nodeId:'a',title:'Analysis',required:true,ownerId:'owner',instructions:'Analyze'}, {nodeId:'b',title:'Build',required:true,ownerId:'owner'}, {nodeId:'c',title:'Condition',required:true,ownerId:'owner'}]
  const edges=[{from:'a',to:'b',kind:'dependency'}, {from:'b',to:'c',kind:'conditional',condition:{nodeId:'b',output:'ok',equals:true}}]
  await invoke('task.create',scope,{operationId:`create-${taskId}`,input:{title:'Rich task',goal:'Goal',scope:'Explicit scope',completionCriteria:'Criteria',typeKey:'feature',flow:{nodes:richNodes,edges}}},'ok',async(a:Assertions,run)=>{const receipt=await run() as any;a.equal(receipt.data.task.typeKey,`rich.${taskId}`);a.equal(receipt.data.task.status,'not-started')})
  await invoke('task.list',{projectId},{input:{limit:20,query:'RICH',status:'not-started',ownerId:'owner'}},'ok',async(a:Assertions,run)=>{const page=await run() as any;a.deepEqual(page.tasks.map((item:any)=>item.taskId),[taskId])})
  let nodeCursor:string
  await invoke('node.list',scope,{input:{limit:1}},'ok',async(a:Assertions,run)=>{const page=await run() as any;a.equal(page.nodes[0].nodeId,'a');a.equal(page.hasMore,true);nodeCursor=page.nextCursor})
  await invoke('node.list',scope,{input:{limit:1,cursor:nodeCursor!}},'ok',async(a:Assertions,run)=>{const page=await run() as any;a.equal(page.nodes[0].nodeId,'b');a.equal(page.hasMore,true)})
  await invoke('node.list',scope,{input:{limit:20,query:'BUILD',state:'pending',ownerId:'owner'}},'ok',async(a:Assertions,run)=>{const page=await run() as any;a.deepEqual(page.nodes.map((item:any)=>item.nodeId),['b'])})
  await invoke('node.list',scope,{input:{limit:1,cursor:nodeCursor!,query:'BUILD'}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='snapshot-required')})
  let view:any
  await invoke('task.view.get',scope,{},'ok',async(a:Assertions,run)=>{view=await run();a.equal(view.requirement.scope,'Explicit scope');a.equal(view.nodes.length,3);a.equal(view.flow.edges.length,2);a.equal(view.flow.nodes.find((n:any)=>n.nodeId==='a').instructions,'Analyze')})
  const nodeARound = view.nodes.find((item:any)=>item.nodeId==='a').round.roundId
  await invoke('progress.append',node('a'),{operationId:`context-progress-${taskId}`,input:{entryId:'context-progress',roundId:nodeARound,text:'Shared progress',requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  await invoke('node.context.get',node('a'),{},'ok',async(a:Assertions,run)=>{const context=await run() as any;a.equal(context.work.recentProgress[0].text,'Shared progress');a.equal(context.work.permissions.nodeDecision,false);a.equal(context.work.permissions.contribute,true);a.deepEqual(context.work.sourceLinks,[]);a.deepEqual(context.work.materials,[])},'member')
  await invoke('task.context.get',scope,{},'ok',async(a:Assertions,run)=>{const context=await run() as any;a.equal(context.work.permissions.manage,true);a.equal(context.work.permissions.nodeDecision,null);a.equal(context.work.recentProgress[0].id,'context-progress')})
  await invoke('task.summary.get',scope,{},'ok',async(a:Assertions,run)=>{const summary=await run() as any;a.equal(summary.task.status,'not-started');a.equal(summary.task.ownerId,'owner');a.equal(summary.people.find((p:any)=>p.id==='owner').username,'Task Owner');a.equal(summary.nodes.length,3);a.equal(summary.recentProgress[0].text,'Shared progress');a.equal(summary.permissions.manage,false);a.equal(Object.hasOwn(summary,'flow'),false);a.equal(Object.hasOwn(summary,'requirement'),false)},'member')
  await invoke('task.summary.get',scope,{},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {status?:number}).status===403)},'outsider',false)
  for(let i=0;i<6;i++)await invoke('progress.append',node('a'),{operationId:`summary-${taskId}-${i}`,input:{entryId:`summary-${i}`,roundId:nodeARound,text:`Recent update ${i}`,requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  await invoke('task.summary.get',scope,{},'ok',async(a:Assertions,run)=>{const summary=await run() as any;a.equal(summary.recentProgress.length,5);a.equal(summary.progressHasMore,true);a.equal(summary.recentProgress[0].text,'Recent update 5');a.equal(summary.recentProgress[4].text,'Recent update 1')})
  const detailedProgress='Detailed business progress '.repeat(80)
  await invoke('progress.append',node('a'),{operationId:`summary-long-${taskId}`,input:{entryId:'summary-long',roundId:nodeARound,text:detailedProgress,requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  await invoke('task.summary.get',scope,{},'ok',async(a:Assertions,run)=>{const summary=await run() as any;a.equal(summary.recentProgress[0].text,detailedProgress.slice(0,320));a.equal(summary.recentProgress[0].textTruncated,true);a.ok(Buffer.byteLength(JSON.stringify(summary))<12000)})
  await invoke('content.get',scope,{input:{kind:'progress',id:'summary-long',version:1}},'ok',async(a:Assertions,run)=>{const content=await run() as any;a.equal(content.content.body.text,detailedProgress)})
  const n=(id:string)=>view.nodes.find((item:any)=>item.nodeId===id), expected=(id:string)=>({taskRevision:view.task.revision,nodeRevision:n(id).revision,roundId:n(id).round.roundId})
  await invoke('node.start',node('b'),{operationId:`early-${taskId}`,expected:expected('b'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  await invoke('node.start',node('c'),{operationId:`condition-${taskId}`,expected:expected('c'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='confirmation-required')})
  await invoke('result.submit',node('a'),{operationId:`result-a-${taskId}`,input:{resultId:'result-a',roundId:n('a').round.roundId,text:'Result A',requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  await invoke('node.complete',node('a'),{operationId:`complete-a-${taskId}`,expected:expected('a'),input:{resultRefs:[{resultId:'result-a',version:1}],reason:'Reviewed'}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'completed')})
  await invoke('node.start',node('b'),{operationId:`start-b-${taskId}`,expected:expected('b'),input:{}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'in-progress')})
  await invoke('task.view.get',scope,{},'ok',async(a:Assertions,run)=>{view=await run();a.equal(view.task.status,'in-progress')})
  await invoke('result.submit',node('b'),{operationId:`result-b-${taskId}`,input:{resultId:'result-b',roundId:n('b').round.roundId,text:'Result B',requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
  await invoke('node.complete',node('b'),{operationId:`complete-b-${taskId}`,expected:expected('b'),input:{resultRefs:[{resultId:'result-b',version:1}],reason:'Reviewed'}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.status,'in-progress')})
  await invoke('task.view.get',scope,{},'ok',async(a:Assertions,run)=>{view=await run();a.equal(n('b').round.state,'completed')})
  await invoke('node.reopen',node('a'),{operationId:`reopen-a-${taskId}`,expected:expected('a'),input:{reason:'Redo upstream'}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  const expectedNodes=view.nodes.map((item:any)=>({nodeId:item.nodeId,nodeRevision:item.revision,roundId:item.round.roundId}))
  await invoke('task.requirements.apply',scope,{operationId:`requirements-missing-impacts-${taskId}`,expected:{taskRevision:view.task.revision},input:{goal:'New goal',scope:'New scope',completionCriteria:'New criteria',reason:'Reassess',expectedNodes}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string;message?:string}).code==='conditions-unmet' && /missing: a, b/.test((error as Error).message))})
  await invoke('task.requirements.apply',scope,{operationId:`requirements-extra-impact-${taskId}`,expected:{taskRevision:view.task.revision},input:{goal:'New goal',scope:'New scope',completionCriteria:'New criteria',reason:'Reassess',expectedNodes,impacts:[{nodeId:'a',impact:'keep'},{nodeId:'b',impact:'keep'},{nodeId:'c',impact:'recheck'}]}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string;message?:string}).code==='conditions-unmet' && /unexpected non-completed node\(s\): c/.test((error as Error).message))})
  await invoke('task.requirements.apply',scope,{operationId:`requirements-${taskId}`,expected:{taskRevision:view.task.revision},input:{goal:'New goal',scope:'New scope',completionCriteria:'New criteria',reason:'Reassess',expectedNodes,impacts:[{nodeId:'a',impact:'new-round'},{nodeId:'b',impact:'new-round'}]}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.status,'in-progress')})
  await invoke('task.requirements.get',scope,{input:{}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).requirement.scope,'New scope')})
  const anyId=randomUUID(), anyScope={projectId,taskId:anyId}, anyNode=(nodeId:string)=>({...anyScope,nodeId})
  await invoke('task.create',anyScope,{operationId:`any-create-${anyId}`,input:{title:'Any join',goal:'Exercise evidence',completionCriteria:'Review',flow:{nodes:[{nodeId:'a',title:'A',required:true,ownerId:'owner'},{nodeId:'b',title:'B',required:true,ownerId:'owner'},{nodeId:'join',title:'Join',required:true,ownerId:'owner',join:'any'},{nodeId:'hold',title:'Hold',required:true,ownerId:'owner'}],edges:[{id:'a-join',from:'a',to:'join',kind:'dependency'},{id:'b-join',from:'b',to:'join',kind:'dependency'}]}}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.status,'not-started')})
  let anyView:any
  await invoke('task.view.get',anyScope,{},'ok',async(a:Assertions,run)=>{anyView=await run();a.equal(anyView.flow.nodes.find((item:any)=>item.nodeId==='join').join,'any')})
  const anyBasis=anyView.nodes.map((item:any)=>({nodeId:item.nodeId,nodeRevision:item.revision,roundId:item.round.roundId}))
  await invoke('task.requirements.apply',anyScope,{operationId:`any-req-extra-${anyId}`,expected:{taskRevision:anyView.task.revision},input:{goal:'Exercise evidence',scope:'Clarified scope',completionCriteria:'Review',reason:'Fill scope',expectedNodes:anyBasis,impacts:[{nodeId:'a',impact:'recheck'}]}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string;message?:string}).code==='conditions-unmet' && /must be omitted or \[\]/.test((error as Error).message))})
  await invoke('task.requirements.apply',anyScope,{operationId:`any-req-omit-${anyId}`,expected:{taskRevision:anyView.task.revision},input:{goal:'Exercise evidence',scope:'Clarified scope',completionCriteria:'Review',reason:'Fill scope',expectedNodes:anyBasis}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.requirementRevision,2)})
  await invoke('task.view.get',anyScope,{},'ok',async(a:Assertions,run)=>{anyView=await run();a.equal(anyView.requirement.scope,'Clarified scope')})
  const anyCurrent=(id:string)=>anyView.nodes.find((item:any)=>item.nodeId===id)
  const anyExpected=(id:string)=>({taskRevision:anyView.task.revision,nodeRevision:anyCurrent(id).revision,roundId:anyCurrent(id).round.roundId})
  await invoke('node.start',anyNode('join'),{operationId:`any-early-${anyId}`,expected:anyExpected('join'),input:{}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  for (const id of ['a','join','b']) {
    await invoke('result.submit',anyNode(id),{operationId:`any-result-${id}-${anyId}`,input:{resultId:`result-${id}`,roundId:anyCurrent(id).round.roundId,text:`Result ${id}`,requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
    await invoke('node.complete',anyNode(id),{operationId:`any-complete-${id}-${anyId}`,expected:anyExpected(id),input:{resultRefs:[{resultId:`result-${id}`,version:1}],reason:'Reviewed'}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'completed')})
    await invoke('task.view.get',anyScope,{},'ok',async(a:Assertions,run)=>{anyView=await run();a.equal(anyView.task.status,'in-progress')})
  }
  await invoke('task.decision.get',anyScope,{input:{decisionId:anyCurrent('join').round.decisionId}},'ok',async(a:Assertions,run)=>{const result=await run() as any;a.deepEqual(result.decision.body.dependencyChecks.map((item:any)=>item.sourceNodeId),['a'])})
  await invoke('node.reopen',anyNode('a'),{operationId:`any-reopen-a-${anyId}`,expected:anyExpected('a'),input:{reason:'Redo A'}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  const multiId=randomUUID(), multiScope={projectId,taskId:multiId}, multiNode=(nodeId:string)=>({...multiScope,nodeId})
  await invoke('task.create',multiScope,{operationId:`multi-create-${multiId}`,input:{title:'Multiple any candidates',goal:'Preserve evidence',completionCriteria:'Review',flow:{nodes:[{nodeId:'a',title:'A',required:true,ownerId:'owner'},{nodeId:'b',title:'B',required:true,ownerId:'owner'},{nodeId:'join',title:'Join',required:true,ownerId:'owner',join:'any'},{nodeId:'hold',title:'Hold',required:true,ownerId:'owner'}],edges:[{id:'a-join',from:'a',to:'join',kind:'dependency'},{id:'b-join',from:'b',to:'join',kind:'dependency'}]}}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.status,'not-started')})
  let multiView:any
  await invoke('task.view.get',multiScope,{},'ok',async(a:Assertions,run)=>{multiView=await run();a.equal(multiView.nodes.length,4)})
  const multiCurrent=(id:string)=>multiView.nodes.find((item:any)=>item.nodeId===id)
  const multiExpected=(id:string)=>({taskRevision:multiView.task.revision,nodeRevision:multiCurrent(id).revision,roundId:multiCurrent(id).round.roundId})
  for (const id of ['a','b','join']) {
    await invoke('result.submit',multiNode(id),{operationId:`multi-result-${id}-${multiId}`,input:{resultId:`result-${id}`,roundId:multiCurrent(id).round.roundId,text:`Result ${id}`,requirementRevision:1,flowRevision:1}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).state,'committed')})
    await invoke('node.complete',multiNode(id),{operationId:`multi-complete-${id}-${multiId}`,expected:multiExpected(id),input:{resultRefs:[{resultId:`result-${id}`,version:1}],reason:'Reviewed'}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.node.round.state,'completed')})
    await invoke('task.view.get',multiScope,{},'ok',async(a:Assertions,run)=>{multiView=await run();a.equal(multiView.task.status,'in-progress')})
  }
  await invoke('task.decision.get',multiScope,{input:{decisionId:multiCurrent('join').round.decisionId}},'ok',async(a:Assertions,run)=>{const result=await run() as any;a.deepEqual(result.decision.body.dependencyChecks.map((item:any)=>item.sourceNodeId),['a','b'])})
  await invoke('node.reopen',multiNode('b'),{operationId:`multi-reopen-b-${multiId}`,expected:multiExpected('b'),input:{reason:'Redo B'}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='conditions-unmet')})
  const trialScope={projectId,taskId:trialId}, trialInput={title:'Trial',goal:'Validate',completionCriteria:'Review',purpose:'template-trial',trialBasis:{participantIds:['owner'],materials:['trial input'],directory:null},typeKey:'feature',templateRef:{id:'template',version:'1.0.0',manifestSha256:digest,nodeMapping:[{templateNodeId:'first',nodeId:'task-first'},{templateNodeId:'second',nodeId:'task-second'}]},flow:{nodes:[{nodeId:'task-first',title:'First',required:true},{nodeId:'task-second',title:'Second',required:true}],edges:[{id:'template-edge',from:'task-first',to:'task-second',kind:'dependency',label:'requires'}]}}
  await invoke('task.create',trialScope,{operationId:trialOperation,input:trialInput},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {code?:string}).code==='dependency-unavailable')},'owner',true,false)
  await invoke('operation.get',{projectId},{input:{operationId:trialOperation}},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {status?:number}).status===404)})
  await invoke('task.create',trialScope,{operationId:trialOperation,input:trialInput},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).data.task.purpose,'template-trial')})
  await invoke('task.template.get',trialScope,{},'ok',async(a:Assertions,run)=>{const result=await run() as any;a.equal(result.template.manifest.manifestSha256,digest);a.equal(result.template.source,'fixture source')})
  await invoke('node.context.get',{...trialScope,nodeId:'task-second'},{},'ok',async(a:Assertions,run)=>{const result=await run() as any;a.deepEqual(result.trialBasis,trialInput.trialBasis);a.equal(result.templateNode.node.join,'any');a.deepEqual(result.templateNode.node.configuration,{mode:'careful'});a.deepEqual(result.templateNode.node.inputs,{goal:{kind:'task',field:'goal'}});a.equal(result.templateNode.standard.outputs.result.required,true);a.equal(result.flow.nodes.find((item:any)=>item.nodeId==='task-second').join,'any')},'owner',true,false)
  await invoke('task.list',{projectId},{input:{limit:100}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).tasks.some((item:any)=>item.taskId===trialId),false)})
  await invoke('task.list',{projectId},{input:{limit:100,purpose:'template-trial'}},'ok',async(a:Assertions,run)=>{a.equal((await run() as any).tasks.some((item:any)=>item.taskId===trialId),true)})
  await invoke('task.view.get',trialScope,{},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {status?:number}).status===404)},'visitor',false)
  await invoke('task.template.get',trialScope,{},'error',async(a:Assertions,run)=>{await a.rejects(run,(error:unknown)=>(error as {status?:number}).status===403)},'visitor',false)
})

flowTest('task list summaries expose current required work and actual results before opening details', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const fixture = await startTeamCollabDatabase(), carrier = observedTestContext('task-list-summary')
  const directory = await mkdtemp(join(tmpdir(), 'task-list-summary-'))
  const gateway = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { local: { provider: 'fs', root: join(directory, 'objects'), basePrefix: 'summary/' } }, bindings: { 'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 } } })
  t.after(async () => { await carrier.context.fiber.dispose(); await gateway.close(); await fixture.close(); await rm(directory, { recursive: true, force: true }) })
  const target = await gateway.provision('team-collaboration-server', { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 })
  let storageSequence = 0
  const storageCall = async <T>(method: string, input: unknown): Promise<T> => { const result = await target.handle(++storageSequence, method, [input]); if (result.ok === false) throw new ObjectStorageError(result.error.code, result.error.message); return result.value as T }
  const objectStorage: PluginObjectStorage = { limits: target.limits, createUploadAccess: input => storageCall('storage.createUploadAccess', input), createDownloadAccess: input => storageCall('storage.createDownloadAccess', input), stat: input => storageCall('storage.stat', input), delete: input => storageCall('storage.delete', input) }
  type Query = { sql: string; params?: unknown[] }
  let captured: Query[] | undefined
  const database: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
    query: async (sql, params, options) => { captured?.push({ sql, params }); return fixture.database.query(sql, params, options) },
    transaction: (body, options) => fixture.database.transaction(tx => body({ dialect: 'postgres', schema: 'team_collaboration', query: async (sql, params) => { captured?.push({ sql, params }); return tx.query(sql, params) } }), options),
  }
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0', TASK_DELIVERY_GUIDANCE: await builtinSkillGuidance('teams-collaboration'), RELEASE_TRACKING_GUIDANCE_BUNDLE: await loadPackedReleaseGuidance('1.0.0') })
  const { default: setup } = await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context, { database, dataDir: directory, objectStorage })
  const service = carrier.context.get('team-collaboration-server') as { call(input: unknown, principal: unknown, peer: unknown): Promise<unknown> }
  const id = randomUUID(), projectId = `summary-${id}`, teamId = `summary-team-${id}`, taskId = `${id}-a`, taskIds = [taskId, `${id}-b`, `${id}-c`]
  const configuration = await configuredTaskFixture(fixture.database, teamId)
  const scope = { projectId, taskId }, nodeScope = (nodeId: string) => ({ ...scope, nodeId })
  const peer = (subject: string, member: boolean) => async (component: string, raw: unknown) => {
    const input = raw as { action: string; memberIds?: string[]; userIds?: string[] }
    if (component === 'account-access-server' && input.action === 'lookup-employees') return input.userIds!.map(id => ({ id, username: id }))
    if (component === 'project-management-server' && input.action === 'project.access.resolve') return { contractVersion: 1, subject, projectId, projectRevision: 1, teamId, membershipRevision: member ? 1 : 0, businessOwnerId: 'owner', visibility: 'public', access: member ? 'member' : 'public', rolesRevision: 0, roleIds: !member ? [] : subject === 'owner' ? ['owner'] : ['member'], capabilities: !member ? [] : subject === 'owner' ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'], permissions: { read: true, contribute: member, manage: member && subject === 'owner', loadContext: member } }
    if (component === 'project-management-server' && input.action === 'project.members.check') return { contractVersion: 1, subject, projectId, projectRevision: 1, membershipRevision: 1, members: input.memberIds!.map(userId => ({ userId, eligible: true })) }
    if (component === 'project-blueprint-server' && input.action === 'project.blueprint.get') return { contractVersion: 1, subject, projectId, blueprint: null, permissions: { read: true, publish: false } }
    if (component === 'collaboration-workflow-server') return configuration.peer(raw)
    throw new Error(`unexpected provider action ${component}:${input.action}`)
  }
  const invoke = <T>(action: string, targetScope: Record<string, string>, extra: Record<string, unknown>, inspect: (a: Assertions, run: () => Promise<T>) => Promise<T>, subject = 'owner', member = true) =>
    observedOperation(flow, () => carrier.records, { name: `collab.task.${action}`, componentId: 'team-collaboration-server', terminal: 'ok' }, (a: Assertions) => inspect(a, () => service.call({ contractVersion: 1, action, scope: targetScope, ...extra }, { subject }, peer(subject, member)) as Promise<T>))
  const write = (action: string, targetScope: Record<string, string>, extra: Record<string, unknown>, subject = 'owner') => invoke<TaskReceipt>(action, targetScope, extra, async (a: Assertions, run) => { const receipt = await run(); a.equal(receipt.state, 'committed'); return receipt }, subject)
  const list = (input: Record<string, unknown>, inspect: (a: Assertions, page: TaskListPage, queries: Query[]) => void, subject = 'owner', member = true) =>
    invoke<TaskListPage>('task.list', { projectId }, { input }, async (a: Assertions, run) => {
      const queries: Query[] = []; captured = queries
      let page: TaskListPage
      try { page = await run() } finally { captured = undefined }
      a.equal(page.contractVersion, 1); inspect(a, page, queries); return page
    }, subject, member)
  const nodes = ['work', 'retire', 'skip', 'hold', 'optional'].map(nodeId => ({ nodeId, title: nodeId, required: true, ownerId: 'owner' }))
  const edges = [{ id: 'work-skip', from: 'work', to: 'skip', kind: 'conditional', condition: { nodeId: 'work', output: 'needed', equals: true } }]
  for (const currentId of taskIds) await write('task.create', { projectId, taskId: currentId }, { operationId: `create-${currentId}`, input: configuration.prepare(currentId, { title: 'Summary task', goal: 'Work', completionCriteria: 'Review', flow: { nodes: currentId === taskId ? nodes : [nodes[0]], edges: currentId === taskId ? edges : [] } }) })
  const initial: TaskListSummary = { activeRequiredNodeCount: 5, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 }
  let singleQueryCount = 0
  const first = await list({ limit: 1 }, (a: Assertions, page, queries) => {
    a.deepEqual(page.tasks.map(task => task.taskId), [taskId]); a.deepEqual(page.tasks[0].summary, initial)
    a.equal(page.hasMore, true); a.equal(typeof page.nextCursor, 'string')
    singleQueryCount = queries.length; a.ok(singleQueryCount <= 3, 'one page has a constant query budget')
    a.deepEqual(queries.filter(query => Array.isArray(query.params?.[0])).map(query => query.params![0]), [[taskId]], 'aggregate excludes lookahead tasks')
    a.equal(queries.some(query => /\bbody\b(?!\s*->)/i.test(query.sql.split(/\bFROM\b/i)[0])), false, 'list projects bounded current requirement fields and never retrieves a full content/version body'); a.ok(page.tasks.every(task=>typeof task.descriptionSummary==='string'&&task.descriptionSummary.length<=320))
  })
  await list({ limit: 3 }, (a: Assertions, page, queries) => {
    a.deepEqual(page.tasks.map(task => task.taskId), taskIds); a.equal(page.hasMore, false); a.equal(page.nextCursor, null)
    a.equal(queries.length, singleQueryCount, 'page size does not add per-task queries')
    a.deepEqual(page.tasks.slice(1).map(task => task.summary.activeRequiredNodeCount), [1, 1])
  })
  await list({ limit: 1, cursor: first.nextCursor! }, (a: Assertions, page) => { a.deepEqual(page.tasks.map(task => task.taskId), [taskIds[1]]); a.equal(page.tasks[0].summary.activeRequiredNodeCount, 1) })
  await list({ limit: 3, query: 'absent' }, (a: Assertions, page) => { a.deepEqual(page.tasks, []); a.equal(page.hasMore, false); a.equal(page.nextCursor, null) })
  let view!: TaskView
  const refresh = async () => { view = await invoke<TaskView>('task.view.get', scope, {}, async (a: Assertions, run) => { const value = await run(); a.equal(value.task.taskId, taskId); return value }) }
  await refresh()
  await write('task.flow.apply', scope, { operationId: `optional-flow-${id}`, expected: { taskRevision: view.task.revision }, input: { nodes: view.flow.nodes.map(node => ({ ...node, required: node.nodeId !== 'optional' })), edges: view.flow.edges, reason: 'Make the optional step explicit', expectedNodes: view.nodes.map(node => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })) } }); await refresh()
  const empty = { ...initial, activeRequiredNodeCount: 4 }
  const current = (nodeId: string) => view.nodes.find(node => node.nodeId === nodeId)!
  const expected = (nodeId: string) => ({ taskRevision: view.task.revision, nodeRevision: current(nodeId).revision, roundId: current(nodeId).round.roundId })
  const content = (nodeId: string, resultId: string) => ({ operationId: `result-${resultId}-${id}`, input: { resultId, roundId: current(nodeId).round.roundId, text: `Actual result ${resultId}`, requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision } })
  const assertSummary = async (summary: TaskListSummary) => {
    const page = await list({ limit: 1 }, (a: Assertions, result) => { a.deepEqual(result.tasks[0].summary, summary) })
    await invoke<TaskView>('task.view.get', scope, {}, async (a: Assertions, run) => {
      const value = await run(); a.deepEqual(value.summary, summary); a.equal(value.readSequence, page.tasks[0].readSequence); return value
    })
    return page
  }
  await write('progress.append', nodeScope('work'), { operationId: `node-progress-${id}`, input: { entryId: 'node-progress', roundId: current('work').round.roundId, text: 'Node progress is not a result', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision } })
  const progress = await assertSummary(empty)
  const resultCommand = content('work', 'work-result'), resultReceipt = await write('result.submit', nodeScope('work'), resultCommand)
  const withResult = { ...empty, resultCount: 1 }
  const submitted = await list({ limit: 1 }, (a: Assertions, page) => {
    a.deepEqual(page.tasks[0].summary, withResult); a.equal(page.tasks[0].revision, progress.tasks[0].revision)
    a.ok(page.tasks[0].readSequence > progress.tasks[0].readSequence, 'result freshness is independent of task revision')
    a.equal(page.tasks[0].readSequence, resultReceipt.changeSequence)
  })
  await invoke<TaskReceipt>('result.submit', nodeScope('work'), resultCommand, async (a: Assertions, run) => { const replay = await run(); a.deepEqual(replay, resultReceipt); return replay })
  await list({ limit: 1 }, (a: Assertions, page) => { a.deepEqual(page.tasks[0], submitted.tasks[0], 'old operation replay changes neither counts nor sequence') })
  const complete = async (nodeId: string, resultId: string) => { await write('node.complete', nodeScope(nodeId), { operationId: `complete-${resultId}-${id}`, expected: expected(nodeId), input: { resultRefs: [{ resultId, version: 1 }], reason: 'Reviewed' } }); await refresh() }
  await complete('work', 'work-result')
  for (const nodeId of ['retire', 'optional']) { await write('result.submit', nodeScope(nodeId), content(nodeId, nodeId)); await complete(nodeId, nodeId) }
  await assertSummary({ ...empty, completedRequiredNodeCount: 2, resultCount: 3 })
  await write('node.reopen', nodeScope('retire'), { operationId: `reopen-${id}`, expected: expected('retire'), input: { reason: 'Another round' } }); await refresh()
  await assertSummary({ ...empty, completedRequiredNodeCount: 1, resultCount: 3 })
  await write('result.submit', nodeScope('retire'), content('retire', 'retire-again')); await complete('retire', 'retire-again')
  await assertSummary({ ...empty, completedRequiredNodeCount: 2, resultCount: 4 })
  await write('task.flow.apply', scope, { operationId: `retire-flow-${id}`, expected: { taskRevision: view.task.revision }, input: { nodes: view.flow.nodes.filter(node => node.nodeId !== 'retire'), edges: view.flow.edges, reason: 'Retire completed work', expectedNodes: view.nodes.map(node => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })) } }); await refresh()
  await assertSummary({ ...empty, activeRequiredNodeCount: 3, completedRequiredNodeCount: 1, resultCount: 4 })
  const source = current('work')
  await write('node.applicability.decide', nodeScope('skip'), { operationId: `skip-${id}`, expected: expected('skip'), input: { decisionId: 'skip', verdict: 'not-applicable', reason: 'Owner confirms branch is unnecessary', prerequisites: [{ edgeId: 'work-skip', roundId: source.round.roundId, nodeRevision: source.revision, decisionId: source.round.decisionId }], assessments: [{ edgeId: 'work-skip', sourceRoundId: source.round.roundId, sourceNodeRevision: source.revision, sourceDecisionId: source.round.decisionId, declaredValue: false }] } }); await refresh()
  const finalSummary = { activeRequiredNodeCount: 3, completedRequiredNodeCount: 1, notApplicableRequiredNodeCount: 1, resultCount: 4 }
  const beforeRequest = await assertSummary(finalSummary)
  const publicBefore = await list({ limit: 1 }, (a: Assertions, page) => { a.deepEqual(page.tasks[0].summary, finalSummary); a.equal(page.tasks[0].readSequence, view.readSequence) }, 'visitor', false)
  await write('node.action.request', nodeScope('hold'), { operationId: `request-${id}`, expected: expected('hold'), input: { requestId: `request-${id}`, kind: 'start', reason: 'REQUEST-BODY-NOT-IN-SUMMARY' } }, 'member')
  await list({ limit: 1 }, (a: Assertions, page) => { a.deepEqual(page.tasks[0].summary, finalSummary); a.ok(page.tasks[0].readSequence > beforeRequest.tasks[0].readSequence) })
  await list({ limit: 1 }, (a: Assertions, page) => {
    a.deepEqual(page.tasks[0].summary, finalSummary); a.equal(page.tasks[0].readSequence, publicBefore.tasks[0].readSequence + 1, 'the public request advances freshness without changing work counts')
    a.equal(JSON.stringify(page).includes('REQUEST-BODY-NOT-IN-SUMMARY'), false); a.equal(JSON.stringify(page).includes(`request-${id}`), false)
    a.deepEqual(Object.keys(page.tasks[0].summary).sort(), Object.keys(finalSummary).sort())
  }, 'visitor', false)
})

flowTest('named collaboration discovery keeps bounded summaries, stable history pages and the one or two call query paths', {category:'business',timeout:120000},async(flow,t)=>{
  const {taskQueryFixture}=await import('../../support/team-collaboration/task-query-fixture.js')
  const f=await taskQueryFixture();t.after(()=>f.close())
  const projectId=f.projectId,mainId='main-'+randomUUID(),otherId='other-'+randomUUID(),scope={projectId,taskId:mainId}
  const create=(taskId:string,goal:string)=>f.invoke({contractVersion:1,action:'task.create',scope:{projectId,taskId},operationId:'create-'+taskId,input:{title:'支付稳定性',goal,scope:'支付接口',completionCriteria:'重试回归通过'}}) as Promise<TaskReceipt>
  await create(mainId,'支付网关的幂等和重试处理');await create(otherId,'结算报表核对')
  const context=JSON.stringify({contractVersion:1,componentId:'team-collaboration',scope:{projectId,taskId:otherId},authority:{subject:f.identity.subject,serviceBindingId:f.identity.serviceBindingId},source:{sessionId:'isolated',cwd:'/frozen-query-workspace',owner:{adapterId:'chrys',instanceId:'/fixture/icode',environment:'local'}},locator:{requestId:'query',componentId:'team-collaboration'}})
  const cli=async(action:string,values:Record<string,unknown>,inspect:(a:Assertions,value:any)=>Promise<void>|void,terminal:'ok'|'error'='ok')=>observedOperation(flow,()=>f.carrier.records,{name:`collab.task.${action}`,componentId:'team-collaboration-server',terminal},async(a:Assertions)=>{const result=await f.cli({action:'unified-task.cli.read',values:{kind:action,context,...values}});await inspect(a,result)})
  const readTarget={'query-target':JSON.stringify({taskId:mainId})}
  const operationsBefore=(await f.database.query('SELECT operation_id FROM task_kernel_operations WHERE project_id=$1',[projectId])).rows
  await cli('task.summary.get',{},(a:Assertions,result)=>{a.equal(result.status,'ok');a.equal(result.value.task.taskId,otherId);a.equal(f.calls.length,1);a.equal(Object.hasOwn(result.value,'flow'),false);a.ok(Buffer.byteLength(JSON.stringify(result))<8000)})
  f.calls.length=0
  await cli('task.list',{input:JSON.stringify({input:{query:'支付网关幂等 重试',limit:5}})},(a:Assertions,result)=>{a.equal(result.status,'ok');a.deepEqual(result.value.tasks.map((v:any)=>v.taskId),[mainId]);a.equal(result.value.tasks[0].match,'keywords');a.match(result.value.tasks[0].descriptionSummary,/支付网关/);a.equal(result.value.hasMore,false);a.ok(Buffer.byteLength(JSON.stringify(result))<8000)})
  await cli('task.summary.get',readTarget,(a:Assertions,result)=>{a.equal(result.value.task.taskId,mainId);a.match(result.value.task.descriptionSummary,/幂等/);a.equal(f.calls.length,2)})
  let duplicateCursor='',duplicateId=''
  await cli('task.list',{input:JSON.stringify({input:{query:'支付稳定性',limit:1}})},(a:Assertions,result)=>{
    a.equal(result.value.tasks[0].match,'exact-title');a.equal(result.value.hasMore,true);duplicateCursor=result.value.nextCursor;duplicateId=result.value.tasks[0].taskId
  })
  await cli('task.list',{input:JSON.stringify({input:{query:'支付稳定性',limit:1,cursor:duplicateCursor}})},(a:Assertions,r)=>{a.equal(r.status,'ok');a.equal(r.value.hasMore,false);a.notEqual(r.value.tasks[0].taskId,duplicateId)})
  await cli('task.list',{input:JSON.stringify({input:{query:'完全不存在的任务',limit:5}})},(a:Assertions,r)=>{a.deepEqual(r.value.tasks,[]);a.equal(r.value.hasMore,false)})
  await cli('task.summary.get',{},(a:Assertions,r)=>{a.equal(r.value.task.taskId,otherId)})
  await cli('node.list',{...readTarget,input:JSON.stringify({input:{query:'目标 范围',limit:5}})},(a:Assertions,r)=>{a.equal(r.value.nodes.length,1);a.equal(r.value.nodes[0].match,'keywords');a.match(r.value.nodes[0].descriptionSummary,/目标/);a.equal(Object.hasOwn(r.value,'flow'),false)})
  await cli('task.summary.get',{},async(a:Assertions)=>a.deepEqual((await f.database.query('SELECT operation_id FROM task_kernel_operations WHERE project_id=$1',[projectId])).rows,operationsBefore))
  const mainView=await f.invoke({contractVersion:1,action:'task.view.get',scope}) as TaskView
  const mainNode=mainView.nodes[0]
  const progress=(id:string,text:string,subject='member-a')=>f.invoke({contractVersion:1,action:'progress.append',scope:{...scope,nodeId:mainNode.nodeId},operationId:'progress-'+mainId+'-'+id,input:{entryId:id,roundId:mainNode.round.roundId,text,requirementRevision:mainView.task.requirementRevision,flowRevision:mainView.task.flowRevision}},subject)
  await progress('early','接口变更：新增重试号');await progress('latest','接口变更：幂等字段已确定。'+ '补充依据'.repeat(200));await progress('noise','接口变更：其他成员的意见','member-b')
  await f.database.query("UPDATE task_kernel_content SET created_at=CASE id WHEN 'early' THEN '2026-11-06T01:00:00Z'::timestamptz WHEN 'latest' THEN '2026-11-06T05:00:00Z'::timestamptz ELSE '2026-11-06T06:00:00Z'::timestamptz END WHERE task_id=$1",[mainId])
  await cli('task.summary.get',readTarget,(a:Assertions,r)=>{a.equal(r.value.people.find((person:any)=>person.id==='member-a').username,'Member A');a.equal(r.value.people.find((person:any)=>person.id==='member-b').username,'member-b')})
  const history={kind:'progress',query:'接口 变更',actorId:'member-a',createdFrom:'2026-11-06T00:00:00+08:00',createdBefore:'2026-11-07T00:00:00+08:00',limit:1};let cursor=''
  await cli('content.list',{...readTarget,input:JSON.stringify({input:history})},(a:Assertions,r)=>{a.equal(r.value.content[0].id,'latest');a.equal(r.value.content[0].summary.length,320);a.equal(r.value.content[0].summaryTruncated,true);a.equal(Object.hasOwn(r.value.content[0],'body'),false);a.equal(r.value.hasMore,true);cursor=r.value.nextCursor})
  await progress('late','接口变更：本页快照之后到达');await f.database.query("UPDATE task_kernel_content SET created_at='2026-11-06T07:00:00Z' WHERE task_id=$1 AND id='late'",[mainId])
  await cli('content.list',{...readTarget,input:JSON.stringify({input:{...history,cursor}})},(a:Assertions,r)=>{a.deepEqual(r.value.content.map((v:any)=>v.id),['early']);a.equal(r.value.hasMore,false)})
  await cli('content.list',{...readTarget,input:JSON.stringify({input:{...history,cursor,actorId:'member-b'}})},(a:Assertions,r)=>{a.equal(r.status,'rejected');a.equal(r.error.code,'revision-conflict')},'error')
  await cli('content.list',{...readTarget,input:JSON.stringify({input:{kind:'progress',limit:5,order:'oldest'}})},(a:Assertions,r)=>a.deepEqual(r.value.content.map((v:any)=>v.id),['early','latest','noise','late']))
  const requestId='handover-request',expected={taskRevision:1}
  await f.invoke({contractVersion:1,action:'task.action.request',scope,operationId:'handover-request-'+mainId,expected,input:{requestId,kind:'cancel',reason:'交接申请：外部接口移交后撤销本事项'}},'member-a')
  await cli('task.requests.list',{...readTarget,input:JSON.stringify({input:{query:'交接 申请',status:'pending',actorId:'member-a',limit:5}})},(a:Assertions,r)=>{a.equal(r.value.items.length,1);a.equal(r.value.items[0].id,requestId);a.equal(r.value.items[0].status,'pending');a.match(r.value.items[0].summary,/外部接口/);a.equal(Object.hasOwn(r.value.items[0],'body'),false)})
  await f.invoke({contractVersion:1,action:'task.action.request',scope,operationId:'second-handover-'+mainId,expected,input:{requestId:'second-handover',kind:'cancel',reason:'交接申请：补充原因'}},'member-a')
  let requestCursor=''
  await cli('task.requests.list',{...readTarget,input:JSON.stringify({input:{query:'交接',status:'pending',limit:1}})},(a:Assertions,r)=>{a.equal(r.value.hasMore,true);requestCursor=r.value.nextCursor})
  await f.invoke({contractVersion:1,action:'task.action.decide',scope,operationId:'handover-decision-'+mainId,expected,input:{requestId,decision:'reject',reason:'交接申请：继续保留任务'}})
  await cli('task.requests.list',{...readTarget,input:JSON.stringify({input:{query:'交接',status:'pending',limit:1,cursor:requestCursor}})},(a:Assertions,r)=>{a.equal(r.status,'rejected');a.equal(r.error.code,'revision-conflict')},'error')
  await cli('task.requests.list',{...readTarget,input:JSON.stringify({input:{query:'交接',status:'rejected',limit:5}})},(a:Assertions,r)=>a.equal(r.value.items[0].status,'rejected'))
  await cli('task.decisions.list',{...readTarget,input:JSON.stringify({input:{query:'交接',active:true,limit:5}})},(a:Assertions,r)=>{a.equal(r.value.items.length,1);a.match(r.value.items[0].summary,/保留任务/);a.equal(r.value.items[0].active,true)})
  f.revoke();await cli('task.list',{input:JSON.stringify({input:{query:'支付',limit:5}})},(a:Assertions,r)=>{a.equal(r.status,'rejected');a.equal(r.error.code,'permission-denied')},'error');f.revoke(false)
  f.mismatch();await cli('task.list',{input:JSON.stringify({input:{query:'支付',limit:5}})},(a:Assertions,r)=>{a.equal(r.status,'rejected');a.equal(r.error.code,'unsupported')},'error')
})

flowTest('task session discovery filters association time without treating the linking member as session owner',{category:'business',timeout:120000},async(flow,t)=>{
  const {taskQueryFixture}=await import('../../support/team-collaboration/task-query-fixture.js')
  const f=await taskQueryFixture();t.after(()=>f.close())
  const taskId='sessions-'+randomUUID(),scope={projectId:f.projectId,taskId}
  await f.invoke({contractVersion:1,action:'task.create',scope,operationId:'create-'+taskId,input:{title:'接口评审',goal:'核对接口变化',completionCriteria:'形成评审结果'}})
  const first='a-'+taskId,second='b-'+taskId
  for(const [linkId,subject] of [[first,'member-a'],[second,'owner']])await f.invoke({action:'task.session.link',scope:{...scope,linkId},operationId:linkId,sessionId:'project-session',roundId:null},subject)
  f.setSessionReferenceCreatedAt(taskId, '2026-11-06T02:00:00.000Z')
  const read=async(input:Record<string,unknown>,inspect:(a:Assertions,result:any)=>Promise<void>|void,terminal:'ok'|'error'='ok')=>observedOperation(flow,()=>f.carrier.records,{name:'collab.task.task.session.list',componentId:'team-collaboration-server',terminal},async(a:Assertions)=>inspect(a,await f.invoke({action:'task.session.list',scope,after:'',...input})))
  await read({from:'2026-11-06T00:00:00+08:00',before:'2026-11-07T00:00:00+08:00',limit:5},(a:Assertions,r)=>{a.deepEqual(r.sessions.map((s:any)=>s.scope.linkId),[first,second]);a.equal(r.sessions[0].sessionOwnerId,'source-author');a.equal(Object.hasOwn(r.sessions[0],'ownerId'),false);a.equal(r.sessions[0].createdAt,'2026-11-06T02:00:00.000Z');a.equal(r.sessions[0].latestSnapshot,null);a.equal(r.hasMore,false)})
  let cursor=''
  await read({limit:1},(a:Assertions,r)=>{a.equal(r.hasMore,true);cursor=r.nextCursor;a.equal(r.sessions[0].scope.linkId,first)})
  await read({limit:1,after:cursor},(a:Assertions,r)=>{a.equal(r.sessions[0].scope.linkId,second);a.equal(r.hasMore,false)})
  await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.task.session.list',componentId:'team-collaboration-server',terminal:'error'},async(a:Assertions)=>{await a.rejects(f.invoke({action:'task.session.list',scope,after:cursor,from:'2026-11-01T00:00:00Z',limit:1}),(e:unknown)=>(e as {status?:number}).status===409)})
  await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.task.session.list',componentId:'team-collaboration-server',terminal:'error'},async(a:Assertions)=>{await a.rejects(f.invoke({action:'task.session.list',scope,after:'',limit:'1'}),(e:unknown)=>(e as {status?:number}).status===400)})
  f.revoke();await observedOperation(flow,()=>f.carrier.records,{name:'collab.task.task.session.list',componentId:'team-collaboration-server',terminal:'error'},async(a:Assertions)=>{await a.rejects(f.invoke({action:'task.session.list',scope,after:''}),(e:unknown)=>(e as {status?:number}).status===403)})
})

flowTest('personal task discovery includes task and active node owners with scoped pagination', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const projectId = f.projectId, ownedId = randomUUID(), assignedId = randomUUID(), unrelatedId = randomUUID(), otherProjectId = `other-${randomUUID()}`
  const invoke = async (action: string, command: Record<string, unknown>, inspect: (a: Assertions, value: any) => Promise<void> | void, terminal: 'ok' | 'error' = 'ok', subject = 'owner') => {
    await observedOperation(flow, () => f.carrier.records, { name: `collab.task.${action}`, componentId: 'team-collaboration-server', terminal }, async (a: Assertions) => {
      if (terminal === 'error') { await a.rejects(() => f.invoke({ contractVersion: 1, action, ...command }, subject)); return }
      await inspect(a, await f.invoke({ contractVersion: 1, action, ...command }, subject))
    })
  }
  for (const [taskId, ownerId, project] of [[ownedId, 'owner', projectId], [assignedId, 'member-a', projectId], [unrelatedId, 'member-b', projectId], [randomUUID(), 'owner', otherProjectId]]) {
    await invoke('task.create', { scope: { projectId: project, taskId }, operationId: `create-${taskId}`, input: { title: `工作 ${ownerId}`, goal: '完成工作', completionCriteria: '有结果', ownerId } }, (a: Assertions, value: any) => a.equal(value.state, 'committed'))
  }
  let assigned!: TaskView
  await invoke('task.view.get', { scope: { projectId, taskId: assignedId } }, (a: Assertions, value: any) => { assigned = value; a.equal(value.task.ownerId, 'member-a') })
  const node = assigned.nodes.find(item => !assigned.flow.edges.some(edge => edge.kind === 'dependency' && edge.to === item.nodeId)) ?? assigned.nodes[0]
  await invoke('node.assign', { scope: { projectId, taskId: assignedId, nodeId: node.nodeId }, operationId: `assign-${assignedId}`, expected: { taskRevision: assigned.task.revision, nodeRevision: node.revision, roundId: node.round.roundId }, input: { ownerId: 'owner', reason: '参与任务环节' } }, (a: Assertions, value: any) => a.equal(value.state, 'committed'))
  let cursor = '', firstId = ''
  await invoke('task.list', { scope: { projectId }, input: { participantId: 'owner', limit: 1 } }, (a: Assertions, value: any) => { a.equal(value.hasMore, true); a.equal(value.tasks.length, 1); cursor = value.nextCursor; firstId = value.tasks[0].taskId })
  await invoke('task.list', { scope: { projectId }, input: { participantId: 'owner', limit: 1, cursor } }, (a: Assertions, value: any) => { a.equal(value.hasMore, false); a.deepEqual([firstId, value.tasks[0].taskId].sort(), [ownedId, assignedId].sort()) })
  await invoke('task.list', { scope: { projectId }, input: { participantId: 'member-b', limit: 1, cursor } }, () => {}, 'error')
  await invoke('task.list', { scope: { projectId }, input: { participantId: 'nobody', limit: 10 } }, (a: Assertions, value: any) => { a.deepEqual(value.tasks, []); a.equal(value.hasMore, false) })
  await invoke('task.list', { scope: { projectId }, input: { participantId: 'owner', limit: 20, includePersonalWork: true } }, (a: Assertions, value: any) => {
    a.equal(value.tasks.length, 2)
    for (const item of value.tasks) a.equal(item.personalWork.actions[0].kind, 'start')
  })
  const blockedId = randomUUID()
  const blockedInput = f.configured.prepare(blockedId, { title: '等待前置', goal: '按依赖推进', completionCriteria: '全部环节完成', ownerId: 'member-a', flow: { nodes: [{nodeId:'before',title:'前置',required:true,ownerId:'member-b'}, {nodeId:'after',title:'后续',required:true,ownerId:'owner'}], edges: [{from:'before',to:'after',kind:'dependency'}] } })
  await invoke('task.create', { scope: {projectId,taskId:blockedId}, operationId:`create-${blockedId}`, input:blockedInput }, (a: Assertions, value: any) => a.equal(value.state,'committed'))
  await invoke('task.list', { scope: {projectId}, input: {participantId:'owner',limit:20,includePersonalWork:true} }, (a: Assertions, value: any) => {
    const blocked=value.tasks.find((item:any)=>item.taskId===blockedId)
    a.deepEqual(blocked.personalWork,{actions:[],waiting:'upstream'})
  })
  await invoke('result.submit', { scope: {projectId,taskId:assignedId,nodeId:node.nodeId}, operationId:`submit-${assignedId}`, input:{resultId:`result-${assignedId}`,roundId:node.round.roundId,text:'交付成果',requirementRevision:1,flowRevision:1} }, (a: Assertions, value: any) => a.equal(value.state,'committed'), 'ok', 'member-a')
  await invoke('task.list', {scope:{projectId},input:{participantId:'owner',limit:20,includePersonalWork:true}}, (a: Assertions,value:any)=>a.equal(value.tasks.find((item:any)=>item.taskId===assignedId).personalWork.actions[0].kind,'confirm'))
  await invoke('task.list', {scope:{projectId},input:{participantId:'member-a',limit:20,includePersonalWork:true}}, (a: Assertions,value:any)=>a.equal(value.tasks.find((item:any)=>item.taskId===assignedId).personalWork.actions[0].kind,'confirm'), 'ok', 'member-a')
  await invoke('task.list', {scope:{projectId},input:{participantId:'member-a',limit:20,includePersonalWork:true}}, ()=>{}, 'error')
  f.revoke()
  await invoke('task.list', { scope: { projectId }, input: { participantId: 'owner', limit: 10 } }, () => {}, 'error')
})

flowTest('failed task context preparation keeps its original round without publishing a phantom session', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const scope = { projectId: f.projectId, taskId: 'preparation-' + randomUUID() }
  const invoke = (action: string, input: Record<string, unknown> = {}) => f.invoke({ contractVersion: 1, action, scope, ...input }) as Promise<any>
  await invoke('task.create', { operationId: 'create-' + scope.taskId, input: { title: 'Keep the selected round', goal: 'Prepare context', completionCriteria: 'Start explicitly' } })
  const before = await invoke('task.view.get')
  const nodeId = before.nodes[0].nodeId, roundId = before.nodes[0].round.roundId
  const preparation = { action: 'task.continuation.prepare', scope: { ...scope, nodeId, linkId: 'link-' + scope.taskId }, requestId: 'request-' + scope.taskId, snapshotId: null, directory: { bindingId: 'directory', expectedRevision: 1 }, owner: { adapterId: 'chrys', instanceId: 'native', environment: 'local' }, configuration: {} }
  f.failProjectReadOnce()
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.continuation.prepare', componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(f.invoke(preparation), /Injected project provider failure/)
    const after = await invoke('task.view.get')
    a.equal(after.readSequence, before.readSequence)
    a.deepEqual((await f.invoke({ action: 'task.session.list', scope: { ...scope, nodeId }, after: '' }) as any).sessions, [])
  })
  const cancelled = await invoke('task.cancel', { operationId: 'cancel-' + scope.taskId, expected: { taskRevision: before.task.revision }, input: { reason: 'Start another cycle' } })
  await invoke('task.reopen', { operationId: 'reopen-' + scope.taskId, expected: { taskRevision: cancelled.data.task.revision }, input: { reason: 'New cycle', nodeIds: [nodeId] } })
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.continuation.prepare', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const current = await invoke('task.view.get')
    a.notEqual(current.nodes[0].round.roundId, roundId)
    const prepared = await f.invoke(preparation) as any
    a.equal(prepared.plan.manifest.inlineContext.value.roundId, roundId, 'retry preserves the selection made before the provider failed')
    a.deepEqual((await f.invoke({ action: 'task.session.list', scope: { ...scope, nodeId }, after: '' }) as any).sessions, [])
    a.equal((await invoke('task.view.get')).readSequence, current.readSequence)
  })
})

flowTest('task view and list resolve historical member names for member reads and omit people on public reads', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const taskId = 'people-' + randomUUID(), scope = { projectId: f.projectId, taskId }
  await f.invoke({ contractVersion: 1, action: 'task.create', scope, operationId: 'create-' + taskId, input: { title: '离职交接核对', goal: '保留历史成员姓名', completionCriteria: '完成交接', ownerId: 'member-a' } })
  const created = await f.invoke({ contractVersion: 1, action: 'task.view.get', scope }) as TaskView
  await f.invoke({ contractVersion: 1, action: 'progress.append', scope: { ...scope, nodeId: created.nodes[0].nodeId }, operationId: 'progress-' + taskId, input: { entryId: 'p-' + taskId, roundId: created.nodes[0].round.roundId, text: '历史成员提交进展', requirementRevision: created.task.requirementRevision, flowRevision: created.task.flowRevision } }, 'member-a')

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.view.get', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const view = await f.invoke({ contractVersion: 1, action: 'task.view.get', scope }) as TaskView
    a.ok(Array.isArray(view.people))
    a.equal(view.people?.find(item => item.id === 'member-a')?.username, 'Member A')
    a.equal(view.people?.find(item => item.id === 'owner')?.username, '查询验证 Owner')
  })

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.list', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const listed = await f.invoke({ contractVersion: 1, action: 'task.list', scope: { projectId: f.projectId }, input: { limit: 10 } }) as { people?: Array<{ id: string; username: string | null }> }
    a.equal(listed.people?.find(item => item.id === 'member-a')?.username, 'Member A')
  })

  const lookupsBeforePublic = f.peerCalls.filter(action => action === 'lookup-employees').length
  f.setPublic(true)
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.view.get', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const view = await f.invoke({ contractVersion: 1, action: 'task.view.get', scope }, 'public-reader') as TaskView
    a.equal(view.people, undefined)
  })
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.list', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const listed = await f.invoke({ contractVersion: 1, action: 'task.list', scope: { projectId: f.projectId }, input: { limit: 10 } }, 'public-reader') as { people?: unknown }
    a.equal(listed.people, undefined)
    a.equal(f.peerCalls.filter(action => action === 'lookup-employees').length, lookupsBeforePublic)
  })
})

flowTest('node handoff delivers tiered upstream context and enforces required deliverable gates with owner waiver audit', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const taskId = 'handoff-' + randomUUID(), scope = { projectId: f.projectId, taskId }
  const call = (action: string, extra: Record<string, unknown> = {}, subject = 'owner') =>
    f.invoke({ contractVersion: 1, action, scope, ...extra }, subject) as Promise<any>

  await new ProjectTemplateStore(f.database).publish(f.projectId, 'owner', {
    expectedRevision: 0,
    source: JSON.stringify({
      id: 'feature-prd-gate',
      title: '功能开发（强 PRD 门禁）',
      category: 'feature',
      nodes: [
        {
          id: 'analysis',
          title: '任务分析',
          nodeType: 'task-analysis',
          join: 'all',
          roles: { responsible: ['任务负责人'] },
          deliverables: [{ key: 'prd', name: 'PRD 文档', kind: 'material', required: true, description: '需求目标、范围与验收标准文档' }],
          guidance: ['确认目标、范围与验收标准并发布关联 PRD 材料'],
          completion: ['目标已明确并已关联 PRD'],
        },
        {
          id: 'develop',
          title: '开发实现',
          join: 'all',
          roles: { responsible: ['任务负责人'] },
          guidance: ['按 PRD 完成开发实现'],
          completion: ['代码实现完成并自测通过'],
        },
        {
          id: 'verify',
          title: '验证结果',
          join: 'all',
          roles: { responsible: ['任务负责人'] },
          deliverables: [{ key: 'verification-report', name: '验证报告', kind: 'material', required: false, description: '自动化测试输出或验收记录' }],
          guidance: ['对照验收标准检查实现'],
          completion: ['验收通过'],
        },
      ],
      edges: [
        { id: 'analysis-develop', from: 'analysis', to: 'develop', kind: 'dependency', label: '完成后继续' },
        { id: 'develop-verify', from: 'develop', to: 'verify', kind: 'dependency', label: '完成后继续' },
      ],
    }, null, 2),
  })

  await call('task.create', {
    operationId: 'create-' + taskId,
    input: {
      title: '三段研发交付验证',
      goal: '验证节点交付物门禁与上下游交接',
      scope: '分析、开发、验证三节点',
      completionCriteria: '三节点按契约完成交接',
      typeKey: 'feature-prd-gate',
    },
  })
  let view!: TaskView
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.view.get', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    view = await call('task.view.get') as TaskView
    a.equal(view.task.templateRef && 'version' in view.task.templateRef ? view.task.templateRef.version : undefined, '1')
    a.equal(view.flow.nodes.find(n => n.nodeType === 'task-analysis')?.deliverables?.some(d => d.key === 'prd' && d.required), true)
    a.equal(view.flow.nodes.find(n => n.title === '验证结果')?.deliverables?.some(d => d.key === 'verification-report' && !d.required), true)
  })
  const analysisId = view.flow.nodes.find(n => n.nodeType === 'task-analysis')!.nodeId
  const devId = view.flow.nodes.find(n => n.title === '开发实现')!.nodeId
  const verifyId = view.flow.nodes.find(n => n.title === '验证结果')!.nodeId
  await call('task.flow.apply', {
    operationId: 'flow-owners-' + taskId,
    expected: { taskRevision: view.task.revision },
    input: {
      nodes: view.flow.nodes.map(n => ({
        ...n,
        ownerId: n.nodeId === devId ? 'member-a' : 'owner',
        impact: 'keep' as const,
      })),
      edges: view.flow.edges,
      reason: '指派各阶段节点负责人（沿用 builtin.task.feature@2.1.0 默认交付物契约）',
      expectedNodes: view.nodes.map(n => ({ nodeId: n.nodeId, nodeRevision: n.revision, roundId: n.round.roundId })),
    },
  })
  view = await call('task.view.get') as TaskView
  const analysisNode = () => view.nodes.find(n => n.nodeId === analysisId)!
  const devNode = () => view.nodes.find(n => n.nodeId === devId)!
  const verifyNode = () => view.nodes.find(n => n.nodeId === verifyId)!

  await f.invoke({ action: 'task.session.link', scope: { ...scope, linkId: 'task-sess-' + taskId }, sessionId: 'proj-sess-1', roundId: null, operationId: 'link-sess-' + taskId })
  await call('progress.append', { scope: { ...scope, nodeId: analysisId }, operationId: 'prog-a-' + taskId, input: { entryId: 'prog-a', roundId: analysisNode().round.roundId, text: '分析过程零散进展-不应自动内联到下游', requirementRevision: 1, flowRevision: view.task.flowRevision } })
  await call('result.submit', { scope: { ...scope, nodeId: analysisId }, operationId: 'res-draft-' + taskId, input: { resultId: 'res-draft', roundId: analysisNode().round.roundId, text: '未采纳草稿方案-不应下发', requirementRevision: 1, flowRevision: view.task.flowRevision } })
  await call('result.submit', { scope: { ...scope, nodeId: analysisId }, operationId: 'res-final-' + taskId, input: { resultId: 'res-final', roundId: analysisNode().round.roundId, text: '正式分析结论：接入方案已定稿，核心验收条件见 PRD', requirementRevision: 1, flowRevision: view.task.flowRevision } })

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(
      call('node.complete', {
        scope: { ...scope, nodeId: analysisId },
        operationId: 'complete-missing-' + taskId,
        expected: { taskRevision: view.task.revision, nodeRevision: analysisNode().revision, roundId: analysisNode().round.roundId },
        input: { resultRefs: [{ resultId: 'res-final', version: 1 }], reason: '尝试跳过 PRD', analysisConfirmation: { flowRevision: view.task.flowRevision } },
      }),
      /缺少必需交付物.*prd/,
    )
  })

  await f.invoke({ contractVersion: 1, action: 'task.material.reference', scope, operationId: 'mat-ref-' + taskId, input: { materialId: 'mat-prd', version: 1, name: 'prd.md', kind: 'url', url: 'https://example.com/docs/prd.md' } })
  await f.invoke({ contractVersion: 1, action: 'task.material.publish', scope, operationId: 'mat-pub-' + taskId, input: { materialId: 'mat-prd', version: 1 } })
  await f.invoke({ contractVersion: 1, action: 'task.material.link', scope, operationId: 'mat-link-' + taskId, input: { materialId: 'mat-prd', version: 1, linkId: 'link-prd', nodeId: analysisId, roundId: analysisNode().round.roundId, resultId: 'res-final', resultVersion: 1, deliverableKey: 'prd' } })

  await f.invoke({ contractVersion: 1, action: 'task.material.reference', scope, operationId: 'mat-ref-v2-' + taskId, input: { materialId: 'mat-prd', version: 2, name: 'prd.md', kind: 'url', url: 'https://example.com/docs/prd.md' } })
  await f.invoke({ contractVersion: 1, action: 'task.material.publish', scope, operationId: 'mat-pub-v2-' + taskId, input: { materialId: 'mat-prd', version: 2 } })
  await f.invoke({ contractVersion: 1, action: 'task.material.link', scope, operationId: 'mat-link-v2-' + taskId, input: { materialId: 'mat-prd', version: 2, linkId: 'link-prd-v2', expectedLinkId: 'link-prd', nodeId: analysisId, roundId: analysisNode().round.roundId, resultId: 'res-final', resultVersion: 1, deliverableKey: 'prd' } })
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(call('node.complete', { scope: { ...scope, nodeId: analysisId }, operationId: 'complete-stale-materials-' + taskId, expected: { taskRevision: view.task.revision, nodeRevision: analysisNode().revision, roundId: analysisNode().round.roundId }, input: { resultRefs: [{ resultId:'res-final',version:1 }], reason:'stale materials',analysisConfirmation:{flowRevision:view.task.flowRevision} } }), /changed/)
  })
  view = await call('task.view.get') as TaskView

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const receipt = await call('node.complete', {
      scope: { ...scope, nodeId: analysisId },
      operationId: 'complete-ok-' + taskId,
      expected: { taskRevision: view.task.revision, nodeRevision: analysisNode().revision, roundId: analysisNode().round.roundId },
      input: { resultRefs: [{ resultId: 'res-final', version: 1 }], reason: '分析与 PRD 已完成', analysisConfirmation: { flowRevision: view.task.flowRevision } },
    })
    const decision = await call('task.decision.get', { input: { decisionId: receipt.data.reference.decisionId } })
    a.equal(decision.decision.body.adoptedMaterials.length, 1)
    a.equal(decision.decision.body.adoptedMaterials[0].deliverableKey, 'prd')
    a.equal(decision.decision.body.adoptedMaterials[0].version, 2)
  })

  await f.invoke({ contractVersion: 1, action: 'task.material.reference', scope, operationId: 'mat-ref-v3-' + taskId, input: { materialId: 'mat-prd', version: 3, name: 'prd.md', kind: 'url', url: 'https://example.com/docs/prd-v3.md' } })
  await f.invoke({ contractVersion: 1, action: 'task.material.publish', scope, operationId: 'mat-pub-v3-' + taskId, input: { materialId: 'mat-prd', version: 3 } })
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.material.link', componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(f.invoke({contractVersion:1,action:'task.material.link',scope,operationId:'late-link-'+taskId,input:{materialId:'mat-prd',version:3,linkId:'link-prd-v3',expectedLinkId:'link-prd-v2',nodeId:analysisId,roundId:analysisNode().round.roundId,resultId:'res-final',resultVersion:1,deliverableKey:'prd'}}), /decided or historical/)
  })

  view = await call('task.view.get') as TaskView

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.context.get', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const devCtx = await call('node.context.get', { scope: { ...scope, nodeId: devId } }) as TaskNodeContext
    a.equal(devCtx.work.upstreamResults?.length, 1)
    a.equal(devCtx.work.upstreamResults?.[0].resultId, 'res-final')
    a.equal(devCtx.work.upstreamResults?.[0].relation, 'direct')
    a.equal(devCtx.work.upstreamMaterials?.length, 1)
    a.equal(devCtx.work.upstreamMaterials?.[0].deliverableKey, 'prd')
    a.equal(devCtx.work.upstreamMaterials?.[0].version, 2)
    a.equal(devCtx.work.recentProgress.some(p => p.nodeId === analysisId), false)
  })

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.continuation.prepare', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const reqId = 'prep-dev-' + taskId
    await f.invoke({
      action: 'task.continuation.prepare',
      scope: { ...scope, nodeId: devId, linkId: 'dev-link-' + taskId },
      requestId: reqId,
      snapshotId: null,
      directory: { bindingId: 'dir-1', expectedRevision: 1 },
      owner: { adapterId: 'chrys', instanceId: 'native', environment: 'local' },
      configuration: {},
    })
    const saved = (await f.database.query<{ context_basis: any }>('SELECT context_basis FROM task_continuation_plans WHERE request_id=$1', [reqId])).rows[0].context_basis
    a.equal(saved.upstreamResults.length, 1)
    a.equal(saved.upstreamResults[0].resultId, 'res-final')
    a.equal(saved.upstreamResults[0].relation, 'direct')
    a.match(saved.upstreamResults[0].text, /正式分析结论/)
    a.equal(saved.upstreamMaterials.length, 1)
    a.equal(saved.upstreamMaterials[0].deliverableKey, 'prd')
    a.equal(saved.upstreamMaterials[0].inPackage, false)
    a.equal(saved.relatedSessions.length, 1)
    a.equal(saved.relatedSessions[0].scopeKind, 'task')
    a.equal(saved.progress.some((p: any) => p.nodeId === analysisId), false)
    a.equal(saved.results.length, 0)
  })

  await call('result.submit', { scope: { ...scope, nodeId: devId }, operationId: 'res-dev-' + taskId, input: { resultId: 'res-dev', roundId: devNode().round.roundId, text: '开发实现完成：PR #101 已提交并通过单测', requirementRevision: 1, flowRevision: view.task.flowRevision } }, 'member-a')
  await call('node.complete', {
    scope: { ...scope, nodeId: devId },
    operationId: 'complete-dev-' + taskId,
    expected: { taskRevision: view.task.revision, nodeRevision: devNode().revision, roundId: devNode().round.roundId },
    input: { resultRefs: [{ resultId: 'res-dev', version: 1 }], reason: '开发完成' },
  }, 'member-a')

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.continuation.prepare', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const reqId = 'prep-verify-' + taskId
    await f.invoke({
      action: 'task.continuation.prepare',
      scope: { ...scope, nodeId: verifyId, linkId: 'verify-link-' + taskId },
      requestId: reqId,
      snapshotId: null,
      directory: { bindingId: 'dir-1', expectedRevision: 1 },
      owner: { adapterId: 'chrys', instanceId: 'native', environment: 'local' },
      configuration: {},
    })
    const saved = (await f.database.query<{ context_basis: any }>('SELECT context_basis FROM task_continuation_plans WHERE request_id=$1', [reqId])).rows[0].context_basis
    a.equal(saved.upstreamResults.length, 2)
    const directItem = saved.upstreamResults.find((item: any) => item.nodeId === devId)
    const ancestorItem = saved.upstreamResults.find((item: any) => item.nodeId === analysisId)
    a.equal(directItem.relation, 'direct')
    a.match(directItem.text, /开发实现完成/)
    a.equal(ancestorItem.relation, 'ancestor')
    a.equal(ancestorItem.text, undefined)
    a.match(ancestorItem.summary, /正式分析结论/)
    a.equal(saved.upstreamMaterials.some((m: any) => m.nodeId === analysisId && m.deliverableKey === 'prd'), true)
  })

  const taskId2 = 'waiver-' + randomUUID(), scope2 = { projectId: f.projectId, taskId: taskId2 }
  await f.invoke({
    contractVersion: 1,
    action: 'task.create',
    scope: scope2,
    operationId: 'create-' + taskId2,
    input: {
      title: '豁免与不可豁免验证',
      goal: '验证 D3 豁免策略',
      scope: '两节点豁免测试',
      completionCriteria: '验证门禁行为',
      typeKey: 'default',
    },
  })
  let view2 = await f.invoke({ contractVersion: 1, action: 'task.view.get', scope: scope2 }) as TaskView
  const rootId2 = view2.flow.nodes[0].nodeId
  await f.invoke({
    contractVersion: 1,
    action: 'task.flow.apply',
    scope: scope2,
    operationId: 'flow2-' + taskId2,
    expected: { taskRevision: view2.task.revision },
    input: {
      nodes: [
        { ...view2.flow.nodes[0], ownerId: 'owner', impact: 'keep' },
        {
          nodeId: 'work-waivable',
          title: '可豁免节点',
          required: true,
          ownerId: 'owner',
          impact: 'keep',
          deliverables: [{ key: 'design', name: '设计文档', kind: 'material', required: true, description: '可选豁免设计稿' }],
        },
        {
          nodeId: 'work-strict',
          title: '强合规节点',
          required: true,
          ownerId: 'owner',
          impact: 'keep',
          deliverables: [{ key: 'audit', name: '合规签字', kind: 'material', required: true, waivable: false, description: '不可豁免签字' }],
        },
      ],
      edges: [
        { id: 'e2-1', from: rootId2, to: 'work-waivable', kind: 'dependency', label: '分析后执行可豁免节点' },
        { id: 'e2-2', from: rootId2, to: 'work-strict', kind: 'dependency', label: '分析后执行强合规节点' },
      ],
      reason: '展开两个交付物门禁测试节点',
      expectedNodes: view2.nodes.map(n => ({ nodeId: n.nodeId, nodeRevision: n.revision, roundId: n.round.roundId })),
    },
  })
  view2 = await f.invoke({ contractVersion: 1, action: 'task.view.get', scope: scope2 }) as TaskView
  const rootNode2 = view2.nodes.find(n => n.nodeId === rootId2)!
  await f.invoke({ contractVersion: 1, action: 'result.submit', scope: { ...scope2, nodeId: rootId2 }, operationId: 'res-r2-' + taskId2, input: { resultId: 'res-r2', roundId: rootNode2.round.roundId, text: '分析完成', requirementRevision: 1, flowRevision: view2.task.flowRevision } })
  await f.invoke({ contractVersion: 1, action: 'node.complete', scope: { ...scope2, nodeId: rootId2 }, operationId: 'comp-r2-' + taskId2, expected: { taskRevision: view2.task.revision, nodeRevision: rootNode2.revision, roundId: rootNode2.round.roundId }, input: { resultRefs: [{ resultId: 'res-r2', version: 1 }], reason: '分析通过' } })
  view2 = await f.invoke({ contractVersion: 1, action: 'task.view.get', scope: scope2 }) as TaskView
  const nWaivable = view2.nodes.find(n => n.nodeId === 'work-waivable')!
  const nStrict = view2.nodes.find(n => n.nodeId === 'work-strict')!
  await f.invoke({ contractVersion: 1, action: 'result.submit', scope: { ...scope2, nodeId: 'work-waivable' }, operationId: 'res-w-' + taskId2, input: { resultId: 'res-w', roundId: nWaivable.round.roundId, text: '极小改动完成', requirementRevision: 1, flowRevision: view2.task.flowRevision } })
  await f.invoke({ contractVersion: 1, action: 'result.submit', scope: { ...scope2, nodeId: 'work-strict' }, operationId: 'res-s-' + taskId2, input: { resultId: 'res-s', roundId: nStrict.round.roundId, text: '尝试跳过合规', requirementRevision: 1, flowRevision: view2.task.flowRevision } })

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(
      f.invoke({
        contractVersion: 1,
        action: 'node.complete',
        scope: { ...scope2, nodeId: 'work-strict' },
        operationId: 'complete-strict-' + taskId2,
        expected: { taskRevision: view2.task.revision, nodeRevision: nStrict.revision, roundId: nStrict.round.roundId },
        input: { resultRefs: [{ resultId: 'res-s', version: 1 }], reason: '尝试豁免不可豁免项', waivedDeliverables: [{ key: 'audit', reason: '想跳过' }] },
      }),
      /不可豁免.*audit/,
    )
  })

  await f.invoke({
    contractVersion: 1,
    action: 'node.action.request',
    scope: { ...scope2, nodeId: 'work-waivable' },
    operationId: 'req-w-' + taskId2,
    expected: { taskRevision: view2.task.revision, nodeRevision: nWaivable.revision, roundId: nWaivable.round.roundId },
    input: { requestId: 'req-w', kind: 'complete', resultRefs: [{ resultId: 'res-w', version: 1 }], reason: '极小文案改动，请 Owner 评估豁免设计稿' },
  }, 'member-a')

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.action.decide', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    await f.invoke({
      contractVersion: 1,
      action: 'node.action.decide',
      scope: { ...scope2, nodeId: 'work-waivable' },
      operationId: 'dec-w-' + taskId2,
      expected: { taskRevision: view2.task.revision, nodeRevision: nWaivable.revision, roundId: nWaivable.round.roundId },
      input: { requestId: 'req-w', decision: 'accept', reason: '确认为极小改动，批准豁免', waivedDeliverables: [{ key: 'design', reason: '仅 2 行文案改动无需独立设计文档' }] },
    })
    const decisions = await f.invoke({ contractVersion: 1, action: 'task.decisions.list', scope: scope2, input: { kind: 'node-complete', nodeId: 'work-waivable', limit: 5 } }) as { items: Array<{ id: string }> }
    const detail = await f.invoke({ contractVersion: 1, action: 'task.decision.get', scope: scope2, input: { decisionId: decisions.items[0].id } }) as { decision: { body: { waivedDeliverables?: Array<{ key: string; reason: string }> } } }
    a.deepEqual(detail.decision.body.waivedDeliverables, [{ key: 'design', reason: '仅 2 行文案改动无需独立设计文档' }])
  })
})

flowTest('task CLI transition guard paces multi-node progression and reopen closure end-to-end against real service', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const taskId = 'guard-' + randomUUID(), scope = { projectId: f.projectId, taskId }
  const guard = new TaskCliTransitionGuard()
  let launchContext: string | undefined
  const cliWrite = (kind: string, operationId: string, body: unknown, options: { turnId?: string; confirmTransition?: boolean } = {}) =>
    executeTaskKernelCli(
      {
        action: 'unified-task.cli.write',
        values: {
          kind,
          ...(launchContext ? {context:launchContext} : {}),
          'operation-id': operationId,
          input: JSON.stringify(body),
          ...(options.confirmTransition ? { 'confirm-transition': true } : {}),
        },
      },
      command => f.invoke(command, 'owner'),
      { guard, turnId: options.turnId },
    )
  const getView = () => f.invoke({ contractVersion: 1, action: 'task.view.get', scope }, 'owner') as Promise<TaskView>

  await f.invoke({
    contractVersion: 1,
    action: 'task.create',
    scope,
    operationId: 'create-' + taskId,
    input: {
      title: '跨节点节奏保护端到端验证',
      goal: '验证同一 turn 内跨节点推进和重开后直接关单均受保护，新 turn 或显式确认后可无缝继续',
      scope: '三节点真实任务全链路',
      completionCriteria: '分析、实现、验证三节点按确认节奏推进并可重开再关闭',
      typeKey: 'default',
    },
  }, 'owner')
  let view = await getView()
  const analysisId = view.flow.nodes[0].nodeId
  launchContext=JSON.stringify({contractVersion:1,componentId:'team-collaboration',scope:{...scope,nodeId:analysisId},authority:{subject:f.identity.subject,serviceBindingId:f.identity.serviceBindingId},source:{sessionId:'node-entry-native',cwd:'/fixed/work',owner:{adapterId:'chrys',instanceId:'/icode',environment:'local'}},locator:{requestId:'node-entry',componentId:'team-collaboration'}})
  const devId = 'dev', verifyId = 'verify'
  await f.invoke({
    contractVersion: 1,
    action: 'task.flow.apply',
    scope,
    operationId: 'flow-' + taskId,
    expected: { taskRevision: view.task.revision },
    input: {
      nodes: [
        { ...view.flow.nodes[0], ownerId: 'owner', impact: 'keep' },
        { nodeId: devId, title: '开发实现', required: true, ownerId: 'owner', impact: 'keep' },
        { nodeId: verifyId, title: '验证结果', required: true, ownerId: 'owner', impact: 'keep' },
      ],
      edges: [
        { id: 'e-1', from: analysisId, to: devId, kind: 'dependency', label: '分析后开发' },
        { id: 'e-2', from: devId, to: verifyId, kind: 'dependency', label: '开发后验证' },
      ],
      reason: '展开三节点流程',
      expectedNodes: view.nodes.map(n => ({ nodeId: n.nodeId, nodeRevision: n.revision, roundId: n.round.roundId })),
    },
  }, 'owner')
  view = await getView()
  const nodeById = (id: string) => view.nodes.find(n => n.nodeId === id)!

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const sub = await cliWrite('result.submit', 'res-a-' + taskId, {
      scope: { ...scope, nodeId: analysisId },
      input: { resultId: 'res-a', roundId: nodeById(analysisId).round.roundId, text: '需求分析结论', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
    }, { turnId: 'turn-1' })
    a.equal(sub.status, 'ok')
    const completed = await cliWrite('node.complete', 'comp-a-' + taskId, {
      scope: { ...scope, nodeId: analysisId },
      expected: { taskRevision: view.task.revision, nodeRevision: nodeById(analysisId).revision, roundId: nodeById(analysisId).round.roundId },
      input: { resultRefs: [{ resultId: 'res-a', version: 1 }], reason: '完成分析' },
    }, { turnId: 'turn-1' })
    a.equal(completed.status, 'ok')
    a.match(String((completed as { value: { nextStep?: string } }).value.nextStep ?? ''), /summarize the outcome and ask the user/i)
  })

  view = await getView()
  const blockedStart = await cliWrite('node.start', 'start-dev-blocked-' + taskId, {
    scope: { ...scope, nodeId: devId },
    expected: { taskRevision: view.task.revision, nodeRevision: nodeById(devId).revision, roundId: nodeById(devId).round.roundId },
    input: {},
  }, { turnId: 'turn-1' })
  if (blockedStart.status !== 'rejected') throw new Error('expected cross-node start in same turn to be rejected')
  const blockedComplete = await cliWrite('node.complete', 'comp-dev-blocked-' + taskId, {
    scope: { ...scope, nodeId: devId },
    expected: { taskRevision: view.task.revision, nodeRevision: nodeById(devId).revision, roundId: nodeById(devId).round.roundId },
    input: { resultRefs: [{ resultId: 'res-dev', version: 1 }], reason: '越界直接完成开发' },
  }, { turnId: 'turn-1' })
  if (blockedComplete.status !== 'rejected') throw new Error('expected cross-node complete in same turn to be rejected')

  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const afterBlock = await getView()
    a.equal(afterBlock.nodes.find(n => n.nodeId === devId)!.round.state, 'pending')
    a.match(blockedStart.error.message, /confirmation-required.*--confirm-transition/)
    a.match(blockedComplete.error.message, /confirmation-required.*--confirm-transition/)

    const started = await cliWrite('node.start', 'start-dev-ok-' + taskId, {
      scope: { ...scope, nodeId: devId },
      expected: { taskRevision: afterBlock.task.revision, nodeRevision: afterBlock.nodes.find(n => n.nodeId === devId)!.revision, roundId: afterBlock.nodes.find(n => n.nodeId === devId)!.round.roundId },
      input: {},
    }, { turnId: 'turn-1', confirmTransition: true })
    a.equal(started.status, 'ok')
    view = await getView()
    const subDev = await cliWrite('result.submit', 'res-dev-' + taskId, {
      scope: { ...scope, nodeId: devId },
      input: { resultId: 'res-dev', roundId: nodeById(devId).round.roundId, text: '开发实现完成', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
    }, { turnId: 'turn-1' })
    a.equal(subDev.status, 'ok')
    const compDev = await cliWrite('node.complete', 'comp-dev-ok-' + taskId, {
      scope: { ...scope, nodeId: devId },
      expected: { taskRevision: view.task.revision, nodeRevision: nodeById(devId).revision, roundId: nodeById(devId).round.roundId },
      input: { resultRefs: [{ resultId: 'res-dev', version: 1 }], reason: '用户已授权，完成开发' },
    }, { turnId: 'turn-1', confirmTransition: true })
    a.equal(compDev.status, 'ok')
    a.match(String((compDev as { value: { nextStep?: string } }).value.nextStep ?? ''), /summarize the outcome and ask the user/i)
  })

  view = await getView()
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const subVerify = await cliWrite('result.submit', 'res-v-' + taskId, {
      scope: { ...scope, nodeId: verifyId },
      input: { resultId: 'res-v', roundId: nodeById(verifyId).round.roundId, text: '验证全部通过', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
    }, { turnId: 'turn-2' })
    a.equal(subVerify.status, 'ok')
    const compVerify = await cliWrite('node.complete', 'comp-v-' + taskId, {
      scope: { ...scope, nodeId: verifyId },
      expected: { taskRevision: view.task.revision, nodeRevision: nodeById(verifyId).revision, roundId: nodeById(verifyId).round.roundId },
      input: { resultRefs: [{ resultId: 'res-v', version: 1 }], reason: '验证通过并结单', taskGoalAchieved: true },
    }, { turnId: 'turn-2' })
    a.equal(compVerify.status, 'ok')
    a.equal((compVerify as { value: { nextStep?: string } }).value.nextStep, undefined)
  })

  view = await getView()
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.task.reopen', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const reopened = await cliWrite('task.reopen', 'reopen-' + taskId, {
      scope,
      expected: { taskRevision: view.task.revision },
      input: { reason: '补充验收问题', nodeIds: [verifyId] },
    }, { turnId: 'turn-3' })
    a.equal(reopened.status, 'ok')
    a.match(String((reopened as { value: { nextStep?: string } }).value.nextStep ?? ''), /confirm the recovery scope with the user/i)
  })

  view = await getView()
  await observedOperation(flow, () => f.carrier.records, { name: 'collab.task.node.complete', componentId: 'team-collaboration-server', terminal: 'ok' }, async (a: Assertions) => {
    const subVerify2 = await cliWrite('result.submit', 'res-v2-' + taskId, {
      scope: { ...scope, nodeId: verifyId },
      input: { resultId: 'res-v2', roundId: nodeById(verifyId).round.roundId, text: '补充验证通过', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
    }, { turnId: 'turn-3' })
    a.equal(subVerify2.status, 'ok')
    const blockedReclose = await cliWrite('node.complete', 'reclose-blocked-' + taskId, {
      scope: { ...scope, nodeId: verifyId },
      expected: { taskRevision: view.task.revision, nodeRevision: nodeById(verifyId).revision, roundId: nodeById(verifyId).round.roundId },
      input: { resultRefs: [{ resultId: 'res-v2', version: 1 }], reason: '直接重新关单', taskGoalAchieved: true },
    }, { turnId: 'turn-3' })
    a.equal(blockedReclose.status, 'rejected')
    if (blockedReclose.status === 'rejected') a.match(blockedReclose.error.message, /confirmation-required.*closing the task.*--confirm-transition/)

    const confirmedReclose = await cliWrite('node.complete', 'reclose-ok-' + taskId, {
      scope: { ...scope, nodeId: verifyId },
      expected: { taskRevision: view.task.revision, nodeRevision: nodeById(verifyId).revision, roundId: nodeById(verifyId).round.roundId },
      input: { resultRefs: [{ resultId: 'res-v2', version: 1 }], reason: '用户已确认重新关单', taskGoalAchieved: true },
    }, { turnId: 'turn-3', confirmTransition: true })
    a.equal(confirmedReclose.status, 'ok')
    const finalView = await getView()
    a.equal(finalView.task.status, 'completed')
  })
})

flowTest('task owner exercises delegated single-task governance while non-owners are denied and transfer revokes access', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const projectId = f.projectId, taskId = 'delegated-' + randomUUID(), scope = { projectId, taskId }
  const nodeScope = (nodeId: string) => ({ ...scope, nodeId })
  const runOp = async <T>(action: string, command: Record<string, unknown>, subject: string, terminal: 'ok' | 'error', inspect: (a: Assertions, run: () => Promise<T>) => Promise<void>) => {
    await observedOperation(flow, () => f.carrier.records, { name: `collab.task.${action}`, componentId: 'team-collaboration-server', terminal }, async (a: Assertions) => {
      await inspect(a, () => f.invoke({ contractVersion: 1, action, ...command }, subject) as Promise<T>)
    })
  }
  const expectDenied = (action: string, command: Record<string, unknown>, subject: string) =>
    runOp(action, command, subject, 'error', async (a: Assertions, run) => {
      await a.rejects(run, (error: unknown) => (error as { status?: number; code?: string }).status === 403 && (error as { code?: string }).code === 'permission-denied')
    })

  await new ProjectTemplateStore(f.database).publish(projectId, 'owner', {
    expectedRevision: 0,
    source: JSON.stringify({
      id: 'governance-analysis',
      title: '自治分析单节点模板',
      category: 'default',
      nodes: [{
        id: 'analysis',
        title: '任务分析',
        nodeType: 'task-analysis',
        join: 'all',
        roles: { responsible: ['任务负责人'] },
        guidance: ['确认目标、范围与后续流程'],
        completion: ['分析结论与后续流程已确认'],
      }],
      edges: [],
    }, null, 2),
  })
  await runOp('task.create', {
    scope,
    operationId: `create-${taskId}`,
    input: { title: '任务负责人自治闭环', goal: '完成单任务全流程治理', completionCriteria: '所有治理动作均可审计并闭环', typeKey: 'governance-analysis' },
  }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.ownerId, 'member-owner')
  })

  let view!: TaskView
  const refresh = async (subject = 'member-owner') => {
    await runOp('task.view.get', { scope }, subject, 'ok', async (a: Assertions, run) => {
      view = await run() as TaskView
      a.equal(view.task.taskId, taskId)
    })
  }
  await refresh()
  const analysisId = view.flow.nodes[0].nodeId
  const nodeById = (id: string) => view.nodes.find(item => item.nodeId === id)!
  const nodeExpected = (id: string) => ({ taskRevision: view.task.revision, nodeRevision: nodeById(id).revision, roundId: nodeById(id).round.roundId })
  const basis = () => view.nodes.map(item => ({ nodeId: item.nodeId, nodeRevision: item.revision, roundId: item.round.roundId }))

  await runOp('task.flow.apply', {
    scope,
    operationId: `flow-init-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: {
      nodes: [
        { ...view.flow.nodes[0], ownerId: 'member-owner', impact: 'keep' },
        { nodeId: 'impl', title: '核心开发', required: true, ownerId: 'other-member', impact: 'keep' },
        { nodeId: 'extra', title: '待裁剪节点', required: true, ownerId: null, impact: 'keep' },
        { nodeId: 'cond', title: '条件验收', required: true, ownerId: null, impact: 'keep' },
      ],
      edges: [
        { id: 'e-an-impl', from: analysisId, to: 'impl', kind: 'dependency', label: '分析后开发' },
        { id: 'e-an-extra', from: analysisId, to: 'extra', kind: 'dependency', label: '分析后执行' },
        { id: 'e-impl-cond', from: 'impl', to: 'cond', kind: 'conditional', label: '按结果判定', condition: { nodeId: 'impl', output: 'needed', equals: 'yes' } },
      ],
      reason: '展开初始多节点流程',
      expectedNodes: basis(),
    },
  }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.flowRevision, 2)
  })
  await refresh()

  await runOp('task.summary.get', { scope }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const summary = await run() as { permissions: { manage: boolean; contribute: boolean; nodeDecision: boolean | null } }
    a.equal(summary.permissions.manage, true)
    a.equal(summary.permissions.contribute, true)
    a.equal(summary.permissions.nodeDecision, null)
  })
  await runOp('task.summary.get', { scope }, 'other-member', 'ok', async (a: Assertions, run) => {
    const summary = await run() as { permissions: { manage: boolean } }
    a.equal(summary.permissions.manage, false)
  })
  await runOp('task.summary.get', { scope }, 'owner', 'ok', async (a: Assertions, run) => {
    const summary = await run() as { permissions: { manage: boolean } }
    a.equal(summary.permissions.manage, true)
  })
  await runOp('task.context.get', { scope }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const context = await run() as { work: { permissions: { manage: boolean; nodeDecision: boolean | null } } }
    a.equal(context.work.permissions.manage, true)
    a.equal(context.work.permissions.nodeDecision, null)
  })
  await runOp('task.context.get', { scope }, 'other-member', 'ok', async (a: Assertions, run) => {
    const context = await run() as { work: { permissions: { manage: boolean } } }
    a.equal(context.work.permissions.manage, false)
  })
  await runOp('node.context.get', { scope: nodeScope('impl') }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const context = await run() as TaskNodeContext
    a.equal(context.work.permissions.manage, true)
    a.equal(context.work.permissions.nodeDecision, true)
  })
  await runOp('node.context.get', { scope: nodeScope('impl') }, 'other-member', 'ok', async (a: Assertions, run) => {
    const context = await run() as TaskNodeContext
    a.equal(context.work.permissions.manage, false)
    a.equal(context.work.permissions.nodeDecision, true)
  })
  await runOp('node.context.get', { scope: nodeScope('extra') }, 'other-member', 'ok', async (a: Assertions, run) => {
    const context = await run() as TaskNodeContext
    a.equal(context.work.permissions.manage, false)
    a.equal(context.work.permissions.nodeDecision, false)
  })

  await expectDenied('task.requirements.apply', {
    scope,
    operationId: `req-denied-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { goal: '完成单任务全流程治理', scope: '越权补填', completionCriteria: '所有治理动作均可审计并闭环', reason: '非负责人尝试改需求', expectedNodes: basis() },
  }, 'other-member')
  await runOp('task.requirements.apply', {
    scope,
    operationId: `req-owner-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { goal: '完成单任务全流程治理', scope: '明确本次自治范围', completionCriteria: '所有治理动作均可审计并闭环', reason: '任务分析补填范围', expectedNodes: basis() },
  }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.requirementRevision, 2)
    const saved = await f.database.query<{ actor_id: string; body: { reason: string; scope: string } }>(
      "SELECT actor_id, body FROM task_kernel_versions WHERE task_id=$1 AND kind='requirement' AND revision=2",
      [taskId],
    )
    a.equal(saved.rows[0].actor_id, 'member-owner')
    a.equal(saved.rows[0].body.reason, '任务分析补填范围')
    a.equal(saved.rows[0].body.scope, '明确本次自治范围')
  })
  await refresh()

  const nonAdditiveNodes = [
    { ...view.flow.nodes[0], ownerId: 'member-owner', impact: 'keep' },
    { nodeId: 'impl', title: '核心实现', required: true, ownerId: 'other-member', impact: 'keep' },
    { nodeId: 'unassigned', title: '未指派节点', required: true, ownerId: null, impact: 'keep' },
    { nodeId: 'cond', title: '条件验收', required: true, ownerId: null, impact: 'keep' },
  ]
  const nonAdditiveEdges = [
    { id: 'e-an-impl', from: analysisId, to: 'impl', kind: 'dependency', label: '分析后开发' },
    { id: 'e-an-unassigned', from: analysisId, to: 'unassigned', kind: 'dependency', label: '分析后兜底执行' },
    { id: 'e-impl-cond', from: 'impl', to: 'cond', kind: 'conditional', label: '按结果判定', condition: { nodeId: 'impl', output: 'needed', equals: 'yes' } },
  ]
  await expectDenied('task.flow.apply', {
    scope,
    operationId: `flow-denied-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { nodes: nonAdditiveNodes, edges: nonAdditiveEdges, reason: '非负责人尝试删改节点', expectedNodes: basis() },
  }, 'other-member')
  await runOp('task.flow.apply', {
    scope,
    operationId: `flow-drop-analysis-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { nodes: nonAdditiveNodes.slice(1), edges: [nonAdditiveEdges[2]], reason: '尝试删除任务分析节点', expectedNodes: basis() },
  }, 'member-owner', 'error', async (a: Assertions, run) => {
    await a.rejects(run, (error: unknown) => (error as { code?: string }).code === 'conditions-unmet')
  })
  await runOp('node.applicability.decide', {
    scope: nodeScope(analysisId),
    operationId: `na-analysis-${taskId}`,
    expected: nodeExpected(analysisId),
    input: { decisionId: `na-analysis-${taskId}`, verdict: 'not-applicable', reason: '尝试跳过任务分析', prerequisites: [], assessments: [] },
  }, 'member-owner', 'error', async (a: Assertions, run) => {
    await a.rejects(run, (error: unknown) => (error as { code?: string }).code === 'conditions-unmet')
  })
  await runOp('task.flow.apply', {
    scope,
    operationId: `flow-owner-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { nodes: nonAdditiveNodes, edges: nonAdditiveEdges, reason: '精简并调整流程节点', expectedNodes: basis() },
  }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.flowRevision, 3)
    const version = await f.database.query<{ actor_id: string; body: { reason: string } }>(
      "SELECT actor_id, body FROM task_kernel_versions WHERE task_id=$1 AND kind='flow' AND revision=3",
      [taskId],
    )
    a.equal(version.rows[0].actor_id, 'member-owner')
    a.equal(version.rows[0].body.reason, '精简并调整流程节点')
    const retired = await f.database.query<{ actor_id: string; body: { reason: string } }>(
      "SELECT actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND kind='flow-retire' AND node_id='extra'",
      [taskId],
    )
    a.equal(retired.rows[0].actor_id, 'member-owner')
    a.equal(retired.rows[0].body.reason, '精简并调整流程节点')
  })
  await refresh()

  await runOp('result.submit', {
    scope: nodeScope(analysisId),
    operationId: `res-an-${taskId}`,
    input: { resultId: 'res-an', roundId: nodeById(analysisId).round.roundId, text: '任务分析完成', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await runOp('node.complete', {
    scope: nodeScope(analysisId),
    operationId: `comp-an-${taskId}`,
    expected: nodeExpected(analysisId),
    input: { resultRefs: [{ resultId: 'res-an', version: 1 }], reason: '任务分析结论确认', analysisConfirmation: { flowRevision: view.task.flowRevision } },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.round.state, 'completed') })
  await refresh()

  await expectDenied('node.start', { scope: nodeScope('unassigned'), operationId: `start-unassigned-denied-${taskId}`, expected: nodeExpected('unassigned'), input: {} }, 'other-member')
  await expectDenied('node.start', { scope: nodeScope('impl'), operationId: `start-impl-denied-${taskId}`, expected: nodeExpected('impl'), input: {} }, 'third-member')

  await runOp('node.start', { scope: nodeScope('unassigned'), operationId: `start-unassigned-${taskId}`, expected: nodeExpected('unassigned'), input: {} }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.node?.round.state, 'in-progress')
  })
  await refresh()
  await runOp('result.submit', {
    scope: nodeScope('unassigned'),
    operationId: `res-unassigned-${taskId}`,
    input: { resultId: 'res-unassigned', roundId: nodeById('unassigned').round.roundId, text: '未指派节点成果', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await runOp('node.complete', {
    scope: nodeScope('unassigned'),
    operationId: `comp-unassigned-${taskId}`,
    expected: nodeExpected('unassigned'),
    input: { resultRefs: [{ resultId: 'res-unassigned', version: 1 }], reason: '任务负责人兜底完成未指派节点' },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.round.state, 'completed') })
  await refresh()
  await runOp('node.reopen', {
    scope: nodeScope('unassigned'),
    operationId: `reopen-unassigned-${taskId}`,
    expected: nodeExpected('unassigned'),
    input: { reason: '任务负责人重开未指派节点待继续验证' },
  }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.node?.round.state, 'pending')
    const decisions = await f.database.query<{ kind: string; actor_id: string; body: { reason: string } }>(
      "SELECT kind, actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND node_id='unassigned' AND kind IN ('node-complete','node-reopen') ORDER BY created_sequence",
      [taskId],
    )
    a.equal(decisions.rows.length, 2)
    a.equal(decisions.rows[0].actor_id, 'member-owner'); a.equal(decisions.rows[0].body.reason, '任务负责人兜底完成未指派节点')
    a.equal(decisions.rows[1].actor_id, 'member-owner'); a.equal(decisions.rows[1].body.reason, '任务负责人重开未指派节点待继续验证')
  })
  await refresh()

  await runOp('node.start', { scope: nodeScope('impl'), operationId: `start-impl-${taskId}`, expected: nodeExpected('impl'), input: {} }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.node?.round.state, 'in-progress')
  })
  await refresh()
  await runOp('result.submit', {
    scope: nodeScope('impl'),
    operationId: `res-impl-1-${taskId}`,
    input: { resultId: 'res-impl-1', roundId: nodeById('impl').round.roundId, text: '初版实现成果', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await runOp('node.complete', {
    scope: nodeScope('impl'),
    operationId: `comp-impl-1-${taskId}`,
    expected: nodeExpected('impl'),
    input: { resultRefs: [{ resultId: 'res-impl-1', version: 1 }], reason: '任务负责人兜底完成他人名下节点' },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.round.state, 'completed') })
  await refresh()
  await runOp('node.reopen', {
    scope: nodeScope('impl'),
    operationId: `reopen-impl-${taskId}`,
    expected: nodeExpected('impl'),
    input: { reason: '任务负责人重开他人名下节点补齐细节' },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.round.state, 'pending') })
  await refresh()
  await runOp('result.submit', {
    scope: nodeScope('impl'),
    operationId: `res-impl-2-${taskId}`,
    input: { resultId: 'res-impl-2', roundId: nodeById('impl').round.roundId, text: '最终实现成果', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await runOp('node.complete', {
    scope: nodeScope('impl'),
    operationId: `comp-impl-2-${taskId}`,
    expected: nodeExpected('impl'),
    input: { resultRefs: [{ resultId: 'res-impl-2', version: 1 }], reason: '任务负责人复核完成他人名下节点' },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.node?.round.state, 'completed') })
  await refresh()

  await runOp('task.list', { scope: { projectId }, input: { participantId: 'member-owner', limit: 20, includePersonalWork: true } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    const item = page.tasks.find(entry => entry.taskId === taskId)!
    a.ok(item.personalWork?.actions.some(action => action.kind === 'assess' && action.nodeId === 'cond'))
  })
  await runOp('task.list', { scope: { projectId }, input: { participantId: 'other-member', limit: 20, includePersonalWork: true } }, 'other-member', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    const item = page.tasks.find(entry => entry.taskId === taskId)!
    a.equal(item.personalWork?.actions.some(action => action.kind === 'assess'), false)
  })
  const implNode = nodeById('impl')
  const applicabilityInput = {
    decisionId: `cond-na-${taskId}`,
    verdict: 'not-applicable' as const,
    reason: '不命中条件分支',
    prerequisites: [{ edgeId: 'e-impl-cond', roundId: implNode.round.roundId, nodeRevision: implNode.revision, decisionId: implNode.round.decisionId }],
    assessments: [{ edgeId: 'e-impl-cond', sourceRoundId: implNode.round.roundId, sourceNodeRevision: implNode.revision, sourceDecisionId: implNode.round.decisionId!, declaredValue: 'no' }],
  }
  await expectDenied('node.applicability.decide', { scope: nodeScope('cond'), operationId: `na-denied-${taskId}`, expected: nodeExpected('cond'), input: applicabilityInput }, 'other-member')
  await runOp('node.applicability.decide', { scope: nodeScope('cond'), operationId: `na-owner-${taskId}`, expected: nodeExpected('cond'), input: applicabilityInput }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.node?.round.state, 'not-applicable')
    const saved = await f.database.query<{ actor_id: string; body: { reason: string } }>(
      "SELECT actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND id=$2 AND kind='node-applicability'",
      [taskId, applicabilityInput.decisionId],
    )
    a.equal(saved.rows[0].actor_id, 'member-owner')
    a.equal(saved.rows[0].body.reason, '不命中条件分支')
  })
  await refresh()

  const nodeReqId = `node-req-${taskId}`, taskReqId = `task-req-${taskId}`, propId = `prop-req-${taskId}`
  await runOp('node.action.request', {
    scope: nodeScope('unassigned'),
    operationId: `req-node-${taskId}`,
    expected: nodeExpected('unassigned'),
    input: { requestId: nodeReqId, kind: 'start', reason: '申请启动未指派节点' },
  }, 'other-member', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await runOp('task.action.request', {
    scope,
    operationId: `req-cancel-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { requestId: taskReqId, kind: 'cancel', reason: '提议取消任务' },
  }, 'other-member', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })

  await runOp('task.list', { scope: { projectId }, input: { participantId: 'member-owner', limit: 20, includePersonalWork: true } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    const item = page.tasks.find(entry => entry.taskId === taskId)!
    a.ok(item.personalWork?.actions.some(action => action.kind === 'review' && action.nodeId === undefined))
    a.ok(item.personalWork?.actions.some(action => action.kind === 'review' && action.nodeId === 'unassigned'))
  })

  await expectDenied('node.action.decide', { scope: nodeScope('unassigned'), operationId: `dec-node-denied-${taskId}`, expected: nodeExpected('unassigned'), input: { requestId: nodeReqId, decision: 'accept', reason: '越权审批节点' } }, 'other-member')
  await expectDenied('task.action.decide', { scope, operationId: `dec-task-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { requestId: taskReqId, decision: 'reject', reason: '越权审批取消' } }, 'other-member')

  await runOp('node.action.decide', { scope: nodeScope('unassigned'), operationId: `dec-node-owner-${taskId}`, expected: nodeExpected('unassigned'), input: { requestId: nodeReqId, decision: 'accept', reason: '任务负责人批准启动节点' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.node?.round.state, 'in-progress')
  })
  await runOp('task.action.decide', { scope, operationId: `dec-task-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { requestId: taskReqId, decision: 'reject', reason: '任务负责人驳回取消请求' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.status, 'in-progress')
  })
  await refresh()

  await runOp('task.requirements.propose', {
    scope,
    operationId: `prop-req-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: {
      proposalId: propId,
      goal: '完成单任务全流程治理（含提议修订）',
      scope: '明确本次自治范围与提议修订',
      completionCriteria: '所有治理动作均可审计并闭环',
      reason: '普通成员提交需求修订提议',
      expectedNodes: basis(),
      impacts: [{ nodeId: analysisId, impact: 'keep' }, { nodeId: 'impl', impact: 'keep' }, { nodeId: 'cond', impact: 'recheck' }],
    },
  }, 'other-member', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await expectDenied('task.change.decide', { scope, operationId: `dec-prop-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { proposalId: propId, decision: 'accept', reason: '越权审批提议' } }, 'other-member')
  await runOp('task.change.decide', { scope, operationId: `dec-prop-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { proposalId: propId, decision: 'accept', reason: '任务负责人批准需求修订提议' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.requirementRevision, 3)
    const decisions = await f.database.query<{ kind: string; actor_id: string; body: { reason: string } }>(
      "SELECT kind, actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND kind IN ('request-decision','proposal-decision') ORDER BY created_sequence",
      [taskId],
    )
    a.equal(decisions.rows.length, 3)
    a.deepEqual(decisions.rows.map(row => [row.kind, row.actor_id, row.body.reason]), [
      ['request-decision', 'member-owner', '任务负责人批准启动节点'],
      ['request-decision', 'member-owner', '任务负责人驳回取消请求'],
      ['proposal-decision', 'member-owner', '任务负责人批准需求修订提议'],
    ])
  })
  await refresh()

  await expectDenied('task.type.change', { scope, operationId: `type-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { typeKey: 'bug', reason: '越权改类型' } }, 'other-member')
  await runOp('task.type.change', { scope, operationId: `type-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { typeKey: 'bug', reason: '任务负责人调整任务分类' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.typeKey, 'bug')
    const saved = await f.database.query<{ actor_id: string; body: { reason: string } }>(
      "SELECT actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND kind='task-type-change'",
      [taskId],
    )
    a.equal(saved.rows[0].actor_id, 'member-owner')
    a.equal(saved.rows[0].body.reason, '任务负责人调整任务分类')
  })
  await refresh()

  await expectDenied('task.cancel', { scope, operationId: `cancel-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { reason: '越权取消' } }, 'other-member')
  await runOp('task.cancel', { scope, operationId: `cancel-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { reason: '任务负责人暂缓任务' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.status, 'cancelled')
  })
  await refresh()
  await expectDenied('task.reopen', { scope, operationId: `reopen-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { reason: '越权重开', nodeIds: ['unassigned'] } }, 'other-member')
  await runOp('task.reopen', { scope, operationId: `reopen-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { reason: '任务负责人重开任务继续推进', nodeIds: ['unassigned'] } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.status, 'in-progress')
    const decisions = await f.database.query<{ kind: string; actor_id: string; body: { reason: string } }>(
      "SELECT kind, actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND kind IN ('task-cancel','task-reopen') ORDER BY created_sequence",
      [taskId],
    )
    a.deepEqual(decisions.rows.map(row => [row.kind, row.actor_id, row.body.reason]), [
      ['task-cancel', 'member-owner', '任务负责人暂缓任务'],
      ['task-reopen', 'member-owner', '任务负责人重开任务继续推进'],
    ])
  })
  await refresh()

  await runOp('task.requirements.apply', {
    scope,
    operationId: `req-biz-owner-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: {
      goal: '项目负责人兜底调整目标',
      scope: '明确本次自治范围与提议修订',
      completionCriteria: '所有治理动作均可审计并闭环',
      reason: '项目负责人兜底维护',
      expectedNodes: basis(),
      impacts: [{ nodeId: analysisId, impact: 'keep' }, { nodeId: 'impl', impact: 'keep' }],
    },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.requirementRevision, 4)
    const saved = await f.database.query<{ actor_id: string }>(
      "SELECT actor_id FROM task_kernel_versions WHERE task_id=$1 AND kind='requirement' AND revision=4",
      [taskId],
    )
    a.equal(saved.rows[0].actor_id, 'owner')
  })
  await refresh('owner')
  await runOp('node.start', { scope: nodeScope('unassigned'), operationId: `start-biz-owner-${taskId}`, expected: nodeExpected('unassigned'), input: {} }, 'owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.node?.round.state, 'in-progress')
  })
  await refresh('owner')

  await expectDenied('task.owner.transfer', { scope, operationId: `transfer-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { ownerId: 'other-member', reason: '非负责人尝试转交' } }, 'other-member')
  await runOp('task.owner.transfer', { scope, operationId: `transfer-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { ownerId: 'other-member', reason: '转交任务负责权' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.ownerId, 'other-member')
    const saved = await f.database.query<{ actor_id: string; body: { previousOwnerId: string; ownerId: string; reason: string } }>(
      "SELECT actor_id, body FROM task_kernel_decisions WHERE task_id=$1 AND kind='task-owner-transfer'",
      [taskId],
    )
    a.equal(saved.rows[0].actor_id, 'member-owner')
    a.deepEqual(saved.rows[0].body, { previousOwnerId: 'member-owner', ownerId: 'other-member', reason: '转交任务负责权' })
  })
  await refresh('other-member')

  await runOp('task.summary.get', { scope }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as { permissions: { manage: boolean } }).permissions.manage, false)
  })
  await runOp('task.summary.get', { scope }, 'other-member', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as { permissions: { manage: boolean } }).permissions.manage, true)
  })
  await expectDenied('task.requirements.apply', {
    scope,
    operationId: `req-after-transfer-denied-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { goal: '原负责人尝试继续修改', scope: '已失权', completionCriteria: '不可通过', reason: '原负责人失权验证', expectedNodes: basis(), impacts: [{ nodeId: analysisId, impact: 'keep' }, { nodeId: 'impl', impact: 'keep' }] },
  }, 'member-owner')
  await expectDenied('task.cancel', { scope, operationId: `cancel-after-transfer-denied-${taskId}`, expected: { taskRevision: view.task.revision }, input: { reason: '原负责人尝试取消' } }, 'member-owner')
  await runOp('result.submit', {
    scope: nodeScope('unassigned'),
    operationId: `res-unassigned-2-${taskId}`,
    input: { resultId: 'res-unassigned-2', roundId: nodeById('unassigned').round.roundId, text: '交接后提交成果', requirementRevision: view.task.requirementRevision, flowRevision: view.task.flowRevision },
  }, 'member-owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await expectDenied('node.complete', {
    scope: nodeScope('unassigned'),
    operationId: `comp-after-transfer-denied-${taskId}`,
    expected: nodeExpected('unassigned'),
    input: { resultRefs: [{ resultId: 'res-unassigned-2', version: 1 }], reason: '原负责人尝试兜底完成未指派节点' },
  }, 'member-owner')

  await runOp('task.requirements.apply', {
    scope,
    operationId: `req-new-owner-${taskId}`,
    expected: { taskRevision: view.task.revision },
    input: { goal: '新负责人接管修订', scope: '新负责人确认范围', completionCriteria: '所有治理动作均可审计并闭环', reason: '新负责人接管需求', expectedNodes: basis(), impacts: [{ nodeId: analysisId, impact: 'keep' }, { nodeId: 'impl', impact: 'keep' }] },
  }, 'other-member', 'ok', async (a: Assertions, run) => {
    const receipt = await run() as TaskReceipt
    a.equal(receipt.data.task.requirementRevision, 5)
    const saved = await f.database.query<{ actor_id: string }>(
      "SELECT actor_id FROM task_kernel_versions WHERE task_id=$1 AND kind='requirement' AND revision=5",
      [taskId],
    )
    a.equal(saved.rows[0].actor_id, 'other-member')
  })
  await refresh('other-member')
  await runOp('task.cancel', { scope, operationId: `cancel-new-owner-${taskId}`, expected: { taskRevision: view.task.revision }, input: { reason: '新负责人收口取消' } }, 'other-member', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.status, 'cancelled')
  })

  const unassignedTaskId = 'synced-' + randomUUID(), unassignedScope = { projectId, taskId: unassignedTaskId }
  await runOp('task.create', {
    scope: unassignedScope,
    operationId: `create-${unassignedTaskId}`,
    input: { title: '同步无负责人任务', goal: '核对无负责人权限边界', completionCriteria: '仅项目负责人可先指派', typeKey: 'default' },
  }, 'owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await f.database.query('UPDATE task_kernel_tasks SET owner_id=NULL WHERE id=$1', [unassignedTaskId])
  let unassignedView!: TaskView
  await runOp('task.view.get', { scope: unassignedScope }, 'member-owner', 'ok', async (a: Assertions, run) => {
    unassignedView = await run() as TaskView
    a.equal(unassignedView.task.ownerId, null)
  })
  await runOp('task.summary.get', { scope: unassignedScope }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as { permissions: { manage: boolean } }).permissions.manage, false)
  })
  await expectDenied('task.owner.transfer', { scope: unassignedScope, operationId: `synced-transfer-denied-${unassignedTaskId}`, expected: { taskRevision: unassignedView.task.revision }, input: { ownerId: 'member-owner', reason: '普通成员尝试直接认领' } }, 'member-owner')
  await expectDenied('task.cancel', { scope: unassignedScope, operationId: `synced-cancel-denied-${unassignedTaskId}`, expected: { taskRevision: unassignedView.task.revision }, input: { reason: '普通成员尝试取消无负责人任务' } }, 'member-owner')
  await runOp('task.owner.transfer', { scope: unassignedScope, operationId: `synced-transfer-owner-${unassignedTaskId}`, expected: { taskRevision: unassignedView.task.revision }, input: { ownerId: 'member-owner', reason: '项目负责人指派任务负责人' } }, 'owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.ownerId, 'member-owner')
  })
  await runOp('task.view.get', { scope: unassignedScope }, 'member-owner', 'ok', async (a: Assertions, run) => {
    unassignedView = await run() as TaskView
    a.equal(unassignedView.task.ownerId, 'member-owner')
  })
  await runOp('task.cancel', { scope: unassignedScope, operationId: `synced-cancel-member-${unassignedTaskId}`, expected: { taskRevision: unassignedView.task.revision }, input: { reason: '获得负责权后可自主取消' } }, 'member-owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.status, 'cancelled')
  })
})

flowTest('task management phase 1 supports priority, delivery date, labels, server-side filtering/sorting, heterogeneous source import and iCode context passthrough', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { createHash } = await import('node:crypto')
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const { observationDigestPayload } = await import('@icode-teams/plugin-sdk/foundation/connection-vault')
  const { githubObservationToExternalSource, recordSynchronizedIssue } = await import('../../../domain/team-collaboration/src/service/task-sync-item.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const projectId = f.projectId

  const runOp = async (
    action: string,
    command: Record<string, unknown>,
    subject = 'owner',
    terminal: 'ok' | 'error' = 'ok',
    inspect?: (a: Assertions, run: () => Promise<unknown>) => Promise<void> | void,
  ) => observedOperation(
    flow,
    () => f.carrier.records,
    { name: `collab.task.${action}`, componentId: 'team-collaboration-server', terminal },
    async (a: Assertions) => {
      const exec = () => f.invoke({ contractVersion: 1, action, ...command }, subject)
      if (inspect) { await inspect(a, exec); return }
      if (terminal === 'error') { await a.rejects(exec); return }
      await exec()
    },
  )

  const p0TaskId = `p0-${randomUUID()}`
  const p2TaskId = `p2-${randomUUID()}`
  const unscheduledTaskId = `unsched-${randomUUID()}`
  await runOp('task.create', {
    scope: { projectId, taskId: p0TaskId },
    operationId: `create-${p0TaskId}`,
    input: { title: '线上紧急修复', goal: '修复支付超时', completionCriteria: '回归通过', priority: 'p0', deliveryDate: '2026-12-06', labels: ['hotfix', 'backend'] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    a.equal(r.data.task.priority, 'p0')
    a.equal(r.data.task.deliveryDate, '2026-12-06')
    a.deepEqual(r.data.task.labels, ['hotfix', 'backend'])
  })
  await runOp('task.create', {
    scope: { projectId, taskId: p2TaskId },
    operationId: `create-${p2TaskId}`,
    input: { title: '常规需求优化', goal: '优化查询', completionCriteria: '单测通过', priority: 'p2', deliveryDate: '2026-12-10', labels: ['frontend'] },
  }, 'owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).state, 'committed') })
  await runOp('task.create', {
    scope: { projectId, taskId: unscheduledTaskId },
    operationId: `create-${unscheduledTaskId}`,
    input: { title: '待整理任务', goal: '待分析', completionCriteria: '明确方案' },
  }, 'owner', 'ok', async (a: Assertions, run) => { a.equal((await run() as TaskReceipt).data.task.priority, null) })

  const dtsProjection = {
    providerId: 'dts-connector',
    providerName: 'DTS 单据',
    kind: 'ticket',
    externalKey: 'DTS202612070001',
    identityKey: JSON.stringify(['dts-connector', 'dts-prod', 'DTS202612070001']),
    url: 'https://dts.example.internal/ticket/DTS202612070001',
    externalState: '定位中',
    externalStateTone: 'warning' as const,
    facets: [
      { key: 'severity', label: '严重级别', kind: 'badge' as const, value: '严重', tone: 'error' as const, showInList: true, filterable: true },
      { key: 'discoverVersion', label: '发现版本', kind: 'enum' as const, value: '2026.12', showInList: true, filterable: true },
    ],
    observedAt: '2026-12-07T08:00:00.000Z',
  }
  let dtsTaskId = ''
  let dtsRevision = 0
  await runOp('task.external.import', {
    scope: { projectId },
    operationId: `import-dts-1-${randomUUID()}`,
    input: {
      title: '高并发网关连接池超时',
      externalSource: dtsProjection,
      mappingHints: { priority: 'p1', deliveryDate: '2026-12-07', labels: ['dts', 'gateway'], typeKey: 'incident-ticket' },
    },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    dtsTaskId = r.data.task.taskId
    dtsRevision = r.data.task.revision
    a.equal((r.data.reference as { effect: string }).effect, 'created')
    a.equal(r.data.task.priority, 'p1')
    a.equal(r.data.task.deliveryDate, '2026-12-07')
    a.deepEqual(r.data.task.labels, ['dts', 'gateway'])
    a.equal(r.data.task.externalSource?.externalKey, 'DTS202612070001')
  })
  await runOp('task.external.import', {
    scope: { projectId },
    operationId: `import-dts-2-${randomUUID()}`,
    input: {
      title: '高并发网关连接池超时（重复导入）',
      externalSource: dtsProjection,
      mappingHints: { priority: 'p0', deliveryDate: '2026-12-08', labels: ['other'], typeKey: 'unknown-external-type' },
    },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    a.equal(r.data.task.taskId, dtsTaskId)
    a.equal((r.data.reference as { effect: string }).effect, 'existing')
  })
  await runOp('task.external.import', {
    scope: { projectId },
    operationId: `import-dts-bad-type-${randomUUID()}`,
    input: {
      title: '显式无效模板导入',
      typeKey: 'non-existent-template',
      externalSource: {
        ...dtsProjection,
        externalKey: 'DTS202612079999',
        identityKey: JSON.stringify(['dts-connector', 'dts-prod', 'DTS202612079999']),
      },
    },
  }, 'owner', 'error', async (a: Assertions, run) => {
    await a.rejects(run, (error: unknown) => (error as { status?: number }).status === 404)
  })

  await runOp('task.attributes.update', {
    scope: { projectId, taskId: dtsTaskId },
    operationId: `attr-update-${dtsTaskId}`,
    expected: { taskRevision: dtsRevision },
    input: { priority: 'p3', deliveryDate: '2026-12-12', labels: ['dts', 'triaged'] },
  }, 'member-a', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    dtsRevision = r.data.task.revision
    a.equal(r.data.task.priority, 'p3')
    a.equal(r.data.task.deliveryDate, '2026-12-12')
    a.deepEqual(r.data.task.labels, ['dts', 'triaged'])
  })
  await runOp('task.attributes.update', {
    scope: { projectId, taskId: dtsTaskId },
    operationId: `attr-stale-${dtsTaskId}`,
    expected: { taskRevision: dtsRevision - 1 },
    input: { priority: 'p0' },
  }, 'member-a', 'error')

  const ghBase = {
    sourceRef: { provider: 'github' as const, instance: 'https://api.github.com', repositoryId: '9001', kind: 'issue' as const, number: 142 },
    externalVersion: '2026-12-07T08:00:00.000Z',
    checkedAt: '2026-12-07T08:00:00.000Z',
    evidence: {
      title: '支持任务列表按优先级排序',
      text: 'Issue 正文',
      url: 'https://github.com/org/repo/issues/142',
      state: 'open' as const,
      capture: 'issue-body' as const,
      labels: ['P1', 'enhancement'],
      milestone: { title: '2026-12-09', dueOn: '2026-12-09' },
      author: 'octocat',
    },
  }
  const ghObs1 = {
    ...ghBase,
    observationId: `obs-${randomUUID()}`,
    digest: createHash('sha256').update(observationDigestPayload(ghBase)).digest('hex'),
    observedAt: '2026-12-07T08:00:00.000Z',
    sharing: { projectId, scope: 'project-members' as const, authorizedBy: 'owner' },
  }
  const previewGh = githubObservationToExternalSource(ghObs1)
  const peer = f.peer('owner')
  const synced = await recordSynchronizedIssue(f.database, projectId, ghObs1, 'owner', peer)
  let ghRevision = 1
  await runOp('task.attributes.update', {
    scope: { projectId, taskId: synced.taskId },
    operationId: `attr-gh-${synced.taskId}`,
    expected: { taskRevision: ghRevision },
    input: { priority: 'p0', deliveryDate: '2026-12-08' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    a.equal(previewGh.projection.externalKey, '#142')
    a.equal(previewGh.hints.priority, 'p1')
    a.equal(previewGh.hints.deliveryDate, '2026-12-09')
    a.equal(synced.effect, 'created')
    const r = await run() as TaskReceipt
    ghRevision = r.data.task.revision
    a.equal(r.data.task.priority, 'p0')
  })
  const ghBase2 = { ...ghBase, externalVersion: '2026-12-07T09:00:00.000Z', checkedAt: '2026-12-07T09:00:00.000Z', evidence: { ...ghBase.evidence, labels: ['P3', 'enhancement'], state: 'closed' as const } }
  const ghObs2 = { ...ghBase2, observationId: `obs-${randomUUID()}`, digest: createHash('sha256').update(observationDigestPayload(ghBase2)).digest('hex'), observedAt: '2026-12-07T09:00:00.000Z', sharing: { projectId, scope: 'project-members' as const, authorizedBy: 'owner' } }
  const resynced = await recordSynchronizedIssue(f.database, projectId, ghObs2, 'owner', peer)
  await runOp('task.view.get', { scope: { projectId, taskId: synced.taskId } }, 'owner', 'ok', async (a: Assertions, run) => {
    a.equal(resynced.effect, 'updated')
    const view = await run() as TaskView
    a.equal(view.task.priority, 'p0')
    a.equal(view.task.deliveryDate, '2026-12-08')
    a.equal(view.task.externalSource?.externalState, 'closed')
  })

  const ghHistoryBase = {
    sourceRef: { provider: 'github' as const, instance: 'https://api.github.com', repositoryId: '9001', kind: 'issue' as const, number: 143 },
    externalVersion: '2026-12-01T08:00:00.000Z',
    checkedAt: '2026-12-07T08:00:00.000Z',
    evidence: {
      title: '历史已关闭 GitHub Issue',
      text: '历史 Issue 正文',
      url: 'https://github.com/org/repo/issues/143',
      state: 'closed' as const,
      capture: 'issue-body' as const,
      labels: ['bug'],
    },
  }
  const ghHistoryObs = {
    ...ghHistoryBase,
    observationId: `obs-${randomUUID()}`,
    digest: createHash('sha256').update(observationDigestPayload(ghHistoryBase)).digest('hex'),
    observedAt: '2026-12-07T08:00:00.000Z',
    sharing: { projectId, scope: 'project-members' as const, authorizedBy: 'owner' },
  }
  const syncedHistory = await recordSynchronizedIssue(f.database, projectId, ghHistoryObs, 'owner', peer)
  const cancelledTaskId = `cancelled-${randomUUID()}`
  await runOp('task.create', {
    scope: { projectId, taskId: cancelledTaskId },
    operationId: `create-${cancelledTaskId}`,
    input: { title: '已取消任务', goal: '取消项', completionCriteria: '无需交付' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).state, 'committed')
  })
  await runOp('task.cancel', {
    scope: { projectId, taskId: cancelledTaskId },
    operationId: `cancel-${cancelledTaskId}`,
    expected: { taskRevision: 1 },
    input: { reason: '验证已完成/历史视图' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    a.equal((await run() as TaskReceipt).data.task.status, 'cancelled')
  })

  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, view: 'active', sortBy: 'default', includeFacets: true },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    const ids = page.tasks.map(item => item.taskId)
    a.equal(page.tasks[0]?.taskId, p0TaskId)
    a.equal(page.tasks[1]?.taskId, synced.taskId)
    a.equal(ids.includes(cancelledTaskId), false)
    a.equal(ids.includes(syncedHistory.taskId), false)
    a.equal(page.facetsSummary?.providers.some(p => p.providerId === 'dts-connector'), true)
    a.equal(page.facetsSummary?.providers.some(p => p.providerId === 'github'), true)
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, view: 'done' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    const ids = page.tasks.map(item => item.taskId)
    a.equal(ids.includes(cancelledTaskId), true)
    a.equal(ids.includes(syncedHistory.taskId), true)
    a.equal(ids.includes(p0TaskId), false)
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, sourceProviderId: 'dts-connector', sourceFacets: [{ key: 'severity', value: '严重' }] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId), [dtsTaskId])
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, query: 'DTS202612070001' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId), [dtsTaskId])
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, deliveryDateState: 'overdue', today: '2026-12-07' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId), [p0TaskId])
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, triageOnly: true },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    const ids = page.tasks.map(item => item.taskId)
    a.equal(ids.includes(unscheduledTaskId), true)
    a.equal(ids.includes(dtsTaskId), true)
    a.equal(ids.includes(syncedHistory.taskId), false)
  })
  const pagedIds: string[] = []
  let nextCursor: string | null = null
  for (let i = 0; i < 10; i++) {
    await runOp('task.list', {
      scope: { projectId },
      input: { limit: 2, view: 'active', sortBy: 'deliveryDate', sortDir: 'asc', ...(nextCursor ? { cursor: nextCursor } : {}) },
    }, 'owner', 'ok', async (a: Assertions, run) => {
      const page = await run() as TaskListPage
      pagedIds.push(...page.tasks.map(item => item.taskId))
      nextCursor = page.nextCursor
      a.equal(page.hasMore, nextCursor !== null)
      if (!nextCursor) {
        a.equal(new Set(pagedIds).size, 5)
        a.equal(pagedIds.length, 5)
      }
    })
    if (!nextCursor) break
  }

  await observedOperation(
    flow,
    () => f.carrier.records,
    { name: 'collab.task.task.continuation.prepare', componentId: 'team-collaboration-server', terminal: 'ok' },
    async (a: Assertions) => {
      const prepared = await f.invoke({
        action: 'task.continuation.prepare',
        scope: { projectId, taskId: dtsTaskId, linkId: `link-${dtsTaskId}` },
        requestId: `req-${dtsTaskId}`,
        snapshotId: null,
        directory: { bindingId: 'directory', expectedRevision: 1 },
        owner: { adapterId: 'chrys', instanceId: 'native', environment: 'local' },
        configuration: {},
      }, 'owner') as { plan: { manifest: { inlineContext: { value: { opening: string; priority?: string; deliveryDate?: string; externalSource?: { externalKey: string } } } } } }
      const val = prepared.plan.manifest.inlineContext.value
      a.match(val.opening, /排期：优先级 P3（低） · 交付日期 2026-12-12/)
      a.match(val.opening, /外部关联：DTS 单据 DTS202612070001（定位中）/)
      a.equal(val.priority, 'p3')
      a.equal(val.deliveryDate, '2026-12-12')
      a.equal(val.externalSource?.externalKey, 'DTS202612070001')
    },
  )
})

flowTest('task domain binding supports primaryDomain, relatedDomains, updates, domainKeys filtering, and rejects invalid domainKey with 400', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const projectId = f.projectId

  const runOp = async (
    action: string,
    command: Record<string, unknown>,
    subject = 'owner',
    terminal: 'ok' | 'error' = 'ok',
    inspect?: (a: Assertions, run: () => Promise<unknown>) => Promise<void> | void,
  ) => observedOperation(
    flow,
    () => f.carrier.records,
    { name: `collab.task.${action}`, componentId: 'team-collaboration-server', terminal },
    async (a: Assertions) => {
      const exec = () => f.invoke({ contractVersion: 1, action, ...command }, subject)
      if (inspect) { await inspect(a, exec); return }
      if (terminal === 'error') { await a.rejects(exec); return }
      await exec()
    },
  )

  const unboundTaskId = `unbound-${randomUUID()}`
  const primaryOnlyTaskId = `primary-${randomUUID()}`
  const multiDomainTaskId = `multi-${randomUUID()}`
  const relatedOnlyTaskId = `related-${randomUUID()}`

  await runOp('task.create', {
    scope: { projectId, taskId: unboundTaskId },
    operationId: `create-${unboundTaskId}`,
    input: { title: '无领域归属任务', goal: '基础维护', completionCriteria: '完成验收' },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    a.equal(r.data.task.primaryDomain, null)
    a.deepEqual(r.data.task.relatedDomains, [])
  })

  let multiRevision = 0
  await runOp('task.create', {
    scope: { projectId, taskId: multiDomainTaskId },
    operationId: `create-${multiDomainTaskId}`,
    input: {
      title: '支付结算与风控联动',
      goal: '补齐跨领域链路',
      completionCriteria: '端到端通过',
      primaryDomain: 'billing',
      relatedDomains: ['billing', 'risk-control', 'audit:v1'],
    },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    multiRevision = r.data.task.revision
    a.equal(r.data.task.primaryDomain, 'billing')
    a.deepEqual(r.data.task.relatedDomains, ['risk-control', 'audit:v1'])
  })

  await runOp('task.create', {
    scope: { projectId, taskId: primaryOnlyTaskId },
    operationId: `create-${primaryOnlyTaskId}`,
    input: {
      title: '风控规则升级',
      goal: '升级风控引擎',
      completionCriteria: '规则生效',
      primaryDomain: 'risk-control',
    },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    a.equal(r.data.task.primaryDomain, 'risk-control')
    a.deepEqual(r.data.task.relatedDomains, [])
  })

  await runOp('task.create', {
    scope: { projectId, taskId: relatedOnlyTaskId },
    operationId: `create-${relatedOnlyTaskId}`,
    input: {
      title: '仅关联计费的巡检任务',
      goal: '核对账单',
      completionCriteria: '无差异',
      primaryDomain: null,
      relatedDomains: ['billing'],
    },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    a.equal(r.data.task.primaryDomain, null)
    a.deepEqual(r.data.task.relatedDomains, ['billing'])
  })

  await runOp('task.view.get', { scope: { projectId, taskId: multiDomainTaskId } }, 'owner', 'ok', async (a: Assertions, run) => {
    const view = await run() as TaskView
    a.equal(view.task.primaryDomain, 'billing')
    a.deepEqual(view.task.relatedDomains, ['risk-control', 'audit:v1'])
  })
  await runOp('task.summary.get', { scope: { projectId, taskId: multiDomainTaskId } }, 'owner', 'ok', async (a: Assertions, run) => {
    const summary = await run() as import('../../../domain/team-collaboration/contracts/task-kernel.js').TaskStatusSummary
    a.equal(summary.task.primaryDomain, 'billing')
    a.deepEqual(summary.task.relatedDomains, ['risk-control', 'audit:v1'])
  })

  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, domainKeys: ['billing'] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId).sort(), [multiDomainTaskId, relatedOnlyTaskId].sort())
    const multi = page.tasks.find(item => item.taskId === multiDomainTaskId)!
    a.equal(multi.primaryDomain, 'billing')
    a.deepEqual(multi.relatedDomains, ['risk-control', 'audit:v1'])
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, domainKeys: ['risk-control'] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId).sort(), [multiDomainTaskId, primaryOnlyTaskId].sort())
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, domainKeys: ['billing', 'risk-control'] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId).sort(), [multiDomainTaskId, primaryOnlyTaskId, relatedOnlyTaskId].sort())
  })

  await runOp('task.attributes.update', {
    scope: { projectId, taskId: multiDomainTaskId },
    operationId: `attr-domain-promote-${multiDomainTaskId}`,
    expected: { taskRevision: multiRevision },
    input: { primaryDomain: 'risk-control' },
  }, 'member-a', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    multiRevision = r.data.task.revision
    a.equal(r.data.task.primaryDomain, 'risk-control')
    a.deepEqual(r.data.task.relatedDomains, ['audit:v1'])
  })
  await runOp('task.attributes.update', {
    scope: { projectId, taskId: multiDomainTaskId },
    operationId: `attr-domain-set-${multiDomainTaskId}`,
    expected: { taskRevision: multiRevision },
    input: { primaryDomain: 'search.core', relatedDomains: ['analytics'] },
  }, 'member-a', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    multiRevision = r.data.task.revision
    a.equal(r.data.task.primaryDomain, 'search.core')
    a.deepEqual(r.data.task.relatedDomains, ['analytics'])
  })
  await runOp('task.list', {
    scope: { projectId },
    input: { limit: 20, domainKeys: ['search.core'] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const page = await run() as TaskListPage
    a.deepEqual(page.tasks.map(item => item.taskId), [multiDomainTaskId])
  })
  await runOp('task.attributes.update', {
    scope: { projectId, taskId: multiDomainTaskId },
    operationId: `attr-domain-clear-${multiDomainTaskId}`,
    expected: { taskRevision: multiRevision },
    input: { primaryDomain: null, relatedDomains: [] },
  }, 'owner', 'ok', async (a: Assertions, run) => {
    const r = await run() as TaskReceipt
    multiRevision = r.data.task.revision
    a.equal(r.data.task.primaryDomain, null)
    a.deepEqual(r.data.task.relatedDomains, [])
  })

  const expect400 = (error: unknown) => Boolean(error && typeof error === 'object' && (error as { status?: number }).status === 400)
  await flow.precondition('非法 domainKey 与超限关联域被显式 400 拒绝', async (a: Assertions) => {
    await a.rejects(
      () => f.invoke({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: `bad-primary-${randomUUID()}` },
        operationId: `bad-primary-${randomUUID()}`,
        input: { title: '非法主域', goal: '验证校验', completionCriteria: '拒绝', primaryDomain: '../invalid domain' },
      }, 'owner'),
      expect400,
    )
    await a.rejects(
      () => f.invoke({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: `bad-related-dup-${randomUUID()}` },
        operationId: `bad-related-dup-${randomUUID()}`,
        input: { title: '重复关联域', goal: '验证校验', completionCriteria: '拒绝', relatedDomains: ['billing', 'billing'] },
      }, 'owner'),
      expect400,
    )
    await a.rejects(
      () => f.invoke({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: `bad-related-too-many-${randomUUID()}` },
        operationId: `bad-related-too-many-${randomUUID()}`,
        input: {
          title: '超限关联域',
          goal: '验证校验',
          completionCriteria: '拒绝',
          relatedDomains: Array.from({ length: 17 }, (_, i) => `domain-${i}`),
        },
      }, 'owner'),
      expect400,
    )
    await a.rejects(
      () => f.invoke({
        contractVersion: 1,
        action: 'task.attributes.update',
        scope: { projectId, taskId: multiDomainTaskId },
        operationId: `bad-attr-domain-${randomUUID()}`,
        expected: { taskRevision: multiRevision },
        input: { primaryDomain: 'a'.repeat(129) },
      }, 'owner'),
      expect400,
    )
    await a.rejects(
      () => f.invoke({
        contractVersion: 1,
        action: 'task.list',
        scope: { projectId },
        input: { limit: 20, domainKeys: ['bad/key'] },
      }, 'owner'),
      expect400,
    )
  })
})

caseTest('post-commit domain progress sync skips template-trial tasks and syncs accepted completing node.action.decide only', { category: 'unit', reason: 'Verifies template-trial isolation and node.action.decide accept-completion vs reject/non-completing behavior against real task-kernel PostgreSQL commits.' }, async t => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture(); t.after(() => f.close())
  const { syncCommittedTaskProgressToDomain } = await import('../../../domain/team-collaboration/src/service/index.js')
  const service = f.carrier.context.get('team-collaboration-server') as {
    call(input: unknown, principal: { subject: string }, peer: (component: string, raw: unknown) => Promise<unknown>): Promise<unknown>
  }
  const projectId = f.projectId
  const domainSyncCalls: Array<Record<string, unknown>> = []
  const wrappedInvoke = (command: unknown, subject = 'owner') => service.call(command, { subject }, async (component, raw) => {
    const req = raw as Record<string, unknown>
    if (component === 'project-blueprint-server' && (req.action === 'project.domain.activity.record' || req.action === 'project.domain.progress.update')) {
      domainSyncCalls.push({ ...req })
      return { contractVersion: 1, ok: true }
    }
    return f.peer(subject)(component, raw)
  })

  const trialTemplate = builtinTemplate(f.teamId, projectId, 'builtin.task.default', '1.0.0')
  assert.ok(trialTemplate)
  const trialTaskId = `trial-sync-${randomUUID()}`
  const trialCreated = await wrappedInvoke({
    contractVersion: 1,
    action: 'task.create',
    scope: { projectId, taskId: trialTaskId },
    operationId: `create-${trialTaskId}`,
    input: {
      title: '试运行任务不污染领域进展',
      goal: '验证试运行隔离',
      completionCriteria: '无领域同步',
      purpose: 'template-trial',
      trialBasis: { participantIds: ['owner'], materials: ['trial'], directory: null },
      templateRef: {
        kind: 'shared',
        id: trialTemplate.template.id,
        version: trialTemplate.template.version,
        manifestSha256: trialTemplate.manifest.manifestSha256,
        nodeMapping: trialTemplate.manifest.nodes.map(n => ({ templateNodeId: n.id, nodeId: n.id })),
      },
      flow: {
        nodes: trialTemplate.manifest.nodes.map(n => ({ nodeId: n.id, title: n.title, required: true })),
        edges: trialTemplate.manifest.edges.map(e => ({ id: e.id, from: e.from, to: e.to, kind: e.kind })),
      },
      primaryDomain: 'billing',
    },
  }, 'owner') as TaskReceipt
  assert.equal(trialCreated.data.task.purpose, 'template-trial')
  assert.equal(trialCreated.data.task.primaryDomain, 'billing')

  const trialView = await wrappedInvoke({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: trialTaskId } }, 'owner') as TaskView
  const trialNode = trialView.nodes[0]!
  await wrappedInvoke({
    contractVersion: 1,
    action: 'progress.append',
    scope: { projectId, taskId: trialTaskId, nodeId: trialNode.nodeId },
    operationId: `trial-prog-${trialTaskId}`,
    input: { entryId: `entry-${trialTaskId}`, roundId: trialNode.round.roundId, text: '试运行阶段记录', requirementRevision: trialView.task.requirementRevision, flowRevision: trialView.task.flowRevision },
  }, 'owner')
  assert.equal(domainSyncCalls.length, 0, 'template-trial progress append must not sync to domain')

  await syncCommittedTaskProgressToDomain(
    { action: 'node.complete', operationId: 'op-trial-complete', scope: { projectId, taskId: trialTaskId, nodeId: 'n1' }, input: { reason: 'done' } },
    { state: 'committed', data: { task: { projectId, taskId: trialTaskId, title: 'Trial', purpose: 'template-trial', primaryDomain: 'billing' }, node: { nodeId: 'n1', title: 'N1', round: { state: 'completed' } }, reference: { decisionId: 'dec-1' } } },
    async (component, raw) => { domainSyncCalls.push({ component, ...(raw as Record<string, unknown>) }); return {} },
    { warn() {} },
  )
  await syncCommittedTaskProgressToDomain(
    { action: 'progress.append', operationId: 'op-missing-purpose', scope: { projectId, taskId: trialTaskId, nodeId: 'n1' }, input: { entryId: 'e1', text: 'hello' } },
    { state: 'committed', data: { task: { projectId, taskId: trialTaskId, title: 'NoPurpose', primaryDomain: 'billing' }, node: { nodeId: 'n1', title: 'N1' }, reference: { id: 'e1' } } },
    async (component, raw) => { domainSyncCalls.push({ component, ...(raw as Record<string, unknown>) }); return {} },
    { warn() {} },
  )
  await syncCommittedTaskProgressToDomain(
    { action: 'task.progress.append', operationId: 'op-retired-action', scope: { projectId, taskId: trialTaskId }, input: { entryId: 'e2', text: 'legacy' } },
    { state: 'committed', data: { task: { projectId, taskId: trialTaskId, title: 'Ordinary', purpose: 'ordinary', primaryDomain: 'billing' }, reference: { id: 'e2' } } },
    async (component, raw) => { domainSyncCalls.push({ component, ...(raw as Record<string, unknown>) }); return {} },
    { warn() {} },
  )
  assert.equal(domainSyncCalls.length, 0, 'non-ordinary tasks and retired actions must never sync to domain')

  const ordTaskId = `ord-decide-${randomUUID()}`
  const ordCreated = await wrappedInvoke({
    contractVersion: 1,
    action: 'task.create',
    scope: { projectId, taskId: ordTaskId },
    operationId: `create-${ordTaskId}`,
    input: {
      title: '审批完成同步任务',
      goal: '验证 node.action.decide 同步',
      scope: '验证节点审批完成后的领域同步',
      completionCriteria: '通过审批完成节点',
      primaryDomain: 'billing',
    },
  }, 'owner') as TaskReceipt
  assert.equal(ordCreated.data.task.purpose, 'ordinary')
  const view1 = await wrappedInvoke({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: ordTaskId } }, 'owner') as TaskView
  const node = view1.nodes.find(n => !view1.flow.edges.some(e => e.to === n.nodeId)) ?? view1.nodes[0]!
  const nodeScope = { projectId, taskId: ordTaskId, nodeId: node.nodeId }

  await wrappedInvoke({
    contractVersion: 1,
    action: 'node.action.request',
    scope: nodeScope,
    operationId: `req-start-${ordTaskId}`,
    expected: { taskRevision: view1.task.revision, nodeRevision: node.revision, roundId: node.round.roundId },
    input: { requestId: `r-start-${ordTaskId}`, kind: 'start', reason: '申请启动' },
  }, 'member-a')
  const startDecided = await wrappedInvoke({
    contractVersion: 1,
    action: 'node.action.decide',
    scope: nodeScope,
    operationId: `dec-start-${ordTaskId}`,
    expected: { taskRevision: view1.task.revision, nodeRevision: node.revision, roundId: node.round.roundId },
    input: { requestId: `r-start-${ordTaskId}`, decision: 'accept', reason: '批准启动' },
  }, 'owner') as TaskReceipt
  assert.equal(startDecided.data.node?.round.state, 'in-progress')
  assert.equal(domainSyncCalls.length, 0, 'accepted start decision must not emit completion sync')

  const afterStartNode = startDecided.data.node!
  const resultId = `res-${ordTaskId}`
  await wrappedInvoke({
    contractVersion: 1,
    action: 'result.submit',
    scope: nodeScope,
    operationId: `submit-${ordTaskId}`,
    input: { resultId, roundId: afterStartNode.round.roundId, text: '分析完成产物', requirementRevision: view1.task.requirementRevision, flowRevision: view1.task.flowRevision },
  }, 'member-a')
  const expectedRunning = { taskRevision: startDecided.data.task.revision, nodeRevision: afterStartNode.revision, roundId: afterStartNode.round.roundId }
  await wrappedInvoke({
    contractVersion: 1,
    action: 'node.action.request',
    scope: nodeScope,
    operationId: `req-comp-rej-${ordTaskId}`,
    expected: expectedRunning,
    input: { requestId: `r-comp-rej-${ordTaskId}`, kind: 'complete', resultRefs: [{ resultId, version: 1 }], reason: '提交验收', analysisConfirmation: { flowRevision: view1.task.flowRevision } },
  }, 'member-a')
  const rejected = await wrappedInvoke({
    contractVersion: 1,
    action: 'node.action.decide',
    scope: nodeScope,
    operationId: `dec-comp-rej-${ordTaskId}`,
    expected: expectedRunning,
    input: { requestId: `r-comp-rej-${ordTaskId}`, decision: 'reject', reason: '补充细节后再提交' },
  }, 'owner') as TaskReceipt
  assert.equal(rejected.data.node?.round.state, 'in-progress')
  assert.equal(domainSyncCalls.length, 0, 'rejected complete decision must not emit completion sync')

  const expectedAfterReject = { taskRevision: rejected.data.task.revision, nodeRevision: rejected.data.node!.revision, roundId: rejected.data.node!.round.roundId }
  await wrappedInvoke({
    contractVersion: 1,
    action: 'node.action.request',
    scope: nodeScope,
    operationId: `req-comp-acc-${ordTaskId}`,
    expected: expectedAfterReject,
    input: { requestId: `r-comp-acc-${ordTaskId}`, kind: 'complete', resultRefs: [{ resultId, version: 1 }], reason: '再次提交验收', analysisConfirmation: { flowRevision: view1.task.flowRevision } },
  }, 'member-a')
  const accepted = await wrappedInvoke({
    contractVersion: 1,
    action: 'node.action.decide',
    scope: nodeScope,
    operationId: `dec-comp-acc-${ordTaskId}`,
    expected: expectedAfterReject,
    input: { requestId: `r-comp-acc-${ordTaskId}`, decision: 'accept', reason: '验收通过', taskGoalAchieved: true, analysisConfirmation: { flowRevision: view1.task.flowRevision } },
  }, 'owner') as TaskReceipt
  assert.equal(accepted.data.node?.round.state, 'completed')
  assert.equal(domainSyncCalls.length, 2)
  assert.equal(domainSyncCalls[0]!.action, 'project.domain.activity.record')
  assert.equal(domainSyncCalls[0]!.domainKey, 'billing')
  assert.equal(domainSyncCalls[0]!.nodeKind, 'task')
  assert.equal(domainSyncCalls[0]!.nodeRef, ordTaskId)
  assert.ok(String(domainSyncCalls[0]!.summary).includes('验收通过'))
  assert.equal(domainSyncCalls[1]!.action, 'project.domain.progress.update')
  assert.equal(domainSyncCalls[1]!.domainKey, 'billing')
  assert.equal(domainSyncCalls[1]!.source, 'task-sync')
})

caseTest('active blueprint requires valid top-level primaryDomain or "other" on task.create/attributes.update and skips domain progress sync for "other"', {
  category: 'unit',
  reason: 'Enforces blueprint domain ownership at the server boundary when a project has an active blueprint, while permitting the reserved "other" bucket without triggering bogus domain progress sync.',
  timeout: 120000,
}, async () => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture()
  const { syncCommittedTaskProgressToDomain } = await import('../../../domain/team-collaboration/src/service/index.js')
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const service = new TaskKernelService(f.database)
  const projectId = f.projectId
  try {
    let blueprintMode: 'active' | 'malformed' = 'active'
    const domainSyncCalls: Array<Record<string, unknown>> = []
    const peer = async (component: string, raw: unknown) => {
      const req = raw as { action?: string; projectId?: string }
      if (component === 'project-blueprint-server' && req.action === 'project.blueprint.get') {
        if (blueprintMode === 'malformed') return { broken: true }
        return {
          contractVersion: 1,
          subject: 'owner',
          projectId,
          blueprint: {
            contractVersion: 1,
            schemaVersion: 2,
            projectId,
            blueprintId: 'bp-enforced-1',
            sourceId: 'repo-bp',
            revision: 'a'.repeat(40),
            importedAt: '2026-12-11T00:00:00.000Z',
            importedBy: 'owner',
            layers: [{ key: 'business', title: '核心业务域' }],
            domains: [
              { key: 'billing', layerKey: 'business', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
              { key: 'risk', layerKey: 'business', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
              { key: 'billing-sub', layerKey: 'business', parentKey: 'billing', title: '计费子域', summary: '子域', boundaries: [], owners: [], modules: [], docs: [] },
            ],
          },
          permissions: { read: true, publish: true },
        }
      }
      if (component === 'project-blueprint-server' && (req.action === 'project.domain.activity.record' || req.action === 'project.domain.progress.update')) {
        domainSyncCalls.push(req)
        return { contractVersion: 1, ok: true }
      }
      return f.peer('owner')(component, raw)
    }

    const missingTaskId = `bp-missing-${randomUUID()}`
    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: missingTaskId },
        operationId: `op-missing-${missingTaskId}`,
        input: { title: '缺领域任务', goal: '验证必填', completionCriteria: '被拒绝' },
      }, 'owner', peer),
      (err: { status?: number; message?: string }) =>
        err.status === 400
        && /billing\(计费结算\)/.test(err.message ?? '')
        && /risk\(风控治理\)/.test(err.message ?? '')
        && /"other"/.test(err.message ?? '')
        && !/billing-sub/.test(err.message ?? ''),
    )

    for (const badKey of ['billing-sub', 'retired-domain']) {
      const tid = `bp-bad-${randomUUID()}`
      await assert.rejects(
        () => service.call({
          contractVersion: 1,
          action: 'task.create',
          scope: { projectId, taskId: tid },
          operationId: `op-bad-${tid}`,
          input: { title: '非法领域', goal: '验证校验', completionCriteria: '拒绝', primaryDomain: badKey },
        }, 'owner', peer),
        (err: { status?: number; message?: string }) => err.status === 400 && (err.message ?? '').includes(badKey),
      )
    }

    const badRelatedTaskId = `bp-bad-rel-${randomUUID()}`
    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: badRelatedTaskId },
        operationId: `op-bad-rel-${badRelatedTaskId}`,
        input: { title: '非法关联域', goal: '验证校验', completionCriteria: '拒绝', primaryDomain: 'billing', relatedDomains: ['other'] },
      }, 'owner', peer),
      (err: { status?: number; message?: string }) => err.status === 400 && /relatedDomains/.test(err.message ?? ''),
    )

    const otherTaskId = `bp-other-${randomUUID()}`
    const createdOther = await service.call({
      contractVersion: 1,
      action: 'task.create',
      scope: { projectId, taskId: otherTaskId },
      operationId: `op-other-${otherTaskId}`,
      input: { title: '临时杂项任务', goal: '跨项协调', completionCriteria: '完成', primaryDomain: 'other' },
    }, 'owner', peer) as TaskReceipt
    assert.equal(createdOther.data.task.primaryDomain, 'other')
    assert.deepEqual(createdOther.data.task.relatedDomains, [])

    const otherView = await service.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: otherTaskId } }, 'owner', peer) as TaskView
    const otherNode = otherView.nodes[0]!
    const progressCmd = {
      contractVersion: 1 as const,
      action: 'progress.append',
      scope: { projectId, taskId: otherTaskId, nodeId: otherNode.nodeId },
      operationId: `op-prog-${otherTaskId}`,
      input: { entryId: `entry-${otherTaskId}`, roundId: otherNode.round.roundId, text: '推进杂项事项', requirementRevision: otherView.task.requirementRevision, flowRevision: otherView.task.flowRevision },
    }
    const progressReceipt = await service.call(progressCmd, 'owner', peer)
    await syncCommittedTaskProgressToDomain(progressCmd, progressReceipt, peer, { warn: () => {} }, undefined, f.database)
    assert.equal(domainSyncCalls.length, 0, 'tasks in "other" domain must not emit domain activity/progress sync')

    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.attributes.update',
        scope: { projectId, taskId: otherTaskId },
        operationId: `op-null-${otherTaskId}`,
        expected: { taskRevision: createdOther.data.task.revision },
        input: { primaryDomain: null },
      }, 'owner', peer),
      (err: { status?: number }) => err.status === 400,
    )
    const updated = await service.call({
      contractVersion: 1,
      action: 'task.attributes.update',
      scope: { projectId, taskId: otherTaskId },
      operationId: `op-upd-${otherTaskId}`,
      expected: { taskRevision: createdOther.data.task.revision },
      input: { primaryDomain: 'billing', relatedDomains: ['risk'] },
    }, 'owner', peer) as TaskReceipt
    assert.equal(updated.data.task.primaryDomain, 'billing')
    assert.deepEqual(updated.data.task.relatedDomains, ['risk'])

    blueprintMode = 'malformed'
    const failTaskId = `bp-503-${randomUUID()}`
    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: failTaskId },
        operationId: `op-503-${failTaskId}`,
        input: { title: '依赖故障', goal: '验证显式失败', completionCriteria: '503', primaryDomain: 'other' },
      }, 'owner', peer),
      (err: { status?: number }) => err.status === 503,
    )
  } finally {
    await f.close()
  }
})

caseTest('completed tasks allow classification metadata updates (primaryDomain/relatedDomains/labels) with session meta sync while rejecting execution fields and cancelled tasks', {
  category: 'unit',
  reason: 'Allows backfilling blueprint domains and labels on historical completed tasks via task.attributes.update without reopening or altering execution fields, while preserving immutability on cancelled tasks.',
  timeout: 120000,
}, async () => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture()
  const { syncCommittedTaskProgressToDomain } = await import('../../../domain/team-collaboration/src/service/index.js')
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const service = new TaskKernelService(f.database)
  const projectId = f.projectId
  try {
    const metaSyncCalls: Array<Record<string, unknown>> = []
    const peer = async (component: string, raw: unknown) => {
      const req = raw as { action?: string; projectId?: string; taskId?: string; taskMeta?: Record<string, unknown> }
      if (component === 'project-blueprint-server' && req.action === 'project.blueprint.get') {
        return {
          contractVersion: 1,
          subject: 'owner',
          projectId,
          blueprint: {
            contractVersion: 1,
            schemaVersion: 2,
            projectId,
            blueprintId: 'bp-completed-1',
            sourceId: 'repo-bp',
            revision: 'b'.repeat(40),
            importedAt: '2026-12-12T00:00:00.000Z',
            importedBy: 'owner',
            layers: [{ key: 'business', title: '核心业务域' }],
            domains: [
              { key: 'billing', layerKey: 'business', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
              { key: 'risk', layerKey: 'business', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
            ],
          },
          permissions: { read: true, publish: true },
        }
      }
      if (component === 'session-management-server' && req.action === 'project-session.reference.update-task-meta') {
        metaSyncCalls.push(req)
        return { projectId, taskId: req.taskId, updatedCount: 1 }
      }
      return f.peer('owner')(component, raw)
    }

    const completedTaskId = `completed-meta-${randomUUID()}`
    const created = await service.call({
      contractVersion: 1,
      action: 'task.create',
      scope: { projectId, taskId: completedTaskId },
      operationId: `op-create-${completedTaskId}`,
      input: {
        title: '历史已完成任务',
        goal: '验证终态分类属性补录',
        scope: '验证范围',
        completionCriteria: '补录成功且不重开',
        ownerId: 'owner',
        primaryDomain: 'other',
        priority: 'p2',
        deliveryDate: '2026-12-10',
      },
    }, 'owner', peer) as TaskReceipt
    let view = await service.call({
      contractVersion: 1,
      action: 'task.view.get',
      scope: { projectId, taskId: completedTaskId },
    }, 'owner', peer) as TaskView
    let completed: TaskReceipt = created
    const completedNodeIds = new Set<string>()
    let step = 0
    while (completedNodeIds.size < view.nodes.length) {
      const currentNode = view.nodes.find(node =>
        !completedNodeIds.has(node.nodeId)
        && view.flow.edges
          .filter(edge => edge.to === node.nodeId && edge.kind !== 'rework')
          .every(edge => completedNodeIds.has(edge.from)),
      )
      assert.ok(currentNode, 'must find a ready node to advance')
      const isLast = completedNodeIds.size === view.nodes.length - 1
      const started = await service.call({
        contractVersion: 1,
        action: 'node.start',
        scope: { projectId, taskId: completedTaskId, nodeId: currentNode.nodeId },
        operationId: `op-start-${completedTaskId}-${step}`,
        expected: { taskRevision: view.task.revision, nodeRevision: currentNode.revision, roundId: currentNode.round.roundId },
        input: {},
      }, 'owner', peer) as TaskReceipt
      await service.call({
        contractVersion: 1,
        action: 'result.submit',
        scope: { projectId, taskId: completedTaskId, nodeId: currentNode.nodeId },
        operationId: `op-res-${completedTaskId}-${step}`,
        input: {
          resultId: `res-done-${step}`,
          roundId: started.data.node!.round.roundId,
          text: '已完成',
          requirementRevision: view.task.requirementRevision,
          flowRevision: view.task.flowRevision,
        },
      }, 'owner', peer)
      completed = await service.call({
        contractVersion: 1,
        action: 'node.complete',
        scope: { projectId, taskId: completedTaskId, nodeId: currentNode.nodeId },
        operationId: `op-done-${completedTaskId}-${step}`,
        expected: { taskRevision: started.data.task.revision, nodeRevision: started.data.node!.revision, roundId: started.data.node!.round.roundId },
        input: {
          resultRefs: [{ resultId: `res-done-${step}`, version: 1 }],
          reason: '验收通过',
          ...(step === 0 && view.nodes.length > 1 ? { analysisConfirmation: { flowRevision: view.task.flowRevision } } : {}),
          ...(isLast ? { taskGoalAchieved: true } : {}),
        },
      }, 'owner', peer) as TaskReceipt
      completedNodeIds.add(currentNode.nodeId)
      step += 1
      view = await service.call({
        contractVersion: 1,
        action: 'task.view.get',
        scope: { projectId, taskId: completedTaskId },
      }, 'owner', peer) as TaskView
    }
    assert.equal(completed.data.task.status, 'completed')
    assert.equal(completed.data.task.cycle, 1)

    const updateCmd = {
      contractVersion: 1 as const,
      action: 'task.attributes.update' as const,
      scope: { projectId, taskId: completedTaskId },
      operationId: `op-backfill-${completedTaskId}`,
      expected: { taskRevision: completed.data.task.revision },
      input: { primaryDomain: 'billing', relatedDomains: ['risk'], labels: ['backfilled'] },
    }
    const updated = await service.call(updateCmd, 'owner', peer) as TaskReceipt
    assert.equal(updated.data.task.status, 'completed')
    assert.equal(updated.data.task.cycle, 1)
    assert.equal(updated.data.task.revision, completed.data.task.revision + 1)
    assert.equal(updated.data.task.primaryDomain, 'billing')
    assert.deepEqual(updated.data.task.relatedDomains, ['risk'])
    assert.deepEqual(updated.data.task.labels, ['backfilled'])
    assert.equal(updated.data.task.priority, 'p2')
    assert.equal(updated.data.task.deliveryDate, '2026-12-10')

    await syncCommittedTaskProgressToDomain(updateCmd, updated, peer, { warn: () => {} }, undefined, f.database)
    assert.equal(metaSyncCalls.length, 1)
    assert.equal(metaSyncCalls[0]?.taskId, completedTaskId)
    assert.deepEqual(metaSyncCalls[0]?.taskMeta, {
      displayKey: completedTaskId,
      taskTitle: '历史已完成任务',
      primaryDomain: 'billing',
      relatedDomains: ['risk'],
    })

    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.attributes.update',
        scope: { projectId, taskId: completedTaskId },
        operationId: `op-bad-dom-${completedTaskId}`,
        expected: { taskRevision: updated.data.task.revision },
        input: { primaryDomain: null },
      }, 'owner', peer),
      (err: { status?: number }) => err.status === 400,
    )

    for (const badInput of [
      { priority: 'p0' as const },
      { deliveryDate: '2026-12-20' },
      { primaryDomain: 'risk', priority: 'p1' as const },
    ]) {
      await assert.rejects(
        () => service.call({
          contractVersion: 1,
          action: 'task.attributes.update',
          scope: { projectId, taskId: completedTaskId },
          operationId: `op-reject-exec-${randomUUID()}`,
          expected: { taskRevision: updated.data.task.revision },
          input: badInput,
        }, 'owner', peer),
        (err: { status?: number; code?: string }) => err.status === 409 && err.code === 'revision-conflict',
      )
    }

    const cancelledTaskId = `cancelled-meta-${randomUUID()}`
    const createdCancel = await service.call({
      contractVersion: 1,
      action: 'task.create',
      scope: { projectId, taskId: cancelledTaskId },
      operationId: `op-create-${cancelledTaskId}`,
      input: { title: '已取消任务', goal: '验证取消态不可改', completionCriteria: '拒绝', primaryDomain: 'other' },
    }, 'owner', peer) as TaskReceipt
    const cancelled = await service.call({
      contractVersion: 1,
      action: 'task.cancel',
      scope: { projectId, taskId: cancelledTaskId },
      operationId: `op-cancel-${cancelledTaskId}`,
      expected: { taskRevision: createdCancel.data.task.revision },
      input: { reason: '不再需要' },
    }, 'owner', peer) as TaskReceipt
    assert.equal(cancelled.data.task.status, 'cancelled')
    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.attributes.update',
        scope: { projectId, taskId: cancelledTaskId },
        operationId: `op-cancel-attr-${cancelledTaskId}`,
        expected: { taskRevision: cancelled.data.task.revision },
        input: { primaryDomain: 'billing', labels: ['x'] },
      }, 'owner', peer),
      (err: { status?: number; code?: string }) => err.status === 409 && err.code === 'revision-conflict',
    )
  } finally {
    await f.close()
  }
})

caseTest('task.overview.summary aggregates ordinary tasks across statuses and active risk buckets in PostgreSQL', {
  category: 'unit',
  reason: 'Exercises real PostgreSQL SQL aggregation for task.overview.summary via TaskKernelService: verifies strict status partition summing to total, overdue/dueThisWeek counting only active tasks, and public read access.',
  timeout: 120_000,
}, async () => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture()
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const service = new TaskKernelService(f.database)
  const projectId = f.projectId
  const peer = f.peer('owner')
  try {
    const createOrdinary = async (taskId: string, input: Record<string, unknown>) =>
      await service.call({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId },
        operationId: `op-create-${taskId}`,
        input: { goal: 'Overview summary test', scope: 'SQL aggregation', completionCriteria: 'Verify SQL counts', ownerId: 'owner', ...input },
      }, 'owner', peer) as TaskReceipt

    const overdueId = `ov-overdue-${randomUUID()}`
    await createOrdinary(overdueId, { title: '逾期进行中任务', deliveryDate: '2026-12-10' })
    const overdueView = await service.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: overdueId } }, 'owner', peer) as TaskView
    const entryNode = overdueView.nodes.find(node => overdueView.flow.edges.every(edge => edge.to !== node.nodeId)) ?? overdueView.nodes[0]!
    await service.call({
      contractVersion: 1,
      action: 'node.start',
      scope: { projectId, taskId: overdueId, nodeId: entryNode.nodeId },
      operationId: `op-start-${overdueId}`,
      expected: { taskRevision: overdueView.task.revision, nodeRevision: entryNode.revision, roundId: entryNode.round.roundId },
      input: {},
    }, 'owner', peer)

    const weekId = `ov-week-${randomUUID()}`
    await createOrdinary(weekId, { title: '本周到期任务', deliveryDate: '2026-12-20' })

    const doneId = `ov-done-${randomUUID()}`
    await createOrdinary(doneId, { title: '已完成过去日期任务', deliveryDate: '2026-12-01' })
    let doneView = await service.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: doneId } }, 'owner', peer) as TaskView
    const completedNodeIds = new Set<string>()
    let step = 0
    while (completedNodeIds.size < doneView.nodes.length) {
      const currentNode = doneView.nodes.find(node =>
        !completedNodeIds.has(node.nodeId)
        && doneView.flow.edges.filter(edge => edge.to === node.nodeId && edge.kind !== 'rework').every(edge => completedNodeIds.has(edge.from)),
      )
      assert.ok(currentNode, 'must find a ready node to complete')
      const started = await service.call({
        contractVersion: 1,
        action: 'node.start',
        scope: { projectId, taskId: doneId, nodeId: currentNode.nodeId },
        operationId: `op-start-${doneId}-${step}`,
        expected: { taskRevision: doneView.task.revision, nodeRevision: currentNode.revision, roundId: currentNode.round.roundId },
        input: {},
      }, 'owner', peer) as TaskReceipt
      await service.call({
        contractVersion: 1,
        action: 'result.submit',
        scope: { projectId, taskId: doneId, nodeId: currentNode.nodeId },
        operationId: `op-res-${doneId}-${step}`,
        input: {
          resultId: `r-done-${step}`,
          roundId: started.data.node!.round.roundId,
          text: 'Done',
          requirementRevision: doneView.task.requirementRevision,
          flowRevision: doneView.task.flowRevision,
        },
      }, 'owner', peer)
      const isLast = completedNodeIds.size === doneView.nodes.length - 1
      await service.call({
        contractVersion: 1,
        action: 'node.complete',
        scope: { projectId, taskId: doneId, nodeId: currentNode.nodeId },
        operationId: `op-comp-${doneId}-${step}`,
        expected: { taskRevision: started.data.task.revision, nodeRevision: started.data.node!.revision, roundId: started.data.node!.round.roundId },
        input: {
          resultRefs: [{ resultId: `r-done-${step}`, version: 1 }],
          reason: 'Completed',
          ...(step === 0 && doneView.nodes.length > 1 ? { analysisConfirmation: { flowRevision: doneView.task.flowRevision } } : {}),
          ...(isLast ? { taskGoalAchieved: true } : {}),
        },
      }, 'owner', peer)
      completedNodeIds.add(currentNode.nodeId)
      step++
      doneView = await service.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: doneId } }, 'owner', peer) as TaskView
    }
    assert.equal(doneView.task.status, 'completed')

    const cancelId = `ov-cancel-${randomUUID()}`
    const createdCancel = await createOrdinary(cancelId, { title: '已取消过去日期任务', deliveryDate: '2026-12-02' })
    await service.call({
      contractVersion: 1,
      action: 'task.cancel',
      scope: { projectId, taskId: cancelId },
      operationId: `op-cancel-${cancelId}`,
      expected: { taskRevision: createdCancel.data.task.revision },
      input: { reason: 'Cancelled' },
    }, 'owner', peer)

    const summary = await service.call({
      contractVersion: 1,
      action: 'task.overview.summary',
      scope: { projectId },
      input: { today: '2026-12-16' },
    }, 'owner', peer) as {
      contractVersion: number
      total: number
      byStatus: { inProgress: number; notStarted: number; completed: number; cancelled: number }
      risks: { overdue: number; dueThisWeek: number; unassigned: number }
    }
    assert.equal(summary.contractVersion, 1)
    assert.equal(summary.byStatus.inProgress, 1)
    assert.equal(summary.byStatus.notStarted, 1)
    assert.equal(summary.byStatus.completed, 1)
    assert.equal(summary.byStatus.cancelled, 1)
    assert.equal(summary.total, 4)
    assert.equal(summary.risks.overdue, 1)
    assert.equal(summary.risks.dueThisWeek, 1)
    assert.equal(summary.risks.unassigned, 0)
  } finally {
    await f.close()
  }
})

caseTest('team-collaboration manifest declares optional blueprint dependencies without environment-management or stale domain session entries', {
  category: 'unit',
  reason: 'Protects optional-plugin decoupling in team-collaboration manifest so trimmed deployments never require environment-management or project-blueprint.',
}, async () => {
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(new URL('../../../domain/team-collaboration/manifest.json', import.meta.url), 'utf8')) as {
    client: {
      uiApi: string
      dependencies: Array<{ componentId: string; optional?: boolean; actions?: string[] }>
      uiExtensions: { contributes: Array<{ data?: { commands?: Array<{ componentId: string; commandId: string }> } }> }
      cliScopeResolver: { commands: Array<{ componentId: string; commandId: string }> }
    }
    service: {
      dependencies: Array<{ componentId: string; optional?: boolean; actions?: string[] }>
    }
  }
  assert.equal(manifest.client.uiApi, '13')
  assert.equal(manifest.client.dependencies.some(dep => dep.componentId === 'environment-management'), false)
  const pmClientDep = manifest.client.dependencies.find(dep => dep.componentId === 'project-management')
  assert.ok(pmClientDep)
  assert.equal(pmClientDep.actions?.includes('project.domain.sessions'), false)
  assert.equal(pmClientDep.actions?.includes('project.domain.session.read'), false)
  const bpClientDep = manifest.client.dependencies.find(dep => dep.componentId === 'project-blueprint')
  assert.ok(bpClientDep)
  assert.equal(bpClientDep.optional, true)
  assert.deepEqual(bpClientDep.actions, ['project.blueprint.get'])

  const contributedCommands = manifest.client.uiExtensions.contributes.flatMap(item => item.data?.commands ?? [])
  assert.equal(contributedCommands.some(cmd => cmd.componentId === 'environment-management'), false)
  assert.equal(contributedCommands.some(cmd => cmd.commandId === 'project-domain-sessions' || cmd.commandId === 'project-domain-session-read'), false)
  assert.equal(manifest.client.cliScopeResolver.commands.some(cmd => cmd.componentId === 'environment-management'), false)
  assert.equal(manifest.client.cliScopeResolver.commands.some(cmd => cmd.commandId === 'project-domain-sessions' || cmd.commandId === 'project-domain-session-read'), false)

  const pmServiceDep = manifest.service.dependencies.find(dep => dep.componentId === 'project-management-server')
  assert.ok(pmServiceDep)
  for (const moved of ['project.blueprint.get', 'project.domain.activity.record', 'project.domain.progress.update']) {
    assert.equal(pmServiceDep.actions?.includes(moved), false)
  }
  const bpServiceDep = manifest.service.dependencies.find(dep => dep.componentId === 'project-blueprint-server')
  assert.ok(bpServiceDep)
  assert.equal(bpServiceDep.optional, true)
  assert.deepEqual(bpServiceDep.actions, ['project.blueprint.get', 'project.domain.activity.record', 'project.domain.progress.update'])
})

caseTest('trimmed mode skips absent project-blueprint-server and D5 incremental upgrade preserves historical unassigned tasks while enforcing new tasks', {
  category: 'unit',
  reason: 'Verifies explicit hasPeerPlugin gating when project-blueprint-server is absent, zero error swallowing when installed, and D5 incremental upgrade evolution for historical primaryDomain=null tasks.',
  timeout: 120000,
}, async () => {
  const { taskQueryFixture } = await import('../../support/team-collaboration/task-query-fixture.js')
  const f = await taskQueryFixture()
  const { syncCommittedTaskProgressToDomain } = await import('../../../domain/team-collaboration/src/service/index.js')
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  let blueprintInstalled = false
  let blueprintUnavailableError = false
  const blueprintPeerCalls: Array<{ action: string; payload: Record<string, unknown> }> = []
  const hasPeerPlugin = (componentId: string) => componentId === 'project-blueprint-server' ? blueprintInstalled : true
  const service = new TaskKernelService(f.database, hasPeerPlugin)
  const projectId = f.projectId
  const peer = async (component: string, raw: unknown) => {
    const req = raw as Record<string, unknown>
    if (component === 'project-blueprint-server') {
      blueprintPeerCalls.push({ action: String(req.action), payload: req })
      if (!blueprintInstalled) throw new Error('project-blueprint-server must not be invoked when hasPeerPlugin returns false')
      if (blueprintUnavailableError) throw Object.assign(new Error('blueprint service down'), { status: 503 })
      if (req.action === 'project.blueprint.get') {
        return {
          contractVersion: 1,
          subject: 'owner',
          projectId,
          blueprint: {
            contractVersion: 1,
            schemaVersion: 2,
            projectId,
            blueprintId: 'bp-d5-upgrade',
            sourceId: 'repo-bp',
            revision: 'c'.repeat(40),
            importedAt: '2026-12-23T00:00:00.000Z',
            importedBy: 'owner',
            layers: [{ key: 'core', title: '核心域' }],
            domains: [
              { key: 'billing', layerKey: 'core', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
              { key: 'risk', layerKey: 'core', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
            ],
          },
          permissions: { read: true, publish: true },
        }
      }
      if (req.action === 'project.domain.activity.record' || req.action === 'project.domain.progress.update') {
        return { contractVersion: 1, ok: true }
      }
    }
    return f.peer('owner')(component, raw)
  }

  try {
    const historicalTaskId = `d5-hist-${randomUUID()}`
    const createdHistorical = await service.call({
      contractVersion: 1,
      action: 'task.create',
      scope: { projectId, taskId: historicalTaskId },
      operationId: `op-create-${historicalTaskId}`,
      input: { title: '精简期历史任务', goal: '无蓝图期创建', scope: '精简期范围', completionCriteria: '正常流转' },
    }, 'owner', peer) as TaskReceipt
    assert.equal(createdHistorical.data.task.primaryDomain, null)
    assert.equal(blueprintPeerCalls.length, 0)

    const initialHistView = await service.call({
      contractVersion: 1,
      action: 'task.view.get',
      scope: { projectId, taskId: historicalTaskId },
    }, 'owner', peer) as TaskView
    const firstHistNode = initialHistView.nodes[0]!
    const histProgress = await service.call({
      contractVersion: 1,
      action: 'progress.append',
      scope: { projectId, taskId: historicalTaskId, nodeId: firstHistNode.nodeId },
      operationId: `op-prog-${historicalTaskId}`,
      input: {
        entryId: `entry-${historicalTaskId}`,
        roundId: firstHistNode.round.roundId,
        text: '精简期进展',
        requirementRevision: initialHistView.task.requirementRevision,
        flowRevision: initialHistView.task.flowRevision,
      },
    }, 'owner', peer) as TaskReceipt
    await syncCommittedTaskProgressToDomain(
      { action: 'progress.append', operationId: `op-prog-${historicalTaskId}`, scope: { projectId, taskId: historicalTaskId, nodeId: firstHistNode.nodeId }, input: { entryId: `entry-${historicalTaskId}`, text: '精简期进展' } },
      histProgress,
      peer,
      { warn() {} },
      undefined,
      f.database,
      hasPeerPlugin,
    )
    await syncCommittedTaskProgressToDomain(
      { action: 'progress.append', operationId: 'op-trimmed-domain', scope: { projectId, taskId: historicalTaskId, nodeId: firstHistNode.nodeId }, input: { entryId: 'entry-trimmed', text: '带域值但插件未装' } },
      { state: 'committed', data: { task: { projectId, taskId: historicalTaskId, title: 'Trimmed', purpose: 'ordinary', primaryDomain: 'billing' }, node: { nodeId: firstHistNode.nodeId, title: firstHistNode.title }, reference: { id: 'entry-trimmed' } } },
      peer,
      { warn() {} },
      undefined,
      f.database,
      hasPeerPlugin,
    )
    assert.equal(blueprintPeerCalls.length, 0)

    blueprintInstalled = true

    const blockedNewId = `d5-new-missing-${randomUUID()}`
    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: blockedNewId },
        operationId: `op-create-${blockedNewId}`,
        input: { title: '加装后缺域新任务', goal: '应被拒绝', completionCriteria: '拒绝' },
      }, 'owner', peer),
      (err: { status?: number }) => err.status === 400,
    )

    blueprintUnavailableError = true
    await assert.rejects(
      () => service.call({
        contractVersion: 1,
        action: 'task.create',
        scope: { projectId, taskId: `d5-err-${randomUUID()}` },
        operationId: `op-err-${randomUUID()}`,
        input: { title: '真实错误应透传', goal: '不吞错', completionCriteria: '报错', primaryDomain: 'billing' },
      }, 'owner', peer),
      (err: { status?: number; message?: string }) => err.status === 503 && /blueprint service down/.test(err.message ?? ''),
    )
    blueprintUnavailableError = false

    const newAssignedId = `d5-new-assigned-${randomUUID()}`
    const createdAssigned = await service.call({
      contractVersion: 1,
      action: 'task.create',
      scope: { projectId, taskId: newAssignedId },
      operationId: `op-create-${newAssignedId}`,
      input: { title: '加装后已归属任务', goal: '归属计费', completionCriteria: '完成', primaryDomain: 'billing' },
    }, 'owner', peer) as TaskReceipt
    assert.equal(createdAssigned.data.task.primaryDomain, 'billing')

    const nonDomainUpdate = await service.call({
      contractVersion: 1,
      action: 'task.attributes.update',
      scope: { projectId, taskId: historicalTaskId },
      operationId: `op-attr-nondomain-${historicalTaskId}`,
      expected: { taskRevision: histProgress.data.task.revision },
      input: { priority: 'p1', labels: ['legacy'] },
    }, 'owner', peer) as TaskReceipt
    assert.equal(nonDomainUpdate.data.task.priority, 'p1')
    assert.equal(nonDomainUpdate.data.task.primaryDomain, null)

    let histView = await service.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: historicalTaskId } }, 'owner', peer) as TaskView
    let step = 0
    const completedNodes = new Set<string>()
    while (histView.task.status !== 'completed') {
      const nextNode = histView.nodes.find(n =>
        n.active
        && n.round.state !== 'completed'
        && !completedNodes.has(n.nodeId)
        && histView.flow.edges
          .filter(e => e.to === n.nodeId && e.kind === 'dependency')
          .every(e => completedNodes.has(e.from)),
      )
      assert.ok(nextNode)
      const started = await service.call({
        contractVersion: 1,
        action: 'node.start',
        scope: { projectId, taskId: historicalTaskId, nodeId: nextNode.nodeId },
        operationId: `op-start-${historicalTaskId}-${step}`,
        expected: { taskRevision: histView.task.revision, nodeRevision: nextNode.revision, roundId: nextNode.round.roundId },
        input: {},
      }, 'owner', peer) as TaskReceipt
      await service.call({
        contractVersion: 1,
        action: 'result.submit',
        scope: { projectId, taskId: historicalTaskId, nodeId: nextNode.nodeId },
        operationId: `op-res-${historicalTaskId}-${step}`,
        input: {
          resultId: `res-d5-${step}`,
          roundId: started.data.node!.round.roundId,
          text: '历史任务成果',
          requirementRevision: histView.task.requirementRevision,
          flowRevision: histView.task.flowRevision,
        },
      }, 'owner', peer)
      const isLast = completedNodes.size === histView.nodes.length - 1
      await service.call({
        contractVersion: 1,
        action: 'node.complete',
        scope: { projectId, taskId: historicalTaskId, nodeId: nextNode.nodeId },
        operationId: `op-comp-${historicalTaskId}-${step}`,
        expected: { taskRevision: started.data.task.revision, nodeRevision: started.data.node!.revision, roundId: started.data.node!.round.roundId },
        input: {
          resultRefs: [{ resultId: `res-d5-${step}`, version: 1 }],
          reason: '完成',
          ...(step === 0 && histView.nodes.length > 1 ? { analysisConfirmation: { flowRevision: histView.task.flowRevision } } : {}),
          ...(isLast ? { taskGoalAchieved: true } : {}),
        },
      }, 'owner', peer)
      completedNodes.add(nextNode.nodeId)
      step++
      histView = await service.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId, taskId: historicalTaskId } }, 'owner', peer) as TaskView
    }
    assert.equal(histView.task.status, 'completed')
    assert.equal(histView.task.primaryDomain, null)

    const unassignedList = await service.call({
      contractVersion: 1,
      action: 'task.list',
      scope: { projectId },
      input: { limit: 20, domainKeys: ['unassigned'] },
    }, 'owner', peer) as TaskListPage
    assert.deepEqual(unassignedList.tasks.map(t => t.taskId), [historicalTaskId])

    const billingList = await service.call({
      contractVersion: 1,
      action: 'task.list',
      scope: { projectId },
      input: { limit: 20, domainKeys: ['billing'] },
    }, 'owner', peer) as TaskListPage
    assert.deepEqual(billingList.tasks.map(t => t.taskId), [newAssignedId])

    const backfilled = await service.call({
      contractVersion: 1,
      action: 'task.attributes.update',
      scope: { projectId, taskId: historicalTaskId },
      operationId: `op-backfill-${historicalTaskId}`,
      expected: { taskRevision: histView.task.revision },
      input: { primaryDomain: 'risk', relatedDomains: ['billing'] },
    }, 'owner', peer) as TaskReceipt
    assert.equal(backfilled.data.task.primaryDomain, 'risk')
    assert.deepEqual(backfilled.data.task.relatedDomains, ['billing'])

    const unassignedAfterBackfill = await service.call({
      contractVersion: 1,
      action: 'task.list',
      scope: { projectId },
      input: { limit: 20, domainKeys: ['unassigned'] },
    }, 'owner', peer) as TaskListPage
    assert.deepEqual(unassignedAfterBackfill.tasks, [])
  } finally {
    await f.close()
  }
})
