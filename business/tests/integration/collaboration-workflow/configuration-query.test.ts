// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { seedLegacyWorkflow } from '../../support/configuration/legacy-workflow-fixture.js'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import Ajv from 'ajv'
import { checkpoint as assert, caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configurationQueryFixture } from '../../support/configuration/query-fixture.js'
import { collaborationCommands, executeWorkflowCli } from '../../../domain/collaboration-workflow/src/client/cli.js'
import { taskConfigurationCli, executeConfigurationCli, configurationCliCommand } from '../../../domain/team-collaboration/src/client/task-configuration-cli.js'
import { executeEnterpriseCli } from '../../../domain/enterprise-connections/src/client/cli.js'
import { executeReleaseCli } from '../../../domain/team-collaboration/src/client/releases/cli.js'
import { checkedTaskConfigurationCommand } from '../../../domain/team-collaboration/contracts/task-configuration.js'
import { checkedSharedTemplateCommand } from '../../../domain/collaboration-workflow/contracts/shared-templates.js'
import { checkedReleaseCommand } from '../../../domain/team-collaboration/src/shared/releases/validation.js'
import { checkedCommand as enterpriseCommand } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { definitionOf, workflowSource } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { ddl as connectionDdl, invokeEnterprise } from '../../../domain/enterprise-connections/src/service/store.js'
import { estimatedTokens } from '../../../../engineering/testing/agent-efficiency/metrics.js'

const context = JSON.stringify({ contractVersion: 1, componentId: 'collaboration-workflow', scope: { projectId: 'project-a' }, authority: { subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, source: { sessionId: 'native', cwd: '/work', owner: { adapterId: 'chrys', instanceId: '/icode', environment: 'local' } }, locator: { requestId: 'query', componentId: 'collaboration-workflow' } })
const io = (call: Parameters<typeof executeWorkflowCli>[2]['call']) => ({ source: async () => { throw new Error('read must not load source files') }, json: async () => { throw new Error('read must not load local JSON') }, call })

flowTest('template directory and two-template comparison read bounded fixed versions without query writes', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const fixture = await configurationQueryFixture(); t.after(() => fixture.close())
  const check = (action: string, body: (a: Assertions) => Promise<void>) => observedOperation(flow, () => fixture.observed.records, { name: `collaboration-workflow.${action}`, componentId: 'collaboration-workflow-server', terminal: 'ok' }, body)
  const spec = JSON.parse(await readFile(new URL('../../../../engineering/testing/agent-efficiency/scenarios.json', import.meta.url), 'utf8'))
  fixture.resetCounts()
  let templates: Array<{ template: { id: string; version: string } }> = []
  await check('shared.template.list', async (a: Assertions) => {
    const result = await executeWorkflowCli('cli.shared-templates', { limit: 20, versions: 'current', context }, io(fixture.workflow))
    a.equal(result.status, 'ok')
    if (result.status !== 'ok') throw new Error('Directory query failed')
    templates = (result.value as { templates: typeof templates }).templates
    a.ok(templates.length >= 2)
    a.equal(fixture.calls.length, spec.scenarios.find((item: { id: string }) => item.id === 'template-list').businessCalls[1])
  })
  for (const fixed of templates.slice(0, 2)) await check('shared.template.read', async (a: Assertions) => {
    const result = await executeWorkflowCli('cli.shared-template-read', { template: fixed.template.id, version: fixed.template.version, context }, io(fixture.workflow))
    a.equal(result.status, 'ok')
    if (result.status !== 'ok') throw new Error('Fixed template read failed')
    const value = result.value as { template: { id: string; version: string }; source: string; manifest: { nodes: unknown[]; edges: unknown[] } }
    a.deepEqual(value.template, fixed.template)
    const validated = validateSource(value.source)
    a.equal(validated.valid, true)
    if (!validated.valid) throw new Error('Fixed template source is invalid')
    a.deepEqual(value.manifest.nodes, validated.manifest?.nodes)
    a.deepEqual(value.manifest.edges, validated.manifest?.edges)
    a.ok(value.manifest.nodes.length > 0)
    a.ok(fixture.sql.every(sql => /^\s*(SELECT|WITH)\b/i.test(sql)), 'directory and comparison cannot initialize, publish, or create tasks')
  })
})

caseTest('configuration unknown write retries the original operation without duplicating revisions or adoption', { category: 'unit', reason: 'Injects a lost response after the real Owner commit and verifies CLI unknown/idempotent replay against PostgreSQL; no model or production object is used.' }, async t => {
  const fixture = await configurationQueryFixture(); t.after(() => fixture.close())
  const effective=await fixture.effective({contractVersion:1,action:'task.configuration.effective',projectId:'project-a'}) as any
  const command={action:'task-configuration.cli.write' as const,values:{kind:'task.configuration.project.adopt',context,'operation-id':'unknown-original-operation',input:JSON.stringify({scope:{teamId:'team-a',projectId:'project-a'},input:{expectedRevision:effective.legacyRevision,catalogDigest:effective.catalogDigest}})}}
  const lost=await executeConfigurationCli(command,async input=>{await fixture.config(input);throw new Error('response lost after commit')})
  assert.equal(lost.status,'unknown')
  const replay=await executeConfigurationCli(command,fixture.config);assert.equal(replay.status,'ok')
  assert.deepEqual(await executeConfigurationCli(command,fixture.config),replay)
  assert.equal((await fixture.database.query('SELECT count(*)::int AS count FROM task_configuration_project_adoptions')).rows[0].count,1)
  assert.equal(fixture.calls.filter(action=>action==='task.create').length,0)

})

caseTest('configuration query parsers reject malformed paging before business calls and preserve bound identities', { category: 'unit', reason: 'Exercises the owner CLI/contract inputs, not model behavior or a full user transaction.' }, async () => {
  for (const fields of [{ limit: 0 }, { limit: 51 }, { offset: -1 }, { query: '' }, { query: ' x ' }, { query: 'x'.repeat(241) }, { unknown: true }]) {
    assert.throws(() => checkedTaskConfigurationCommand({ contractVersion: 1, action: 'task.configuration.type.list', scope: {}, ...fields }))
    assert.throws(() => checkedSharedTemplateCommand({ action: 'shared.template.list', scope: {}, ...fields }))
    assert.throws(() => enterpriseCommand({ contractVersion: 2, teamId:'team-a', action: 'connection.list', ...fields }))
  }
  assert.throws(() => checkedSharedTemplateCommand({ action: 'shared.template.list', scope: {}, versions: 'latest' }))
  assert.throws(() => checkedReleaseCommand({ action: 'release.list', projectId: 'project-a', limit: 51 }))
  let calls = 0
  const rejected = await executeWorkflowCli('cli.templates', { team: 'team-a', project: 'project-b', context, limit: 10 }, io(async () => { calls++; return {} }))
  assert.equal(rejected.status, 'ok'); assert.equal(calls, 1)
  const denied=await executeWorkflowCli('cli.templates',{team:'team-a',project:'project-b',context,limit:10},io(async()=>{calls++;throw Object.assign(new Error('Target permission denied'),{status:403})}))
  assert.equal(denied.status,'rejected');assert.equal(calls,2)
  const effective = configurationCliCommand({ action: 'task-configuration.cli.read', values: { kind: 'task.configuration.effective', input: '{}', context } })
  assert.deepEqual(effective, { contractVersion: 1, action: 'task.configuration.effective', projectId: 'project-a' })
  const releaseCalls: Record<string, unknown>[] = []
  const releaseCall = async (_component: string, raw: unknown) => { const command = raw as Record<string, unknown>; releaseCalls.push(command); return command.action === 'request-identity' ? { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) } : command }
  const release = await executeReleaseCli({ action: 'release-cli.list', values: { context, input: '{"query":"测试","limit":10}' } }, releaseCall)
  assert.equal((await executeReleaseCli({ action: 'release-cli.list', values: { context: '{}', input: '{}' } }, releaseCall)).status, 'rejected'); assert.equal(releaseCalls.length, 2)
  assert.equal(release.status, 'ok'); assert.equal(releaseCalls[1].action, 'invoke-bound'); assert.deepEqual(releaseCalls[1].input, { action: 'release.list', projectId: 'project-a', query: '测试', offset: undefined, limit: 10 })
  assert.equal((await executeReleaseCli({ action: 'release-cli.list', values: { context, input: '{"projectId":"project-b"}' } }, releaseCall)).status, 'ok'); assert.equal(releaseCalls.length, 4)
  assert.equal((releaseCalls[3].input as {projectId:string}).projectId,'project-b')
  assert.equal((await executeReleaseCli({ action: 'release-cli.list', values: { context, input: '{}' } }, async () => ({ contractVersion: 1, subject: 'different', serviceBindingId: 'sha256:' + 'a'.repeat(64) }))).status, 'rejected')
  const unknown = await executeWorkflowCli('cli.shared-templates', { query: '问题', limit: 10 }, io(async () => { throw new Error('lost response') }))
  assert.equal(unknown.status, 'unknown')
  assert.equal((await executeEnterpriseCli({ action: 'enterprise-cli.connection-list', values: { team:'team-a', query: 'GitHub', limit: 10 } }, async command => command)).status, 'ok')
})

flowTest('named template lookup is bounded beyond one thousand versions and reads only the selected fixed source', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const fixture = await configurationQueryFixture(); t.after(() => fixture.close())
  const check = (action: string, body: (a: Assertions) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => fixture.observed.records, { name: `collaboration-workflow.${action}`, componentId: 'collaboration-workflow-server', terminal }, body)
  for (const id of ['issue-one', 'issue-two']) {
    const definition = definitionOf(initialTaskTemplates[0].manifest); definition.id = id; definition.title = '问题处理模板'
    const source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('invalid fixture')
    await check('shared.template.publish', async (a: Assertions) => { const result = await fixture.workflow({ action: 'shared.template.publish', scope: {}, template: { id, version: '9.0.0' }, expectedRevision: 0, operationId: `publish-${id}`, source, manifest: validation.manifest }) as { revision: number }; a.equal(result.revision, 1) })
  }
  await fixture.database.query(`INSERT INTO shared_workflow_versions(id,version,record) SELECT id,'0.0.'||n,(record || jsonb_build_object('template',jsonb_build_object('id',id,'version','0.0.'||n),'revision',n)) FROM shared_workflow_versions CROSS JOIN generate_series(2,1002) n WHERE id='issue-one' AND version='9.0.0'`)
  await fixture.database.query(`UPDATE shared_workflow_templates SET revision=1002 WHERE id='issue-one'`)
  fixture.resetCounts()
  let selected: { template: { id: string; version: string } }
  await check('shared.template.list', async (a: Assertions) => {
    const result = await executeWorkflowCli('cli.shared-templates', { query: '问题处理模板', limit: 1, context }, io(fixture.workflow)) as { status: string; value: { templates: Array<{ template: { id: string; version: string }; taskTypes: string[]; isCurrent: boolean }>; hasMore: boolean; nextOffset: number } }
    a.equal(result.status, 'ok'); a.equal(result.value.templates.length, 1); a.equal(result.value.hasMore, true); a.equal(result.value.nextOffset, 1); a.equal(result.value.templates[0].template.version, '0.0.1002'); a.equal(result.value.templates[0].isCurrent, true); a.deepEqual(result.value.templates[0].taskTypes, ['default']); selected = result.value.templates[0]
    const schema = new Ajv().compile(collaborationCommands.find(item => item.id === 'shared-templates')!.documentation!.outputSchema); a.equal(schema(result), true, JSON.stringify(schema.errors)); a.ok(Buffer.byteLength(JSON.stringify(result)) < 2000)
  })
  await check('shared.template.read', async (a: Assertions) => {
    const result = await executeWorkflowCli('cli.shared-template-read', { template: selected!.template.id, version: selected!.template.version, context }, io(fixture.workflow)) as { status: string; value: { template: { version: string }; manifest: { title: string }; source: string } }
    a.equal(result.status, 'ok'); a.equal(result.value.manifest.title, '问题处理模板'); a.ok(result.value.source.includes('defineWorkflow'))
    a.deepEqual(fixture.calls, ['shared.template.list', 'shared.template.read']); a.ok(fixture.sql.every(sql => /^\s*(SELECT|WITH)\b/i.test(sql)), 'query chain cannot write or initialize')
  })
  await check('shared.template.list', async (a: Assertions) => {
    const second = await fixture.workflow({ action: 'shared.template.list', scope: {}, query: '问题处理模板', limit: 1, offset: 1 }) as { templates: Array<{ template: { id: string } }>; hasMore: boolean }; a.equal(second.templates[0].template.id, 'issue-two'); a.equal(second.hasMore, false)
  })
  await check('shared.template.list', async (a: Assertions) => {
    const history = await fixture.workflow({ action: 'shared.template.list', scope: {}, query: '问题处理模板', versions: 'all', limit: 2 }) as { templates: Array<{ isCurrent: boolean }>; hasMore: boolean }; a.deepEqual(history.templates.map(row => row.isCurrent), [true, false]); a.equal(history.hasMore, true)
  })
  await check('shared.template.list', async (a: Assertions) => {
    const empty = await fixture.workflow({ action: 'shared.template.list', scope: {}, query: '%_not-a-wildcard', limit: 10 }) as { templates: unknown[]; hasMore: boolean }; a.equal(empty.templates.length, 0); a.equal(empty.hasMore, false)
  })
  await check('shared.template.list', async (a: Assertions) => {
    const purpose = await fixture.workflow({ action: 'shared.template.list', scope: {}, query: '直接处理', taskType: 'default', limit: 10 }) as { templates: unknown[] }; a.ok(purpose.templates.length >= 2)
  })
  await check('shared.template.read', async (a: Assertions) => { const fixed = await fixture.workflow({ action: 'shared.template.read', scope: {}, template: { id: 'issue-one', version: '9.0.0' } }) as { revision: number; seriesRevision: number }; a.equal(fixed.revision, 1); a.equal(fixed.seriesRevision, 1002) })
  for (const scope of [{ teamId: 'team-a' }, { teamId: 'team-a', projectId: 'project-a' }, { teamId: 'team-a', projectId: 'project-b' }]) {
    const definition = definitionOf(initialTaskTemplates[0].manifest); definition.id = scope.projectId ?? 'team-only'; definition.title = '范围模板'
    const source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('invalid scoped fixture')
    await seedLegacyWorkflow(fixture.database, { action: 'template.publish', ...scope, template: { id: definition.id, version: '1.0.0' }, operationId: `historical-${definition.id}`, expectedRevision: 0, source, manifest: validation.manifest }, 'owner')
  }
  await check('template.list', async (a: Assertions) => {
    const result = await executeWorkflowCli('cli.templates', { team: 'team-a', context, query: '范围模板', limit: 10 }, io(fixture.workflow)) as { status: string; value: { templates: Array<{ template: { id: string }; projectId: string }> } }
    a.equal(result.status, 'ok'); a.deepEqual(result.value.templates.map(row => row.template.id), ['project-a']); a.equal(result.value.templates[0].projectId, 'project-a')
  })
  await check('template.list', async (a: Assertions) => { const result = await fixture.workflow({ action: 'template.list', teamId: 'team-a', query: '范围模板', limit: 10 }) as { templates: Array<{ template: { id: string } }> }; a.deepEqual(result.templates.map(row => row.template.id), ['team-only']) })
  await check('template.list', async (a: Assertions) => { await a.rejects(fixture.workflow({ action: 'template.list', teamId: 'different-team', projectId: 'project-a', query: '范围模板', limit: 10 }), /scope|authorization|FORBIDDEN/) }, 'error')
  await fixture.database.query("DELETE FROM shared_workflow_versions WHERE id='issue-two'")
  await check('shared.template.list', async (a: Assertions) => { await a.rejects(fixture.workflow({ action: 'shared.template.list', scope: {}, query: 'unmatched', limit: 10 }), /invalid template directory head/) }, 'error')
  fixture.revoke()
  await check('shared.template.list', async (a: Assertions) => { await a.rejects(fixture.workflow({ action: 'shared.template.list', scope: { projectId: 'project-a', teamId: 'team-a' }, query: '问题', limit: 10 }), /member|access|permission|project/i) }, 'error')
})

caseTest('effective configuration projects the current project directory and rejects retired writes', {category:'unit',reason:'Uses real PostgreSQL and both providers to verify one authority, explicit retired behavior, and isolation.'},async t=>{
  const fixture=await configurationQueryFixture();t.after(()=>fixture.close())
  const read=()=>fixture.effective({contractVersion:1,action:'task.configuration.effective',projectId:'project-a'}) as Promise<any>
  const first=await read();assert.equal(first.model,'project-templates');assert.equal(first.entries.length,3)
  const templates=await fixture.workflow({action:'project.template.list',projectId:'project-a'}) as any
  assert.deepEqual(first.entries.map((item:any)=>[item.typeId,item.name]),templates.templates.map((item:any)=>[item.id,item.title]))
  const before=await fixture.workflow({action:'project.template.read',projectId:'project-a',templateId:'feature'}) as any
  const definition=JSON.parse(before.source);definition.title='需求交付'
  await fixture.workflow({action:'project.template.publish',projectId:'project-a',source:JSON.stringify(definition),expectedRevision:before.revision})
  const current=await read();assert.equal(current.entries.find((item:any)=>item.typeId==='feature').name,'需求交付')
  const other=await fixture.effective({contractVersion:1,action:'task.configuration.effective',projectId:'project-b'}) as any
  assert.notEqual(other.entries.find((item:any)=>item.typeId==='feature').name,'需求交付')
  await assert.rejects(fixture.config({contractVersion:1,action:'task.configuration.application.replace',scope:{teamId:'team-a',projectId:'project-a'},operationId:'retired',input:{expectedRevision:0,entries:[]}}),/已退出/)
  const result=await executeConfigurationCli({action:'task-configuration.cli.read',values:{kind:'task.configuration.effective',context,input:'{}'}},fixture.effective)
  assert.equal(result.status,'ok');const schema=new Ajv().compile(taskConfigurationCli[0].documentation!.actions!['task.configuration.effective'].outputSchema);assert.equal(schema(result),true)
})

caseTest('configuration Skill and exact help stay within the shared efficiency budgets', { category: 'unit', reason: 'Guards packaged entry/help payload sizes and accepted examples without treating textual estimates as real model usage.' }, async () => {
  const spec = JSON.parse(await readFile(new URL('../../../../engineering/testing/agent-efficiency/scenarios.json', import.meta.url), 'utf8'))
  const entry = await readFile(new URL('../../../../.agents/skills/teams-configuration/SKILL.md', import.meta.url), 'utf8')
  assert.ok(Buffer.byteLength(entry) <= spec.entrypoints['teams-configuration'].maxBytes); assert.ok(estimatedTokens(entry) <= spec.entrypoints['teams-configuration'].estimatedTokens[1])
  for (const help of [taskConfigurationCli[0].documentation!.actions!['task.configuration.effective'], collaborationCommands.find(item => item.id === 'shared-templates')!.documentation]) assert.ok(Buffer.byteLength(JSON.stringify(help)) <= spec.limits.exactHelpMaxBytes)
})

flowTest('connection name pages stay in the selected team and never read or return credential bytes', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const fixture = await configurationQueryFixture(); t.after(() => fixture.close())
  for (const statement of connectionDdl) await fixture.database.query(statement)
  for (const [id, teamId, login] of [['one', 'team-a', 'demo-user'], ['two', 'team-a', 'demo-user-team'], ['private', 'team-b', 'demo-user']]) await fixture.database.query("INSERT INTO team_connections(connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext) VALUES($1,$2,'github',$1,jsonb_build_array('project'),'owner','2026-11-09','https://api.github.com',$1,$3,2,'DO_NOT_RETURN')", [id, teamId, login])
  fixture.resetCounts()
  const forward = (command: unknown) => invokeEnterprise(fixture.observed.context.observe, 'test', fixture.database, command, { subject: 'owner' }, async (component, raw) => { const c=raw as {action:string}; if(component==='scm-platform-server' && c.action==='scm.systems') return { systems: [{ provider: 'github', name: 'GitHub', instance: 'https://api.github.com' }] }; if(component==='team-groups-server' && c.action==='can-write') return {revision:1,allowed:true,role:'owner',capabilities:[]}; if(component==='project-management-server' && c.action==='project.list') return {contractVersion:1,subject:'owner',projects:[]}; throw new Error('unexpected enterprise peer') })
  for (const [offset, expected, hasMore] of [[0, 'one', true], [1, 'two', false]] as const) await observedOperation(flow, () => fixture.observed.records, { name: 'enterprise-connections.connection.list', componentId: 'enterprise-connections-server', terminal: 'ok' }, async (a: Assertions) => {
    const result = await executeEnterpriseCli({ action: 'enterprise-cli.connection-list', values: { team:'team-a', query: 'DEmo-UseR', offset, limit: 1 } }, forward) as { status: string; value: { connections: Array<{ connectionId: string; revision: number }>; hasMore: boolean } }
    a.equal(result.status, 'ok'); a.equal(result.value.connections[0].connectionId, expected); a.equal(result.value.connections[0].revision, 2); a.equal(result.value.hasMore, hasMore); a.equal(JSON.stringify(result).includes('DO_NOT_RETURN'), false)
  })
  await observedOperation(flow, () => fixture.observed.records, { name: 'enterprise-connections.connection.list', componentId: 'enterprise-connections-server', terminal: 'ok' }, async (a: Assertions) => {
    const result = await executeEnterpriseCli({ action: 'enterprise-cli.connection-list', values: { team:'team-a', query: '%_', limit: 10 } }, forward) as { value: { connections: unknown[] } }; a.equal(result.value.connections.length, 0); a.ok(fixture.sql.every(sql => /^\s*SELECT\b/i.test(sql)), 'connection.list stays strictly read-only with zero DB writes'); a.ok(fixture.sql.every(sql => !sql.includes('ciphertext') && !sql.includes('* FROM team_connections')), 'connection rows never touch or carry the credential column'); a.equal(JSON.stringify(result).includes('DO_NOT_RETURN'), false)
  })
})

caseTest('native measurement fixture runs the real read CLI and refuses mutations without launching a model', { category: 'unit', reason: 'Exercises the reusable paid-benchmark fixture independently: actual subprocess/owner CLI/PG, loopback only, no native model calls.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'configuration-native-fixture-')), folder = join(root, 'fixture')
  const child = spawn(process.execPath, ['--import', 'tsx', 'business/tests/support/configuration/native-query.ts', folder], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes })
  const stopped = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', () => resolve()) })
  t.after(async () => { child.kill('SIGTERM'); await stopped; await rm(root, { recursive: true, force: true }) })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fixture startup timed out')), 30000)
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`fixture exited ${code}: ${stderr}`)) })
    child.stdout.once('data', () => { clearTimeout(timer); resolve() })
  })
  const fixture = JSON.parse(await readFile(join(folder, 'fixture.json'), 'utf8'))
  const { stdout: helpText } = await promisify(execFile)(fixture.cli, ['business', 'collaboration', 'configuration', 'read', '--kind', 'task.configuration.effective', '--help', '--json'])
  const help = JSON.parse(helpText); assert.ok(Buffer.byteLength(helpText) <= 16384); assert.equal(help.documentation.inputSchema.properties.kind.const, 'task.configuration.effective'); assert.equal(Object.hasOwn(help.documentation, 'actions'), false, 'directed help cannot expand the full action catalog')
  const { stdout } = await promisify(execFile)(fixture.cli, ['business', 'collaboration', 'configuration', 'read', '--kind', 'task.configuration.effective', '--context', JSON.stringify(fixture.context), '--input', '{}', '--json'])
  const result = JSON.parse(stdout); assert.equal(result.status, 'ok'); assert.equal(result.value.entries.length, 3)
  const log = (await readFile(fixture.backendLog, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)); assert.equal(log.filter(row => row.kind === 'business').length, 1); assert.ok(log.some(row => row.kind === 'peer'))
  await assert.rejects(promisify(execFile)(fixture.cli, ['business', 'collaboration', 'configuration', 'write', '--kind', 'task.configuration.type.publish', '--input', '{}', '--operation-id', 'unrequested', '--json']))
  assert.equal((await readFile(fixture.backendLog, 'utf8')).split('\n').filter(Boolean).length, log.length, 'disallowed write cannot dispatch')
})

caseTest('configuration benchmark prepares an actual Owner request and keeps acceptance answers outside its model context', { category: 'unit', reason: 'Runs the provided-scope benchmark fixture with production configuration preparation, CLI and PG; checks original configuration scope, current command grants and no invented native adoption. No model is started.', timeout: 60000 }, async t => {
  for (const mode of ['configuration', 'configuration-project']) {
    const root = await mkdtemp(join(tmpdir(), 'configuration-owner-benchmark-')), folder = join(root, 'fixture')
    const child = spawn(process.execPath, ['--import', 'tsx', 'business/tests/support/teams-assistant/native-scenarios.ts', folder, mode, 'readonly'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes })
    const stopped = new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', () => resolve()) })
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await stopped; await rm(root, { recursive: true, force: true }) })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('benchmark fixture startup timed out')), 25000)
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`benchmark fixture exited ${code}: ${stderr}`)) })
      child.stdout.once('data', () => { clearTimeout(timer); resolve() })
    })
    const fixture = JSON.parse(await readFile(join(folder, 'fixture.json'), 'utf8'))
    assert.equal(fixture.context.componentId, 'team-collaboration'); assert.equal(fixture.context.scope.kind, 'configuration'); assert.equal(fixture.context.scope.projectId, undefined)
    assert.ok(fixture.context.scope.configurationId.endsWith('.' + fixture.context.locator.requestId)); assert.equal(fixture.context.source.cwd, fixture.workspace)
    assert.equal(fixture.originalPreparation.preparation, 'prepared'); assert.equal(fixture.originalPreparation.start, 'not-started'); assert.equal(fixture.originalPreparation.native, undefined)
    assert.equal(JSON.stringify(fixture.providedContext).includes('隔离验收类型'), false); assert.equal(Object.hasOwn(fixture.providedContext, 'expected'), false)
    const env = { ...process.env, ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(fixture.context) }, input = { projectId:'project-a' }
    const { stdout } = await promisify(execFile)(fixture.cli, ['business', 'collaboration', 'configuration', 'read', '--kind', 'task.configuration.effective', '--input', JSON.stringify(input), '--json'], { env })
    const result = JSON.parse(stdout); assert.equal(result.status, 'ok'); assert.equal((result.value.types ?? result.value.entries).find((item: any) => (item.typeId ?? item.id) === 'default')?.name, '排查事项')
    await assert.rejects(promisify(execFile)(fixture.cli, ['business', 'collaboration', 'task', 'write', '--kind', 'task.create', '--operation-id', 'forbidden', '--input', '{}', '--json'], { env }))
    await assert.rejects(promisify(execFile)(fixture.cli, ['business', 'collaboration', 'configuration', 'write', '--kind', 'task.configuration.type.publish', '--operation-id', 'forbidden', '--input', '{}', '--json'], { env }))
    child.kill('SIGTERM'); await stopped
  }
})

flowTest('template configuration access reads exact shared and real project heads without creating an execution task', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const fixture = await configurationQueryFixture(); t.after(() => fixture.close())
  const definition = definitionOf(initialTaskTemplates[0].manifest); definition.id = 'configuration-copy'; definition.title = '配置草稿模板'
  const source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('Invalid source fixture')
  const check = (action: string, body: (a: Assertions) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => fixture.observed.records, { name: `collaboration-workflow.${action}`, componentId: 'collaboration-workflow-server', terminal }, body)
  const shared = { action: 'shared.template.authoring-access', scope: {}, templateId: definition.id }, project = { action: 'template.authoring-access', teamId: 'team-a', projectId: 'project-a', templateId: definition.id }
  fixture.resetCounts()
  await check(shared.action, async (a: Assertions) => { const result = await fixture.workflow(shared) as any; a.equal(result.revision, 0); a.equal(result.canModify, true); a.ok(fixture.sql.every(sql => /^\s*SELECT\b/i.test(sql))) })
  await check(project.action, async (a: Assertions) => { const result = await fixture.workflow(project) as any; a.equal(result.revision, 0); a.equal(result.canModify, true) })
  await check('shared.template.publish', async (a: Assertions) => { const result = await fixture.workflow({ action: 'shared.template.publish', scope: {}, template: { id: definition.id, version: '1.0.0' }, operationId: 'shared-configuration-basis', expectedRevision: 0, source, manifest: validation.manifest }) as any; a.equal(result.revision, 1) })
  await seedLegacyWorkflow(fixture.database, { action: 'template.publish', teamId: 'team-a', projectId: 'project-a', template: { id: definition.id, version: '1.0.0' }, operationId: 'project-configuration-basis', expectedRevision: 0, source, manifest: validation.manifest }, 'owner')
  fixture.resetCounts()
  await check(shared.action, async (a: Assertions) => { const result = await fixture.workflow(shared) as any; a.equal(result.revision, 1); a.equal(result.canModify, true) })
  await check(project.action, async (a: Assertions) => { const result = await fixture.workflow(project) as any; a.equal(result.revision, 1); a.equal(result.canModify, true) })
  await check(shared.action, async (a: Assertions) => { const result = await fixture.workflow({ ...shared, templateId: initialTaskTemplates[0].manifest.id }) as any; a.equal(result.canModify, false) })
  await check(project.action, async (a: Assertions) => { const result = await fixture.workflow({ ...project, templateId: initialTaskTemplates[0].manifest.id }) as any; a.equal(result.canModify, false) })
  await check(shared.action, async (a: Assertions) => { await fixture.workflow(shared); a.ok(fixture.sql.every(sql => /^\s*SELECT\b/i.test(sql))); a.ok(!fixture.sql.some(sql => /authoring_requests|task_kernel_tasks/i.test(sql))) })
  fixture.revoke()
  await check(project.action, async (a: Assertions) => { await a.rejects(fixture.workflow(project), /FORBIDDEN|membership|authorization/) }, 'error')
})

flowTest('workflow shared publication CLI and the configuration directory use one store without scoped writes', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const fixture = await configurationQueryFixture(); t.after(() => fixture.close())
  const check = (action: string, body: (a: Assertions) => Promise<void>, terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => fixture.observed.records, { name: `collaboration-workflow.${action}`, componentId: 'collaboration-workflow-server', terminal }, body)
  const definition = definitionOf(initialTaskTemplates[0].manifest); definition.id = 'cli-shared-definition'; definition.title = 'CLI 与配置中心同一模板'
  const source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('invalid fixture')
  const values = { 'source-file': '/selected/definition.ts', version: '1.0.0', 'operation-id': 'cli-shared-publication', 'expected-revision': 0 }
  const transport = { source: async () => ({ source, validation }), json: async () => ({}), call: (command: unknown) => fixture.workflow(command) }
  await check('shared.template.publish', async (a: Assertions) => { const result = await executeWorkflowCli('cli.shared-template-publish', values, transport); a.equal(result.status, 'ok'); if(result.status==='ok')a.equal((result.value as {ownerId:string}).ownerId,'owner') })
  await check('shared.template.publish', async (a: Assertions) => { const result = await executeWorkflowCli('cli.shared-template-publish', values, transport); a.equal(result.status, 'ok') })
  await check('shared.template.list', async (a: Assertions) => { const directory = await fixture.workflow({ action: 'shared.template.list', scope: {}, query: definition.title, limit: 10 }) as { templates: Array<{title:string;template:{id:string}}> }; a.deepEqual(directory.templates.map(item=>item.template.id),[definition.id]) })
  await check('shared.template.read', async (a: Assertions) => { const fixed = await fixture.workflow({action:'shared.template.read',scope:{},template:{id:definition.id,version:'1.0.0'}}) as {source:string};a.equal(fixed.source,source);a.equal((await fixture.database.query('SELECT id FROM project_templates')).rows.length,0);a.equal((await fixture.database.query('SELECT id FROM templates')).rows.length,0) })
  await check('template.publish', async (a: Assertions) => { await a.rejects(fixture.workflow({action:'template.publish',teamId:'team-a',projectId:'project-a',template:{id:definition.id,version:'1.0.0'},operationId:'retired-scoped-write',expectedRevision:0,source,manifest:validation.manifest}),/SCOPED_PUBLICATION_RETIRED/) }, 'error')
})

for (const dialect of ['sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql'] : [])]) {
  caseTest(`${dialect} directory snapshot stays stable during publication between batches`, {
    category: 'unit', reason: 'Verifies the database isolation boundary by interleaving two real connections.',
  }, async t => {
    const { portableFixture } = await import('../../support/portable-database.js')
    const { tableName, workflowQuery, workflowSchema } = await import('../../../domain/collaboration-workflow/src/service/database.js')
    const { templateDirectory } = await import('../../../domain/collaboration-workflow/src/service/template-directory.js')
    const directory = await mkdtemp(join(tmpdir(),'workflow-db-'))
    const url = dialect==='sqlite' ? 'sqlite://'+(await import('node:url')).pathToFileURL(join(directory,'main.db')).pathname : process.env.ICODE_TEST_MYSQL_URL!
    const tables = ['shared_workflow_versions','shared_workflow_templates']
    const {database,close} = await portableFixture(url,tables)
    const lock = dialect==='sqlite' ? await (await import('../../../../framework/service/business-host/src/database/sqlite.js')).acquireSqliteLock(new URL(url)) : undefined
    t.after(async()=>{try { await close() } finally { await lock?.release(); await rm(directory,{recursive:true,force:true}) }})
    for (const ddl of workflowSchema(database,[])) {
      if (tables.some(name=>ddl.includes(tableName(database,name)))) await database.query(ddl)
    }
    const publish = (id:string)=>database.transaction(async tx=>{
      const record = {template:{id,version:'1'},ownerId:'owner',revision:1,manifest:{title:id,taskTypes:[],source:{sha256:'digest'},standards:[]}}
      await workflowQuery(tx,`INSERT INTO ${tableName(tx,'shared_workflow_templates')}(id,owner_id,revision) VALUES($1,'owner',1)`,[id])
      await workflowQuery(tx,`INSERT INTO ${tableName(tx,'shared_workflow_versions')}(id,version,record) VALUES($1,'1',$2)`,[id,JSON.stringify(record)])
    })
    const ids = Array.from({length:17},(_,i)=>'template-'+(i+10))
    for (const id of ids) await publish(id)
    let published = false
    const intercept = (db:import('../../../../framework/shared/plugin-contracts/server-service.js').PluginDatabaseTransaction) =>
      async <Row>(sql:string,values?:unknown[])=>{
        const result = await db.query<Row>(sql,values)
        if (!published && result.rows.length===16) {
          published = true
          await publish('aaa')
        }
        return result
      }
    const result = await templateDirectory({...database,query:intercept(database),
      transaction:(body,options)=>database.transaction(tx=>body({...tx,query:intercept(tx)}),options),
    },{limit:20},[]) as {templates:{template:{id:string}}[]}
    assert.equal(published,true)
    assert.deepEqual(result.templates.map(item=>item.template.id),ids)
  })
}
