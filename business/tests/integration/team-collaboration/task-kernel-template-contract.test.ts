// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { startTeamCollabDatabase } from '../../support/team-collaboration/team-collaboration-fixture.js'
import { loadPackedReleaseGuidance } from '../../support/team-collaboration/release-guidance-pack.js'
import { builtinSkillGuidance } from '../../../domain/team-collaboration/src/service/releases/pack.js'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { ObjectStorageError, type PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { ddl as workflowDdl, invokeWorkflow } from '../../../domain/collaboration-workflow/src/service/store.js'
import type { ProjectTemplateRevision } from '../../../domain/collaboration-workflow/contracts/contract.js'
import type { TaskTemplateRead, TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareTemplate } from '../../../domain/team-collaboration/src/service/task-kernel-template.js'
import type { KernelAccess, KernelInput } from '../../../domain/team-collaboration/src/service/task-kernel-common.js'

caseTest('template preflight validates project-scoped provider identity, exact snapshot, task type and unsupported dependencies', {category:'unit',reason:'This isolates the cross-plugin response contract and failure boundary; actual provider interoperability remains pending integration with B.'}, async () => {
  const access:KernelAccess={contractVersion:1,subject:'owner',projectId:'project-a',projectRevision:1,teamId:'team-a',membershipRevision:1,businessOwnerId:'owner',visibility:'team',access:'member',rolesRevision:0,roleIds:['owner'],capabilities:['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage'],permissions:{read:true,contribute:true,manage:true,loadContext:true}}
  const digest='a'.repeat(64)
  const standard={id:'s',version:'1.0.0',purpose:'work',roles:{responsible:[],participants:[],confirmers:[]},inputs:{},outputs:{},configuration:{},guidance:['Do work'],completion:['Review'],confirmation:['Confirm'],display:{icon:'',fields:[]}}
  const manifest={schemaVersion:1,id:'template',title:'Template',taskTypes:['default'],standards:[standard],nodes:[
    {id:'source-a',title:'First',standard:{id:'s',version:'1.0.0'},configuration:{},join:'all',inputs:{}},
    {id:'source-b',title:'Second',standard:{id:'s',version:'1.0.0'},configuration:{},join:'all',inputs:{}},
  ],edges:[{id:'source-edge',from:'source-a',to:'source-b',kind:'dependency',label:'requires'}],source:{language:'collaboration-ts-v1',sha256:'b'.repeat(64)},manifestSha256:digest}
  const published={contractVersion:1,projectId:'project-a',teamId:'team-a',template:{id:'template',version:'1.0.0'},revision:1,source:'verified source',manifest,publishedBy:'owner',publishedAt:'2026-01-01T00:00:00Z'}
  const input={purpose:'template-trial',typeKey:'default',templateRef:{id:'template',version:'1.0.0',manifestSha256:digest,nodeMapping:[{templateNodeId:'source-a',nodeId:'task-a'},{templateNodeId:'source-b',nodeId:'task-b'}]},flow:{nodes:[{nodeId:'task-a',title:'First',required:true,ownerId:null,instructions:'Do work',inputs:'{}',outputs:'{}',completion:'Review',confirmation:'Confirm'},{nodeId:'task-b',title:'Second',required:true,ownerId:null}],edges:[{id:'source-edge',from:'task-a',to:'task-b',kind:'dependency',label:'requires'}]}} as unknown as KernelInput
  const provider=(value:typeof published, validateManifest:unknown=value.manifest)=>async (target:string,raw:unknown) => {
    checkpoint.equal(target,'collaboration-workflow-server')
    const command=raw as {action:string;projectId:string;teamId:string;source:string;manifest:unknown}
    if (command.action==='template.read') { checkpoint.equal(command.projectId,'project-a');checkpoint.equal(command.teamId,'team-a');return value }
    if (command.action==='definition.validate') { checkpoint.equal(command.source,value.source);return {valid:true,diagnostics:[],manifest:validateManifest} }
    throw new Error('unexpected provider command')
  }
  const result=await prepareTemplate(provider(published),access,'project-a',input)
  checkpoint.equal(result?.reference.manifestSha256,digest)
  checkpoint.deepEqual(result?.nodes.map(node=>[node.nodeId,node.instructions,node.inputs,node.outputs,node.completion,node.confirmation]),[['task-a','Do work','{}','{}','Review','Confirm'],['task-b','','','','','']])
  checkpoint.deepEqual(result?.edges,[{id:'source-edge',from:'task-a',to:'task-b',kind:'dependency',label:'requires'}])
  for (const wrong of [{...published,projectId:'other'}, {...published,teamId:'other'}, {...published,template:{...published.template,id:'other'}}, {...published,template:{...published.template,version:'2.0.0'}}, {...published,manifest:{...manifest,manifestSha256:'c'.repeat(64)}}]) {
    await checkpoint.rejects(prepareTemplate(provider(wrong),access,'project-a',input),(error:unknown)=>(error as {status?:number;code?:string}).status===409 && (error as {code?:string}).code==='basis-changed')
  }
  await checkpoint.rejects(prepareTemplate(provider({...published,manifest:{...manifest,taskTypes:['other']}}),access,'project-a',input),(error:unknown)=>(error as {code?:string}).code==='unsupported')
  await checkpoint.rejects(prepareTemplate(provider(published,{...manifest,title:'tampered'}),access,'project-a',input),(error:unknown)=>(error as {code?:string}).code==='basis-changed')
  await checkpoint.rejects(prepareTemplate(async()=>{throw Object.assign(new Error('missing dependency'),{code:'INCOMPATIBLE_DEPENDENCY'})},access,'project-a',input),(error:unknown)=>(error as {status?:number;code?:string}).status===503 && (error as {code?:string}).code==='dependency-unavailable')
  const denial=Object.assign(new Error('provider denies access'),{status:403,code:'forbidden'})
  await checkpoint.rejects(prepareTemplate(async()=>{throw denial},access,'project-a',input),error=>error===denial)
})

flowTest('direct project template selection freezes snapshots across revisions and soft-deletes', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const fixture = await startTeamCollabDatabase(), carrier = observedTestContext('project-template-task-creation')
  const directory = await mkdtemp(join(tmpdir(), 'project-template-task-storage-'))
  const gateway = new PluginObjectStorageGateway({
    schemaVersion: 1,
    stores: { local: { provider: 'fs', root: join(directory, 'objects'), basePrefix: 'project-template-task/' } },
    bindings: { 'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 } },
  })
  t.after(async () => {
    await carrier.context.fiber.dispose()
    await gateway.close()
    await fixture.close()
    await rm(directory, { recursive: true, force: true })
  })
  for (const statement of workflowDdl) await fixture.database.query(statement)

  const target = await gateway.provision('team-collaboration-server', { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 })
  let sequence = 0
  const storageCall = async <T>(method: string, input: unknown): Promise<T> => {
    const result = await target.handle(++sequence, method, [input])
    if (result.ok === false) throw new ObjectStorageError(result.error.code, result.error.message)
    return result.value as T
  }
  const objectStorage: PluginObjectStorage = {
    limits: target.limits,
    createUploadAccess: input => storageCall('storage.createUploadAccess', input),
    createDownloadAccess: input => storageCall('storage.createDownloadAccess', input),
    stat: input => storageCall('storage.stat', input),
    delete: input => storageCall('storage.delete', input),
  }
  Object.assign(globalThis, {
    BUNDLE_VERSION: '1.0.0',
    TASK_DELIVERY_GUIDANCE: await builtinSkillGuidance('teams-collaboration'),
    RELEASE_TRACKING_GUIDANCE_BUNDLE: await loadPackedReleaseGuidance('1.0.0'),
  })
  const { default: setup } = await import('../../../domain/team-collaboration/src/service/index.js')
  await setup(carrier.context, { database: fixture.database, dataDir: directory, objectStorage })
  const service = carrier.context.get('team-collaboration-server') as { call(input: unknown, principal: unknown, peer: unknown): Promise<unknown> }

  const runId = randomUUID(), teamId = `team-${runId}`, projectId = `project-${runId}`
  const peer = (subject: string) => {
    const fn = async (component: string, raw: unknown): Promise<unknown> => {
      const request = raw as { action: string; projectId?: string; memberIds?: string[]; userIds?: string[] }
      if (component === 'account-access-server' && request.action === 'lookup-employees') {
        return request.userIds!.map(id => ({ id, username: id }))
      }
      if (component === 'project-management-server' && request.action === 'project.access.resolve') {
        return {
          contractVersion: 1,
          subject,
          projectId: request.projectId,
          projectRevision: 1,
          teamId,
          membershipRevision: 1,
          businessOwnerId: 'owner',
          visibility: 'team',
          access: 'member',
          rolesRevision: 0,
          roleIds: subject === 'owner' ? ['owner'] : ['member'],
          capabilities: subject === 'owner' ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'],
          permissions: { read: true, contribute: true, manage: subject === 'owner', loadContext: true },
        }
      }
      if (component === 'project-management-server' && request.action === 'project.members.check') {
        return {
          contractVersion: 1,
          subject,
          projectId: request.projectId,
          projectRevision: 1,
          membershipRevision: 1,
          members: request.memberIds!.map(userId => ({ userId, eligible: true })),
        }
      }
      if (component === 'project-blueprint-server' && request.action === 'project.blueprint.get') {
        return { contractVersion: 1, subject, projectId: request.projectId, blueprint: null, permissions: { read: true, publish: false } }
      }
      if (component === 'team-groups-server' && request.action === 'can-write') {
        return { revision: 1, allowed: subject === 'owner', role: subject === 'owner' ? 'owner' : 'member', capabilities: [] }
      }
      if (component === 'collaboration-workflow-server') {
        return invokeWorkflow(carrier.context.observe, '1.0.5', fixture.database, raw, { subject }, fn)
      }
      throw new Error(`unexpected peer action ${component}:${request.action}`)
    }
    return fn
  }

  const invokeTask = async <T>(
    subject: string,
    action: string,
    command: Record<string, unknown>,
    inspect: (a: Assertions, run: () => Promise<T>) => Promise<void>,
    terminal: 'ok' | 'error' = 'ok',
  ) => {
    await observedOperation(
      flow,
      () => carrier.records,
      { name: action.startsWith('task.configuration.') ? `collab.${action}` : `collab.task.${action}`, componentId: 'team-collaboration-server', terminal },
      async a => inspect(a, () => service.call({ contractVersion: 1, action, ...command }, { subject }, peer(subject)) as Promise<T>),
    )
  }

  const rev1Source = JSON.stringify({
    id: 'requirement-delivery',
    title: '需求交付',
    category: 'feature',
    nodes: [
      {
        id: 'clarify',
        title: '需求澄清',
        join: 'all',
        roles: { responsible: ['任务负责人'] },
        guidance: ['确认业务目标、范围边界与验收标准'],
        completion: ['需求目标与验收标准已明确且与需求方确认一致'],
      },
      {
        id: 'deliver',
        title: '开发交付',
        join: 'all',
        roles: { responsible: ['开发者'] },
        guidance: ['完成功能开发与验证'],
        completion: ['功能开发与测试均已完成'],
      },
    ],
    edges: [
      { id: 'clarify-deliver', from: 'clarify', to: 'deliver', kind: 'dependency', label: '需求澄清完成后开始开发' },
    ],
  }, null, 2)
  const rev1 = await invokeWorkflow(
    carrier.context.observe,
    '1.0.5',
    fixture.database,
    { action: 'project.template.publish', projectId, teamId, source: rev1Source },
    { subject: 'owner' },
    peer('owner'),
  ) as ProjectTemplateRevision

  const task1Scope = { projectId, taskId: randomUUID() }
  await invokeTask('member', 'task.create', {
    scope: task1Scope,
    operationId: `pt-create-task-1-${runId}`,
    input: {
      title: '需求任务一',
      goal: '按 rev 1 模板交付需求',
      completionCriteria: '完成需求澄清和开发交付',
      templateId: 'requirement-delivery',
    },
  }, async (a: Assertions, run) => {
    await run()
    a.equal(rev1.id, 'requirement-delivery')
    a.equal(rev1.revision, 1)
  })
  await invokeTask<TaskView>('member', 'task.view.get', { scope: task1Scope }, async (a: Assertions, run) => {
    const view1 = await run()
    a.equal(view1.task.typeName, '需求交付')
    a.equal(view1.task.templateRef?.kind, 'project')
    a.equal(view1.task.templateRef?.id, 'requirement-delivery')
    a.equal(view1.task.templateRef?.kind === 'project' ? view1.task.templateRef.version : undefined, '1')
    a.equal(view1.task.templateRef?.manifestSha256, rev1.manifest.manifestSha256)
    a.equal(view1.policy.configuration?.source, 'project-template')
    a.equal(view1.policy.configuration?.type.typeId, 'requirement-delivery')
    a.deepEqual(view1.flow.nodes.map(node => node.title), ['需求澄清', '开发交付'])
    a.equal(view1.flow.edges.length, 1)
  })

  const fixedScope={projectId,taskId:randomUUID()}
  await invokeTask('member','task.create',{scope:fixedScope,operationId:`fixed-${runId}`,input:{title:'固定项目修订',goal:'显式引用与目录选择一致',completionCriteria:'保存同源配置快照',templateRef:{kind:'project',id:rev1.id,version:String(rev1.revision),manifestSha256:rev1.manifest.manifestSha256,nodeMapping:rev1.manifest.nodes.map(node=>({templateNodeId:node.id,nodeId:node.id}))},flow:{nodes:rev1.manifest.nodes.map(node=>({nodeId:node.id,title:node.title,required:true,ownerId:'member',join:node.join})),edges:rev1.manifest.edges}}},async(a:Assertions,run)=>{a.equal((await run() as any).data.task.typeKey,'requirement-delivery')})
  await invokeTask<TaskView>('member','task.view.get',{scope:fixedScope},async(a:Assertions,run)=>{const view=await run();a.equal(view.policy.configuration?.source,'project-template');a.equal(view.policy.configuration?.type.typeId,'requirement-delivery');a.equal(view.policy.configuration?.type.typeRevision,1)})

  await invokeWorkflow(carrier.context.observe,'test',fixture.database,{action:'project.template.set-default',projectId,teamId,templateId:'requirement-delivery'},{subject:'owner'},peer('owner'))
  const implicitScope={projectId,taskId:randomUUID()}
  await invokeTask('member','task.create',{scope:implicitScope,operationId:`implicit-${runId}`,input:{title:'默认模板任务',goal:'统一入口',completionCriteria:'使用同一个项目修订'}},async(a:Assertions,run)=>{const receipt=await run() as any;a.equal(receipt.data.task.templateRef.id,'requirement-delivery');a.equal(receipt.data.task.templateRef.version,'1');a.equal(receipt.data.task.typeKey,'requirement-delivery')})
  await invokeTask('member','task.configuration.effective',{projectId},async(a:Assertions,run)=>{const config=await run() as any;a.equal(config.model,'project-templates');a.equal(config.defaultTemplateId,'requirement-delivery');a.equal(config.templates.find((item:any)=>item.id==='requirement-delivery').title,'需求交付')})
  await invokeTask('member','task.create',{scope:{projectId:`other-${runId}`,taskId:randomUUID()},operationId:`cross-project-${runId}`,input:{title:'跨项目引用',goal:'隔离',completionCriteria:'拒绝',templateId:'requirement-delivery'}},async(a:Assertions,run)=>{await a.rejects(run,(error:any)=>error.status===404)},'error')
  await invokeWorkflow(carrier.context.observe,'test',fixture.database,{action:'project.template.set-default',projectId,teamId,templateId:'default'},{subject:'owner'},peer('owner'))

  const rev2Source = JSON.stringify({
    id: 'requirement-delivery',
    title: '需求交付 V2',
    category: 'feature',
    nodes: [
      {
        id: 'clarify',
        title: '需求澄清',
        join: 'all',
        roles: { responsible: ['任务负责人'] },
        guidance: ['确认业务目标、范围边界与验收标准'],
        completion: ['需求目标与验收标准已明确且与需求方确认一致'],
      },
      {
        id: 'deliver',
        title: '实现与联调',
        join: 'all',
        roles: { responsible: ['开发者'] },
        guidance: ['完成功能实现并完成联调'],
        completion: ['联调通过'],
      },
      {
        id: 'verify',
        title: '上线验收',
        join: 'all',
        roles: { responsible: ['测试负责人'] },
        guidance: ['验收交付结果'],
        completion: ['验收通过'],
      },
    ],
    edges: [
      { id: 'clarify-deliver', from: 'clarify', to: 'deliver', kind: 'dependency', label: '需求澄清完成后开始实现' },
      { id: 'deliver-verify', from: 'deliver', to: 'verify', kind: 'dependency', label: '实现完成后开始验收' },
    ],
  }, null, 2)
  const rev2 = await invokeWorkflow(
    carrier.context.observe,
    '1.0.5',
    fixture.database,
    { action: 'project.template.publish', projectId, teamId, source: rev2Source },
    { subject: 'owner' },
    peer('owner'),
  ) as ProjectTemplateRevision

  await invokeTask<TaskView>('member', 'task.view.get', { scope: task1Scope }, async (a: Assertions, run) => {
    const view1AfterRev2 = await run()
    a.equal(rev2.revision, 2)
    a.equal(view1AfterRev2.task.templateRef?.kind === 'project' ? view1AfterRev2.task.templateRef.version : undefined, '1')
    a.equal(view1AfterRev2.task.templateRef?.manifestSha256, rev1.manifest.manifestSha256)
    a.deepEqual(view1AfterRev2.flow.nodes.map(node => node.title), ['需求澄清', '开发交付'])
    a.equal(view1AfterRev2.flow.edges.length, 1)
  })

  const task2Scope = { projectId, taskId: randomUUID() }
  await invokeTask('member', 'task.create', {
    scope: task2Scope,
    operationId: `pt-create-task-2-${runId}`,
    input: {
      title: '需求任务二',
      goal: '按 rev 2 模板交付需求',
      completionCriteria: '完成需求澄清、实现与联调、上线验收',
      templateId: 'requirement-delivery',
    },
  }, async (a: Assertions, run) => {
    await run()
    a.ok(true)
  })
  await invokeTask<TaskView>('member', 'task.view.get', { scope: task2Scope }, async (a: Assertions, run) => {
    const view2 = await run()
    a.equal(view2.task.typeName, '需求交付 V2')
    a.equal(view2.task.templateRef?.kind, 'project')
    a.equal(view2.task.templateRef?.id, 'requirement-delivery')
    a.equal(view2.task.templateRef?.kind === 'project' ? view2.task.templateRef.version : undefined, '2')
    a.equal(view2.task.templateRef?.manifestSha256, rev2.manifest.manifestSha256)
    a.deepEqual(view2.flow.nodes.map(node => node.title), ['需求澄清', '实现与联调', '上线验收'])
    a.equal(view2.flow.edges.length, 2)
  })

  await invokeWorkflow(
    carrier.context.observe,
    '1.0.5',
    fixture.database,
    { action: 'project.template.delete', projectId, teamId, templateId: 'requirement-delivery' },
    { subject: 'owner' },
    peer('owner'),
  )

  await invokeTask<TaskView>('member', 'task.view.get', { scope: task1Scope }, async (a: Assertions, run) => {
    const view1AfterDelete = await run()
    a.deepEqual(view1AfterDelete.flow.nodes.map(node => node.title), ['需求澄清', '开发交付'])
  })
  await invokeTask<TaskTemplateRead>('member', 'task.template.get', { scope: task1Scope }, async (a: Assertions, run) => {
    const tpl1 = await run()
    a.equal(tpl1.template.templateRef.kind === 'project' ? tpl1.template.templateRef.version : undefined, '1')
  })
  await invokeTask<TaskView>('member', 'task.view.get', { scope: task2Scope }, async (a: Assertions, run) => {
    const view2AfterDelete = await run()
    a.deepEqual(view2AfterDelete.flow.nodes.map(node => node.title), ['需求澄清', '实现与联调', '上线验收'])
  })
  await invokeTask<TaskTemplateRead>('member', 'task.template.get', { scope: task2Scope }, async (a: Assertions, run) => {
    const tpl2 = await run()
    a.equal(tpl2.template.templateRef.kind === 'project' ? tpl2.template.templateRef.version : undefined, '2')
  })

  await invokeTask('member', 'task.create', {
    scope: { projectId, taskId: randomUUID() },
    operationId: `pt-create-task-3-deleted-${runId}`,
    input: {
      title: '需求任务三',
      goal: '尝试使用已删除模板',
      completionCriteria: '应当被拒绝',
      templateId: 'requirement-delivery',
    },
  }, async (a: Assertions, run) => {
    await a.rejects(run, (error: unknown) => (error as { status?: number; code?: string }).status === 409 && (error as { code?: string }).code === 'template-deleted')
  }, 'error')

  await invokeTask('member', 'task.create', {
    scope: { projectId, taskId: randomUUID() },
    operationId: `pt-create-task-missing-${runId}`,
    input: {
      title: '需求任务四',
      goal: '尝试使用不存在模板',
      completionCriteria: '应当被拒绝',
      templateId: 'nonexistent-template',
    },
  }, async (a: Assertions, run) => {
    await a.rejects(run, (error: unknown) => (error as { status?: number; code?: string }).status === 404 && (error as { code?: string }).code === 'not-found')
  }, 'error')
  const historyScope={projectId,taskId:randomUUID()}
  await invokeTask('member','task.create',{scope:historyScope,operationId:`history-fixture-${runId}`,input:{title:'存量任务',goal:'保持历史',completionCriteria:'原节点完成',templateId:'default'}},async(a:Assertions,run)=>{a.equal((await run() as any).data.task.taskId,historyScope.taskId)})
  let history:any
  await invokeTask('member','task.view.get',{scope:historyScope},async(a:Assertions,run)=>{history=await run();a.equal(history.nodes.length,1)})
  const {initialTaskTemplates}=await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const builtin=initialTaskTemplates.find(item=>item.typeKey==='default')!
  const historicRef={...history.task.templateRef,kind:'shared',id:builtin.manifest.id,version:builtin.version,manifestSha256:builtin.manifest.manifestSha256}
  await fixture.database.transaction(async tx=>{
    await tx.query('UPDATE task_kernel_tasks SET type_name=$2,template_ref=$3::jsonb WHERE id=$1',[historyScope.taskId,'普通任务',JSON.stringify(historicRef)])
    await tx.query("UPDATE task_kernel_versions SET body=$2::jsonb WHERE task_id=$1 AND kind='template' AND revision=1",[historyScope.taskId,JSON.stringify({templateRef:historicRef,source:builtin.source,manifest:builtin.manifest})])
    await tx.query("UPDATE task_kernel_versions SET body=jsonb_set(body,'{templateRef}',$2::jsonb) WHERE task_id=$1 AND kind='flow' AND revision=1",[historyScope.taskId,JSON.stringify(historicRef)])
    await tx.query("UPDATE task_kernel_versions SET body=jsonb_set(body,'{configuration}', $2::jsonb) WHERE task_id=$1 AND kind='policy' AND revision=1",[historyScope.taskId,JSON.stringify({teamId,projectRevision:0,source:'builtin',type:{typeId:'default',typeRevision:2,name:'普通任务',description:'',ownerId:'builtin',template:{id:builtin.manifest.id,version:builtin.version,manifestSha256:builtin.manifest.manifestSha256}}})])
  })
  await invokeTask('member','node.start',{scope:{...historyScope,nodeId:history.nodes[0].nodeId},operationId:`history-start-${runId}`,expected:{taskRevision:history.task.revision,nodeRevision:history.nodes[0].revision,roundId:history.nodes[0].round.roundId},input:{}},async(a:Assertions,run)=>{const receipt=await run() as any;a.equal(receipt.data.task.status,'in-progress')})
  await invokeTask('member','task.view.get',{scope:historyScope},async(a:Assertions,run)=>{history=await run();a.equal(history.task.typeName,'普通任务')})
  const defaultRevision=await invokeWorkflow(carrier.context.observe,'test',fixture.database,{action:'project.template.read',projectId,templateId:'default'},{subject:'owner'},peer('owner')) as ProjectTemplateRevision
  const renamed=JSON.parse(defaultRevision.source);renamed.title='快速任务'
  await invokeWorkflow(carrier.context.observe,'test',fixture.database,{action:'project.template.publish',projectId,source:JSON.stringify(renamed),expectedRevision:defaultRevision.revision},{subject:'owner'},peer('owner'))
  await invokeTask('member','task.view.get',{scope:historyScope},async(a:Assertions,run)=>{const current=await run() as TaskView;a.equal(current.task.typeName,'普通任务');a.equal(current.task.displayTypeName,'快速任务');a.equal(current.task.typeNameSource,'project-template');a.equal(current.task.status,'in-progress');a.deepEqual(current.nodes,history.nodes);a.deepEqual(current.flow,history.flow);a.deepEqual(current.policy,history.policy);a.deepEqual(current.task.templateRef,historicRef)})
  await invokeTask('member','task.summary.get',{scope:historyScope},async(a:Assertions,run)=>{const current=await run() as any;a.equal(current.task.typeName,'普通任务');a.equal(current.task.displayTypeName,'快速任务');a.equal(current.task.typeNameSource,'project-template');a.equal(current.task.status,'in-progress')})

  const {TaskConfigurationStore}=await import('../../../domain/team-collaboration/src/service/task-configuration-store.js')
  const {defaultTaskTypes}=await import('../../../domain/team-collaboration/contracts/default-task-types.js')
  const original=defaultTaskTypes.find(item=>item.id==='default')!
  const inheritedProject=`inherited-${runId}`
  await fixture.database.query("INSERT INTO task_configuration_applications(scope_kind,scope_id,revision,inherited,actor_id) VALUES('project',$1,1,true,'owner')",[inheritedProject])
  await invokeTask('member','task.create',{scope:{projectId:inheritedProject,taskId:randomUUID()},operationId:`inherited-create-${runId}`,input:{title:'未明确配置的历史项目',goal:'保留原继承语义',completionCriteria:'直接采用项目默认模板'}},async(a:Assertions,run)=>{a.equal((await run() as any).data.task.templateRef.kind,'project')})
  await new TaskConfigurationStore(fixture.database).replaceApplication('owner',`legacy-fixture-${runId}`,{scopeKind:'project',scopeId:projectId,expectedRevision:0,inherited:false,entries:[{typeId:original.id,typeRevision:original.revision,template:original.template}]})
  const afterLegacyScope={projectId,taskId:randomUUID()},command={scope:afterLegacyScope,operationId:`after-adoption-${runId}`,input:{title:'明确采用后创建',goal:'保留历史',completionCriteria:'单一模板来源'}}
  await invokeTask('member','task.create',command,async(a:Assertions,run)=>{await a.rejects(run,(error:any)=>error.code==='configuration-migration-required')},'error')
  let effective:any
  await invokeTask('owner','task.configuration.effective',{projectId},async(a:Assertions,run)=>{effective=await run();a.equal(effective.migrationRequired,true);a.equal(effective.legacyRevision,1)})
  const adoption={scope:{teamId,projectId},operationId:`adopt-${runId}`,input:{expectedRevision:effective.legacyRevision,catalogDigest:effective.catalogDigest}}
  await invokeTask('member','task.configuration.project.adopt',adoption,async(a:Assertions,run)=>{await a.rejects(run,(error:any)=>error.status===403)},'error')
  await invokeTask('owner','task.configuration.project.adopt',{...adoption,operationId:`stale-${runId}`,input:{...adoption.input,catalogDigest:'0'.repeat(64)}},async(a:Assertions,run)=>{await a.rejects(run,(error:any)=>error.code==='basis-changed')},'error')
  let adopted:any
  await invokeTask('owner','task.configuration.project.adopt',adoption,async(a:Assertions,run)=>{adopted=await run();a.equal(adopted.adopted,true)})
  await invokeTask('member','task.create',command,async(a:Assertions,run)=>{const receipt=await run() as any;a.equal(receipt.data.task.templateRef.kind,'project');a.equal(receipt.data.task.templateRef.id,'default')})
  await invokeWorkflow(carrier.context.observe,'test',fixture.database,{action:'project.template.set-default',projectId,templateId:'feature'},{subject:'owner'},peer('owner'))
  await invokeTask('owner','task.configuration.project.adopt',adoption,async(a:Assertions,run)=>{a.deepEqual(await run(),adopted);a.equal((await fixture.database.query('SELECT count(*)::int AS count FROM task_configuration_project_adoptions WHERE project_id=$1',[projectId])).rows[0].count,1)})
  await invokeTask<TaskView>('member','task.view.get',{scope:task1Scope},async(a:Assertions,run)=>{const view=await run();a.equal(view.task.typeName,'需求交付');a.equal(view.task.displayTypeName,'需求交付 V2（已删除）');a.equal(view.task.status,'not-started');a.deepEqual(view.flow.nodes.map(node=>node.title),['需求澄清','开发交付'])})

})
