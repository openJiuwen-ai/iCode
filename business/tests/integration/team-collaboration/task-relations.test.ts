// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { TaskKernelService } from '../../../domain/team-collaboration/src/service/task-kernel.js'
import { taskDomainBindingMigration, taskKernelMigration, taskManagementV1Migration, taskTypeChangeMigration } from '../../../domain/team-collaboration/src/service/task-kernel-migration.js'
import { taskConfigurationMigration } from '../../../domain/team-collaboration/src/service/task-configuration-migration.js'
import { configuredTaskFixture } from '../../support/team-collaboration/configured-task-fixture.js'
import { taskSyncItemMigration } from '../../../domain/team-collaboration/src/service/task-sync-item.js'
import { TaskRelationsService, taskRelationsMigration } from '../../../domain/team-collaboration/src/service/task-relations.js'
import { checkedTaskRelationCommand, type TaskRelationPage, type TaskRelationReceipt } from '../../../domain/team-collaboration/contracts/task-relations.js'

const code=(expected:string)=>(error:unknown)=>!!error&&typeof error==='object'&&'code'in error&&error.code===expected
async function fixture() {
  const schema='task_relations_'+randomUUID().replaceAll('-',''),admin=new Pool({connectionString:testPgOptions().url,max:1})
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool=new Pool({connectionString:testPgOptions().url,max:2,options:`-c search_path=${schema},public`,connectionTimeoutMillis:5000})
  let failChangeFor:string|undefined
  const database:PluginDatabase={ dialect: 'postgres', schema,
    async query<Row>(sql:string,params?:unknown[]){const r=await pool.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}},
    async transaction<T>(body:(tx:PluginDatabaseTransaction)=>Promise<T>){const client=await pool.connect();try{await client.query('BEGIN');const output=await body({ dialect: 'postgres', schema,async query<Row>(sql:string,params?:unknown[]){if(sql.startsWith('INSERT INTO task_kernel_changes')&&params?.[0]===failChangeFor)throw new Error('injected second Task change failure');const r=await client.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}}});await client.query('COMMIT');return output}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}}
  }
  for(const sql of [...taskKernelMigration.statements,...taskConfigurationMigration.statements,...taskTypeChangeMigration.statements,...taskManagementV1Migration.statements,...taskDomainBindingMigration.statements,...taskRelationsMigration.statements,...taskSyncItemMigration.statements])await database.query(sql)
  const configuration=await configuredTaskFixture(database,'team')
  const members=new Set(['owner','member','other']),denied=new Set<string>(),kernel=new TaskKernelService(database)
  const peer=(subject:string):CallBusinessPlugin=>async(component,raw)=>{
    if(component==='account-access-server'){const c=raw as {action:string;userIds?:string[]};if(c.action==='lookup-employees')return c.userIds!.map(id=>({id,username:id}))}
    if(component==='collaboration-workflow-server')return configuration.peer(raw)
    if(component==='project-blueprint-server'){const c=raw as {action:string;projectId:string};if(c.action==='project.blueprint.get')return {contractVersion:1,subject,projectId:c.projectId,blueprint:null,permissions:{read:true,publish:false}}}
    if(component!=='project-management-server')throw new Error('Unexpected peer')
    const c=raw as {action:string;projectId:string;memberIds?:string[]}
    if(c.action==='project.members.check')return {contractVersion:1,subject,projectId:c.projectId,projectRevision:1,membershipRevision:1,members:c.memberIds!.map(userId=>({userId,eligible:true}))}
    if(c.action!=='project.access.resolve')throw new Error('Unexpected authorization action')
    const member=members.has(subject)
    return {contractVersion:1,subject,projectId:c.projectId,teamId:'team',projectRevision:1,membershipRevision:member?1:0,businessOwnerId:'owner',visibility:'public',access:member?'member':'public',rolesRevision:0,roleIds:!member?[]:subject==='owner'?['owner']:['member'],capabilities:!member?[]:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:member,manage:member&&subject==='owner',loadContext:member}}
  }
  const calls:Array<{taskId:string;subject:string;action:string}>=[]
  const tasks:Pick<TaskKernelService,'call'>={async call(raw,subject,callPeer){const c=raw as {scope:{taskId:string};action:string};calls.push({taskId:c.scope.taskId,subject,action:c.action});if(denied.has(c.scope.taskId))throw Object.assign(new Error('Task access denied'),{status:403,code:'permission-denied'});return kernel.call(raw,subject,callPeer)}}
  const service=new TaskRelationsService(database,tasks)
  const create=async(taskId:string,projectId='project')=>kernel.call({contractVersion:1,action:'task.create',scope:{projectId,taskId},operationId:'create-'+taskId,input:configuration.prepare(taskId,{title:taskId+' title',goal:'Independent Task',completionCriteria:'No state cascade',nodeId:'node',nodeTitle:'Work'})},'owner',peer('owner'))
  await create('a');await create('b');await create('c');await create('foreign','other-project')
  const call=(action:'add'|'remove'|'list',taskId:string,input:object,subject='member',operationId:string=randomUUID())=>service.call({contractVersion:1,action:'task.relation.'+action,scope:{projectId:'project',taskId},input,...(action==='list'?{}:{operationId})},subject,peer(subject))
  return {database,kernel,service,members,denied,calls,peer,create,call,fail:(taskId?:string)=>{failChangeFor=taskId},async close(){await pool.end();await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.end()}}
}

caseTest('ordinary relations are bidirectional, public-readable and do not alter either Task state',{category:'unit',timeout:30000,reason:'Real PostgreSQL isolated-schema transaction/locking and TaskKernel authorization invariants. A Task-specific denial port is explicit protocol simulation; this does not claim a deployed trial-task workflow or UI acceptance.'},async()=>{
  const f=await fixture()
  try{
    const before=(await f.database.query('SELECT id,status,revision,cycle,started FROM task_kernel_tasks ORDER BY id')).rows
    const added=await f.call('add','a',{relatedTaskId:'b'},'member','add') as TaskRelationReceipt
    assert.equal(added.effect,'added');assert.deepEqual(added.changeSequences,[{taskId:'a',sequence:2},{taskId:'b',sequence:2}])
    const page=await f.call('list','b',{limit:10},'visitor') as TaskRelationPage
    assert.deepEqual(page.relations.map(r=>[r.relatedTaskId,r.title,r.status,r.createdBy]),[['a','a title','not-started','member']])
    const reversed=await f.call('add','b',{relatedTaskId:'a'},'other') as TaskRelationReceipt
    assert.equal(reversed.effect,'unchanged');assert.equal(reversed.changeSequences.length,0)
    assert.deepEqual((await f.database.query('SELECT id,status,revision,cycle,started FROM task_kernel_tasks ORDER BY id')).rows,before)
    assert.equal((await f.database.query('SELECT * FROM task_kernel_relations')).rows.length,1)
    const removed=await f.call('remove','b',{relatedTaskId:'a'},'other','remove') as TaskRelationReceipt
    assert.equal(removed.effect,'removed');assert.deepEqual(removed.changeSequences,[{taskId:'a',sequence:3},{taskId:'b',sequence:3}])
    assert.equal((await f.call('list','a',{limit:10},'visitor') as TaskRelationPage).relations.length,0)
    assert.deepEqual(await f.call('add','a',{relatedTaskId:'b'},'member','add'),added,'retry recovers historical commit without recreating a removed relationship')
    assert.equal((await f.call('list','a',{limit:10},'visitor') as TaskRelationPage).relations.length,0)
    await assert.rejects(f.call('add','a',{relatedTaskId:'c'},'member','add'),code('operation-conflict'))
    const again=await f.call('remove','a',{relatedTaskId:'b'}) as TaskRelationReceipt;assert.equal(again.effect,'unchanged')
    const changes=(await f.database.query<{task_id:string;kind:string;reference:{relationChanged:boolean};visibility:string}>("SELECT task_id,kind,reference,visibility FROM task_kernel_changes WHERE kind LIKE 'task.relation.%' ORDER BY task_id,sequence")).rows
    assert.deepEqual(changes.map(r=>[r.task_id,r.kind,r.reference,r.visibility]),[['a','task.relation.add',{relationChanged:true},'public'],['a','task.relation.remove',{relationChanged:true},'public'],['b','task.relation.add',{relationChanged:true},'public'],['b','task.relation.remove',{relationChanged:true},'public']])
  }finally{await f.close()}
})

caseTest('relation changes and both sequences roll back together and opposite-direction writers do not deadlock',{category:'unit',timeout:30000,reason:'Real PostgreSQL isolated-schema transaction/locking and TaskKernel authorization invariants. A Task-specific denial port is explicit protocol simulation; this does not claim a deployed trial-task workflow or UI acceptance.'},async()=>{
  const f=await fixture()
  try{
    f.fail('b');await assert.rejects(f.call('add','a',{relatedTaskId:'b'},'member','atomic'),/second Task change/)
    assert.equal((await f.database.query('SELECT * FROM task_kernel_relations')).rows.length,0)
    assert.deepEqual((await f.database.query<{task_id:string;sequence:string}>("SELECT task_id,sequence FROM task_kernel_change_heads WHERE task_id IN ('a','b') ORDER BY task_id")).rows.map(r=>Number(r.sequence)),[1,1])
    assert.equal((await f.database.query('SELECT * FROM task_kernel_operations WHERE operation_id=$1',['atomic'])).rows.length,0)
    f.fail()
    const results=await Promise.all(Array.from({length:12},(_,i)=>f.call('add',i%2?'a':'b',{relatedTaskId:i%2?'b':'a'},i%2?'member':'other','parallel-'+i))) as TaskRelationReceipt[]
    assert.equal(results.filter(r=>r.effect==='added').length,1);assert.equal(results.filter(r=>r.effect==='unchanged').length,11)
    assert.equal((await f.database.query('SELECT * FROM task_kernel_relations')).rows.length,1)
    assert.deepEqual((await f.database.query<{sequence:string}>("SELECT sequence FROM task_kernel_change_heads WHERE task_id IN ('a','b') ORDER BY task_id")).rows.map(r=>Number(r.sequence)),[2,2])
  }finally{await f.close()}
})

caseTest('every endpoint is reauthorized, including lookahead and receipt replay, without exposing denied Task metadata',{category:'unit',timeout:30000,reason:'Real PostgreSQL isolated-schema transaction/locking and TaskKernel authorization invariants. A Task-specific denial port is explicit protocol simulation; this does not claim a deployed trial-task workflow or UI acceptance.'},async()=>{
  const f=await fixture()
  try{
    await assert.rejects(f.call('add','a',{relatedTaskId:'foreign'}),code('not-found'))
    await assert.rejects(f.call('add','a',{relatedTaskId:'b'},'visitor'),code('permission-denied'))
    await f.call('add','a',{relatedTaskId:'b'},'member','known');await f.call('add','a',{relatedTaskId:'c'})
    const page=await f.call('list','a',{limit:1},'visitor') as TaskRelationPage
    assert.equal(page.relations[0].relatedTaskId,'b');assert.equal(page.hasMore,true)
    assert.ok(f.calls.some(c=>c.taskId==='c'&&c.subject==='visitor'&&c.action==='task.view.get'))
    const next=await f.call('list','a',{limit:1,cursor:page.nextCursor},'visitor') as TaskRelationPage
    assert.equal(next.relations[0].relatedTaskId,'c');assert.equal(next.hasMore,false)
    await assert.rejects(f.call('list','b',{limit:1,cursor:page.nextCursor},'visitor'),code('invalid-input'))
    f.denied.add('c')
    await assert.rejects(f.call('list','a',{limit:1},'visitor'),code('permission-denied'),'denied lookahead cannot leak hasMore or a cursor')
    await assert.rejects(f.call('remove','a',{relatedTaskId:'c'}),code('permission-denied'))
    f.denied.delete('c');f.members.delete('member')
    await assert.rejects(f.call('add','a',{relatedTaskId:'b'},'member','known'),code('permission-denied'))
    f.members.add('member');f.denied.add('b')
    await assert.rejects(f.call('add','a',{relatedTaskId:'b'},'member','known'),code('permission-denied'))
  }finally{await f.close()}
})

caseTest('relation contract rejects self, caller roles, oversized pages and unknown source kinds before mutation',{category:'unit',timeout:30000,reason:'Real PostgreSQL isolated-schema transaction/locking and TaskKernel authorization invariants. A Task-specific denial port is explicit protocol simulation; this does not claim a deployed trial-task workflow or UI acceptance.'},()=>{
  const base={contractVersion:1,action:'task.relation.add',scope:{projectId:'project',taskId:'a'},input:{relatedTaskId:'b'},operationId:'add'}
  assert.throws(()=>checkedTaskRelationCommand({...base,input:{relatedTaskId:'a'}}),/different Task/)
  assert.throws(()=>checkedTaskRelationCommand({...base,role:'owner'}),/Invalid/)
  assert.throws(()=>checkedTaskRelationCommand({...base,input:{relatedTaskId:'b',kind:'child'}}),/different Task/)
  assert.throws(()=>checkedTaskRelationCommand({contractVersion:1,action:'task.relation.list',scope:base.scope,input:{limit:101}}),/Invalid/)
  assert.throws(()=>checkedTaskRelationCommand({...base,input:{relatedTaskId:'b',projectId:'foreign'}}),/different Task/)
})

caseTest('related task discovery uses current names and business goals without unrelated task bodies',{category:'unit',timeout:30000,reason:'Real relation SQL filters and scopes candidates before endpoint authorization; no new relation or Task state is written by discovery.'},async()=>{
  const f=await fixture()
  try {
    await f.call('add','a',{relatedTaskId:'b'});await f.call('add','a',{relatedTaskId:'c'});await f.create('handover');await f.call('add','a',{relatedTaskId:'handover'})
    const before=(await f.database.query('SELECT operation_id FROM task_kernel_operations ORDER BY operation_id')).rows
    const page=await f.call('list','a',{query:'Independent handover',status:'not-started',createdBy:'member',limit:1},'visitor') as TaskRelationPage
    assert.equal(page.relations.length,1);assert.equal(page.relations[0].title,'handover title');assert.match(page.relations[0].descriptionSummary!,/Independent Task/);assert.equal(page.hasMore,false)
    const ambiguous=await f.call('list','a',{query:'Independent',limit:1},'visitor') as TaskRelationPage
    assert.equal(ambiguous.hasMore,true)
    await assert.rejects(f.call('list','a',{query:'different',limit:1,cursor:ambiguous.nextCursor},'visitor'),code('invalid-input'))
    const absent=await f.call('list','a',{query:'不存在',limit:5},'visitor') as TaskRelationPage
    assert.deepEqual(absent.relations,[]);assert.equal(absent.hasMore,false)
    assert.deepEqual((await f.database.query('SELECT operation_id FROM task_kernel_operations ORDER BY operation_id')).rows,before)
  }finally{await f.close()}
})
