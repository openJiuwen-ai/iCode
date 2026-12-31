// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ProjectTemplateStore, projectTemplateDdl } from '../../../domain/collaboration-workflow/src/service/project-templates.js'
import assert from 'node:assert/strict'
import Ajv from 'ajv'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Pool } from 'pg'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { checkedCliContributions } from '../../../../framework/shared/plugin-validation/cli-contribution.js'
import { TaskKernelService } from '../../../domain/team-collaboration/src/service/task-kernel.js'
import { taskDomainBindingMigration, taskKernelMigration, taskManagementV1Migration, taskTypeChangeMigration } from '../../../domain/team-collaboration/src/service/task-kernel-migration.js'
import { projectTemplateAdoptionMigration, taskConfigurationMigration } from '../../../domain/team-collaboration/src/service/task-configuration-migration.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { TaskSourcesService, taskSourcesMigration } from '../../../domain/team-collaboration/src/service/task-sources.js'
import { readSynchronizedIssue, recordSynchronizedIssue, taskSyncItemMigration } from '../../../domain/team-collaboration/src/service/task-sync-item.js'
import { TaskSyncService, taskSyncMigration } from '../../../domain/team-collaboration/src/service/task-sync.js'
import { taskSourceCli, taskSourceCliCall } from '../../../domain/team-collaboration/src/client/task-sources.js'
import { ddl, dispatch } from '../../../domain/enterprise-connections/src/service/store.js'
import { createScmPlatformStub } from '../../support/enterprise-connections/scm-platform-stub.js'
import { checkedCommand, observationDigestPayload, type SourceObservation, type EnterpriseConnection, type SourceRef } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { checkedTaskSourceCommand, type TaskSourceCommand, type TaskSourceLink, type TaskSourceReceipt, type TaskSourcePage, type TaskSourceCurrent } from '../../../domain/team-collaboration/contracts/task-sources.js'
import { checkedTaskSyncCommand } from '../../../domain/team-collaboration/contracts/task-sync.js'
import type { TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import { TaskReplica } from '../../../domain/team-collaboration/contracts/task-replica.js'

const status=(expected:number)=>(error:unknown)=>!!error&&typeof error==='object'&&'status'in error&&error.status===expected
caseTest('manual sync commands reject forged identities and malformed sharing requests', {category:'unit',reason:'Validates the portable synchronization envelope independently of a database or business flow.'}, () => {
  const valid={contractVersion:1,action:'task.sync.start',scope:{projectId:'project'},input:{jobId:'job',connectionId:'connection',connectionRevision:1}}
  assert.deepEqual(checkedTaskSyncCommand(valid),valid)
  assert.throws(()=>checkedTaskSyncCommand({...valid,subject:'forged'}),/invalid synchronization/)
  assert.throws(()=>checkedTaskSyncCommand({...valid,input:{...valid.input,connectionRevision:0}}),/invalid synchronization/)
  assert.throws(()=>checkedTaskSyncCommand({contractVersion:1,action:'task.sync-source.get',scope:{projectId:'project',taskId:'task'},input:{includeBody:true,shareScope:'public'}}),/invalid synchronization/)
})
async function fixture() {
  const schema='task_sources_'+randomUUID().replaceAll('-',''),admin=new Pool({connectionString:testPgOptions().url,max:1})
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool=new Pool({connectionString:testPgOptions().url,max:4,options:`-c search_path=${schema},public`})
  let failChange=false,observationCalls=0,failPage=false,failCheckpoint=false,pullsOnly=false,projectRepositoryId='123',transform:((value:SourceObservation)=>SourceObservation)|undefined,afterObservation:(()=>void)|undefined
  const database:PluginDatabase={ dialect: 'postgres', schema,
    async query<Row>(sql:string,params?:unknown[]){if(failCheckpoint&&sql.startsWith('UPDATE task_sync_jobs SET item_index=')){failCheckpoint=false;throw new Error('injected checkpoint failure')}const r=await pool.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}},
    async transaction<T>(body:(tx:PluginDatabaseTransaction)=>Promise<T>){const client=await pool.connect();try{await client.query('BEGIN');const out=await body({ dialect: 'postgres', schema,async query<Row>(sql:string,params?:unknown[]){if(failChange&&sql.startsWith('INSERT INTO task_kernel_changes'))throw new Error('injected Task source change failure');const r=await client.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}}});await client.query('COMMIT');return out}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}}
  }
  for(const sql of [...taskKernelMigration.statements,...taskConfigurationMigration.statements,...taskTypeChangeMigration.statements,...taskManagementV1Migration.statements,...taskDomainBindingMigration.statements,...taskSourcesMigration.statements,...taskSyncItemMigration.statements,...taskSyncMigration.statements,...projectTemplateAdoptionMigration.statements,...projectTemplateDdl,...ddl])await database.query(sql)
  const provider=new ProjectTemplateStore(database)
  const members=new Set(['owner','member','other']),tokens=new Set(['member-token','other-token'])
  const issues=new Map([[1,{number:1,title:'Fixed issue',body:'采用依据中文 '.repeat(12000),labels:[{name:'P1'},{name:'bug'}],state:'open',updated_at:'2026-11-01T00:00:00Z',html_url:'https://github.example/org/repo/issues/1'}],[2,{number:2,title:'Second issue',body:'Other source',state:'open',updated_at:'2026-11-01T00:00:00Z',html_url:'https://github.example/org/repo/issues/2'}]])
  const server=createServer((req,res)=>{
    const token=req.headers.authorization?.slice(7)
    if(!token||!tokens.has(token)){res.writeHead(403);res.end('{}');return}
    let value:unknown
    if(req.url==='/user')value={id:token==='member-token'?11:22,login:token.split('-')[0]}
    else if(req.url==='/repositories/123'||req.url==='/repos/org/repo')value={id:123,full_name:'org/repo',html_url:'https://github.example/org/repo',private:true}
    else if(req.url?.startsWith('/repos/org/repo/issues?')) {
      const second=req.url.includes('page=2&')
      if(second&&failPage){res.writeHead(502);res.end('{}');return}
      if(!second&&!pullsOnly)res.setHeader('link','<https://github.example/issues?page=2>; rel="next"')
      const pull={...issues.get(1)!,number:9,pull_request:{url:'https://github.example/pulls/9'}}
      value=pullsOnly?[pull]:second?[issues.get(2)]:[issues.get(1),pull]
    }
    else if(req.url?.startsWith('/repos/org/repo/issues/'))value=issues.get(Number(req.url.split('/').at(-1)))
    if(value===undefined){res.writeHead(404);res.end('{}');return}
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const apiBase=`http://127.0.0.1:${(server.address() as {port:number}).port}`,github={apiBase,tokenEncryptionKey:'isolated-test-only-encryption-key'}
  const codehubInstance='https://g.codehub.test/api/v4',codehubRepositoryId='5001000'
  const codehubIssues=new Map([[42,{number:42,title:'CodeHub 登录页白屏',text:'CodeHub 来源正文',state:'open' as const,updatedAt:'2026-11-01T00:00:00+08:00',url:`https://g.codehub.test/Example-Org/Sample-Project/repo/issues/42`,labels:['P0','需求'],milestone:{title:'2026.11',dueOn:'2026-11-30'},author:'z0001'}],[43,{number:43,title:'CodeHub 优化导出',text:'次要来源正文',state:'open' as const,updatedAt:'2026-11-02T00:00:00+08:00',url:`https://g.codehub.test/Example-Org/Sample-Project/repo/issues/43`,labels:['p3']}]])
  const scm=createScmPlatformStub({github,codehub:{tokenEncryptionKey:'isolated-codehub-test-encryption-key',allowedHosts:['*.codehub.test'],instances:[{host:'g.codehub.test',token:'codehub-token',accountId:'9001',login:'codehub-user',repositories:[{id:Number(codehubRepositoryId),path:'Example-Org/Sample-Project/repo',visibility:'private',webUrl:'https://g.codehub.test/Example-Org/Sample-Project/repo'}]}]}})
  const codehubCurrent=(issue:{number:number;title:string;text:string;state:'open'|'closed';updatedAt:string;url:string;labels:string[];milestone?:{title:string;dueOn:string};author?:string},repositoryId:string)=>({sourceRef:{provider:'codehub' as const,instance:codehubInstance,repositoryId,kind:'issue' as const,number:issue.number},externalVersion:issue.updatedAt,checkedAt:new Date().toISOString(),evidence:{title:issue.title,text:issue.text,url:issue.url,state:issue.state,capture:'issue-body' as const,labels:issue.labels,...(issue.milestone?{milestone:issue.milestone}:{}),...(issue.author?{author:issue.author}:{})}})
  const codehubSources=(input:Record<string,unknown>)=>{
    if(input.instance!==codehubInstance)throw Object.assign(new Error('codehub fixture identity mismatch'),{status:409})
    if(input.action==='scm.source.get'){
      const ref=input.sourceRef as {number:unknown;kind:string;instance:string;repositoryId:string},issue=codehubIssues.get(Number(ref.number))
      if(!issue||ref.kind!=='issue'||ref.instance!==codehubInstance||ref.repositoryId!==codehubRepositoryId)throw Object.assign(new Error('codehub source not found'),{status:404})
      return codehubCurrent(issue,codehubRepositoryId)
    }
    const repositoryId=String(input.repositoryId)
    if(repositoryId!==codehubRepositoryId)throw Object.assign(new Error('codehub fixture identity mismatch'),{status:409})
    return {items:[...codehubIssues.values()].map(issue=>{const current=codehubCurrent(issue,repositoryId);const{text:_text,...evidence}=current.evidence;return{...current,evidence}})}
  }
  const peer=(subject:string):CallBusinessPlugin=>async(component,raw)=>{
    if(component==='account-access-server'){const c=raw as {action:string;userIds?:string[]};if(c.action==='lookup-employees')return c.userIds!.map(id=>({id,username:id}))}
    if(component==='project-management-server'){
      const c=raw as {action:string;projectId:string}
      if(c.action==='project.list')return {contractVersion:1,subject,projects:[]}
      if(c.action==='project.get'){
        const repositories=c.projectId==='codehub-project'
          ? [{repositoryId:'source',identity:'g.codehub.test/Example-Org/Sample-Project/repo',external:{provider:'codehub' as const,instance:codehubInstance,repositoryId:codehubRepositoryId}}]
          : [{repositoryId:'source',identity:`${new URL(apiBase).host}/org/repo`,external:{provider:'github' as const,instance:apiBase,repositoryId:projectRepositoryId}}]
        return {contractVersion:1,subject,project:{projectId:c.projectId,teamId:'team',name:'Project',repositories},permissions:{read:true,write:subject==='owner'}}
      }
      if(c.action!=='project.access.resolve')throw new Error('Unexpected project action')
      const member=members.has(subject)
      return {contractVersion:1,subject,projectId:c.projectId,teamId:'team',projectRevision:1,membershipRevision:member?1:0,businessOwnerId:'owner',visibility:'public',access:member?'member':'public',rolesRevision:0,roleIds:!member?[]:subject==='owner'?['owner']:['member'],capabilities:!member?[]:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:member,manage:member&&subject==='owner',loadContext:member}}
    }
    if(component==='project-blueprint-server'){
      const c=raw as {action:string;projectId:string}
      if(c.action==='project.blueprint.get')return {contractVersion:1,subject,projectId:c.projectId,blueprint:null,permissions:{read:true,publish:false}}
    }
    if(component==='scm-platform-server'){
      const input=raw as Record<string,unknown>
      if((input.action==='scm.source.get'||input.action==='scm.sources.sync-list')&&input.provider==='codehub')return codehubSources(input)
      return scm.handle(input)
    }
    if(component==='enterprise-connections-server'){
      const command=checkedCommand(raw),value=await dispatch(database,peer(subject),command,{subject})
      if(command.action==='source.observe'||command.action==='source.sync-observe'){observationCalls++;afterObservation?.();return transform?transform(value as SourceObservation):value}
      return value
    }
    if(component==='team-groups-server')return {revision:1,allowed:subject==='owner',role:!members.has(subject)?null:subject==='owner'?'owner':'member',capabilities:[]}
    if(component==='collaboration-workflow-server'){
      const request=raw as {action:string;projectId:string;templateId?:string;revision?:number;template?:{id:string;version:string};source?:string;manifest?:typeof initialTaskTemplates[number]['manifest']}
      if(request.action==='project.template.list')return {...await provider.list(request.projectId,subject),permissions:{manage:subject==='owner'}}
      if(request.action==='project.template.read')return provider.read(request.projectId,subject,request.templateId!,request.revision)
      if(request.action==='definition.validate')return validateSource(request.source!,request.manifest)
      if(request.action==='shared.template.read'){const item=initialTaskTemplates.find(entry=>entry.manifest.id===request.template?.id&&entry.version===request.template.version);if(!item)throw new Error('template not found');return {contractVersion:1,template:request.template,revision:1,ownerId:'builtin',source:item.source,manifest:item.manifest,publishedAt:'2026-11-06T00:00:00Z'}}
    }
    throw new Error('Unexpected peer')
  }
  const configurationProjects=['project','empty-project','retry-project','parallel-project','cancel-project','mid-project']
  const createConfiguration=async(name:string,token:string)=>(await dispatch(database,peer('owner'),{contractVersion:2,teamId:'team',action:'connection.connect-once',provider:'github',name,projectIds:configurationProjects,operationId:name,expectedRevision:0,token},{subject:'owner'}) as {connection:EnterpriseConnection}).connection
  const connection=await createConfiguration('Member configuration','member-token')
  const otherConnection=await createConfiguration('Other configuration','other-token')
  const codehubConnection=(await dispatch(database,peer('owner'),{contractVersion:2,teamId:'team',action:'connection.connect-once',provider:'codehub',name:'CodeHub configuration',projectIds:['codehub-project'],operationId:'codehub-configuration',expectedRevision:0,token:'codehub-token',expectedInstance:'https://g.codehub.test'},{subject:'owner'}) as {connection:EnterpriseConnection}).connection
  const kernel=new TaskKernelService(database),service=new TaskSourcesService(database,kernel)
  const create=async(taskId:string)=>kernel.call({contractVersion:1,action:'task.create',scope:{projectId:'project',taskId},operationId:'create-'+taskId,input:{title:taskId,goal:'Original goal',completionCriteria:'Original criteria'}},'owner',peer('owner'))
  const close=async()=>{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await pool.end();await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end()}
  try{await create('a');await create('b')}catch(error){await close();throw error}
  const sourceRef:SourceRef={provider:'github',instance:apiBase,repositoryId:'123',kind:'issue',number:1}
  const attach=(taskId='a',linkId='source',number=1,operationId='attach-'+taskId+'-'+linkId):TaskSourceCommand=>({contractVersion:1,action:'task.source.attach',scope:{projectId:'project',taskId},operationId,input:{linkId,connectionId:connection.connectionId,sourceRef:{...sourceRef,number},shareScope:'project-members',adoptedScope:'Use the observed issue body as supporting background',reason:'Explicit source holder sharing'}})
  const call=(command:TaskSourceCommand,subject='member')=>service.call(command,subject,peer(subject))
  const get=async(taskId='a',linkId='source',subject='member')=>(await call({contractVersion:1,action:'task.source.get',scope:{projectId:'project',taskId},input:{linkId}},subject) as {source:TaskSourceLink}).source
  const list=async(taskId='a',limit=100,cursor?:string,subject='member')=>call({contractVersion:1,action:'task.source.list',scope:{projectId:'project',taskId},input:{limit,...(cursor?{cursor}:{})}},subject) as Promise<TaskSourcePage>
  return {database,kernel,service,peer,call,get,list,attach,issues,members,tokens,connection,otherConnection,codehubConnection,codehubInstance,codehubRepositoryId,sourceRef,observationCalls:()=>observationCalls,fail:(v:boolean)=>{failChange=v},failPage:(v:boolean)=>{failPage=v},failCheckpoint:()=>{failCheckpoint=true},pullsOnly:(v:boolean)=>{pullsOnly=v},setRepositoryId:(v:string)=>{projectRepositoryId=v},transform:(v?:typeof transform)=>{transform=v},afterObservation:(v?:()=>void)=>{afterObservation=v},provider,close}

}

caseTest('sync origin serializes duplicate creation across members and preserves task execution data on source updates', { category: 'unit', timeout: 30000, reason: 'Uses isolated PostgreSQL and a controlled provider to verify atomic origin identity and immutable task facts without claiming a deployed synchronization workflow.' }, async () => {
  const f = await fixture()
  try {
    const originalDefault=await f.provider.read('project','owner','default'), source=JSON.parse(originalDefault.source)
    source.id='sync-custom';source.title='来源项目默认';source.nodes[0].nodeType='task-analysis'
    await f.provider.publish('project','owner',{source:JSON.stringify(source),expectedRevision:0,setDefault:true,operationId:'source-default'})
    const observe = async (subject: string, connectionId: string, operationId: string) => f.peer(subject)('enterprise-connections-server', { contractVersion: 2, teamId:'team', action: 'source.observe', projectId: 'project', connectionId, sourceRef: f.sourceRef, operationId, shareScope: 'project-members' })
    const [first, second] = await Promise.all([observe('member', f.connection.connectionId, 'member-sync'), observe('other', f.otherConnection.connectionId, 'other-sync')])
    const [a, b] = await Promise.all([recordSynchronizedIssue(f.database, 'project', first, 'member', f.peer('member')), recordSynchronizedIssue(f.database, 'project', second, 'other', f.peer('other'))])
    assert.equal(a.taskId, b.taskId)
    assert.deepEqual([a.effect, b.effect].sort(), ['created', 'unchanged'])
    const task = (await f.database.query<{ owner_id: string | null; started: boolean; type_name: string; template_ref: {kind:string;id:string} }>('SELECT owner_id,started,type_name,template_ref FROM task_kernel_tasks WHERE id=$1', [a.taskId])).rows[0]
    assert.equal(task.owner_id, null); assert.equal(task.started, false)
    assert.equal(task.type_name, '来源项目默认'); assert.equal(task.template_ref.kind, 'project'); assert.equal(task.template_ref.id, 'sync-custom')
    const initial = (await f.database.query<{title:string}>('SELECT title FROM task_kernel_nodes WHERE task_id=$1', [a.taskId])).rows
    assert.deepEqual(initial.map(node => node.title), ['直接处理'])
    const requirement = (await f.database.query<{ body: Record<string, unknown> }>("SELECT body FROM task_kernel_versions WHERE task_id=$1 AND kind='requirement'", [a.taskId])).rows[0].body
    assert.equal('goal' in requirement, false); assert.equal('completionCriteria' in requirement, false)
    const scope = { projectId: 'project', taskId: a.taskId }
    const publicList = await f.kernel.call({ contractVersion: 1, action: 'task.list', scope: { projectId: 'project' }, input: { limit: 100 } }, 'visitor', f.peer('visitor')) as { tasks: Array<{ taskId: string }> }
    assert.equal(publicList.tasks.some(item => item.taskId === a.taskId), true)
    const publicView = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope }, 'visitor', f.peer('visitor')) as TaskView
    assert.equal(new TaskReplica(publicView).state.view.requirement.origin, 'source-sync')
    assert.equal(publicView.flow.nodes.filter(n=>n.nodeType==='task-analysis').length,1)
    assert.equal(publicView.flow.nodes[0].title,'直接处理')
    assert.equal(JSON.stringify(publicView).includes('采用依据中文'), false)
    const sourceRead = { contractVersion: 1, action: 'task.sync-source.get', scope, input: { includeBody: false } }
    const summary = await readSynchronizedIssue(f.database, sourceRead, 'member', f.peer('member')) as { source: { evidence: Record<string, unknown> } }
    assert.equal(Object.hasOwn(summary.source.evidence, 'text'), false)
    const full = await readSynchronizedIssue(f.database, { ...sourceRead, input: { includeBody: true } }, 'member', f.peer('member')) as { source: SourceObservation }
    assert.equal(full.source.evidence.text, f.issues.get(1)!.body)
    await assert.rejects(readSynchronizedIssue(f.database, { ...sourceRead, input: { includeBody: true } }, 'visitor', f.peer('visitor')), status(403))
    const view = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope }, 'owner', f.peer('owner')) as TaskView
    assert.equal(new TaskReplica(view).state.view.task.taskId, a.taskId)
    const node = view.nodes[0], nodeScope = { ...scope, nodeId: node.nodeId }
    await f.kernel.call({ contractVersion: 1, action: 'result.submit', scope: nodeScope, operationId: 'sync-result', input: { resultId: 'result', roundId: node.round.roundId, text: 'Actual result', requirementRevision: 1, flowRevision: 1 } }, 'owner', f.peer('owner'))
    await assert.rejects(f.kernel.call({ contractVersion: 1, action: 'node.complete', scope: nodeScope, operationId: 'sync-complete', expected: { taskRevision: view.task.revision, nodeRevision: node.revision, roundId: node.round.roundId }, input: { resultRefs: [{ resultId: 'result', version: 1 }], reason: 'Reviewed', analysisConfirmation: { flowRevision: 1 } } }, 'owner', f.peer('owner')), /任务目标、范围和完成标准/)
    f.issues.set(1, { ...f.issues.get(1)!, title: 'Changed', body: 'Changed body', state: 'closed', updated_at: '2026-11-04T00:00:00Z' })
    const updated = await observe('member', f.connection.connectionId, 'updated-sync')
    assert.equal((await recordSynchronizedIssue(f.database, 'project', updated, 'member', f.peer('member'))).effect, 'updated')
    assert.equal((await f.database.query<{ title: string }>('SELECT title FROM task_kernel_tasks WHERE id=$1', [a.taskId])).rows[0].title, 'Changed')
    assert.deepEqual((await f.database.query<{ body: Record<string, unknown> }>("SELECT body FROM task_kernel_versions WHERE task_id=$1 AND kind='requirement'", [a.taskId])).rows[0].body, requirement)
    assert.equal((await f.database.query('SELECT digest FROM task_kernel_sync_versions WHERE project_id=$1', ['project'])).rows.length, 2)
    f.issues.set(2, { ...f.issues.get(2)!, state: 'closed' })
    const closed = await f.peer('member')('enterprise-connections-server', { contractVersion: 2, teamId:'team', action: 'source.observe', projectId: 'project', connectionId: f.connection.connectionId, sourceRef: { ...f.sourceRef, number: 2 }, operationId: 'closed-sync', shareScope: 'project-members' })
    const historical = await recordSynchronizedIssue(f.database, 'project', closed, 'member', f.peer('member'))
    const historyView = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope: { projectId: 'project', taskId: historical.taskId } }, 'member', f.peer('member')) as { task: { status: string; sourceHistory: boolean } }
    assert.equal(historyView.task.status, 'not-started'); assert.equal(historyView.task.sourceHistory, true)
    const historyScope = { projectId: 'project', taskId: historical.taskId }
    await f.kernel.call({ contractVersion: 1, action: 'task.type.change', scope: historyScope, operationId: 'history-type-change', expected: { taskRevision: 1 }, input: { typeKey: 'bug', reason: 'Correct the classification without starting work' } }, 'owner', f.peer('owner'))
    const retypedHistory = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope: historyScope }, 'owner', f.peer('owner')) as { task: { sourceHistory: boolean; typeKey: string; revision: number }; flow: { templateRef: { id: string } } }
    assert.equal(retypedHistory.task.typeKey, 'bug'); assert.equal(retypedHistory.task.sourceHistory, true); assert.equal(retypedHistory.flow.templateRef.id, 'sync-custom')
    const typeProposal = { contractVersion: 1, action: 'task.type.propose', scope: historyScope, operationId: 'history-type-proposal', expected: { taskRevision: retypedHistory.task.revision }, input: { typeKey: 'feature', reason: 'Propose a different classification', proposalId: 'history-proposal' } }
    await f.kernel.call(typeProposal, 'member', f.peer('member'))
    await f.kernel.call({ contractVersion: 1, action: 'task.change.decide', scope: historyScope, operationId: 'history-type-reject', expected: typeProposal.expected, input: { proposalId: 'history-proposal', decision: 'reject', reason: 'Keep the current classification' } }, 'owner', f.peer('owner'))
    const rejectedHistory = await f.kernel.call({ contractVersion: 1, action: 'task.view.get', scope: historyScope }, 'owner', f.peer('owner')) as { task: { sourceHistory: boolean; typeKey: string } }
    assert.equal(rejectedHistory.task.typeKey, 'bug'); assert.equal(rejectedHistory.task.sourceHistory, true)
    f.members.delete('member')
    await assert.rejects(recordSynchronizedIssue(f.database, 'project', updated, 'member', f.peer('member')), status(403))
  } finally { await f.close() }
})

caseTest('bounded synchronization resumes a failed page and excludes pull requests across repeated members', { category: 'unit', timeout: 30000, reason: 'Exercises the plugin batch and identity protocol with real isolated PostgreSQL, a fake GitHub HTTP service and explicit authorization ports; host scheduling is tested separately.' }, async () => {
  const f = await fixture(), service = new TaskSyncService(f.database), signal = new AbortController().signal
  const command = (action: string, projectId: string, input: Record<string, unknown>) => ({ contractVersion: 1, action, scope: { projectId }, input })
  const start = (jobId: string, projectId = 'project', subject = 'member', connection = f.connection) => service.call(command('task.sync.start', projectId, { jobId, connectionId: connection.connectionId, connectionRevision: connection.revision }), subject, f.peer(subject))
  const batch = (jobId: string, subject = 'member') => service.batch({ jobId }, subject, f.peer(subject), signal)
  const finish = async (jobId: string, subject = 'member') => { for (let i = 0; i < 30; i++) if (!(await batch(jobId, subject)).more) return; throw new Error('synchronization did not terminate') }
  try {
    f.issues.set(2, { ...f.issues.get(2)!, body: '', state: 'closed' })
    await start('sync-one'); f.failPage(true)
    await batch('sync-one'); await batch('sync-one'); await batch('sync-one')
    await assert.rejects(batch('sync-one'), /github-unavailable/)
    let progress = await service.call(command('task.sync.status', 'project', { jobId: 'sync-one' }), 'member', f.peer('member')) as { created: number; updated: number; state: string }
    assert.equal(progress.created, 1); assert.equal(progress.state, 'running')
    f.failPage(false); await finish('sync-one')
    progress = await service.call(command('task.sync.status', 'project', { jobId: 'sync-one' }), 'member', f.peer('member')) as typeof progress
    assert.equal(progress.created, 2); assert.equal(progress.state, 'complete')
    assert.equal((await f.database.query('SELECT task_id FROM task_kernel_sync_origins WHERE project_id=$1', ['project'])).rows.length, 2)
    await start('sync-two', 'project', 'other', f.otherConnection); await finish('sync-two', 'other')
    const repeated = await service.call(command('task.sync.status', 'project', { jobId: 'sync-two' }), 'other', f.peer('other')) as { created: number; unchanged: number }
    assert.equal(repeated.created, 0); assert.equal(repeated.unchanged, 2)
    f.pullsOnly(true); await start('sync-empty', 'empty-project'); await finish('sync-empty')
    assert.equal((await f.database.query('SELECT task_id FROM task_kernel_sync_origins WHERE project_id=$1', ['empty-project'])).rows.length, 0)
    f.pullsOnly(false); await start('sync-checkpoint', 'retry-project'); await batch('sync-checkpoint'); f.failCheckpoint(); await assert.rejects(batch('sync-checkpoint'), /injected checkpoint failure/); await finish('sync-checkpoint')
    const retried=await service.call(command('task.sync.status','retry-project',{jobId:'sync-checkpoint'}),'member',f.peer('member')) as {created:number};assert.equal(retried.created,2)
    assert.equal((await f.database.query('SELECT task_id FROM task_kernel_sync_origins WHERE project_id=$1',['retry-project'])).rows.length,2)
    await Promise.all([start('parallel-one','parallel-project'),start('parallel-two','parallel-project','other',f.otherConnection)])
    let left=true,right=true
    for(let i=0;i<30&&(left||right);i++){const results: Array<{more:boolean}>=await Promise.all([left?batch('parallel-one'):Promise.resolve({more:false}),right?batch('parallel-two','other'):Promise.resolve({more:false})]);left=results[0].more;right=results[1].more}
    assert.equal(left||right,false);assert.equal((await f.database.query('SELECT task_id FROM task_kernel_sync_origins WHERE project_id=$1',['parallel-project'])).rows.length,2)
    const parallelA=await service.call(command('task.sync.status','parallel-project',{jobId:'parallel-one'}),'member',f.peer('member')) as {created:number},parallelB=await service.call(command('task.sync.status','parallel-project',{jobId:'parallel-two'}),'other',f.peer('other')) as {created:number};assert.equal(parallelA.created+parallelB.created,2)
    await start('sync-cancel','cancel-project');await service.call(command('task.sync.cancel','cancel-project',{jobId:'sync-cancel'}),'member',f.peer('member'));assert.equal((await batch('sync-cancel')).more,false);assert.equal((await f.database.query('SELECT task_id FROM task_kernel_sync_origins WHERE project_id=$1',['cancel-project'])).rows.length,0)
    await start('sync-mid-revoke','mid-project');await batch('sync-mid-revoke');f.afterObservation(()=>f.members.delete('member'));await assert.rejects(batch('sync-mid-revoke'),status(403));f.afterObservation();f.members.add('member');assert.equal((await f.database.query('SELECT task_id FROM task_kernel_sync_origins WHERE project_id=$1',['mid-project'])).rows.length,0)
    await start('sync-repository'); f.setRepositoryId('456'); await assert.rejects(batch('sync-repository'), /project repository changed/); f.setRepositoryId('123')
    await start('sync-connection'); await f.peer('owner')('enterprise-connections-server', { contractVersion: 2, teamId:'team', action: 'connection.connect-once', provider:'github', name:f.connection.name, projectIds:f.connection.projectIds, connectionId:f.connection.connectionId, expectedRevision:f.connection.revision, operationId:'update', token: 'member-token' }); await assert.rejects(batch('sync-connection'), /connection changed/)
    const updatedConnection = (await f.peer('member')('enterprise-connections-server', { contractVersion: 2, teamId:'team', action: 'connection.list' }) as { connections: EnterpriseConnection[] }).connections.find(item=>item.connectionId===f.connection.connectionId)!
    await start('sync-revoked', 'project', 'member', updatedConnection); f.members.delete('member'); await assert.rejects(batch('sync-revoked'), status(403))
  } finally { await f.close() }
})

caseTest('Task sources support no source, many-to-many adoption and immutable evidence independent of live state and credentials',{category:'unit',timeout:30000,reason:'Real isolated PostgreSQL and real enterprise provider HTTP/encryption/observation implementation with a controlled GitHub HTTP fixture and explicit project authorization port; no claim of production GitHub credentials or deployed UI acceptance.'},async()=>{
  const f=await fixture()
  try{
    assert.deepEqual((await f.list()).sources,[])
    const before=(await f.database.query('SELECT id,status,revision,requirement_revision FROM task_kernel_tasks ORDER BY id')).rows
    const receipt=await f.call(f.attach()) as TaskSourceReceipt,source=await f.get()
    assert.equal(receipt.effect,'attached');assert.equal(source.requirementRevision,1)
    assert.equal(source.observation.digest,createHash('sha256').update(observationDigestPayload(source.observation)).digest('hex'))
    await f.call(f.attach('a','second',2));await f.call(f.attach('b','same-source',1))
    assert.equal((await f.list()).sources.length,2);assert.equal((await f.list('b')).sources.length,1)
    const page=await f.list('a',1)
    assert.equal(page.hasMore,true);assert.equal(Object.hasOwn(page.sources[0].observation.evidence,'text'),false)
    assert.ok(JSON.stringify(page).length<12000,'body is excluded before the bounded index result')
    assert.equal((await f.list('a',1,page.nextCursor!)).sources.length,1)
    await assert.rejects(f.list('b',1,page.nextCursor!),status(400));await assert.rejects(f.list('a',1,page.nextCursor!,'other'),status(400))
    f.issues.set(1,{...f.issues.get(1)!,title:'Externally changed',body:'Different requirements',state:'closed',updated_at:'2026-11-04T00:00:00Z'})
    const current=await f.call({contractVersion:1,action:'task.source.current',scope:{projectId:'project',taskId:'a'},input:{linkId:'source',connectionId:f.connection.connectionId}}) as TaskSourceCurrent
    assert.equal(current.current.evidence.state,'closed');assert.equal(current.adoptedDigest,source.observation.digest)
    assert.deepEqual((await f.get()).observation,source.observation,'current external state never overwrites adopted basis')
    assert.deepEqual((await f.database.query('SELECT id,status,revision,requirement_revision FROM task_kernel_tasks ORDER BY id')).rows,before,'source links do not rewrite effective requirements')
    await f.peer('owner')('enterprise-connections-server',{contractVersion:2,teamId:'team',action:'connection.disconnect-once',connectionId:f.connection.connectionId,expectedRevision:f.connection.revision,operationId:'disconnect'})
    const calls=f.observationCalls();assert.deepEqual(await f.call(f.attach()),receipt);assert.equal(f.observationCalls(),calls)
    assert.deepEqual((await f.get()).observation,source.observation)
    await assert.rejects(f.call({contractVersion:1,action:'task.source.current',scope:{projectId:'project',taskId:'a'},input:{linkId:'source',connectionId:f.connection.connectionId}}),status(404))
    const otherCurrent=await f.call({contractVersion:1,action:'task.source.current',scope:{projectId:'project',taskId:'a'},input:{linkId:'source',connectionId:f.otherConnection.connectionId}},'other') as TaskSourceCurrent
    assert.equal(otherCurrent.current.evidence.title,'Externally changed')
    const detach:TaskSourceCommand={contractVersion:1,action:'task.source.detach',scope:{projectId:'project',taskId:'a'},operationId:'detach',input:{linkId:'source',reason:'Retain historical basis but end active association'}}
    assert.equal((await f.call(detach) as TaskSourceReceipt).effect,'detached')
    assert.deepEqual((await f.get()).observation,source.observation);assert.equal((await f.get()).state,'detached')
    assert.deepEqual(await f.call(f.attach()),receipt,'historical attach retry does not reattach a detached link')
    assert.equal((await f.call({...detach,operationId:'detach-again'}) as TaskSourceReceipt).effect,'unchanged')
    const changes=(await f.database.query<{visibility:string}>('SELECT visibility FROM task_kernel_changes WHERE kind LIKE $1',['task.source.%'])).rows
    assert.ok(changes.every(row=>row.visibility==='member'))
    const heads=(await f.database.query<{public_sequence:string}>('SELECT public_sequence FROM task_kernel_change_heads')).rows
    assert.ok(heads.every(row=>Number(row.public_sequence)===1),'private source activity is absent from public Task cursors')
  }finally{await f.close()}
})

caseTest('Task source transactions recover a fixed observation after a failed commit and reject changed operation or immutable link reuse',{category:'unit',timeout:30000,reason:'Real isolated PostgreSQL and real enterprise provider HTTP/encryption/observation implementation with a controlled GitHub HTTP fixture and explicit project authorization port; no claim of production GitHub credentials or deployed UI acceptance.'},async()=>{
  const f=await fixture()
  try{
    f.fail(true);await assert.rejects(f.call(f.attach()),/injected Task source/)
    assert.equal((await f.database.query('SELECT * FROM task_kernel_source_links')).rows.length,0)
    assert.equal((await f.database.query('SELECT * FROM task_kernel_operations WHERE operation_id=$1',['attach-a-source'])).rows.length,0)
    const fixed=(await f.database.query<{body:SourceObservation}>('SELECT body FROM team_source_observations')).rows[0].body
    f.issues.set(1,{...f.issues.get(1)!,body:'Changed after failed local commit',updated_at:'2026-11-04T00:00:00Z'})
    f.fail(false)
    const results=await Promise.all([f.call(f.attach()),f.call(f.attach())])
    assert.deepEqual(results[0],results[1]);assert.deepEqual((await f.get()).observation,fixed)
    assert.equal((await f.database.query('SELECT * FROM task_kernel_source_links')).rows.length,1)
    let observed!:()=>void,failExternal!:()=>void
    const observing=new Promise<void>(resolve=>{observed=resolve}),externalFailed=new Promise<void>(resolve=>{failExternal=resolve})
    const delayedPeer:CallBusinessPlugin=async(component,raw)=>{if(component==='enterprise-connections-server'){observed();await externalFailed;throw Object.assign(new Error('credentials revoked after another commit'),{status:403})}return f.peer('member')(component,raw)}
    const concurrent=f.service.call(f.attach('b','concurrent'), 'member', delayedPeer)
    await observing
    const winner=await f.call(f.attach('b','concurrent'));failExternal()
    assert.deepEqual(await concurrent,winner,'a failed concurrent provider call recovers only the exact already-committed Task operation')
    const changed=f.attach();if(changed.action!=='task.source.attach')throw new Error('fixture');changed.input.reason='Different request'
    const calls=f.observationCalls();await assert.rejects(f.call(changed),status(409));assert.equal(f.observationCalls(),calls)
    await assert.rejects(f.call(f.attach('a','source',1,'new-operation')),status(409))
    f.fail(true)
    await assert.rejects(f.call({contractVersion:1,action:'task.source.detach',scope:{projectId:'project',taskId:'a'},operationId:'detach',input:{linkId:'source',reason:'detach'}}),/injected Task source/)
    assert.equal((await f.get()).state,'attached')
  }finally{await f.close()}
})

caseTest('source sharing validates provider digest, scope, actor, and fresh Task membership without trusting client evidence',{category:'unit',timeout:30000,reason:'Real isolated PostgreSQL and real enterprise provider HTTP/encryption/observation implementation with a controlled GitHub HTTP fixture and explicit project authorization port; no claim of production GitHub credentials or deployed UI acceptance.'},async()=>{
  const f=await fixture()
  try{
    await assert.rejects(f.call(f.attach(),'visitor'),status(403));await assert.rejects(f.list('a',100,undefined,'visitor'),status(403))
    for(const transform of [(o:SourceObservation)=>({...o,digest:'0'.repeat(64)}),(o:SourceObservation)=>({...o,sharing:{...o.sharing,projectId:'other-project'}}),(o:SourceObservation)=>({...o,sharing:{...o.sharing,authorizedBy:'other'}})]) {
      f.transform(transform);await assert.rejects(f.call(f.attach()),status(502));assert.equal((await f.database.query('SELECT * FROM task_kernel_source_links')).rows.length,0)
    }
    f.transform();f.afterObservation(()=>f.members.delete('member'))
    await assert.rejects(f.call(f.attach()),status(403));assert.equal((await f.database.query('SELECT * FROM task_kernel_source_links')).rows.length,0)
    f.afterObservation();f.members.add('member');await f.call(f.attach())
    f.members.delete('member')
    await assert.rejects(f.call(f.attach()),status(403));await assert.rejects(f.get(),status(403))
    await assert.rejects(f.call({...f.attach(),scope:{projectId:'other-project',taskId:'a'}},'other'),status(404))
  }finally{await f.close()}
})

caseTest('source contracts and public CLI require explicit sharing and preserve the separate operation identity',{category:'unit',timeout:30000,reason:'Real isolated PostgreSQL and real enterprise provider HTTP/encryption/observation implementation with a controlled GitHub HTTP fixture and explicit project authorization port; no claim of production GitHub credentials or deployed UI acceptance.'},async()=>{
  const command={contractVersion:1,action:'task.source.attach',scope:{projectId:'project',taskId:'task'},operationId:'original',input:{linkId:'source',connectionId:'connection',sourceRef:{provider:'github',instance:'https://api.github.com',repositoryId:'123',kind:'issue',number:1},shareScope:'project-members',adoptedScope:'Observed background only',reason:'Explicitly shared'}}
  checkedTaskSourceCommand(command);assert.equal(checkedCliContributions(taskSourceCli).length,5)
  const schemas = new Ajv()
  for (const contribution of taskSourceCli) for (const example of contribution.documentation!.examples) {
    assert.equal(schemas.validate(contribution.documentation!.inputSchema, JSON.parse(String(example.values.input))), true)
    assert.equal((await taskSourceCliCall({ action: contribution.action, values: example.values }, async value => value)).status, 'ok')
  }
  for(const input of [{...command.input,shareScope:'public'},{...command.input,evidence:{text:'client fabricated'}},{...command.input,reason:''},{...command.input,adoptedScope:'中'.repeat(3000)}])assert.throws(()=>checkedTaskSourceCommand({...command,input}))
  assert.throws(()=>checkedTaskSourceCommand({...command,role:'owner'}))
  assert.throws(()=>checkedTaskSourceCommand({contractVersion:1,action:'task.source.list',scope:command.scope,input:{limit:101}}))
  let forwarded:TaskSourceCommand|undefined
  const result=await taskSourceCliCall({action:'task.source.attach',values:{input:JSON.stringify({scope:command.scope,input:command.input}),'operation-id':'original'}},async value=>{forwarded=value;return {committed:true}})
  assert.equal(result.status,'ok');assert.deepEqual(forwarded,command)
  assert.equal((await taskSourceCliCall({action:'task.source.attach',values:{input:JSON.stringify(command)}},async()=>{throw new Error('must not forward')})).status,'rejected')
  const unknown=await taskSourceCliCall({action:'task.source.detach',values:{input:JSON.stringify({scope:command.scope,input:{linkId:'source',reason:'remove'}}),'operation-id':'detach'},},async()=>{throw new Error('transport disconnected')})
  assert.equal(unknown.status,'unknown')
})

caseTest('codehub one-click sync produces provider-faithful external sources, manual codehub observations adopt, and github behavior stays unchanged',{category:'unit',timeout:30000,reason:'Real isolated PostgreSQL plus the shared scm-platform peer stub (github HTTP upstream fixture + in-memory codehub instance) exercising the same synchronization and adoption services without a host or production credentials.'},async()=>{
  const f=await fixture()
  try{
    const signal=new AbortController().signal
    const systems=(await f.peer('owner')('enterprise-connections-server',{contractVersion:2,teamId:'team',action:'connection.list',provider:'codehub'}) as {systems:Array<{provider:string;instance:string;userConfigurableInstance?:boolean;allowedHosts?:string[]}>}).systems
    assert.deepEqual(systems.map(system=>[system.provider,system.instance,system.userConfigurableInstance===true]),[['codehub','',true]])
    const configured=await new TaskSyncService(f.database).call({contractVersion:1,action:'task.sync.connections',scope:{projectId:'codehub-project'},input:{}},'owner',f.peer('owner')) as {configured:boolean}
    assert.equal(configured.configured,true)
    const sync=async(projectId:string,jobId:string,connection:EnterpriseConnection)=>{
      const syncService=new TaskSyncService(f.database)
      const started=await syncService.call({contractVersion:1,action:'task.sync.start',scope:{projectId},input:{jobId,connectionId:connection.connectionId,connectionRevision:connection.revision}},'owner',f.peer('owner')) as {jobId:string}
      assert.equal(started.jobId,jobId)
      for(let rounds=0;rounds<30;rounds++)if(!(await syncService.batch({jobId},'owner',f.peer('owner'),signal)).more)break
      return await syncService.call({contractVersion:1,action:'task.sync.status',scope:{projectId},input:{jobId}},'owner',f.peer('owner')) as {created:number;state:string}
    }
    const codehub=await sync('codehub-project','codehub-sync',f.codehubConnection)
    assert.equal(codehub.state,'complete');assert.equal(codehub.created,2)
    const rows=await f.database.query<{id:string;priority:string|null;delivery_date:string|null;labels:string[];external_source:{providerId:string;providerName:string;externalKey:string;facets:Array<{key:string;label:string;value:unknown}>}}>('SELECT id,priority,delivery_date,labels,external_source FROM task_kernel_tasks WHERE project_id=$1',['codehub-project'])
    const primary=rows.rows.find(row=>row.priority==='p0'),secondary=rows.rows.find(row=>row.priority==='p3')
    assert.ok(primary&&secondary);assert.equal(secondary.delivery_date,null)
    assert.equal(primary.delivery_date,'2026-11-30');assert.deepEqual(primary.labels,['需求'])
    for(const row of [primary,secondary]){
      assert.equal(row.external_source.providerId,'codehub');assert.equal(row.external_source.providerName,'CodeHub')
      const syncedView=await f.kernel.call({contractVersion:1,action:'task.view.get',scope:{projectId:'codehub-project',taskId:row.id}},'owner',f.peer('owner')) as TaskView
      assert.equal(new TaskReplica(syncedView).state.view.requirement.origin,'source-sync')
      assert.equal(syncedView.requirement.scope,undefined)
    }
    assert.equal(primary.external_source.externalKey,'#42')
    const labelFacet=primary.external_source.facets.find(facet=>facet.key==='labels')!
    assert.equal(labelFacet.label,'CodeHub 标签');assert.deepEqual(labelFacet.value,['P0','需求'])
    assert.equal(primary.external_source.facets.find(facet=>facet.key==='milestone')?.value,'2026.11')
    await f.kernel.call({contractVersion:1,action:'task.create',scope:{projectId:'codehub-project',taskId:'codehub-task'},operationId:'create-codehub-task',input:{title:'CodeHub 手动挂载',goal:'Goal',completionCriteria:'Criteria'}},'owner',f.peer('owner'))
    const attachCommand:TaskSourceCommand={contractVersion:1,action:'task.source.attach',scope:{projectId:'codehub-project',taskId:'codehub-task'},operationId:'codehub-attach',input:{linkId:'codehub-source',connectionId:f.codehubConnection.connectionId,sourceRef:{provider:'codehub',instance:f.codehubInstance,repositoryId:f.codehubRepositoryId,kind:'issue',number:42},shareScope:'project-members',adoptedScope:'背景依据',reason:'显式挂载'}}
    assert.equal(((await f.call(attachCommand,'owner')) as TaskSourceReceipt).effect,'attached')
    const link=(await f.call({contractVersion:1,action:'task.source.get',scope:{projectId:'codehub-project',taskId:'codehub-task'},input:{linkId:'codehub-source'}},'owner') as {source:TaskSourceLink}).source
    assert.equal(link.observation.sourceRef.provider,'codehub')
    assert.deepEqual(link.observation.evidence.labels,['P0','需求'])
    assert.equal(link.observation.evidence.milestone?.title,'2026.11')
    const github=await sync('project','github-regression',f.connection)
    assert.equal(github.state,'complete');assert.equal(github.created,2)
    const githubRows=await f.database.query<{priority:string|null;external_source:{providerId:string;providerName:string;facets:Array<{key:string;label:string;value:unknown}>}|null}>('SELECT priority,external_source FROM task_kernel_tasks WHERE project_id=$1',['project'])
    const githubSynced=githubRows.rows.filter(row=>row.external_source)
    assert.equal(githubSynced.length,2)
    for(const row of githubSynced){assert.equal(row.external_source!.providerId,'github');assert.equal(row.external_source!.providerName,'GitHub')}
    const githubLabeled=githubSynced.find(row=>row.priority==='p1')!
    assert.equal(githubLabeled.external_source!.facets.find(facet=>facet.key==='labels')!.label,'GitHub 标签')
  }finally{await f.close()}
})
