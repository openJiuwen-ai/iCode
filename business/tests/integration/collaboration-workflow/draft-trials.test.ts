// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { Pool } from '../../../../framework/service/business-host/src/database/pg.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ObjectStorageError, type PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'
import { builtinTemplate, builtinTemplates } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { ddl, invokeWorkflow } from '../../../domain/collaboration-workflow/src/service/store.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { canonical } from '../../../domain/collaboration-workflow/src/shared/source.js'
import { newWorkflow, trialCreateInput, workflowSource } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import type { DraftTrialSnapshot } from '../../../domain/collaboration-workflow/contracts/contract.js'
import type { TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'

flowTest('unpublished draft trials freeze exact project evidence and continue one Task without publishing or exposing drafts publicly', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'draft-trial-')), url = testPgOptions().url, admin = new Pool({ connectionString: url, max: 1 })
  const db = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, url), targets: Array<{ id: string; schema: string; target: Awaited<ReturnType<typeof db.provision>> }> = []
  const database = async (prefix: string): Promise<PluginDatabase> => {
    const suffix = randomUUID().replaceAll('-', ''), id = `${prefix}-${suffix}`, schema = `draft_${suffix}`, target = await db.provision(id, schema); targets.push({ id, schema, target }); let sequence = 0
    const request = (method: string, args: unknown[]) => target.handle(++sequence, method, args)
    return { dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => request('db.query', [sql, params]) as Promise<PluginQueryResult<Row>>, transaction: async body => {
      const token = await request('db.transaction.begin', [])
      try { const result = await body({ dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => request('db.transaction.query', [token, sql, params]) as Promise<PluginQueryResult<Row>> }); await request('db.transaction.commit', [token]); return result }
      catch (error) { await request('db.transaction.rollback', [token]); throw error }
    } }
  }
  const observed = observedTestContext('draft-trial'), workflowDb = await database('workflow'), taskDb = await database('task')
  const objects = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'trial/' } }, bindings: { 'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 } } })
  t.after(async () => { await observed.context.fiber.dispose(); await objects.close(); for (const entry of targets) await db.release(entry.target, 5000); await db.close(); for (const entry of targets) { await admin.query(`DROP SCHEMA "${entry.schema}" CASCADE`) } await admin.end(); await rm(root, { recursive: true, force: true }) })
  for (const statement of ddl) await workflowDb.query(statement)
  const objectTarget = await objects.provision('team-collaboration-server', { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 }); let objectId = 0
  const objectCall = async <T>(method: string, input: unknown) => { const response = await objectTarget.handle(++objectId, method, [input]); if (!response.ok) throw new ObjectStorageError(response.error.code, response.error.message); return response.value as T }
  const objectStorage: PluginObjectStorage = { limits: objectTarget.limits, stat: input => objectCall('storage.stat', input), delete: input => objectCall('storage.delete', input), createUploadAccess: input => objectCall('storage.createUploadAccess', input), createDownloadAccess: input => objectCall('storage.createDownloadAccess', input) }
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0', TASK_DELIVERY_GUIDANCE: { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }, RELEASE_TRACKING_GUIDANCE_BUNDLE: await loadPackedReleaseGuidance('1.0.0') })
  const { default: setup } = await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(observed.context, { database: taskDb, dataDir: root, objectStorage })
  const service = observed.context.get('team-collaboration-server') as { call(input: unknown, principal: { subject: string }, peer: CallBusinessPlugin): Promise<any> }
  const projectId = 'draft-project', teamId = 'draft-team', scope = { projectId, teamId }
  let publicAccess = false, tamper = false
  const peer = (subject: string): CallBusinessPlugin => async (component, raw) => {
    const command = raw as Record<string, any>
    if (component === 'account-access-server' && command.action === 'lookup-employees') return (command.userIds as string[]).map(id => ({ id, username: id }))
    if (component === 'project-management-server') {
      if (command.action === 'project.members.check') return { contractVersion: 1, subject, projectId, projectRevision: 1, membershipRevision: 1, members: command.memberIds.map((userId: string) => ({ userId, eligible: true })) }
      if (command.action === 'project.blueprint.get') return { contractVersion: 1, subject, projectId: command.projectId, blueprint: null, permissions: { read: true, publish: false } }
      return { contractVersion: 1, subject, projectId: command.projectId, projectRevision: 1, teamId, membershipRevision: publicAccess ? 0 : 1, businessOwnerId: 'owner', visibility: 'public', access: publicAccess ? 'public' : 'member', rolesRevision: 0, roleIds: publicAccess ? [] : subject === 'owner' ? ['owner'] : ['member'], capabilities: publicAccess ? [] : subject === 'owner' ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'], permissions: { read: true, contribute: !publicAccess, manage: !publicAccess && subject === 'owner', loadContext: !publicAccess } }
    }
    if (component === 'collaboration-workflow-server') { const result = await invokeWorkflow(observed.context.observe, 'test', workflowDb, command, { subject }, peer(subject)); return tamper && command.action === 'trial.snapshot.read' ? { ...result as DraftTrialSnapshot, source: 'tampered source' } : result }
    throw new Error('unexpected dependency')
  }
  const workflow = (command: unknown, subject = 'owner') => invokeWorkflow(observed.context.observe, 'test', workflowDb, command, { subject }, peer(subject))
  const task = (command: unknown, subject = 'owner') => service.call(command, { subject }, peer(subject))
  const check = (componentId: string, name: string, body: (a: Assertions) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => observed.records, { componentId, name, terminal }, body)
  const wf = (action: string, body: (a: Assertions) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => check('collaboration-workflow-server', `collaboration-workflow.${action}`, body, terminal)
  const tk = (action: string, body: (a: Assertions) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => check('team-collaboration-server', `collab.task.${action}`, body, terminal)
  const definition = newWorkflow('draft-work'); definition.standards[0].guidance = Array.from({ length: 16 }, (_, index) => `${index}:` + 'material '.repeat(450))
  const source = workflowSource(definition), parsed = validateSource(source); if (!parsed.valid) throw new Error(JSON.stringify(parsed))
  const create = { action: 'trial.snapshot.create', ...scope, snapshotId: 'snapshot-one', operationId: 'snapshot-create-one', source, manifest: parsed.manifest }
  let fixed!: DraftTrialSnapshot
  await wf(create.action, async (a: Assertions) => { const memberSnapshot = await workflow({ ...create, snapshotId: 'member-snapshot', operationId: 'member-snapshot' }, 'member') as DraftTrialSnapshot; a.equal(memberSnapshot.createdBy, 'member') })
  await wf(create.action, async (a: Assertions) => { fixed = await workflow(create) as DraftTrialSnapshot; a.equal(fixed.source, source); a.ok(source.length > 48 * 1024) })
  await wf(create.action, async (a: Assertions) => { a.equal(canonical(await workflow(create)), canonical(fixed)) })
  await wf(create.action, async (a: Assertions) => { await a.rejects(workflow({ ...create, operationId: 'different-operation' }), /immutable/) }, 'error')
  await wf(create.action, async (a: Assertions) => { await a.rejects(workflow({ ...create, snapshotId: 'other-snapshot' }), /immutable/) }, 'error')
  const command = { contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'same-trial-task' }, operationId: 'same-task-operation', input: trialCreateInput(fixed, 'Draft trial', 'Test input', 'Confirm outcome', 'owner', 'default', { participantIds: ['owner', 'member'], materials: ['固定输入材料'], directory: { bindingId: 'binding-one', expectedRevision: 2, selectionRevision: 4 } }) }
  await tk('task.create', async (a: Assertions) => { const result = await task(command); a.equal(result.state, 'committed'); a.equal(result.data.task.templateRef.kind, 'draft-snapshot'); a.ok(Buffer.byteLength(JSON.stringify(command)) < 8192); await a.rejects(task({ ...command, operationId: 'ordinary-abuse', input: { ...command.input, purpose: 'ordinary' } }), /invalid task command/) })
  await tk('task.create', async (a: Assertions) => { a.equal((await task(command)).data.task.taskId, 'same-trial-task') })
  tamper = true
  await tk('task.create', async (a: Assertions) => { await a.rejects(task({ ...command, scope: { projectId, taskId: 'tampered-trial' }, operationId: 'tampered-trial' }), /do not match/) }, 'error')
  tamper = false
  definition.title = 'Later draft'; const laterSource = workflowSource(definition), later = validateSource(laterSource); if (!later.valid) throw new Error('later fixture invalid')
  await wf(create.action, async (a: Assertions) => { a.equal((await workflow({ ...create, snapshotId: 'snapshot-two', operationId: 'snapshot-create-two', source: laterSource, manifest: later.manifest }) as DraftTrialSnapshot).manifest.title, 'Later draft') })
  await wf('trial.snapshot.read', async (a: Assertions) => { a.equal(canonical(await workflow({ action: 'trial.snapshot.read', ...scope, snapshotId: fixed.snapshotId }, 'member')), canonical(fixed)) })
  await wf('trial.snapshot.read', async (a: Assertions) => { await a.rejects(workflow({ action: 'trial.snapshot.read', ...scope, projectId: 'other-project', snapshotId: fixed.snapshotId }), /not found/) }, 'error')
  let view!: TaskView
  await tk('task.view.get', async (a: Assertions) => { view = await task({ contractVersion: 1, action: 'task.view.get', scope: command.scope }); a.equal(view.nodes.length, 1) })
  const current = view.nodes[0], nodeScope = { ...command.scope, nodeId: current.nodeId }
  await tk('node.start', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'node.start', scope: nodeScope, operationId: 'start-original-trial', expected: { taskRevision: view.task.revision, nodeRevision: current.revision, roundId: current.round.roundId }, input: {} }); a.equal(result.data.node.round.state, 'in-progress') })
  await tk('node.context.get', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'node.context.get', scope: nodeScope }); a.equal(result.task.taskId, command.scope.taskId); a.equal(result.templateNode.standard.guidance.length, 16); a.equal(result.templateNode.templateRef.snapshotId, fixed.snapshotId); a.deepEqual(result.trialBasis, command.input.trialBasis) })
  await tk('task.template.get', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'task.template.get', scope: command.scope }); a.equal(result.template.source, source) })
  await wf('template.list', async (a: Assertions) => { a.deepEqual((await workflow({ action: 'template.list', ...scope }) as any).templates.map((item: any) => item.title), ['通用任务', '功能开发', '问题修复']) })
  await tk('task.list', async (a: Assertions) => { const list = await task({ contractVersion: 1, action: 'task.list', scope: { projectId }, input: { purpose: 'template-trial', limit: 20 } }); a.deepEqual(list.tasks.map((entry: any) => entry.taskId), [command.scope.taskId]) })
  await tk('task.list', async (a: Assertions) => { const list = await task({ contractVersion: 1, action: 'task.list', scope: { projectId }, input: { limit: 20 } }); a.deepEqual(list.tasks, []) })
  await tk('task.list', async (a: Assertions) => { const list = await task({ contractVersion: 1, action: 'task.list', scope: { projectId }, input: { purpose: 'template-trial', templateId: 'draft-work', limit: 20 } }); a.deepEqual(list.tasks.map((entry: any) => entry.taskId), [command.scope.taskId]) })
  await tk('task.list', async (a: Assertions) => { const other = await task({ contractVersion: 1, action: 'task.list', scope: { projectId }, input: { purpose: 'template-trial', templateId: 'other-work', limit: 20 } }); a.deepEqual(other.tasks, []) })
  for (const builtIn of [...builtinTemplates(teamId, projectId), ...['builtin.direct','builtin.staged','builtin.parallel'].map(id => builtinTemplate(teamId, projectId, id, '1.0.0')!)]) {
    const taskId = `run-${builtIn.template.id}`, input = trialCreateInput(builtIn, builtIn.manifest.title, '需求输入', '完成标准', 'owner')
    await tk('task.create', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId }, operationId: taskId, input }); a.equal(result.data.task.templateRef.manifestSha256, builtIn.manifest.manifestSha256) })
    await tk('node.context.get', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'node.context.get', scope: { projectId, taskId, nodeId: builtIn.manifest.nodes[0].id } }); a.deepEqual(result.templateNode.standard.guidance, builtIn.manifest.standards[0].guidance); a.equal(result.task.purpose, 'template-trial') })
  }
  const upstream = newWorkflow('restart-work'); const verification = {...structuredClone(upstream.standards[0]),id:'verify-standard',purpose:'验证'}; delete verification.nodeType; upstream.standards.push(verification); upstream.nodes.push({ ...structuredClone(upstream.nodes[0]), id: 'verify', title: '验证', standard:{id:verification.id,version:verification.version} }); upstream.edges.push({ id: 'upstream-verify', from: 'work', to: 'verify', kind: 'dependency', label: '前置工作' })
  const upstreamSource = workflowSource(upstream), upstreamValidation = validateSource(upstreamSource); if (!upstreamValidation.valid) throw new Error('invalid restart source')
  let upstreamSnapshot!: DraftTrialSnapshot
  await wf('trial.snapshot.create', async (a: Assertions) => { upstreamSnapshot = await workflow({ action: 'trial.snapshot.create', ...scope, snapshotId: 'restart-source-snapshot', operationId: 'restart-source-snapshot', source: upstreamSource, manifest: upstreamValidation.manifest }) as DraftTrialSnapshot; a.equal(upstreamSnapshot.manifest.nodes.length, 2) })
  const upstreamTask = { projectId, taskId: 'restart-source' }
  const sourceFile = { reference: { kind: 'task-material' as const, scope: upstreamTask, materialId: 'source-file', version: 1 }, name: 'source.pdf', contentType: 'application/pdf', sizeBytes: 12, sha256: 'a'.repeat(64) }
  const sourceText = { reference: { kind: 'task-material' as const, scope: upstreamTask, materialId: 'source-text', version: 1 }, name: 'source.txt', contentType: 'text/plain', sizeBytes: 12, sha256: 'c'.repeat(64) }
  await tk('task.create', async (a: Assertions) => { a.equal((await task({ contractVersion: 1, action: 'task.create', scope: upstreamTask, operationId: 'restart-source', input: {scope:'重跑验证范围',...trialCreateInput(upstreamSnapshot, '原运行', '原要求', '完成标准', 'owner', 'default', { participantIds: ['owner'], materials: [], materialFiles: [sourceText], files: [sourceFile], directory: null })} })).state, 'committed') })
  let upstreamView!: TaskView
  await tk('task.view.get', async (a: Assertions) => { upstreamView = await task({ contractVersion: 1, action: 'task.view.get', scope: upstreamTask }); a.equal(upstreamView.nodes.length, 2) })
  const upstreamNode = upstreamView.nodes.find(node => node.nodeId === 'work')!
  await tk('result.submit', async (a: Assertions) => { a.equal((await task({ contractVersion: 1, action: 'result.submit', scope: { ...upstreamTask, nodeId: 'work' }, operationId: 'upstream-result-op', input: { resultId: 'upstream-result', roundId: upstreamNode.round.roundId, text: '可核对的前置结果', requirementRevision: 1, flowRevision: 1 } })).state, 'committed') })
  const partial = structuredClone(upstream)
  const partialSource = workflowSource(partial), partialValidation = validateSource(partialSource); if (!partialValidation.valid) throw new Error('invalid restart subset')
  let partialSnapshot!: DraftTrialSnapshot
  await wf('trial.snapshot.create', async (a: Assertions) => { partialSnapshot = await workflow({ action: 'trial.snapshot.create', ...scope, snapshotId: 'restart-subset-snapshot', operationId: 'restart-subset-snapshot', source: partialSource, manifest: partialValidation.manifest }) as DraftTrialSnapshot; a.equal(partialSnapshot.manifest.nodes.length, 2) })
  const restart = { sourceTaskId: upstreamTask.taskId, sourceNodeId: 'verify', sourceFlowRevision: 1, sourceRequirementRevision: 1, adoptedInputs: ['requirement', 'file-0', 'material-file-0'], adoptedResults: [] as Array<{nodeId:string;resultId:string;version:1}> }
  const restartInput = trialCreateInput(partialSnapshot, '重跑', '原要求', '完成标准', 'owner', 'default', { participantIds: ['owner'], materials: [], materialFiles: [sourceText], files: [sourceFile], directory: null, restart })
  await tk('task.create', async (a: Assertions) => { await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-no-evidence' }, operationId: 'restart-no-evidence', input: restartInput }), /explicitly adopted results/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const pending = structuredClone(restartInput); pending.trialBasis.restart!.adoptedResults=[{nodeId:'work',resultId:'upstream-result',version:1}]; await a.rejects(task({contractVersion:1,action:'task.create',scope:{projectId,taskId:'pending-upstream'},operationId:'pending-upstream',input:pending}),/当前有效完成决定/) }, 'error')
  await tk('node.complete', async (a: Assertions) => { const receipt=await task({contractVersion:1,action:'node.complete',scope:{...upstreamTask,nodeId:'work'},operationId:'upstream-complete',expected:{taskRevision:upstreamView.task.revision,nodeRevision:upstreamNode.revision,roundId:upstreamNode.round.roundId},input:{resultRefs:[{resultId:'upstream-result',version:1}],reason:'分析已完成',analysisConfirmation:{flowRevision:1}}});a.equal(receipt.state,'committed') })
  await tk('task.create', async (a: Assertions) => { const forged = structuredClone(restartInput); forged.trialBasis.restart!.adoptedResults = [{ nodeId: 'work', resultId: 'missing-result', version: 1 }]; await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-forged-evidence' }, operationId: 'restart-forged-evidence', input: forged }), /source node/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const forged = structuredClone(restartInput); forged.trialBasis.files![0].sha256 = 'b'.repeat(64); await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-forged-file' }, operationId: 'restart-forged-file', input: forged }), /adopted trial files differ/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const forged = structuredClone(restartInput); forged.trialBasis.materialFiles![0].sha256 = 'd'.repeat(64); await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-forged-text' }, operationId: 'restart-forged-text', input: forged }), /adopted trial text differs/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const forged = structuredClone(restartInput); forged.trialBasis.materialFiles![0].reference.scope.projectId = 'other-project'; await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-forged-scope' }, operationId: 'restart-forged-scope', input: forged }), /scope or identity is invalid/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const missing = structuredClone(restartInput); missing.trialBasis.materialFiles = []; await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-missing-text' }, operationId: 'restart-missing-text', input: missing }), /adopted trial text differs/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const forged = structuredClone(restartInput); forged.trialBasis.materialFiles![0].reference.version = 2; await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-forged-version' }, operationId: 'restart-forged-version', input: forged }), /adopted trial text differs/) }, 'error')
  await tk('task.create', async (a: Assertions) => { const stale = structuredClone(restartInput); stale.trialBasis.restart!.sourceFlowRevision = 2; await a.rejects(task({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId: 'restart-stale-basis' }, operationId: 'restart-stale-basis', input: stale }), /revision changed/) }, 'error')
  restart.adoptedResults.push({ nodeId: 'work', resultId: 'upstream-result', version: 1 })
  const rerunScope = { projectId, taskId: 'restart-with-evidence' }; let rerunRoundId = ''
  await tk('task.create', async (a: Assertions) => { a.equal((await task({ contractVersion: 1, action: 'task.create', scope: rerunScope, operationId: 'restart-with-evidence', input: restartInput })).state, 'committed') })
  await tk('node.context.get', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'node.context.get', scope: { ...rerunScope, nodeId: 'verify' } }); a.equal(result.node.round.state, 'pending'); rerunRoundId = result.node.round.roundId; a.deepEqual(result.trialBasis.restart, restart); a.equal(result.flow.edges.length, 1); a.equal(result.flow.nodes.filter((node:any)=>node.nodeType==='task-analysis').length,1) })
  await tk('node.context.get', async (a: Assertions) => { const result = await task({ contractVersion: 1, action: 'node.context.get', scope: { ...upstreamTask, nodeId: 'work' } }); a.deepEqual(result.trialBasis.materialFiles, [sourceText]); a.equal(result.trialBasis.restart, undefined); a.equal(result.task.taskId, upstreamTask.taskId); a.notEqual(result.node.round.roundId, rerunRoundId) })
  await tk('task.flow.apply', async (a: Assertions) => { const current=await task({contractVersion:1,action:'task.view.get',scope:upstreamTask}); const receipt=await task({contractVersion:1,action:'task.flow.apply',scope:upstreamTask,operationId:'conditional-restart-source',expected:{taskRevision:current.task.revision},input:{reason:'前置结果须明确条件适用',expectedNodes:current.nodes.map((node:any)=>({nodeId:node.nodeId,nodeRevision:node.revision,roundId:node.round.roundId})),nodes:current.flow.nodes,edges:[{id:'upstream-verify',from:'work',to:'verify',kind:'conditional',label:'前置结论适用时',condition:{nodeId:'work',output:'conclusion',equals:'ready'}}]}});a.equal(receipt.data.task.flowRevision,2) })
  restart.sourceFlowRevision=2
  await tk('task.create', async (a: Assertions) => { await a.rejects(task({contractVersion:1,action:'task.create',scope:{projectId,taskId:'restart-unassessed-condition'},operationId:'restart-unassessed-condition',input:restartInput}),/explicit business owner applicability decision/) }, 'error')
  await tk('node.reopen', async (a: Assertions) => { const current=await task({contractVersion:1,action:'node.context.get',scope:{...upstreamTask,nodeId:'work'}}); const receipt=await task({contractVersion:1,action:'node.reopen',scope:{...upstreamTask,nodeId:'work'},operationId:'invalidate-upstream',expected:{taskRevision:current.task.revision,nodeRevision:current.node.revision,roundId:current.node.round.roundId},input:{reason:'原分析依据需要重核'}});a.equal(receipt.state,'committed') })
  await tk('task.create', async (a: Assertions) => { await a.rejects(task({contractVersion:1,action:'task.create',scope:{projectId,taskId:'restart-invalidated'},operationId:'restart-invalidated',input:restartInput}),/当前有效完成决定/) }, 'error')
  publicAccess = true
  await wf('trial.snapshot.read', async (a: Assertions) => { await a.rejects(workflow({ action: 'trial.snapshot.read', ...scope, snapshotId: fixed.snapshotId }), /membership/) }, 'error')
  await wf(create.action, async (a: Assertions) => { await a.rejects(workflow(create), /membership/) }, 'error')
  await tk('task.view.get', async (a: Assertions) => { await a.rejects(task({ contractVersion: 1, action: 'task.view.get', scope: command.scope }), /not found/) }, 'error')
})
