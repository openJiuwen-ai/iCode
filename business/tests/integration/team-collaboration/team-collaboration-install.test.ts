// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ProjectTemplateStore, projectTemplateDdl } from '../../../domain/collaboration-workflow/src/service/project-templates.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { ServerBundleHost } from '../../../../framework/service/business-host/src/host/host.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import { singleAccountFixture } from '../../../../engineering/testing/service-pg.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { migrate } from '../../../domain/team-collaboration/src/service/migrate.js'
import { projectTemplateAdoptionMigration, taskConfigurationMigration } from '../../../domain/team-collaboration/src/service/task-configuration-migration.js'
import { taskDomainBindingMigration, taskKernelMigration, taskManagementV1Migration, taskTypeChangeMigration } from '../../../domain/team-collaboration/src/service/task-kernel-migration.js'
import { TaskConfigurationStore } from '../../../domain/team-collaboration/src/service/task-configuration-store.js'
import { TaskConfigurationService } from '../../../domain/team-collaboration/src/service/task-configuration.js'
import { prepareConfiguredTemplate, verifyConfigurationBasis } from '../../../domain/team-collaboration/src/service/task-kernel-configuration.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { builtinTaskTypeVersions, defaultTaskTypes } from '../../../domain/team-collaboration/contracts/default-task-types.js'
import {
  applyTeamCollaboration, callTeamCollab, createTeamCollabHost, TEAM_COLLAB_SCHEMA,
} from '../../support/team-collaboration/team-collaboration-fixture.js'

const MIGRATIONS = ['0001_init', '0002_pat_credentials', '0003_node_session_content', '0004_repo_sync_cursor', '0005_repo_identity_and_pass_pages', '0006_repo_connection_generation', '0007_workflow_node_created_at', '0008_handoff_invalidation', '0009_project_delivery', '0012_mission_resources', '0013_project_stage_work', '0014_task_kernel', '0015_task_sessions', '0016_task_materials', '0017_task_relations', '0018_task_sources', '0019_task_sync_items', '0020_task_sync_jobs', '0021_task_progress_scope', '0022_task_session_scope', '0023_task_configuration', '0024_task_type_change', '0025_task_session_sharing', '0026_retire_repo_tables_for_scm_platform', '0026_task_project_sessions', '0027_issue_link_repo_identity', '0027_task_session_preparations', '0028_task_material_deliverables', '0030_task_material_current_links', '0031_project_template_adoption', '0032_task_material_removal', '0033_task_management_v1', '0034_task_domain_binding', '0035_task_session_index_backfill', '0036_task_session_index_outbox', '0037_task_id_unified_display_key', '0038_retire_legacy_workspace_tables', 'f_0001_release_versions', 'f_0002_release_session_associations']
const TABLES = ['tasks', 'delivery_origins', 'delivery_operations', 'schema_migrations', 'project_works', 'project_work_operations', 'project_work_requests', 'task_kernel_tasks', 'task_kernel_nodes', 'task_session_links', 'task_kernel_material_versions', 'task_kernel_material_links', 'task_kernel_relations', 'task_kernel_source_links', 'task_sync_jobs', 'release_versions']
const RETIRED_REPO_TABLES = ['repo_connections', 'repo_credentials', 'repo_issues', 'repo_pull_requests', 'webhook_deliveries']
const RETIRED_WORKSPACE_TABLES = ['workspaces', 'workspace_members', 'workflow_nodes', 'workflow_edges', 'node_sessions', 'handoffs', 'task_events', 'escalations', 'notifications', 'delivery_repository_bindings']
const RETIRED_TABLES = [...RETIRED_REPO_TABLES, ...RETIRED_WORKSPACE_TABLES]

let root: string
let admin: Pool
let carrier: ReturnType<typeof observedTestContext>
let host: ServerBundleHost

caseTest('configuration migration preserves existing analysis tasks and their saved versions', { category: 'unit', reason: 'Checks the real PostgreSQL migration against an existing task and immutable historical records.' }, async () => {
  const schema = `legacy_type_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: fixture.admin.options.connectionString, max: 1, options: `-c search_path=${schema}` })
  try {
    for (const statement of taskKernelMigration.statements) await pool.query(statement)
    await pool.query("INSERT INTO task_kernel_tasks(id,project_id,title,owner_id,purpose,type_key,revision,requirement_revision,flow_revision,cycle,status,started,created_by) VALUES('old','project','旧分析','owner','ordinary','analysis',4,1,1,1,'in-progress',true,'owner')")
    await pool.query("INSERT INTO task_kernel_versions(task_id,kind,revision,body,actor_id) VALUES('old','requirement',1,$1::jsonb,'owner'),('old','flow',1,$2::jsonb,'owner'),('old','policy',1,$3::jsonb,'owner')", [JSON.stringify({ goal: '旧目标' }), JSON.stringify({ nodes: ['原节点'] }), JSON.stringify({ rules: '旧规则' })])
    const before = (await pool.query("SELECT kind,revision,body FROM task_kernel_versions WHERE task_id='old' ORDER BY kind")).rows
    for (const statement of [...taskConfigurationMigration.statements, ...taskTypeChangeMigration.statements]) await pool.query(statement)
    const task = (await pool.query("SELECT type_key,type_name,status,revision FROM task_kernel_tasks WHERE id='old'")).rows[0]
    checkpoint.deepEqual(task, { type_key: 'analysis', type_name: '需求分析', status: 'in-progress', revision: 4 })
    checkpoint.deepEqual((await pool.query("SELECT kind,revision,body FROM task_kernel_versions WHERE task_id='old' ORDER BY kind")).rows, before)
    checkpoint.equal((await pool.query('SELECT count(*)::int AS count FROM task_configuration_applications')).rows[0].count,0)
    const database:PluginDatabase={ dialect: 'postgres', schema,query:async <Row>(sql:string,params?:unknown[])=>{const result=await pool.query(sql,params);return {rows:result.rows as Row[],rowCount:result.rowCount}},transaction:async body=>{const client=await pool.connect();try{await client.query('BEGIN');const value=await body({ dialect: 'postgres', schema,query:async <Row>(sql:string,params?:unknown[])=>{const result=await client.query(sql,params);return {rows:result.rows as Row[],rowCount:result.rowCount}}});await client.query('COMMIT');return value}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}}}
    const store=new TaskConfigurationStore(database), names:Record<string,string>={default:'通用任务',feature:'功能开发',bug:'问题修复'}
    checkpoint.deepEqual(initialTaskTemplates.map(item => ({ id:item.typeKey, revision:item.revision, name:item.typeName, template:{ id:item.manifest.id, version:item.version, manifestSha256:item.manifest.manifestSha256 } })), defaultTaskTypes)
    const builtin = await store.effective('existing-team','project')
    checkpoint.equal(builtin.source,'builtin'); checkpoint.equal(builtin.entries.length,3)
    checkpoint.equal((await store.effective('existing-team','project')).entries.length,3)
    checkpoint.deepEqual((await pool.query("SELECT type_key,type_name,status,revision FROM task_kernel_tasks WHERE id='old'")).rows[0],task)
    checkpoint.deepEqual((await pool.query("SELECT kind,revision,body FROM task_kernel_versions WHERE task_id='old' ORDER BY kind")).rows,before)
  } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`) }
})

caseTest('project configurations remain isolated and pinned across definition updates', { category: 'unit', reason: 'Exercises atomic version and application persistence with real PostgreSQL, independent of service authorization.' }, async () => {
  const schema = `configuration_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: fixture.admin.options.connectionString, max: 2, options: `-c search_path=${schema}` })
  const database: PluginDatabase = { dialect: 'postgres', schema,
    async query<Row>(sql: string, params?: unknown[]) { const r = await pool.query(sql, params); return { rows: r.rows as Row[], rowCount: r.rowCount } },
    async transaction(body) { const client = await pool.connect(); try { await client.query('BEGIN'); const value = await body({ dialect: 'postgres', schema, async query<Row>(sql: string, params?: unknown[]) { const r = await client.query(sql, params); return { rows: r.rows as Row[], rowCount: r.rowCount } } }); await client.query('COMMIT'); return value } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() } },
  }
  try {
    for (const statement of [...taskKernelMigration.statements, ...taskConfigurationMigration.statements,...taskTypeChangeMigration.statements,...taskManagementV1Migration.statements,...taskDomainBindingMigration.statements,...projectTemplateAdoptionMigration.statements,...projectTemplateDdl]) await database.query(statement)
    const store = new TaskConfigurationStore(database), template = { id: 'template', version: '1.0.0', manifestSha256: 'a'.repeat(64) }
    checkpoint.deepEqual((await store.listTypes()).map(value => value.id).sort(), ['bug','default','feature'])
    const builtin = await store.effective('new-team', 'new-project')
    checkpoint.equal(builtin.source, 'builtin'); checkpoint.equal(builtin.entries.length, 3)
    checkpoint.deepEqual(builtin.entries.map(entry => [entry.typeId, entry.typeRevision, entry.template.version]), [['default',3,'3.0.0'],['feature',5,'3.0.0'],['bug',4,'3.0.0']])
    const legacy = builtinTaskTypeVersions.filter(item => item.revision === 1)
    for (const item of legacy) {
      await database.query("INSERT INTO task_configuration_types(id,owner_id,revision) VALUES($1,'builtin',1)", [item.id])
      await database.query("INSERT INTO task_configuration_type_versions(type_id,revision,name,description,template_ref,actor_id) VALUES($1,1,$2,'',$3::jsonb,'builtin')", [item.id,item.name,JSON.stringify(item.template)])
    }
    const storedBefore = (await database.query('SELECT * FROM task_configuration_type_versions ORDER BY type_id,revision')).rows
    checkpoint.deepEqual((await store.effective('new-team','unconfigured-with-old-types')).entries,builtin.entries)
    checkpoint.deepEqual((await store.listTypes()).filter(item => item.ownerId === 'builtin').map(item => [item.id,item.revision]),[['bug',4],['default',3],['feature',5]])
    for (const entry of builtin.entries) { const head = await store.readType(entry.typeId); checkpoint.equal(head.revision, entry.typeRevision); checkpoint.deepEqual(head.template, entry.template) }
    for (const item of builtinTaskTypeVersions) checkpoint.deepEqual((await store.readType(item.id,item.revision)).template,item.template)
    await checkpoint.rejects(store.readType('feature',6), /built-in task type version not found/)
    checkpoint.deepEqual((await database.query('SELECT * FROM task_configuration_type_versions ORDER BY type_id,revision')).rows,storedBefore)
    checkpoint.ok((await database.query<{revision:number}>('SELECT revision FROM task_configuration_types')).rows.every(item => item.revision === 1))
    const oldSelection = legacy.map(item => ({ typeId:item.id,typeRevision:item.revision,template:item.template }))
    for (const scopeId of ['pinned-old-a','pinned-old-b']) await store.replaceApplication('owner',`pin-${scopeId}`,{scopeKind:'project',scopeId,expectedRevision:0,inherited:false,entries:oldSelection})
    checkpoint.deepEqual((await store.effective('new-team','pinned-old-a')).entries.map(({typeId,typeRevision,template}) => ({typeId,typeRevision,template})),oldSelection.slice().sort((a,b) => a.typeId.localeCompare(b.typeId)))
    checkpoint.deepEqual((await store.application('project','pinned-old-b'))?.entries,oldSelection.slice().sort((a,b) => a.typeId.localeCompare(b.typeId)))
    checkpoint.deepEqual((await database.query('SELECT * FROM task_configuration_type_versions WHERE revision=1 ORDER BY type_id,revision')).rows,storedBefore)
    const currentSelection = builtin.entries.map(({typeId,typeRevision,template}) => ({typeId,typeRevision,template}))
    await store.replaceApplication('owner','upgrade-pinned-a',{scopeKind:'project',scopeId:'pinned-old-a',expectedRevision:1,inherited:false,entries:currentSelection})
    checkpoint.deepEqual((await store.effective('new-team','pinned-old-a')).entries.map(entry => [entry.typeId,entry.typeRevision,entry.template.version]),[['bug',4,'3.0.0'],['default',3,'3.0.0'],['feature',5,'3.0.0']])
    checkpoint.ok((await store.effective('new-team','pinned-old-b')).entries.every(entry => entry.typeRevision === 1 && entry.template.version === '1.0.0'))
    const originalFeature = legacy.find(item => item.id === 'feature')!
    await database.query("UPDATE task_configuration_type_versions SET template_ref=$1::jsonb WHERE type_id='feature' AND revision=1",[JSON.stringify({...originalFeature.template,manifestSha256:'f'.repeat(64)})])
    await checkpoint.rejects(store.readType('feature',1),/invalid stored built-in task type/)
    await checkpoint.rejects(store.readType('feature'),/invalid stored built-in task type/)
    await checkpoint.rejects(store.effective('new-team','pinned-old-b'),/invalid stored built-in task type/)
    await checkpoint.rejects(store.effective('new-team','unconfigured-with-old-types'),/invalid stored built-in task type/)
    await checkpoint.rejects(store.listTypes(),/invalid stored built-in task type/)
    await checkpoint.rejects(store.replaceApplication('owner','save-corrupt',{scopeKind:'project',scopeId:'must-not-save',expectedRevision:0,inherited:false,entries:oldSelection}),/invalid stored built-in task type/)
    checkpoint.equal(await store.application('project','must-not-save'),null)
    await database.query("UPDATE task_configuration_type_versions SET template_ref=$1::jsonb WHERE type_id='feature' AND revision=1",[JSON.stringify(originalFeature.template)])
    checkpoint.equal(await store.application('team','new-team'), null)
    const access = { teamId:'new-team' } as Parameters<typeof prepareConfiguredTemplate>[2]
    await checkpoint.rejects(prepareConfiguredTemplate(database, async (_component, raw) => { const request = raw as {template:{id:string;version:string}}; return {contractVersion:1,template:request.template,manifest:{manifestSha256:'f'.repeat(64),nodes:[],edges:[]}} }, access, 'new-project', 'bad-template', 'owner', {} as Parameters<typeof prepareConfiguredTemplate>[6]), /project template directory/)
    checkpoint.equal(await store.application('team','new-team'), null)
    const selection = builtin.entries.map(({typeId,typeRevision,template}) => ({typeId,typeRevision,template}))
    const save = { scopeKind:'project' as const, scopeId:'new-project', expectedRevision:0, inherited:false, entries:selection }
    const concurrent = await Promise.allSettled([store.replaceApplication('owner','first-save-a',save),store.replaceApplication('owner','first-save-b',save)])
    checkpoint.equal(concurrent.filter(result => result.status === 'fulfilled').length,1)
    checkpoint.equal(concurrent.filter(result => result.status === 'rejected').length,1)
    const prepared = { configuration:{teamId:'new-team',projectRevision:0,source:'builtin',type:builtin.entries[0]} } as Parameters<typeof verifyConfigurationBasis>[3]
    await checkpoint.rejects(database.transaction(tx => verifyConfigurationBasis(tx,database,'new-project',prepared)), /任务配置已退出/)
    checkpoint.equal((await store.effective('new-team','new-project')).source,'project')
    await store.replaceApplication('owner','disable-all',{...save,expectedRevision:1,entries:[]})
    checkpoint.deepEqual((await store.effective('new-team','new-project')).entries,[])
    const input = { id: 'custom', expectedRevision: 0, name: '初版', description: '', template }
    const first = await store.publishType('owner', 'publish-1', input)
    checkpoint.deepEqual(await store.publishType('owner', 'publish-1', input), first)
    await checkpoint.rejects(store.publishType('other', 'publish-2', { ...input, expectedRevision: 1 }), /only the definition owner/)
    const entry = { typeId: 'custom', typeRevision: 1, template }
    await store.replaceApplication('project-owner', 'existing-project-override', { scopeKind:'project', scopeId:'standalone-project', expectedRevision:0, inherited:false, entries:[entry] })
    checkpoint.equal((await store.effective('unconfigured-team', 'standalone-project')).source, 'project')
    checkpoint.equal((await store.effective('unconfigured-team', 'standalone-project')).entries[0].name, '初版')
    const project = { scopeKind:'project' as const, scopeId:'project-a', expectedRevision:0, inherited:false, entries:[entry] }
    await store.replaceApplication('project-owner', 'apply-a', project)
    await store.replaceApplication('other-owner', 'apply-b', { ...project, scopeId:'project-b' })
    await store.publishType('owner', 'publish-3', { ...input, expectedRevision:1, name:'新版' })
    checkpoint.equal((await store.effective('team-a','project-a')).entries[0].name,'初版')
    await store.replaceApplication('project-owner', 'update-a', { ...project, expectedRevision:1, entries:[{ ...entry, typeRevision:2 }] })
    checkpoint.equal((await store.effective('team-a','project-a')).entries[0].name,'新版')
    checkpoint.equal((await store.effective('team-a','project-b')).entries[0].name,'初版')
    await checkpoint.rejects(store.replaceApplication('project-owner','restore', { ...project, expectedRevision:2, inherited:true, entries:[] }), /only project applications/)
    await database.query("INSERT INTO task_configuration_applications(scope_kind,scope_id,revision,inherited,actor_id) VALUES('team','legacy-team',1,false,'owner')")
    checkpoint.equal((await store.effective('legacy-team','unconfigured-project')).source,'builtin')
    checkpoint.equal((await store.effective('legacy-team','project-a')).entries[0].name,'新版')
    checkpoint.equal((await database.query("SELECT revision FROM task_configuration_applications WHERE scope_kind='team' AND scope_id='legacy-team'")).rows.length,1)
    await database.query("INSERT INTO task_configuration_applications(scope_kind,scope_id,revision,inherited,actor_id) VALUES('project','legacy-project',3,true,'owner')")
    checkpoint.equal((await store.effective('legacy-team','legacy-project')).source,'builtin')
    const oldProject = await store.application('project','legacy-project')
    checkpoint.equal(oldProject?.revision,3); checkpoint.equal(oldProject?.entries.length,3)
    await database.query("INSERT INTO task_configuration_application_entries(scope_kind,scope_id,type_id,type_revision,template_ref) VALUES('project','legacy-project',$1,$2,$3::jsonb)",[entry.typeId,entry.typeRevision,JSON.stringify(entry.template)])
    await checkpoint.rejects(store.effective('legacy-team','legacy-project'), /invalid stored inherited configuration/)
    await checkpoint.rejects(store.application('project','legacy-project'), /invalid stored inherited configuration/)
    await database.query("DELETE FROM task_configuration_application_entries WHERE scope_kind='project' AND scope_id='legacy-project'")
    await store.replaceApplication('owner','legacy-project-save',{scopeKind:'project',scopeId:'legacy-project',expectedRevision:3,inherited:false,entries:[]})
    checkpoint.deepEqual((await store.effective('legacy-team','legacy-project')).entries,[])
    const service=new TaskConfigurationService(database),provider=new ProjectTemplateStore(database)
    let member=true,teamOwnerActive=true,providerCalls=0
    const peer=(subject:string):import('../../../../framework/shared/plugin-contracts/calls.js').CallBusinessPlugin=>async(component,raw)=>{
      const request=raw as any
      if(!member)throw Object.assign(Error('project access revoked'),{status:403})
      if(component==='project-management-server')return {contractVersion:1,subject,projectId:request.projectId,projectRevision:1,teamId:'team-a',membershipRevision:1,businessOwnerId:'project-owner',visibility:'team',access:'member',rolesRevision:0,roleIds:subject==='project-owner'?['owner']:['member'],capabilities:subject==='project-owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'],permissions:{read:true,contribute:true,manage:subject==='project-owner',loadContext:true}}
      if(component==='team-groups-server')return {revision:1,allowed:subject==='team-owner'&&teamOwnerActive,role:subject==='team-owner'&&teamOwnerActive?'owner':'member'}
      if(component==='collaboration-workflow-server'&&request.action==='project.template.list'){providerCalls++;return {...await provider.list(request.projectId,subject),permissions:{manage:subject==='project-owner'||subject==='team-owner'&&teamOwnerActive}}}
      throw Error('unexpected peer')
    }
    const command={contractVersion:1,action:'task.configuration.effective',projectId:'project-a'}
    const effective=await service.effective(command,'member',peer('member')) as any
    checkpoint.equal(effective.model,'project-templates');checkpoint.equal(effective.templates.length,3);checkpoint.equal(effective.migrationRequired,true)
    checkpoint.deepEqual(effective.entries.map((item:any)=>item.typeId),effective.templates.map((item:any)=>item.id));checkpoint.equal(effective.defaultTemplateId,'feature')
    const publicPeer:import('../../../../framework/shared/plugin-contracts/calls.js').CallBusinessPlugin=async(component,raw)=>{checkpoint.equal(component,'project-management-server');const request=raw as any;return {contractVersion:1,subject:'public',projectId:request.projectId,projectRevision:1,teamId:'team-a',membershipRevision:0,businessOwnerId:'project-owner',visibility:'public',access:'public',rolesRevision:0,roleIds:[],capabilities:[],permissions:{read:true,contribute:false,manage:false,loadContext:false}}}
    const publicResult=await service.effective(command,'public',publicPeer) as any
    checkpoint.deepEqual(publicResult.templates,[]);checkpoint.deepEqual(publicResult.entries,[])
    providerCalls=0;await service.effective({...command,projectId:'project-many'},'member',peer('member'));checkpoint.equal(providerCalls,1,'one bounded provider directory replaces per-type reads')
    member=false;await checkpoint.rejects(service.effective(command,'member',peer('member')),/access revoked/);member=true
    const retired={contractVersion:1,action:'task.configuration.type.publish',scope:{teamId:'team-a',projectId:'project-a'},operationId:'retired',input:{...input,id:'custom-b'}}
    await checkpoint.rejects(service.call(retired,'project-owner',peer('project-owner')),(error:any)=>error.code==='configuration-retired')
    const adopt={contractVersion:1,action:'task.configuration.project.adopt',scope:{teamId:'team-a',projectId:'project-a'},operationId:'adopt',input:{expectedRevision:effective.legacyRevision,catalogDigest:effective.catalogDigest}}
    await checkpoint.rejects(service.call(adopt,'member',peer('member')),(error:any)=>error.status===403)
    const receipt=await service.call(adopt,'team-owner',peer('team-owner'));checkpoint.deepEqual(await service.call(adopt,'team-owner',peer('team-owner')),receipt)
    checkpoint.equal((await service.effective(command,'member',peer('member')) as any).migrationRequired,false)
    checkpoint.equal((await store.application('project','project-a'))?.revision,2,'adoption preserves the archived application')
    teamOwnerActive=false;await checkpoint.rejects(service.call({...adopt,operationId:'former-owner'},'team-owner',peer('team-owner')),(error:any)=>error.status===403)
    const reviewed=await Promise.all(['concurrent-a','concurrent-b'].map(projectId=>service.effective({...command,projectId},'project-owner',peer('project-owner')) as Promise<any>))
    const concurrentAdoptions=await Promise.allSettled(reviewed.map(configuration=>service.call({...adopt,scope:{teamId:'team-a',projectId:configuration.projectId},operationId:'cross-project-operation',input:{expectedRevision:0,catalogDigest:configuration.catalogDigest}},'project-owner',peer('project-owner'))))
    checkpoint.equal(concurrentAdoptions.filter(result=>result.status==='fulfilled').length,1)
    checkpoint.equal(concurrentAdoptions.filter(result=>result.status==='rejected'&&result.reason.status===409&&result.reason.code==='operation-conflict').length,1)
    checkpoint.equal((await database.query<{count:number}>("SELECT count(*)::int AS count FROM task_configuration_project_adoptions WHERE project_id IN ('concurrent-a','concurrent-b')")).rows[0].count,1,'the conflicting project adoption rolls back completely')
    await checkpoint.rejects(store.replaceApplication('project-owner','stale', project), /application revision changed/)
    await checkpoint.rejects(store.replaceApplication('project-owner','apply-a', { ...project, entries:[] }), /operation ID was used/)
    await database.query("UPDATE task_configuration_type_versions SET name='损坏' WHERE type_id='default' AND revision=1")
    await checkpoint.rejects(store.effective('fresh-team','fresh-project'), /invalid stored built-in task type/)
    await checkpoint.rejects(store.listTypes(), /invalid stored built-in task type/)
  } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`) }
})

let fixture: Awaited<ReturnType<typeof singleAccountFixture>>
let hostPool: Pool
caseTest.before(async () => {
  fixture = await singleAccountFixture()
  admin = fixture.admin
  hostPool = new Pool({ connectionString: fixture.pg.url })
  root = await mkdtemp(join(realpathSync(tmpdir()), 'icode-team-collab-install-'))
  const artifactBytes = Buffer.from(JSON.stringify(await packTeamCollaborationService('1.0.0', join(root, 'team-collaboration.json'))))
  carrier = observedTestContext('team-collaboration-install-test')
  host = createTeamCollabHost(carrier.context, {
    dataDir: join(root, 'host'),
    database: { gateway: new PluginDatabaseGateway(hostPool, defaultPluginDatabaseLimits, fixture.pg.url) },
  })
  await applyTeamCollaboration(host, artifactBytes)
})

caseTest.after(async () => {
  await host?.close()
  await carrier?.context.fiber.dispose()
  await hostPool?.end()
  await fixture?.close()
  await rm(root, { recursive: true, force: true })
})

caseTest('a first install migrates under one ordinary account without pgcrypto', { category: 'unit', reason: '通过宿主加载真实插件，验证普通账号可建 schema 并完成迁移。' }, async () => {
  const schema = await admin.query<{ owner: string }>('SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1', [TEAM_COLLAB_SCHEMA])
  checkpoint.equal(schema.rows[0]?.owner, fixture.name, 'schema 由宿主供给且属主是运行账号')
  const privileges = await admin.query<{ superuser: boolean; createdb: boolean; db_create: boolean; schema_create: boolean }>(
    `SELECT r.rolsuper AS superuser, r.rolcreatedb AS createdb,
            has_database_privilege(r.rolname, current_database(), 'CREATE') AS db_create,
            has_schema_privilege(r.rolname, $2, 'CREATE') AS schema_create
       FROM pg_roles r WHERE r.rolname = $1`,
    [fixture.name, TEAM_COLLAB_SCHEMA],
  )
  checkpoint.deepEqual(privileges.rows[0], { superuser: false, createdb: false, db_create: true, schema_create: true },
    '普通账号拥有目标数据库 CREATE 权限')

  const migrations = await admin.query<{ version: string }>(`SELECT version FROM ${TEAM_COLLAB_SCHEMA}.schema_migrations ORDER BY version`)
  checkpoint.deepEqual(migrations.rows.map(row => row.version), MIGRATIONS, '首次安装一次跑完全部迁移')
  const tables = await admin.query<{ table_name: string }>('SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [TEAM_COLLAB_SCHEMA])
  const present = new Set(tables.rows.map(row => row.table_name))
  checkpoint.deepEqual(TABLES.filter(table => !present.has(table)), [], '迁移建出全部业务表')
  checkpoint.deepEqual(RETIRED_TABLES.filter(table => present.has(table)), [], '退役迁移由运行账号执行后，仓库侧旧表不复存在')
  const owned = await admin.query<{ owner: string }>(
    `SELECT DISTINCT pg_get_userbyid(c.relowner) AS owner FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1`,
    [TEAM_COLLAB_SCHEMA],
  )
  checkpoint.deepEqual(owned.rows.map(row => row.owner), [fixture.name], '业务表由运行账号自建（不是由宿主管理员代建）')

  const extensions = await admin.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'pgcrypto' AND n.nspname = $1`,
    [TEAM_COLLAB_SCHEMA],
  )
  checkpoint.equal(extensions.rows[0].count, 0, '迁移不创建 pgcrypto（gen_random_uuid 是 PG13+ 内核函数）')

  checkpoint.deepEqual(await callTeamCollab(host, { action: 'status' }, 'mock-u1'), { available: true, version: '1.0.0', userId: 'mock-u1' }, '首次安装后 status 往返可用')
  checkpoint.deepEqual(await host.managementSnapshot('team-collaboration-server'), { tasks: 0 }, '管理快照读取活跃 task_kernel_tasks 表')
  await checkpoint.rejects(callTeamCollab(host, { action: 'workspace.create', name: '首次安装工作区' }, 'mock-u1'), (error: { status?: number }) => error.status === 400, '已移除的旧工作区命令显式返回 400')
  const generated = await admin.query<{ id: string }>('SELECT gen_random_uuid()::text AS id')
  checkpoint.match(generated.rows[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'gen_random_uuid() 内核函数生效（无 pgcrypto）')
})

caseTest('retiring legacy workspace tables drops workspace-scoped tables while preserving active task kernel and historical delivery rows', {
  category: 'unit', reason: '真实 PostgreSQL 上模拟 0037 存量库：带旧工作区表数据、历史 delivery 行与活跃 task_kernel_tasks 行。验证 0038 退役迁移清理全部旧工作区表与旧 tasks 遗留列/行，保留活跃任务内核与历史 delivery 记录，且再次迁移幂等。',
}, async () => {
  const schema = `collab_retire_ws_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: fixture.admin.options.connectionString, max: 2, options: `-c search_path=${schema}` })
  const database: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
    async query<Row>(sql: string, params?: unknown[]) {
      const result = await pool.query(sql, params)
      return { rows: result.rows as Row[], rowCount: result.rowCount }
    },
    async transaction(body) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await body({ dialect: 'postgres', schema: 'team_collaboration', async query<Row>(sql: string, params?: unknown[]) {
          const result = await client.query(sql, params)
          return { rows: result.rows as Row[], rowCount: result.rowCount }
        } })
        await client.query('COMMIT')
        return result
      } catch (error) { await client.query('ROLLBACK'); throw error }
      finally { client.release() }
    },
  }
  const RETIRE_WS = '0038_retire_legacy_workspace_tables'
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    await pool.query('INSERT INTO schema_migrations (version) VALUES ($1)', [RETIRE_WS])
    await migrate(database)
    const workspaceId = (await pool.query<{ id: string }>("INSERT INTO workspaces (name, created_by) VALUES ('legacy ws', 'owner') RETURNING id")).rows[0]!.id
    await pool.query("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, 'owner', 'project-owner')", [workspaceId])
    const legacyTaskId = (await pool.query<{ id: string }>("INSERT INTO tasks (workspace_id, title, status, linked_issue_number, linked_repo_external_id, biz_owner_user_id) VALUES ($1, 'legacy task', 'running', 12, '901', 'owner') RETURNING id", [workspaceId])).rows[0]!.id
    const nodeId = (await pool.query<{ id: string }>("INSERT INTO workflow_nodes (task_id, title, description, assignee_user_id, status, x, y) VALUES ($1, 'n1', '', 'owner', 'running', 0, 0) RETURNING id", [legacyTaskId])).rows[0]!.id
    await pool.query("INSERT INTO task_events (task_id, seq, kind, node_id, actor_id, payload) VALUES ($1, 1, 'task.created', $2, 'owner', '{}')", [legacyTaskId, nodeId])
    await pool.query("INSERT INTO notifications (recipient_user_id, kind, title, body, task_id, node_id) VALUES ('owner', 'assign', 'legacy', '', $1, $2)", [legacyTaskId, nodeId])
    await pool.query("INSERT INTO delivery_repository_bindings (project_id, revision, repository_id, repository_identity, workspace_id, repo_id, generation) VALUES ('p1', 1, 'r1', 'github.com/o/r', $1, 901, gen_random_uuid())", [workspaceId])

    const deliveryTaskId = randomUUID()
    const deliveryPayload = { contractVersion: 1, taskId: deliveryTaskId, projectId: 'p1', revision: 1 }
    await pool.query("INSERT INTO tasks (id, workspace_id, project_id, title, status, biz_owner_user_id, delivery) VALUES ($1, NULL, 'p1', 'historical delivery', 'done', 'owner', $2)", [deliveryTaskId, JSON.stringify(deliveryPayload)])
    await pool.query("INSERT INTO task_kernel_tasks (id, project_id, title, owner_id, purpose, type_key, revision, requirement_revision, flow_revision, cycle, status, started, created_by) VALUES ('tk-1', 'p1', '活跃内核任务', 'owner', 'ordinary', 'feature', 1, 1, 1, 1, 'in-progress', true, 'owner')")

    await pool.query('DELETE FROM schema_migrations WHERE version = $1', [RETIRE_WS])
    checkpoint.deepEqual(await migrate(database), [RETIRE_WS], '存量库上只应用旧工作区退役迁移')

    const remaining = await pool.query<{ table_name: string }>('SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[])', [schema, RETIRED_TABLES])
    checkpoint.deepEqual(remaining.rows, [], '全部仓库侧与旧工作区侧旧表均已移除')
    const taskColumns = await pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'tasks' AND column_name IN ('linked_issue_number', 'linked_repo_external_id')`, [schema])
    checkpoint.deepEqual(taskColumns.rows, [], 'tasks 上的旧工作区 issue 关联列已移除')
    const remainingTasks = await pool.query<{ id: string; delivery: unknown }>('SELECT id, delivery FROM tasks')
    checkpoint.deepEqual(remainingTasks.rows, [{ id: deliveryTaskId, delivery: deliveryPayload }], '旧工作区任务行已清理，历史 delivery 行原样保留')
    const kernelTasks = await pool.query<{ id: string; title: string }>('SELECT id, title FROM task_kernel_tasks')
    checkpoint.deepEqual(kernelTasks.rows, [{ id: 'tk-1', title: '活跃内核任务' }], '活跃 task_kernel_tasks 数据不受影响')
    checkpoint.deepEqual(await migrate(database), [], '再次迁移幂等不重复执行')
  } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`) }
})

for (const history of ['published', 'renumbered'] as const) {
  caseTest(`session migrations preserve ${history} installation receipts and existing links`, {
    category: 'unit', reason: 'Real PostgreSQL regression for MAIN duplicate-column failure and the already-published 1.2.0 ledger; migration SQL must never replay against existing session data.',
  }, async () => {
    const schema = `collab_session_history_${randomUUID().replaceAll('-', '')}`
    await admin.query(`CREATE SCHEMA ${schema}`)
    const pool = new Pool({ connectionString: fixture.admin.options.connectionString, max: 2, options: `-c search_path=${schema}` })
    const database: PluginDatabase = { dialect: 'postgres', schema: 'team_collaboration',
      async query<Row>(sql: string, params?: unknown[]) {
        const result = await pool.query(sql, params)
        return { rows: result.rows as Row[], rowCount: result.rowCount }
      },
      async transaction(body) {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const result = await body({ dialect: 'postgres', schema: 'team_collaboration', async query<Row>(sql: string, params?: unknown[]) {
            const result = await client.query(sql, params)
            return { rows: result.rows as Row[], rowCount: result.rowCount }
          } })
          await client.query('COMMIT')
          return result
        } catch (error) { await client.query('ROLLBACK'); throw error }
        finally { client.release() }
      },
    }
    const canonical = ['0026_task_project_sessions', '0027_task_session_preparations']
    const renumbered = ['0028_task_project_sessions', '0029_task_session_preparations']
    try {
      await migrate(database)
      for (let i = 0; i < canonical.length; i++) {
        await pool.query('UPDATE schema_migrations SET version = $1, applied_at = $2 WHERE version = ANY($3::text[])',
          [history === 'published' ? canonical[i] : renumbered[i], '2026-11-10T00:00:00Z', [canonical[i], renumbered[i]]])
      }
      await pool.query("INSERT INTO task_session_links(link_id,project_id,task_id,project_session_id) VALUES('existing-link','project','task','existing-session')")
      await pool.query("INSERT INTO task_project_forks(actor_id,request_id,project_id,request) VALUES('owner','existing-fork','project',$1::jsonb)", [JSON.stringify({ sessionId: 'existing-session' })])
      const links = (await pool.query('SELECT * FROM task_session_links')).rows
      const forks = (await pool.query('SELECT * FROM task_project_forks')).rows
      checkpoint.deepEqual(await migrate(database), [])
      const receipts = await pool.query<{ version: string; applied_at: Date }>('SELECT version,applied_at FROM schema_migrations WHERE version = ANY($1::text[]) ORDER BY version', [[...canonical, ...renumbered]])
      checkpoint.deepEqual(receipts.rows.map(row => [row.version, row.applied_at.toISOString()]), canonical.map(version => [version, '2026-11-10T00:00:00.000Z']))
      checkpoint.deepEqual((await pool.query('SELECT * FROM task_session_links')).rows, links)
      checkpoint.deepEqual((await pool.query('SELECT * FROM task_project_forks')).rows, forks)
      checkpoint.deepEqual(await migrate(database), [])
      await pool.query('INSERT INTO schema_migrations(version) VALUES($1)', [renumbered[0]])
      await checkpoint.rejects(migrate(database), /duplicate key/)
      checkpoint.equal((await pool.query('SELECT version FROM schema_migrations WHERE version = ANY($1::text[])', [[canonical[0], renumbered[0]]])).rowCount, 2)
      checkpoint.deepEqual((await pool.query('SELECT * FROM task_session_links')).rows, links)
    } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`) }
  })
}

caseTest('new Task installation preserves legacy records without synthesizing Mission or Task facts', {category:'unit',reason:'Runs the production migration against a previous-schema PostgreSQL fixture; legacy rows are left untouched and never become authoritative facts in the unified Task model.'},async()=>{
  const schema=`collab_mission_${randomUUID().replaceAll('-','')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool=new Pool({connectionString:fixture.admin.options.connectionString,max:2,options:`-c search_path=${schema}`})
  const database:PluginDatabase={ dialect: 'postgres', schema: 'team_collaboration',
    async query<Row>(sql:string,params?:unknown[]){const r=await pool.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}},
    async transaction(body){const client=await pool.connect();try{await client.query('BEGIN');const result=await body({ dialect: 'postgres', schema: 'team_collaboration',async query<Row>(sql:string,params?:unknown[]){const r=await client.query(sql,params);return {rows:r.rows as Row[],rowCount:r.rowCount}}});await client.query('COMMIT');return result}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}},
  }
  try {
    await migrate(database)
    const tables=await pool.query<{table_name:string}>("SELECT table_name FROM information_schema.tables WHERE table_schema=$1 AND (table_name='missions' OR table_name LIKE 'mission_%')",[schema])
    for(const {table_name} of tables.rows){if(!/^[a-z_]+$/.test(table_name))throw new Error('invalid fixture table');await pool.query(`DROP TABLE IF EXISTS ${table_name} CASCADE`)}
    await pool.query("DELETE FROM schema_migrations WHERE version='0012_mission_resources'")
    const taskId=randomUUID(),projectId='migration-project',createdAt='2026-10-20T00:00:00.000Z'
    const delivery={contractVersion:1,taskId,projectId,revision:7,agreement:{title:'Historical delivery',goal:'Keep original evidence',ownerId:'owner',participantIds:['member']},inputs:[],results:[{resultId:'historical-result',status:'confirmed',basis:{agreementRevision:1}}],sessions:[{associationId:'historical-work',attempts:[{requestId:'old-request'}]}],createdAt}
    await pool.query('INSERT INTO tasks(id,project_id,title,status,biz_owner_user_id,delivery) VALUES($1,$2,$3,$4,$5,$6)',[taskId,projectId,delivery.agreement.title,'done','owner',JSON.stringify(delivery)])
    await pool.query('INSERT INTO delivery_origins(provider,project_id,kind,origin_id,task_id,operation_id,actor_id,snapshot_digest,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',['requirement-intake-server',projectId,'candidate','historical-candidate',taskId,'historical-formation','owner','a'.repeat(64),JSON.stringify({history:'retained'})])
    checkpoint.deepEqual(await migrate(database),['0012_mission_resources'])
    checkpoint.deepEqual((await pool.query('SELECT delivery FROM tasks WHERE id=$1',[taskId])).rows[0].delivery,delivery)
    checkpoint.equal((await pool.query('SELECT count(*)::int AS count FROM missions')).rows[0].count,0)
    checkpoint.equal((await pool.query('SELECT count(*)::int AS count FROM mission_origins')).rows[0].count,0)
    checkpoint.equal((await pool.query('SELECT count(*)::int AS count FROM mission_changes')).rows[0].count,0)
    checkpoint.equal((await pool.query('SELECT count(*)::int AS count FROM task_kernel_tasks')).rows[0].count,0)
    checkpoint.deepEqual(await migrate(database),[])
  }finally{await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`)}
})
