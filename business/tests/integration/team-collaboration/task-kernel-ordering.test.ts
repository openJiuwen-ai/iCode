// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, tableName } from '../../../domain/team-collaboration/src/service/portable.js'
import type { TaskKernelService } from '../../../domain/team-collaboration/src/service/task-kernel.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { startTeamCollabDatabase } from '../../support/team-collaboration/team-collaboration-fixture.js'
import { migrate } from '../../../domain/team-collaboration/src/service/migrate.js'
import { change, sequence } from '../../../domain/team-collaboration/src/service/task-kernel-common.js'
import { configuredTaskFixture } from '../../support/team-collaboration/configured-task-fixture.js'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { TaskListPage, TaskReceipt, TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import { TaskRequestAdmission } from '../../../domain/team-collaboration/src/service/task-kernel-admission.js'

caseTest('task write admission is bounded and rejects before work starts without replaying queued operations', { category:'unit', reason:'Exercises bounded admission and deadline behavior independently of database timing and verifies that rejected work has no side effect.' }, async () => {
  const gate = new TaskRequestAdmission(1, 1, 25), entered: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const first = gate.run(async () => { entered.push('first'); await hold; return 'first' })
  const queued = gate.run(async () => { entered.push('queued'); return 'queued' })
  await assert.rejects(gate.run(async () => { entered.push('overload') }), /capacity exceeded/)
  await assert.rejects(queued, /queue timed out/)
  assert.deepEqual(entered, ['first'])
  release(); assert.equal(await first, 'first')
  assert.equal(await gate.run(async () => { entered.push('explicit-retry'); return 'retry' }), 'retry')
  assert.deepEqual(entered, ['first','explicit-retry'])
})

function databaseProxy(target: { handle(id:number,method:string,args:unknown[]):Promise<unknown> },dialect:PluginDatabase['dialect'],schema:string):PluginDatabase {
  let requestSequence=0
  const request=(method:string,args:unknown[])=>target.handle(++requestSequence,method,args)
  return {dialect,schema,
    query:<Row=Record<string,unknown>>(sql:string,params?:unknown[])=>request('db.query',[sql,params??[]]) as Promise<PluginQueryResult<Row>>,
    async transaction(body,options) {
      const token=await request('db.transaction.begin',options?.readOnlySnapshot ? [true] : [])
      try {
        const result=await body({dialect,schema,query:<Row=Record<string,unknown>>(sql:string,params?:unknown[])=>request('db.transaction.query',[token,sql,params??[]]) as Promise<PluginQueryResult<Row>>})
        await request('db.transaction.commit',[token])
        return result
      } catch(error) {
        const rollback=await request('db.transaction.rollback',[token]).then(()=>undefined,failure=>failure as Error)
        if(rollback)throw new AggregateError([error,rollback])
        throw error
      }
    },
  }
}

async function taskPeers(database:PluginDatabase,projectId:string,teamId:string) {
  const configuration = await configuredTaskFixture(database, teamId)
  const peerFor = (subject: string) => async (component: string, raw: unknown) => {
    const input = raw as {action:string;memberIds?:string[];userIds?:string[]}
    if (component==='account-access-server' && input.action==='lookup-employees') return input.userIds!.map(id=>({id,username:id}))
    if (input.action==='project.access.resolve') return {contractVersion:1,subject,projectId,projectRevision:1,teamId,membershipRevision:1,businessOwnerId:'owner',visibility:'team',access:'member',rolesRevision:0,roleIds:subject==='owner'?['owner']:['member'],capabilities:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:true,manage:subject==='owner',loadContext:true}}
    if (input.action==='project.members.check') return {contractVersion:1,subject,projectId,projectRevision:1,membershipRevision:1,members:input.memberIds!.map(userId=>({userId,eligible:true}))}
    if (input.action==='project.blueprint.get') return {contractVersion:1,subject,projectId,blueprint:null,permissions:{read:true,publish:false}}
    if (component==='collaboration-workflow-server') return configuration.peer(raw)
    throw new Error('unexpected concurrent writer dependency')
  }
  return {configuration,peerFor}
}

const guidance = { id: 'teams-collaboration', componentId: 'skill-teams-collaboration' }

async function checkMissionPages(db: PluginDatabase, projectId: string) {
  const { MissionService, missionChange } = await import('../../../domain/team-collaboration/src/service/mission.js')
  const mission = new MissionService(db, guidance)
  const missionId = randomUUID()
  const call = (action: string, input: object = {}) => mission.call({ action, projectId, missionId, ...input }, 'owner', {
    projectAccess: async () => ({canManage: true}), validateInputs: async () => {}, validateMembers: async () => {},
  })
  await call('mission.create', { operationId: randomUUID(), title: 'Review', goal: 'Delivery', ownerId: 'owner', participantIds: [], sources: [] })
  const overview = await call('mission.overview') as { changesAfter: string; changeCursor: string }
  assert.equal(typeof overview.changesAfter, 'string')
  await db.transaction(async tx => {
    for (const id of ['beta', 'alpha']) {
      await runSql(tx, `INSERT INTO ${tableName(tx,'mission_origins')}(project_id, provider, kind, source_id, mission_id, revision, digest, snapshot)
        VALUES($1,'provider','document',$2,$3,1,$4,$5)`, [projectId,id,missionId,'a'.repeat(64),'{}'])
      await missionChange(tx, missionId, 'resource-saved', {id}, 'owner')
    }
  })
  const origins = await call('mission.origins', {limit:1}) as {items: {id:string}[]; nextCursor:string}
  const second = await call('mission.origins', {limit:1,cursor:origins.nextCursor}) as typeof origins
  assert.deepEqual([...origins.items,...second.items].map(row => row.id), ['alpha','beta'])
  const changes = await call('mission.changes', {limit:1,cursor:overview.changeCursor}) as {items: {seq:string}[]; nextCursor:string}
  const next = await call('mission.changes', {limit:1,cursor:changes.nextCursor}) as typeof changes
  assert.equal(typeof changes.items[0].seq, 'string')
  assert.equal(typeof next.items[0].seq, 'string')
  assert.ok(Number(next.items[0].seq) > Number(changes.items[0].seq))
  const work = await call('mission.work') as typeof overview
  assert.equal(work.changesAfter, next.items[0].seq)
  assert.deepEqual((await call('mission.changes', {limit:1,cursor:work.changeCursor}) as typeof changes).items, [])
}

async function checkPortableTaskQueries(db: PluginDatabase, service: TaskKernelService, scope: {projectId:string;taskId:string},
  peer: ReturnType<Awaited<ReturnType<typeof taskPeers>>['peerFor']>, otherTask: string) {
  const { TaskMaterialsService } = await import('../../../domain/team-collaboration/src/service/task-materials.js')
  const { TaskSessions } = await import('../../../domain/team-collaboration/src/service/task-session.js')
  const { TrialBasisContent } = await import('../../../domain/team-collaboration/src/service/trial-basis-content.js')
  const unexpected = async (): Promise<never> => { throw new Error('unexpected binary storage access') }
  const storage = { limits:{permissions:[],maxAccessTtlSeconds:60}, createUploadAccess:unexpected, createDownloadAccess:unexpected, stat:unexpected, delete:unexpected }
  const materials = new TaskMaterialsService(db,storage,service)
  const sessions = new TaskSessions(db,service,guidance,new TrialBasisContent(storage),materials)
  const { projectId,taskId } = scope
  const node = (await service.call({contractVersion:1,action:'task.view.get',scope},'owner',peer) as TaskView).nodes[0]
  const nodeId='node', roundId=node.round.roundId
  const material = (action:string,input:object,task=taskId) => materials.call({
    contractVersion:1, action:'task.material.'+action, scope:{projectId,taskId:task},input,
    ...(action==='list'?{}:{operationId:randomUUID()}),
  },'owner',peer)
  const link = { materialId:'url',version:1 }
  await material('reference',{...link,kind:'url',name:'Example',url:'https://example.org'})
  await material('publish',link)
  const list = await material('list',{limit:5,kind:'url'}) as {materials:{materialId:string}[]}
  assert.deepEqual(list.materials.map(row=>row.materialId), ['url'])
  await material('reference',{materialId:'copy',version:1,kind:'reference',name:'Copy',reference:{kind:'task-material',scope,...link}},otherTask)
  await assert.rejects(material('remove',link), /referenced by another task material/)
  const attach = (i:number) => material('link',{...link,nodeId,roundId,linkId:'link-'+i,deliverableKey:'item-'+i})
  for(let i=0;i<32;i++) await attach(i)
  await assert.rejects(attach(32), /at most 32 associations/)

  const text='内容'.repeat(100)
  await service.call({contractVersion:1,action:'progress.append',scope:{...scope,nodeId},operationId:randomUUID(),
    input:{entryId:'note',roundId,text,requirementRevision:1,flowRevision:1}},'owner',peer)
  const instant = '2026-01-10T02:00:00.500Z'
  await runSql(db,`UPDATE ${tableName(db,'task_kernel_content')} SET created_at=$2 WHERE task_id=$1`,[taskId,instant])
  const from='2026-01-10T10:00:00+08:00', before='2026-01-10T02:00:01Z'
  const content = async (createdFrom:string,createdBefore:string) => (await service.call({
    contractVersion:1,action:'content.list',scope,input:{kind:'progress',limit:10,createdFrom,createdBefore},
  },'owner',peer) as {content:{summary:string;summaryTruncated:boolean}[]}).content
  assert.deepEqual((await content(from,before)).map(item=>[item.summary,item.summaryTruncated]),[[text,false]])
  assert.equal((await content('2026-01-10T02:00:00Z','2026-01-10T10:00:00.500+08:00')).length,0)
  for (const [id,reason] of [['short',text], ['long','甲'.repeat(321)]]) {
    await runSql(db,`INSERT INTO ${tableName(db,'task_kernel_requests')}(task_id,id,kind,task_revision,body,actor_id,status,created_sequence,created_at)
      VALUES($1,$2,'start',1,$3,'owner','pending',1,$4)`,[taskId,id,JSON.stringify({reason}),instant])
  }
  const requests=await service.call({contractVersion:1,action:'task.requests.list',scope,
    input:{limit:5,createdFrom:from,createdBefore:before}},'owner',peer) as {items:{id:string;summary:string;summaryTruncated:boolean}[]}
  assert.deepEqual(requests.items.map(row=>[row.id,row.summary.length,row.summaryTruncated]),[['short',200,false],['long',320,true]])

  for (const invalid of [null,'invalid','2026-01-10T02:00:00.123456Z']) {
    await assert.rejects(service.call({contractVersion:1,action:'content.list',scope,
      input:{kind:'progress',limit:1,createdFrom:invalid}},'owner',peer),{status:400})
    await assert.rejects(sessions.call({action:'task.session.list',scope,after:'',from:invalid},'owner',peer),{status:400})
  }
  const sessionId=randomUUID()
  const linkId=randomUUID()
  const page = await sessions.call({action:'task.session.list',scope,after:'',from,before},'owner',async(component,input)=>
    component==='session-management-server'
      ? ((input as { action?: string }).action === 'project-session.references.for-task'
        ? { projectId, taskId, references: [{ referenceId: `task-link:${linkId}`, projectId, sessionId, taskId, nodeId: null, roundId: null, linkId, createdBy: 'owner', createdAt: new Date(instant).toISOString() }] }
        : {sessionId,ownerId:'owner',title:'Shared'})
      : peer(component,input)) as {sessions:{projectSessionId:string}[]}
  assert.deepEqual(page.sessions.map(row=>row.projectSessionId),[sessionId])

  const source = {providerId:'example',externalKey:'ticket',facets:[{key:'severity',value:'High'},{key:'labels',value:['Red','Blue']}]}
  await runSql(db,`UPDATE ${tableName(db,'task_kernel_tasks')} SET external_source=$2 WHERE id=$1`,[taskId,JSON.stringify(source)])
  for (const [key,value,expected] of [['severity','high',1],['labels','blue',1],['severity','low',0]] as const) {
    const result=await service.call({contractVersion:1,action:'task.list',scope:{projectId},input:{limit:5,sourceFacets:[{key,value}]}},'owner',peer) as TaskListPage
    assert.equal(result.tasks.length,expected)
  }
}

for (const dialect of ['postgres','sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql' as const] : [])] as const) {
  caseTest(`${dialect} task storage preserves receipts, material constraints, history filters and Mission cursors through the host gateway`, {
    category:'unit',reason:'Exercises the database protocol with a real test database and isolated test providers.',timeout:30000,
  },async()=>{
    const { mkdtemp, rm }=await import('node:fs/promises')
    const { tmpdir }=await import('node:os')
    const { join }=await import('node:path')
    const { pathToFileURL }=await import('node:url')
    const { TaskKernelService }=await import('../../../domain/team-collaboration/src/service/task-kernel.js')
    const { portableConnection }=await import('../../../../framework/service/business-host/src/database/portable.js')
    const { defaultPluginDatabaseLimits,PluginDatabaseGateway }=await import('../../../../framework/service/business-host/src/database/plugin-database.js')
    const directory=await mkdtemp(join(tmpdir(),'collaboration-db-'))
    const url=dialect==='sqlite' ? 'sqlite://'+pathToFileURL(join(directory,'main.db')).pathname
      : dialect==='mysql' ? process.env.ICODE_TEST_MYSQL_URL! : testPgOptions().url
    const pg=dialect==='postgres'?await startTeamCollabDatabase():undefined
    const connection=pg?undefined:portableConnection({url},defaultPluginDatabaseLimits)
    const gateway=pg?.gateway ?? new PluginDatabaseGateway(connection!.pool,defaultPluginDatabaseLimits,url)
    try {
      const schema=dialect==='postgres'?'team_collaboration':'task_store_test'
      const db=databaseProxy(await gateway.provision('team-collaboration-server',schema),dialect,schema)
      await migrate(db)
      assert.deepEqual(await migrate(db),[])
      const service=new TaskKernelService(db),taskId=randomUUID(),projectId=randomUUID()
      const {configuration,peerFor}=await taskPeers(db,projectId,randomUUID())
      const peer=peerFor('owner')
      const create={contractVersion:1,action:'task.create',scope:{projectId,taskId},operationId:randomUUID(),
        input:configuration.prepare(taskId,{title:'Portable',goal:'goal',completionCriteria:'criteria',nodeId:'node',nodeTitle:'node'})}
      const [created, concurrent] = await Promise.all([service.call(create,'owner',peer),service.call(create,'owner',peer)])
      assert.deepEqual(concurrent,created)
      assert.deepEqual(await service.call(create,'owner',peer),created)
      const list=await service.call({contractVersion:1,action:'task.list',scope:{projectId},input:{limit:1,query:'portable'}},'owner',peer) as TaskListPage
      assert.deepEqual(list.tasks.map(t=>[t.taskId,t.readSequence]),[[taskId,1]])
      const nodes=await service.call({contractVersion:1,action:'node.list',scope:{projectId,taskId},input:{limit:1}},'owner',peer) as {nodes:{nodeId:string}[]}
      assert.deepEqual(nodes.nodes.map(n=>n.nodeId),['node'])
      assert.deepEqual(list.tasks[0].activeNodeOwnerIds,['owner'])
      const otherTask=randomUUID()
      await service.call({...create,scope:{projectId,taskId:otherTask},operationId:randomUUID()},'owner',peer)
      await checkPortableTaskQueries(db,service,{projectId,taskId},peer,otherTask)
      const timestamp = dialect==='postgres' ? '2026-01-01T00:00:00.123456Z' : '2026-01-01T00:00:00.123Z'
      await runSql(db,`UPDATE ${tableName(db,'task_kernel_tasks')} SET created_at=$1,updated_at=$1 WHERE project_id=$2`,[timestamp,projectId])
      for (const sortBy of ['createdAt','updatedAt','priority','default','deliveryDate']) {
        for (const sortDir of ['asc','desc']) {
          const read = (limit:number,cursor?:string)=>service.call({contractVersion:1,action:'task.list',scope:{projectId},
            input:{limit,sortBy,sortDir,...(cursor?{cursor}:{})}},'owner',peer) as Promise<TaskListPage>
          const all = await read(2)
          const first = await read(1)
          assert.ok(first.nextCursor)
          const second = await read(1,first.nextCursor)
          assert.deepEqual([...first.tasks,...second.tasks].map(t=>t.taskId),all.tasks.map(t=>t.taskId),sortBy+' '+sortDir)
          assert.equal(second.hasMore,false)
        }
      }
      await checkMissionPages(db,projectId)
    } finally {
      await gateway.close()
      await connection?.close()
      await pg?.close()
      await rm(directory,{recursive:true,force:true})
    }
  })
}

caseTest('twenty member progress appends share task basis locks and retain every exact operation receipt', { category:'unit', reason:'Uses the real capped PluginDatabase and independent PostgreSQL transactions to reproduce 20 simultaneous writes, hold two shared basis reads with the default two-connection pool, then verify commit order, actor isolation and idempotent replay.', timeout:60000 }, async () => {
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const fixture = await startTeamCollabDatabase(), taskId = randomUUID(), projectId = `parallel-${taskId}`, teamId = `parallel-${taskId}`
  const target=await fixture.gateway.provision('parallel-'+taskId.replaceAll('-',''), 'parallel_'+taskId.replaceAll('-',''))
  const capped = databaseProxy(target,'postgres','parallel_'+taskId.replaceAll('-',''))
  await migrate(capped)
  const { configuration, peerFor } = await taskPeers(capped,projectId,teamId)
  let holdWrites = false, sharedReaders = 0, peakReaders = 0, release!: () => void, reached!: () => void
  const gate = new Promise<void>(resolve=>{release=resolve}), two = new Promise<void>(resolve=>{reached=resolve})
  const database: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration', query:capped.query, transaction:(body,options)=>capped.transaction(tx=>body({ dialect: 'postgres', schema: 'team_collaboration',query:async <Row=Record<string,unknown>>(sql:string,params?:unknown[])=>{
    const result = await tx.query<Row>(sql,params)
    if (holdWrites && /^SELECT(?:\s+\*|\s+t\.\*)[\s\S]*?FROM task_kernel_tasks\b/.test(sql) && / FOR SHARE(?: OF t)?$/.test(sql)) {
      sharedReaders++; peakReaders=Math.max(peakReaders,sharedReaders)
      if (sharedReaders===2) reached()
      await gate; sharedReaders--
    }
    return result
  }}),options) }
  const service = new TaskKernelService(database), scope={projectId,taskId}
  try {
    await service.call({contractVersion:1,action:'task.create',scope,operationId:'create',input:configuration.prepare(taskId,{title:'Shared writes',goal:'Preserve progress',completionCriteria:'Every operation remains visible',nodeId:'work',nodeTitle:'Work'})},'owner',peerFor('owner'))
    const before = await service.call({contractVersion:1,action:'task.view.get',scope},'owner',peerFor('owner')) as TaskView
    const commands=Array.from({length:20},(_,index)=>({contractVersion:1,action:'progress.append',scope:{...scope,nodeId:'work'},operationId:`progress-${index}`,input:{entryId:`entry-${index}`,roundId:before.nodes[0].round.roundId,text:`Member progress ${index}`,requirementRevision:1,flowRevision:1}}))
    holdWrites=true
    const pending=commands.map((command,index)=>service.call(command,index%2?'bob':'owner',peerFor(index%2?'bob':'owner')) as Promise<TaskReceipt>)
    await two
    assert.equal(peakReaders,2,'multiple member appends reach the same basis together without exclusive task locking')
    holdWrites=false;release()
    const receipts=await Promise.all(pending)
    assert.equal(new Set(receipts.map(item=>item.changeSequence)).size,20)
    for (let index=0;index<20;index++) {
      const subject=index%2?'bob':'owner'
      assert.equal(receipts[index].subject,subject);assert.equal(receipts[index].state,'committed')
      assert.deepEqual(await service.call(commands[index],subject,peerFor(subject)),receipts[index],'same operation recovers the original receipt')
    }
    const rows=(await capped.query<{id:string;actor_id:string;change_sequence:string}>("SELECT id,actor_id,change_sequence FROM task_kernel_content WHERE task_id=$1 AND kind='progress' ORDER BY change_sequence",[taskId])).rows
    assert.equal(rows.length,20);assert.equal(new Set(rows.map(row=>row.id)).size,20)
    assert.deepEqual(rows.map(row=>Number(row.change_sequence)),Array.from({length:20},(_,index)=>before.readSequence+index+1))
    for (const row of rows) assert.equal(row.actor_id,Number(row.id.slice(6))%2?'bob':'owner')
    await assert.rejects(service.call({...commands[0],input:{...commands[0].input,text:'different'}},'owner',peerFor('owner')),/different command/)
    const after=await service.call({contractVersion:1,action:'task.view.get',scope},'owner',peerFor('owner')) as TaskView
    assert.equal(after.task.revision,before.task.revision);assert.deepEqual(after.nodes,before.nodes)
  } finally {release();await fixture.gateway.release(target,1000);await fixture.close()}
})

caseTest('task list metadata, counts and freshness share one PostgreSQL snapshot', { category: 'unit', reason: 'Verifies the read transaction isolation boundary with an independent committed writer, not a business workflow.', timeout: 30000 }, async () => {
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const fixture = await startTeamCollabDatabase(), taskId = randomUUID(), projectId = `summary-snapshot-${taskId}`, teamId = `summary-${taskId}`
  await migrate(fixture.database)
  const configuration = await configuredTaskFixture(fixture.database, teamId)
  const peer = async (component: string, raw: unknown) => {
    const input = raw as { action: string; memberIds?: string[]; userIds?: string[] }
    if (component === 'account-access-server' && input.action === 'lookup-employees') return input.userIds!.map(id => ({ id, username: id }))
    if (input.action === 'project.access.resolve') return { contractVersion: 1, subject: 'owner', projectId, projectRevision: 1, teamId, membershipRevision: 1, businessOwnerId: 'owner', visibility: 'team', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, contribute: true, manage: true, loadContext: true } }
    if (input.action === 'project.members.check') return { contractVersion: 1, subject: 'owner', projectId, projectRevision: 1, membershipRevision: 1, members: input.memberIds!.map(userId => ({ userId, eligible: true })) }
    if (input.action === 'project.blueprint.get') return { contractVersion: 1, subject: 'owner', projectId, blueprint: null, permissions: { read: true, publish: false } }
    if (component === 'collaboration-workflow-server') return configuration.peer(raw)
    throw new Error('unexpected provider call')
  }
  const normal = new TaskKernelService(fixture.database)
  const list = { contractVersion: 1, action: 'task.list', scope: { projectId }, input: { limit: 1 } }
  try {
    await normal.call({ contractVersion: 1, action: 'task.create', scope: { projectId, taskId }, operationId: `create-${taskId}`, input: configuration.prepare(taskId, { title: 'Before', goal: 'Goal', completionCriteria: 'Review', nodeId: 'work', nodeTitle: 'Work' }) }, 'owner', peer)
    const before = await normal.call(list, 'owner', peer) as TaskListPage
    const node = (await fixture.database.query<{ round_id: string }>('SELECT round_id FROM task_kernel_nodes WHERE task_id=$1', [taskId])).rows[0]
    let wrote = false
    const database: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
      query: fixture.database.query,
      transaction: (body, options) => fixture.database.transaction(tx => body({ dialect: 'postgres', schema: 'team_collaboration', query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const result = await tx.query<Row>(sql, params)
        if (!wrote && /^SELECT(?:\s+\*|\s+t\.\*)[\s\S]*?FROM task_kernel_tasks\b/.test(sql)) {
          wrote = true
          await fixture.database.transaction(async writer => {
            await writer.query("UPDATE task_kernel_tasks SET title='After',revision=revision+1 WHERE id=$1", [taskId])
            const next = await sequence(writer, taskId)
            await writer.query("INSERT INTO task_kernel_content(task_id,id,kind,node_id,round_id,body,actor_id,requirement_revision,flow_revision,change_sequence) VALUES($1,'new-result','result','work',$2,$3::jsonb,'owner',1,1,$4)", [taskId, node.round_id, { text: 'Committed between list statements' }, next])
            await change(writer, taskId, next, 'result', { id: 'new-result' }, 'owner')
          })
        }
        return result
      } }), options),
    }
    const during = await new TaskKernelService(database).call(list, 'owner', peer) as TaskListPage
    assert.equal(wrote, true, 'the second connection commits after task rows are read')
    assert.deepEqual(during, before, 'later aggregate reads cannot combine new counts with old task metadata')
    const after = await normal.call(list, 'owner', peer) as TaskListPage
    assert.equal(after.tasks[0].title, 'After'); assert.equal(after.tasks[0].revision, before.tasks[0].revision + 1)
    assert.equal(after.tasks[0].summary.resultCount, 1); assert.equal(after.tasks[0].readSequence, before.tasks[0].readSequence + 1)
    await fixture.database.query('DELETE FROM task_kernel_change_heads WHERE task_id=$1', [taskId])
    await assert.rejects(() => normal.call(list, 'owner', peer), /missing task summary change head/, 'invalid persisted summaries fail instead of presenting false zeroes')
  } finally { await fixture.close() }
})

caseTest('task view and context summaries stay at their read sequence during a concurrent result commit', { category: 'unit', reason: 'Exercises snapshot isolation with a real result.submit on an independent PostgreSQL connection between the detail head read and summary query.', timeout: 30000 }, async () => {
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const fixture = await startTeamCollabDatabase()
  await migrate(fixture.database)
  try {
    for (const action of ['task.view.get', 'task.context.get']) {
      const taskId = randomUUID(), projectId = `view-summary-${taskId}`, teamId = `summary-${taskId}`, scope = { projectId, taskId }
      const configuration = await configuredTaskFixture(fixture.database, teamId)
      const peer = async (component: string, raw: unknown) => {
        const input = raw as { action: string; memberIds?: string[]; userIds?: string[] }
        if (component === 'account-access-server' && input.action === 'lookup-employees') return input.userIds!.map(id => ({ id, username: id }))
        if (input.action === 'project.access.resolve') return { contractVersion: 1, subject: 'owner', projectId, projectRevision: 1, teamId, membershipRevision: 1, businessOwnerId: 'owner', visibility: 'team', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, contribute: true, manage: true, loadContext: true } }
        if (input.action === 'project.members.check') return { contractVersion: 1, subject: 'owner', projectId, projectRevision: 1, membershipRevision: 1, members: input.memberIds!.map(userId => ({ userId, eligible: true })) }
        if (input.action === 'project.blueprint.get') return { contractVersion: 1, subject: 'owner', projectId, blueprint: null, permissions: { read: true, publish: false } }
        if (component === 'collaboration-workflow-server') return configuration.peer(raw)
        throw new Error('unexpected provider call')
      }
      const normal = new TaskKernelService(fixture.database), command = { contractVersion: 1, action, scope }
      await normal.call({ contractVersion: 1, action: 'task.create', scope, operationId: `create-${taskId}`, input: configuration.prepare(taskId, { title: 'Snapshot', goal: 'Work', completionCriteria: 'Review', nodeId: 'work', nodeTitle: 'Work' }) }, 'owner', peer)
      const before = await normal.call(command, 'owner', peer) as TaskView
      assert.deepEqual(before.summary, { activeRequiredNodeCount: 1, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 })
      let committed: TaskReceipt | undefined
      const database: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
        query: fixture.database.query,
        transaction: (body, options) => fixture.database.transaction(tx => body({ dialect: 'postgres', schema: 'team_collaboration', query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => {
          const result = await tx.query<Row>(sql, params)
          if (!committed && sql.startsWith('SELECT sequence,public_sequence,cursor_secret FROM task_kernel_change_heads')) {
            committed = await normal.call({ contractVersion: 1, action: 'result.submit', scope: { ...scope, nodeId: 'work' }, operationId: `result-${taskId}`, input: { resultId: 'new-result', roundId: before.nodes[0].round.roundId, text: 'Committed after the detail sequence was read', requirementRevision: before.task.requirementRevision, flowRevision: before.task.flowRevision } }, 'owner', peer) as TaskReceipt
          }
          return result
        } }), options),
      }
      const during = await new TaskKernelService(database).call(command, 'owner', peer) as TaskView
      assert.ok(committed, 'the real result operation committed while the detail read remained open')
      assert.equal(committed.data.task.revision, before.task.revision, 'result append does not advance task revision')
      assert.equal(during.readSequence, before.readSequence); assert.deepEqual(during.summary, before.summary)
      assert.deepEqual(during.task, before.task); assert.deepEqual(during.nodes, before.nodes)
      const content = await normal.call({ contractVersion: 1, action: 'content.list', scope, input: { kind: 'result', limit: 10 } }, 'owner', peer) as { content: Array<{ id: string }>; hasMore: boolean; readSequence: number }
      assert.deepEqual(content.content.map(row => row.id), ['new-result']); assert.equal(content.hasMore, false)
      assert.equal(content.readSequence, committed.changeSequence); assert.ok(content.readSequence > during.readSequence)
      assert.equal(during.summary.resultCount, 0, 'a later content page cannot revise a prior detail summary')
      const after = await normal.call(command, 'owner', peer) as TaskView
      const listed = await normal.call({ contractVersion: 1, action: 'task.list', scope: { projectId }, input: { limit: 1 } }, 'owner', peer) as TaskListPage
      assert.equal(after.summary.resultCount, 1); assert.equal(after.readSequence, committed.changeSequence)
      assert.deepEqual(listed.tasks[0].summary, after.summary); assert.equal(listed.tasks[0].readSequence, after.readSequence)
      const changes = await normal.call({ contractVersion: 1, action: 'task.changes.list', scope, input: { cursor: during.snapshotCursor, limit: 10 } }, 'owner', peer) as { changes: Array<{ kind: string }> }
      assert.deepEqual(changes.changes.map(row => row.kind), ['result.submit'], 'detail cursor and counts precede the same committed result')
    }
  } finally { await fixture.close() }
})

caseTest('task change head assigns sequence in committed transaction order across independent PostgreSQL connections', { category:'unit', reason:'This is an infrastructure-level database ordering and rollback invariant, independent of any business scenario.', timeout: 30000 }, async () => {
  const fixture=await startTeamCollabDatabase(), pool=new Pool({connectionString:testPgOptions().url,max:4,options:'-c search_path=team_collaboration'})
  const taskId=randomUUID()
  try {
    await migrate(fixture.database)
    await pool.query("INSERT INTO task_kernel_tasks(id,project_id,title,owner_id,revision,requirement_revision,flow_revision,cycle,status,started,created_by) VALUES($1,'p','test','owner',1,1,1,1,'not-started',false,'owner')",[taskId])
    await pool.query('INSERT INTO task_kernel_change_heads(task_id,sequence) VALUES($1,0)',[taskId])
    const identity = { dialect: 'postgres', schema: 'team_collaboration' } as const
    const first=Object.assign(await pool.connect(), identity), second=Object.assign(await pool.connect(), identity)
    try {
      await first.query('BEGIN');await second.query('BEGIN')
      const one=await sequence(first,taskId)
      await change(first,taskId,one,'first',{taskId},'owner')
      const secondPid=(await second.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid
      const pending=sequence(second,taskId)
      const deadline=Date.now()+5000
      let waiting=false
      while (Date.now()<deadline) {
        const result=await pool.query<{wait_event_type:string|null}>('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',[secondPid])
        if (result.rows[0]?.wait_event_type==='Lock') { waiting=true;break }
        await new Promise(resolve=>setTimeout(resolve,20))
      }
      assert.equal(waiting,true,'second connection waits for the uncommitted head lock')
      assert.deepEqual((await pool.query('SELECT sequence FROM task_kernel_changes WHERE task_id=$1',[taskId])).rows,[],'uncommitted first event is invisible')
      await first.query('COMMIT')
      const two=await pending
      await change(second,taskId,two,'second',{taskId},'member')
      await second.query('COMMIT')
      assert.deepEqual([one,two],[1,2])
      assert.deepEqual((await pool.query<{sequence:string;kind:string}>('SELECT sequence,kind FROM task_kernel_changes WHERE task_id=$1 ORDER BY sequence',[taskId])).rows.map(r=>[Number(r.sequence),r.kind]),[[1,'first'],[2,'second']])
      await first.query('BEGIN')
      assert.equal(await sequence(first,taskId),3)
      await change(first,taskId,3,'rolled-back',{taskId},'owner')
      await first.query('ROLLBACK')
      await second.query('BEGIN')
      assert.equal(await sequence(second,taskId),3,'rolled-back sequence is never published')
      await change(second,taskId,3,'third',{taskId},'member')
      await second.query('COMMIT')
      assert.deepEqual((await pool.query<{kind:string}>('SELECT kind FROM task_kernel_changes WHERE task_id=$1 ORDER BY sequence',[taskId])).rows.map(r=>r.kind),['first','second','third'])
    } finally { first.release();second.release() }
  } finally {
    await pool.query('DELETE FROM task_kernel_changes WHERE task_id=$1',[taskId])
    await pool.query('DELETE FROM task_kernel_change_heads WHERE task_id=$1',[taskId])
    await pool.query('DELETE FROM task_kernel_tasks WHERE id=$1',[taskId])
    await pool.end();await fixture.close()
  }
})

caseTest('a stale preview sequence rolls back business mutations when another connection commits before allocation', { category: 'unit', reason: 'Exercises the real commit-time compare-and-increment used by template adoption while retaining the business-lock-before-sequence-lock order.', timeout: 30000 }, async () => {
  const fixture = await startTeamCollabDatabase(), taskId = randomUUID()
  await migrate(fixture.database)
  try {
    await fixture.database.query("INSERT INTO task_kernel_tasks(id,project_id,title,owner_id,revision,requirement_revision,flow_revision,cycle,status,started,created_by) VALUES($1,'sequence-preview','Task','owner',1,1,1,1,'not-started',false,'owner')", [taskId])
    await fixture.database.query('INSERT INTO task_kernel_change_heads(task_id,sequence) VALUES($1,0)', [taskId])
    await assert.rejects(fixture.database.transaction(async tx => {
      await tx.query("UPDATE task_kernel_tasks SET type_key='bug',type_name='问题修复' WHERE id=$1", [taskId])
      await fixture.database.transaction(async other => {
        const next = await sequence(other, taskId, 'member')
        await change(other, taskId, next, 'concurrent-record', { taskId }, 'member', 'member')
      })
      await sequence(tx, taskId, 'public', 0)
    }), (error: unknown) => (error as { code?: string }).code === 'revision-conflict')
    assert.deepEqual((await fixture.database.query('SELECT type_key,type_name FROM task_kernel_tasks WHERE id=$1', [taskId])).rows[0], { type_key: 'default', type_name: '普通任务' })
    assert.equal(Number((await fixture.database.query('SELECT sequence FROM task_kernel_change_heads WHERE task_id=$1', [taskId])).rows[0].sequence), 1)
    assert.deepEqual((await fixture.database.query('SELECT kind FROM task_kernel_changes WHERE task_id=$1', [taskId])).rows, [{ kind: 'concurrent-record' }])
    await fixture.database.transaction(async tx => {
      const next = await sequence(tx, taskId, 'public', 1)
      assert.equal(next, 2)
      await change(tx, taskId, next, 'reviewed-change', { taskId }, 'owner')
    })
  } finally {
    await fixture.database.query('DELETE FROM task_kernel_changes WHERE task_id=$1', [taskId])
    await fixture.database.query('DELETE FROM task_kernel_change_heads WHERE task_id=$1', [taskId])
    await fixture.database.query('DELETE FROM task_kernel_tasks WHERE id=$1', [taskId])
    await fixture.close()
  }
})

caseTest('task writes commit facts, ordered changes and receipts atomically under real connection contention', {category:'unit',reason:'This exercises the storage transaction boundary and lock ordering with deterministic database barriers.',timeout:30000}, async () => {
  const {TaskKernelService}=await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const fixture=await startTeamCollabDatabase(), pool=new Pool({connectionString:testPgOptions().url,max:4,options:'-c search_path=team_collaboration'})
  await migrate(fixture.database)
  const taskId=randomUUID(), projectId='atomic-test', nodeId='node'
  const teamId=`atomic-${taskId}`, configuration=await configuredTaskFixture(fixture.database,teamId)
  const peer=(subject:string)=>async (_target:string,raw:unknown) => {
    const input=raw as {action:string;memberIds?:string[]}
    if (input.action==='project.access.resolve') return {contractVersion:1,subject,projectId,projectRevision:1,teamId,membershipRevision:1,businessOwnerId:'owner',visibility:'public',access:'member',rolesRevision:0,roleIds:subject==='owner'?['owner']:['member'],capabilities:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:true,manage:subject==='owner',loadContext:true}}
    if (input.action==='project.members.check') return {contractVersion:1,subject,projectId,projectRevision:1,membershipRevision:1,members:input.memberIds!.map(userId=>({userId,eligible:true}))}
    if (input.action==='project.blueprint.get') return {contractVersion:1,subject,projectId,blueprint:null,permissions:{read:true,publish:false}}
    if (_target==='collaboration-workflow-server') return configuration.peer(raw)
    throw new Error('unexpected provider call')
  }
  const normal=new TaskKernelService(fixture.database)
  const scope={projectId,taskId,nodeId}
  const operation = (id:string) => `${taskId}:${id}`
  const envelope=(action:string,operationId:string,input:object)=>({contractVersion:1,action,scope,operationId:operation(operationId),input})
  const unblocks=new Set<()=>void>()
  try {
    await normal.call({contractVersion:1,action:'task.create',scope:{projectId,taskId},operationId:operation('create'),input:configuration.prepare(taskId,{title:'title',goal:'goal',completionCriteria:'criteria',nodeId,nodeTitle:'node'})},'owner',peer('owner'))
    const view=await normal.call({contractVersion:1,action:'node.get',scope,input:{}},'owner',peer('owner')) as {node:{round:{roundId:string}}}
    const roundId=view.node.round.roundId
    const body={roundId,text:'work',requirementRevision:1,flowRevision:1}
    async function blockedWrite(operationId:string,id:string,rollBack:boolean) {
      let signal!:()=>void, release!:()=>void
      const reached=new Promise<void>(resolve=>{signal=resolve}), wait=new Promise<void>(resolve=>{release=resolve})
      unblocks.add(release)
      const wrapped:import('../../../../framework/shared/plugin-contracts/server-service.js').PluginDatabase={ dialect: 'postgres', schema: 'team_collaboration',
        query:fixture.database.query,
        transaction: bodyFn=>fixture.database.transaction(tx=>bodyFn({ dialect: 'postgres', schema: 'team_collaboration',query:async <Row=Record<string,unknown>>(sql:string,params?:unknown[])=>{
          const value=await tx.query<Row>(sql,params)
          if (sql.startsWith('INSERT INTO task_kernel_operations')) { signal();await wait;if (rollBack) throw new Error('simulated transaction abort') }
          return value
        }})),
      }
      const pending=new TaskKernelService(wrapped).call(envelope('result.submit',operationId,{...body,resultId:id}),'owner',peer('owner'))
      await reached
      return {pending,release}
    }
    async function awaitSequenceLock() {
      const until=Date.now()+5000
      while(Date.now()<until) {
        const result=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%UPDATE task_kernel_change_heads%' LIMIT 1")
        if (result.rowCount) return
        await new Promise(resolve=>setTimeout(resolve,20))
      }
      throw new Error('second task append did not wait on the commit sequence')
    }
    const first=await blockedWrite('pending-commit','result-commit',false)
    const second=normal.call(envelope('progress.append','following-commit',{...body,entryId:'progress-commit'}),'member',peer('member'))
    await awaitSequenceLock()
    assert.equal((await pool.query('SELECT 1 FROM task_kernel_content WHERE task_id=$1',[taskId])).rowCount,0)
    assert.equal((await pool.query('SELECT 1 FROM task_kernel_changes WHERE task_id=$1 AND sequence>1',[taskId])).rowCount,0)
    assert.equal((await pool.query('SELECT 1 FROM task_kernel_operations WHERE operation_id=$1',[operation('pending-commit')])).rowCount,0)
    first.release()
    const [firstReceipt,secondReceipt]=await Promise.all([first.pending,second]) as Array<{changeSequence:number}>
    assert.deepEqual([firstReceipt!.changeSequence,secondReceipt!.changeSequence],[2,3])
    const abort=await blockedWrite('pending-abort','result-abort',true)
    const followed=normal.call(envelope('progress.append','following-abort',{...body,entryId:'progress-abort'}),'member',peer('member'))
    await awaitSequenceLock()
    abort.release()
    await assert.rejects(abort.pending,/simulated transaction abort/)
    assert.equal((await followed as {changeSequence:number}).changeSequence,4)
    assert.equal((await pool.query('SELECT 1 FROM task_kernel_content WHERE task_id=$1 AND id=$2',[taskId,'result-abort'])).rowCount,0)
    assert.equal((await pool.query('SELECT 1 FROM task_kernel_operations WHERE actor_id=$1 AND operation_id=$2',['owner',operation('pending-abort')])).rowCount,0)
    assert.deepEqual((await pool.query<{sequence:string}>('SELECT sequence FROM task_kernel_changes WHERE task_id=$1 ORDER BY sequence',[taskId])).rows.map(row=>Number(row.sequence)),[1,2,3,4])
  } finally { for(const release of unblocks)release();await pool.end();await fixture.close() }
})

caseTest('public changes hide private intervals and advance their opaque scan cursor', {category:'unit',reason:'This verifies bounded visibility filtering and cursor metadata for the storage protocol.',timeout:30000}, async () => {
  const {TaskKernelService}=await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const fixture=await startTeamCollabDatabase()
  await migrate(fixture.database)
  const service=new TaskKernelService(fixture.database), taskId=randomUUID(), projectId=`visibility-test-${taskId}`, nodeId='node', createOperation=randomUUID()
  const teamId=`visibility-${taskId}`, configuration=await configuredTaskFixture(fixture.database,teamId)
  const peer=(subject:string,member:boolean)=>async (_target:string,raw:unknown) => {
    const input=raw as {action:string;memberIds?:string[];userIds?:string[]}
    if (_target==='account-access-server' && input.action==='lookup-employees') return input.userIds!.map(id=>({id,username:id}))
    if (input.action==='project.access.resolve') return {contractVersion:1,subject,projectId,projectRevision:1,teamId,membershipRevision:member?1:0,businessOwnerId:'owner',visibility:'public',access:member?'member':'public',rolesRevision:0,roleIds:!member?[]:subject==='owner'?['owner']:['member'],capabilities:!member?[]:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:member,manage:member && subject==='owner',loadContext:member}}
    if (input.action==='project.members.check') return {contractVersion:1,subject,projectId,projectRevision:1,membershipRevision:1,members:input.memberIds!.map(userId=>({userId,eligible:true}))}
    if (input.action==='project.blueprint.get') return {contractVersion:1,subject,projectId,blueprint:null,permissions:{read:true,publish:false}}
    if (_target==='collaboration-workflow-server') return configuration.peer(raw)
    throw new Error('unexpected provider call')
  }
  try {
    await service.call({contractVersion:1,action:'task.create',scope:{projectId,taskId},operationId:createOperation,input:configuration.prepare(taskId,{title:'title',goal:'goal',completionCriteria:'criteria',nodeId,nodeTitle:'node'})},'owner',peer('owner',true))
    await assert.rejects(service.call({contractVersion:1,action:'operation.get',scope:{projectId},input:{operationId:createOperation}},'owner',peer('owner',false)),(error:unknown)=>(error as {status?:number}).status===403)
    const view=await service.call({contractVersion:1,action:'task.view.get',scope:{projectId,taskId}},'public-reader',peer('public-reader',false)) as {snapshotCursor:string;readSequence:number}
    assert.equal(view.readSequence,1)
    for (let i=0;i<5;i++) await fixture.database.transaction(async tx=>{const seq=await sequence(tx,taskId,'member');await change(tx,taskId,seq,'member-only',{privateToken:'must-not-leak'},'owner','member')})
    const node=await service.call({contractVersion:1,action:'node.get',scope:{projectId,taskId,nodeId},input:{}},'owner',peer('owner',true)) as {node:{round:{roundId:string}}}
    await service.call({contractVersion:1,action:'progress.append',scope:{projectId,taskId,nodeId},operationId:randomUUID(),input:{entryId:'one',roundId:node.node.round.roundId,text:'public fact',requirementRevision:1,flowRevision:1}},'owner',peer('owner',true))
    const page=await service.call({contractVersion:1,action:'task.changes.list',scope:{projectId,taskId},input:{cursor:view.snapshotCursor,limit:1}},'public-reader',peer('public-reader',false)) as {changes:Array<{sequence:number;kind:string}>;nextCursor:string;hasMore:boolean;readSequence:number}
    assert.deepEqual(page.changes.map(row=>[row.sequence,row.kind]),[[2,'progress.append']])
    assert.equal(page.readSequence,2);assert.equal(page.hasMore,false)
    assert.equal(page.nextCursor.length,view.snapshotCursor.length)
    assert.equal(JSON.stringify(page).includes('must-not-leak'),false)
    assert.equal(Buffer.from(page.nextCursor,'base64url').includes(Buffer.from('visibility-test')),false)
    const listed=await service.call({contractVersion:1,action:'task.list',scope:{projectId},input:{limit:1}},'public-reader',peer('public-reader',false)) as TaskListPage
    assert.equal(listed.tasks[0].readSequence,2,'list freshness uses the same public projection as the detail view')
    assert.deepEqual(listed.tasks[0].summary,{activeRequiredNodeCount:1,completedRequiredNodeCount:0,notApplicableRequiredNodeCount:0,resultCount:0})
    await fixture.database.transaction(async tx=>{const seq=await sequence(tx,taskId,'member');await change(tx,taskId,seq,'member-only',{privateToken:'must-not-leak'},'owner','member')})
    const listedAfterPrivate=await service.call({contractVersion:1,action:'task.list',scope:{projectId},input:{limit:1}},'public-reader',peer('public-reader',false)) as TaskListPage
    assert.deepEqual(listedAfterPrivate,listed,'private changes alter neither public counts nor the projected sequence')
    const publicView=await service.call({contractVersion:1,action:'task.view.get',scope:{projectId,taskId}},'public-reader',peer('public-reader',false)) as TaskView
    assert.deepEqual(publicView.summary,listedAfterPrivate.tasks[0].summary)
    assert.equal(publicView.readSequence,listedAfterPrivate.tasks[0].readSequence,'detail summary shares the public sequence projection')
    const memberList=await service.call({contractVersion:1,action:'task.list',scope:{projectId},input:{limit:1}},'owner',peer('owner',true)) as TaskListPage
    assert.equal(memberList.tasks[0].readSequence,8)
    assert.equal(JSON.stringify(listedAfterPrivate).includes('must-not-leak'),false)
    const empty=await service.call({contractVersion:1,action:'task.changes.list',scope:{projectId,taskId},input:{cursor:page.nextCursor,limit:1}},'public-reader',peer('public-reader',false)) as {changes:unknown[];nextCursor:string;hasMore:boolean;readSequence:number}
    assert.deepEqual(empty.changes,[]);assert.equal(empty.hasMore,false);assert.equal(empty.readSequence,2)
    assert.equal(empty.nextCursor.length,page.nextCursor.length)
  } finally { await fixture.close() }
})

caseTest('analysis completion and flow refinement serialize exact revision confirmations without losing history', {category:'unit',reason:'Checks the task row lock, node basis and operation receipt invariants under simultaneous completion/refinement transactions, including stale retries and unauthorized writes.',timeout:60000}, async () => {
  const { TaskKernelService } = await import('../../../domain/team-collaboration/src/service/task-kernel.js')
  const fixture=await startTeamCollabDatabase(), taskId=randomUUID(), projectId=`analysis-${taskId}`,teamId=projectId
  const configuration=await configuredTaskFixture(fixture.database,teamId),service=new TaskKernelService(fixture.database)
  const peer=(subject:string)=>async(component:string,raw:unknown)=>{
    const command=raw as any
    if(component==='account-access-server' && command.action==='lookup-employees')return command.userIds.map((id:string)=>({id,username:id}))
    if(command.action==='project.access.resolve')return {contractVersion:1,subject,projectId,projectRevision:1,teamId,membershipRevision:1,businessOwnerId:'owner',visibility:'team',access:'member',rolesRevision:0,roleIds:subject==='owner'?['owner']:['member'],capabilities:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:true,manage:subject==='owner',loadContext:true}}
    if(command.action==='project.members.check')return {contractVersion:1,subject,projectId,projectRevision:1,membershipRevision:1,members:command.memberIds.map((userId:string)=>({userId,eligible:true}))}
    if(command.action==='project.blueprint.get')return {contractVersion:1,subject,projectId,blueprint:null,permissions:{read:true,publish:false}}
    if(component==='collaboration-workflow-server')return configuration.peer(raw)
    throw new Error('unexpected analysis dependency')
  }
  const scope={projectId,taskId},call=(action:string,input:Record<string,unknown>={},subject='owner')=>service.call({contractVersion:1,action,scope,...input,...(typeof input.operationId==='string'?{operationId:taskId+'-'+input.operationId}:{})},subject,peer(subject))
  const view=()=>call('task.view.get') as Promise<TaskView>
  try {
    await call('task.create',{operationId:'create',input:configuration.prepare(taskId,{title:'分析与并行',goal:'交付前后端',scope:'隔离测试',completionCriteria:'汇合验证通过',flow:{nodes:[{nodeId:'analysis',nodeType:'task-analysis',title:'任务分析',required:true,ownerId:'owner'},{nodeId:'verify',title:'验证',required:true,ownerId:'owner'}],edges:[{from:'analysis',to:'verify',kind:'dependency'}]}})})
    let before=await view(),node=before.nodes.find(n=>n.nodeId==='analysis')!
    const expected={taskRevision:before.task.revision,nodeRevision:node.revision,roundId:node.round.roundId}
    await call('result.submit',{scope:{...scope,nodeId:node.nodeId},operationId:'result',input:{resultId:'analysis-result',roundId:node.round.roundId,text:'目标范围标准明确；前后端并行后汇合',requirementRevision:1,flowRevision:1}})
    const complete={scope:{...scope,nodeId:'analysis'},operationId:'complete',expected,input:{resultRefs:[{resultId:'analysis-result',version:1}],reason:'确认后续流',analysisConfirmation:{flowRevision:1}}}
    await assert.rejects(()=>call('node.complete',complete,'member'),/permission|owner/i)
    const candidate={nodes:[...before.flow.nodes,{nodeId:'frontend',title:'前端',required:true,ownerId:'owner',impact:'keep',join:'all'},{nodeId:'backend',title:'后端',required:true,ownerId:'owner',impact:'keep',join:'all'}],edges:[{id:'af',from:'analysis',to:'frontend',kind:'dependency'},{id:'ab',from:'analysis',to:'backend',kind:'dependency'},{id:'fv',from:'frontend',to:'verify',kind:'dependency'},{id:'bv',from:'backend',to:'verify',kind:'dependency'}],reason:'按分析细化',expectedNodes:before.nodes.map(n=>({nodeId:n.nodeId,nodeRevision:n.revision,roundId:n.round.roundId}))}
    const refine={operationId:'refine',expected:{taskRevision:before.task.revision},input:candidate}
    const outcomes=await Promise.allSettled([call('node.complete',complete),call('task.flow.apply',refine)])
    assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1,'exactly one competing basis can commit')
    before=await view();node=before.nodes.find(n=>n.nodeId==='analysis')!
    if(outcomes[0].status==='fulfilled') {
      assert.deepEqual(await call('node.complete',complete),outcomes[0].value,'retry recovers the exact committed receipt')
      await call('task.flow.apply',{...refine,operationId:'refine-current',expected:{taskRevision:before.task.revision},input:{...candidate,expectedNodes:before.nodes.map(n=>({nodeId:n.nodeId,nodeRevision:n.revision,roundId:n.round.roundId}))}})
    } else {
      await assert.rejects(()=>call('node.complete',{...complete,operationId:'stale-confirmation',expected:{taskRevision:before.task.revision,nodeRevision:node.revision,roundId:node.round.roundId}}),/后续流程已变化/)
      const fresh={...complete,operationId:'complete-current',expected:{taskRevision:before.task.revision,nodeRevision:node.revision,roundId:node.round.roundId},input:{...complete.input,analysisConfirmation:{flowRevision:before.task.flowRevision}}}
      const receipt=await call('node.complete',fresh);assert.deepEqual(await call('node.complete',fresh),receipt)
    }
    before=await view();assert.equal(before.flow.nodes.length,4);assert.equal(before.nodes.find(n=>n.nodeId==='analysis')!.round.state,'completed')
    const basis=before.nodes.map(n=>({nodeId:n.nodeId,nodeRevision:n.revision,roundId:n.round.roundId}))
    await assert.rejects(()=>call('task.flow.apply',{operationId:'remove-analysis',expected:{taskRevision:before.task.revision},input:{nodes:before.flow.nodes.filter(n=>n.nodeId!=='analysis'),edges:before.flow.edges.filter(e=>e.from!=='analysis'),reason:'删除分析',expectedNodes:basis}}),/task-analysis/)
    await assert.rejects(()=>call('task.flow.apply',{operationId:'optional-analysis',expected:{taskRevision:before.task.revision},input:{nodes:before.flow.nodes.map(n=>n.nodeId==='analysis'?{...n,required:false}:n),edges:before.flow.edges,reason:'跳过分析',expectedNodes:basis}}),/task-analysis/)
    const rows=await fixture.database.query<{count:string}>("SELECT count(*) FROM task_kernel_content WHERE task_id=$1 AND kind='result'",[taskId]);assert.equal(Number(rows.rows[0].count),1)
    const history=await call('task.flow.get',{input:{revision:1}}) as any;assert.equal(history.flow.nodes.length,2)
  } finally {await fixture.close()}
})

for (const dialect of ['postgres', 'sqlite'] as const) {
  caseTest(`${dialect} team.delivery.summary aggregates projects, domains, bug rate, cycle time, time windows, linked sessions and auth boundaries`, {
    category: 'unit',
    reason: 'Verifies team.delivery.summary across PostgreSQL and SQLite with multi-project visibility filtering, domain/bug/cycle metrics, time bounds, session link aggregation, and explicit error propagation.',
    timeout: 60000,
  }, async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { pathToFileURL } = await import('node:url')
    const { portableConnection } = await import('../../../../framework/service/business-host/src/database/portable.js')
    const { defaultPluginDatabaseLimits, PluginDatabaseGateway } = await import('../../../../framework/service/business-host/src/database/plugin-database.js')
    const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
    const { builtinSkillGuidance } = await import('../../../domain/team-collaboration/src/service/releases/pack.js')
    const { loadPackedReleaseGuidance } = await import('../../support/team-collaboration/release-guidance-pack.js')
    const directory = await mkdtemp(join(tmpdir(), `team-delivery-${dialect}-`))
    const url = dialect === 'sqlite' ? 'sqlite://' + pathToFileURL(join(directory, 'main.db')).pathname : testPgOptions().url
    const pg = dialect === 'postgres' ? await startTeamCollabDatabase() : undefined
    const connection = pg ? undefined : portableConnection({ url }, defaultPluginDatabaseLimits)
    const gateway = pg?.gateway ?? new PluginDatabaseGateway(connection!.pool, defaultPluginDatabaseLimits, url)
    const carrier = observedTestContext(`team-delivery-${dialect}`)
    try {
      const schema = dialect === 'postgres' ? 'team_collaboration' : 'team_delivery_test'
      const db = databaseProxy(await gateway.provision('team-collaboration-server', schema), dialect, schema)
      await migrate(db)
      Object.assign(globalThis, {
        BUNDLE_VERSION: '1.0.0',
        TASK_DELIVERY_GUIDANCE: await builtinSkillGuidance('teams-collaboration'),
        RELEASE_TRACKING_GUIDANCE_BUNDLE: await loadPackedReleaseGuidance('1.0.0'),
      })
      const unexpectedStorage = async (): Promise<never> => { throw new Error('unexpected object storage call') }
      const objectStorage = {
        limits: { permissions: ['upload', 'download', 'stat'] as const, maxAccessTtlSeconds: 60 },
        createUploadAccess: unexpectedStorage,
        createDownloadAccess: unexpectedStorage,
        stat: unexpectedStorage,
        delete: unexpectedStorage,
      }
      const { default: setup } = await import('../../../domain/team-collaboration/src/service/index.js')
      let sessionPluginInstalled = true
      await setup(carrier.context, {
        database: db,
        dataDir: directory,
        objectStorage: objectStorage as never,
        hasPeerPlugin: id => id === 'session-management-server' ? sessionPluginInstalled : true,
      })
      const service = carrier.context.get('team-collaboration-server') as {
        call(input: unknown, principal?: { subject: string }, callPlugin?: (componentId: string, raw: unknown) => Promise<unknown>): Promise<unknown>
      }

      const runId = randomUUID()
      const teamA = `team-a-${runId}`
      const teamB = `team-b-${runId}`
      const proj1 = `proj-1-${runId}`
      const proj2 = `proj-2-${runId}`
      const projDenied = `proj-denied-${runId}`
      const projOtherTeam = `proj-other-${runId}`

      const insertTask = async (spec: {
        id: string
        projectId: string
        displayKey?: string | null
        title: string
        status: 'not-started' | 'in-progress' | 'completed' | 'cancelled'
        typeKey: string
        primaryDomain?: string | null
        purpose?: 'ordinary' | 'template-trial'
        sourceSync?: boolean
        sourceHistory?: boolean
        started?: boolean
        createdAt: string
        updatedAt: string
        completedDecisionAt?: string
        ownerId?: string
      }) => {
        const decisionId = spec.completedDecisionAt ? `dec-${spec.id}` : null
        const templateRef = spec.purpose === 'template-trial' ? JSON.stringify({ id: 'tpl', version: '1', manifestSha256: 'a'.repeat(64), nodeMapping: [] }) : null
        await runSql(
          db,
          `INSERT INTO ${tableName(db, 'task_kernel_tasks')}(
            id, project_id, display_key, title, owner_id, purpose, type_key, type_name, template_ref,
            revision, requirement_revision, flow_revision, cycle, status, started, active_decision_id,
            created_by, created_at, updated_at, source_history, source_sync, primary_domain
          ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,1,1,1,1,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
          [
            spec.id,
            spec.projectId,
            spec.displayKey ?? spec.id,
            spec.title,
            spec.ownerId ?? 'owner',
            spec.purpose ?? 'ordinary',
            spec.typeKey,
            spec.typeKey === 'bug' ? '缺陷' : '普通任务',
            templateRef,
            spec.status,
            spec.started ?? (spec.status !== 'not-started'),
            decisionId,
            'owner',
            spec.createdAt,
            spec.updatedAt,
            spec.sourceHistory ?? false,
            spec.sourceSync ?? false,
            spec.primaryDomain ?? null,
          ],
        )
        if (decisionId && spec.completedDecisionAt) {
          await runSql(
            db,
            `INSERT INTO ${tableName(db, 'task_kernel_decisions')}(
              task_id, id, kind, cycle, active, body, actor_id, created_sequence, created_at
            ) VALUES($1,$2,'task-complete',1,true,$3,'owner',2,$4)`,
            [spec.id, decisionId, JSON.stringify({ cycle: 1 }), spec.completedDecisionAt],
          )
        }
      }

      const t1 = `task-1-${runId}`
      const t2 = `task-2-${runId}`
      const t3 = `task-3-${runId}`
      const t4 = `task-4-${runId}`
      const t5 = `task-5-${runId}`
      const t6 = `task-6-${runId}`
      const tTrial = `task-trial-${runId}`
      const tHist = `task-hist-${runId}`
      const tDenied = `task-denied-${runId}`
      const tOther = `task-other-${runId}`

      await insertTask({
        id: t1,
        projectId: proj1,
        title: 'Auth bug fix',
        status: 'completed',
        typeKey: 'bug',
        primaryDomain: 'auth',
        ownerId: 'alice',
        createdAt: '2026-01-10T00:00:00.000Z',
        updatedAt: '2026-01-12T00:00:00.000Z',
        completedDecisionAt: '2026-01-10T06:00:00.000Z',
      })
      await insertTask({
        id: t2,
        projectId: proj1,
        title: 'Auth feature',
        status: 'completed',
        typeKey: 'feature',
        primaryDomain: 'auth',
        createdAt: '2026-01-11T00:00:00.000Z',
        updatedAt: '2026-01-11T10:00:00.000Z',
      })
      await insertTask({
        id: t3,
        projectId: proj1,
        title: 'Auth active work',
        status: 'in-progress',
        typeKey: 'feature',
        primaryDomain: 'auth',
        createdAt: '2026-01-12T00:00:00.000Z',
        updatedAt: '2026-01-13T00:00:00.000Z',
      })
      await insertTask({
        id: t4,
        projectId: proj2,
        title: 'Billing bug',
        status: 'not-started',
        typeKey: 'bug',
        primaryDomain: null,
        createdAt: '2026-01-14T00:00:00.000Z',
        updatedAt: '2026-01-14T12:00:00.000Z',
      })
      await insertTask({
        id: t5,
        projectId: proj2,
        title: 'Empty domain completed',
        status: 'completed',
        typeKey: 'default',
        primaryDomain: '   ',
        createdAt: '2026-01-15T00:00:00.000Z',
        updatedAt: '2026-01-16T00:00:00.000Z',
      })
      await insertTask({
        id: t6,
        projectId: proj2,
        title: 'Early cancelled task',
        status: 'cancelled',
        typeKey: 'default',
        primaryDomain: 'billing',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      })
      await insertTask({
        id: tTrial,
        projectId: proj1,
        title: 'Template trial excluded',
        status: 'completed',
        typeKey: 'bug',
        primaryDomain: 'auth',
        purpose: 'template-trial',
        createdAt: '2026-01-12T00:00:00.000Z',
        updatedAt: '2026-01-12T02:00:00.000Z',
      })
      await insertTask({
        id: tHist,
        projectId: proj1,
        title: 'Historical sync excluded',
        status: 'not-started',
        typeKey: 'bug',
        primaryDomain: 'auth',
        sourceSync: true,
        sourceHistory: true,
        started: false,
        createdAt: '2026-01-12T00:00:00.000Z',
        updatedAt: '2026-01-12T02:00:00.000Z',
      })
      await insertTask({
        id: tDenied,
        projectId: projDenied,
        title: 'No read access excluded',
        status: 'completed',
        typeKey: 'bug',
        primaryDomain: 'secret',
        createdAt: '2026-01-12T00:00:00.000Z',
        updatedAt: '2026-01-12T05:00:00.000Z',
      })
      await insertTask({
        id: tOther,
        projectId: projOtherTeam,
        title: 'Other team excluded',
        status: 'completed',
        typeKey: 'bug',
        primaryDomain: 'foreign',
        ownerId: 'alice',
        createdAt: '2026-01-12T00:00:00.000Z',
        updatedAt: '2026-01-12T05:00:00.000Z',
      })

      const projectListItems = [
        { contractVersion: 1, subject: 'alice', project: { projectId: proj1, name: 'Project One', teamId: teamA }, permissions: { read: true, write: true } },
        { contractVersion: 1, subject: 'alice', project: { projectId: proj2, name: 'Project Two', teamId: teamA }, permissions: { read: true, write: false } },
        { contractVersion: 1, subject: 'alice', project: { projectId: projDenied, name: 'Denied Project', teamId: teamA }, permissions: { read: false, write: false } },
        { contractVersion: 1, subject: 'alice', project: { projectId: projOtherTeam, name: 'Other Team Project', teamId: teamB }, permissions: { read: true, write: true } },
      ]
      const taskSessions = new Map<string, string[]>([
        [t1, ['sess-b', 'sess-a', 'sess-a']],
        [t5, ['sess-c']],
      ])
      const peer = (options?: { empty?: boolean; failProjects?: boolean }) => async (componentId: string, raw: unknown) => {
        const cmd = raw as { action?: string; teamId?: string; projectId?: string; taskId?: string }
        if (componentId === 'project-management-server' && cmd.action === 'project.list') {
          if (options?.failProjects) throw Object.assign(new Error('project service down'), { status: 503 })
          return { contractVersion: 1, projects: options?.empty ? [] : projectListItems }
        }
        if (componentId === 'session-management-server' && cmd.action === 'project-session.references.for-task') {
          const ids = taskSessions.get(cmd.taskId ?? '') ?? []
          return {
            projectId: cmd.projectId,
            taskId: cmd.taskId,
            references: ids.map((sessionId, idx) => ({
              referenceId: `ref-${idx}`,
              projectId: cmd.projectId,
              sessionId,
              taskId: cmd.taskId,
              linkId: `link-${idx}`,
              createdBy: 'alice',
              createdAt: '2026-01-12T00:00:00.000Z',
            })),
          }
        }
        throw new Error(`unexpected peer call ${componentId}:${cmd.action}`)
      }

      const full = await service.call(
        { action: 'team.delivery.summary', teamId: teamA },
        { subject: 'alice' },
        peer(),
      ) as import('../../../domain/team-collaboration/src/contract.js').TeamDeliverySummaryResponse

      assert.equal(full.contractVersion, 1)
      assert.equal(full.teamId, teamA)
      assert.equal(full.from, undefined)
      assert.equal(full.to, undefined)
      assert.deepEqual(full.projects, [
        { projectId: proj1, name: 'Project One', total: 3, completed: 2, inProgress: 1, notStarted: 0, cancelled: 0, bugCount: 1 },
        { projectId: proj2, name: 'Project Two', total: 3, completed: 1, inProgress: 0, notStarted: 1, cancelled: 1, bugCount: 1 },
      ])
      assert.deepEqual(full.totals, {
        total: 6,
        completed: 3,
        inProgress: 1,
        notStarted: 1,
        cancelled: 1,
        bugCount: 2,
        bugRate: 0.3333,
        medianCycleHours: 10,
      })
      assert.deepEqual(full.byDomain, [
        { domainKey: 'auth', total: 3, completed: 2, inProgress: 1, notStarted: 0, cancelled: 0, bugCount: 1, bugRate: 0.3333, medianCycleHours: 8 },
        { domainKey: 'unassigned', total: 2, completed: 1, inProgress: 0, notStarted: 1, cancelled: 0, bugCount: 1, bugRate: 0.5, medianCycleHours: 24 },
        { domainKey: 'billing', total: 1, completed: 0, inProgress: 0, notStarted: 0, cancelled: 1, bugCount: 0, bugRate: 0, medianCycleHours: null },
      ])
      assert.deepEqual(full.linkedSessions, [
        { taskId: t5, projectId: proj2, displayKey: t5, title: 'Empty domain completed', primaryDomain: null, status: 'completed', sessionIds: ['sess-c'] },
        { taskId: t1, projectId: proj1, displayKey: t1, title: 'Auth bug fix', primaryDomain: 'auth', status: 'completed', sessionIds: ['sess-a', 'sess-b'] },
      ])

      const windowed = await service.call(
        { action: 'team.delivery.summary', teamId: teamA, from: '2026-01-10T00:00:00Z', to: '2026-01-14T00:00:00Z' },
        { subject: 'alice' },
        peer(),
      ) as import('../../../domain/team-collaboration/src/contract.js').TeamDeliverySummaryResponse

      assert.equal(windowed.from, '2026-01-10T00:00:00Z')
      assert.equal(windowed.to, '2026-01-14T00:00:00Z')
      assert.deepEqual(windowed.totals, {
        total: 3,
        completed: 2,
        inProgress: 1,
        notStarted: 0,
        cancelled: 0,
        bugCount: 1,
        bugRate: 0.3333,
        medianCycleHours: 8,
      })
      assert.deepEqual(windowed.projects, [
        { projectId: proj1, name: 'Project One', total: 3, completed: 2, inProgress: 1, notStarted: 0, cancelled: 0, bugCount: 1 },
        { projectId: proj2, name: 'Project Two', total: 0, completed: 0, inProgress: 0, notStarted: 0, cancelled: 0, bugCount: 0 },
      ])
      assert.deepEqual(windowed.linkedSessions, [
        { taskId: t1, projectId: proj1, displayKey: t1, title: 'Auth bug fix', primaryDomain: 'auth', status: 'completed', sessionIds: ['sess-a', 'sess-b'] },
      ])

      sessionPluginInstalled = false
      const withoutSessionPlugin = await service.call(
        { action: 'team.delivery.summary', teamId: teamA },
        { subject: 'alice' },
        peer(),
      ) as import('../../../domain/team-collaboration/src/contract.js').TeamDeliverySummaryResponse
      assert.deepEqual(withoutSessionPlugin.linkedSessions, [])
      sessionPluginInstalled = true

      const mineTeamScoped = await service.call(
        { action: 'team.delivery.summary', teamId: teamA, mine: true },
        { subject: 'alice' },
        peer(),
      ) as import('../../../domain/team-collaboration/src/contract.js').TeamDeliverySummaryResponse
      assert.equal(mineTeamScoped.teamId, teamA)
      assert.equal(mineTeamScoped.totals.total, 1)
      assert.equal(mineTeamScoped.totals.completed, 1)
      assert.equal(mineTeamScoped.totals.bugCount, 1)
      assert.deepEqual(mineTeamScoped.byDomain.map(d => d.domainKey), ['auth'])

      const mineAllProjects = await service.call(
        { action: 'team.delivery.summary', mine: true },
        { subject: 'alice' },
        peer(),
      ) as import('../../../domain/team-collaboration/src/contract.js').TeamDeliverySummaryResponse
      assert.equal(mineAllProjects.teamId, '')
      assert.equal(mineAllProjects.totals.total, 2)
      assert.equal(mineAllProjects.totals.completed, 2)
      assert.equal(mineAllProjects.totals.bugCount, 2)
      assert.deepEqual(mineAllProjects.byDomain.map(d => d.domainKey).sort(), ['auth', 'foreign'])

      const emptySummary = await service.call(
        { action: 'team.delivery.summary', teamId: teamA },
        { subject: 'alice' },
        peer({ empty: true }),
      ) as import('../../../domain/team-collaboration/src/contract.js').TeamDeliverySummaryResponse
      assert.deepEqual(emptySummary, {
        contractVersion: 1,
        teamId: teamA,
        projects: [],
        totals: { total: 0, completed: 0, inProgress: 0, notStarted: 0, cancelled: 0, bugCount: 0, bugRate: 0, medianCycleHours: null },
        byDomain: [],
        linkedSessions: [],
      })

      await assert.rejects(
        service.call({ action: 'team.delivery.summary', teamId: teamA }, undefined, peer()),
        { status: 401 },
      )
      await assert.rejects(
        service.call({ action: 'team.delivery.summary', teamId: teamA }, { subject: 'alice' }, undefined),
        { status: 503 },
      )
      await assert.rejects(
        service.call({ action: 'team.delivery.summary', teamId: '' }, { subject: 'alice' }, peer()),
        { status: 400 },
      )
      await assert.rejects(
        service.call({ action: 'team.delivery.summary', teamId: teamA, from: '2026-01-15T00:00:00Z', to: '2026-01-10T00:00:00Z' }, { subject: 'alice' }, peer()),
        { status: 400 },
      )
      await assert.rejects(
        service.call({ action: 'team.delivery.summary', teamId: teamA }, { subject: 'alice' }, peer({ failProjects: true })),
        { status: 503 },
      )
    } finally {
      await carrier.context.fiber.dispose()
      await gateway.close()
      await connection?.close()
      await pg?.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
}
