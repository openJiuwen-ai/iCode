// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { configureGroupAdministrators, resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ensureWindowsControlPipeHelper } from '../../../../framework/tests/support/client/windows-control-pipe-helper.js'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile, realpath, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packTeamCollaboration } from '../../../domain/team-collaboration/pack.js'
import { packAgentAdapterIcode } from '../../../domain/agent-adapter-icode/pack.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { registerPluginCommands } from '../../../../framework/client/cli/src/plugin-commands.js'
import { packProjectManagement, packProjectManagementService } from '../../../foundation/project-management/pack.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
const execute = promisify(execFile)
const signing = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
flowTest('authenticated projects isolate teams and preserve local checkout bindings through restart and revocation', { category: 'business' }, async flow => {
  await resetPluginStores()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-project-foundation-'))), receiver = await telemetryReceiver()
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  const options = { dataDir: join(root, 'service'), publicKey: signing.publicKey, token: 'management', callToken: 'service', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: receiver.url }
  const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { persisted: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  await observed.checkpoint('persisted', async (a: Assertions) => {
  const call = async (input: unknown, token?: string, component = 'project-management-server') => {
    const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
    const response: Response = await fetch(`${host!.url}/business/${component}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
    return { status: response.status, body: await response.json() as any }
  }
  const client = async (input: unknown, component = 'project-management') => {
    const response: Response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${component}/call`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify(input) })
    const body = await response.json() as any
    return { status: response.status, result: body.result, error: body.error }
  }
  try {
    const helper = await ensureWindowsControlPipeHelper()
    if (helper) {
      const directory = join(root, 'dist', 'deploy', 'win32-x64')
      await mkdir(directory, { recursive: true })
      await copyFile(helper, join(directory, 'control-pipe.exe'))
      await mkdir(options.dataDir, { recursive: true })
      await writeFile(join(options.dataDir, 'background-host-id'), randomUUID(), { flag: 'wx' })
    }
    host = await createBusinessHost(options)
    for (const [componentId, pack] of [['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService], ['project-management-server', packProjectManagementService], ['data-platform-server', packDataPlatformServer], ['collaboration-workflow-server', packCollaborationWorkflowService], ['team-collaboration-server', packTeamCollaborationService]] as const) {
      const artifactVersion = componentId === 'account-access-server' ? '4.0.15' : componentId === 'team-groups-server' ? '2.0.4' : componentId === 'project-management-server' ? '1.0.7' : componentId === 'collaboration-workflow-server' ? '1.0.26' : '1.0.0'
      const path = join(root, `${componentId}.json`); await pack(artifactVersion, path); const bytes = await readFile(path), artifact = JSON.parse(bytes.toString())
      const release = { componentId, version: artifactVersion, dependencies: artifact.dependencies, hostApi: artifact.hostApi, type: 'feature', publisher: 'test', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(signing.privateKey, componentId, artifactVersion, sha256(bytes)) }
      const response: Response = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      a.equal(response.status, 200, await response.text())
    }
    const owner = (await call({ action: 'register', username: 'owner', password: 'owner-password' }, undefined, 'account-access-server')).body
    const member = (await call({ action: 'register', username: 'member', password: 'member-password' }, undefined, 'account-access-server')).body
    const outsider = (await call({ action: 'register', username: 'outsider', password: 'outsider-password' }, undefined, 'account-access-server')).body
    await configureGroupAdministrators(host.url, 'management', [owner.userId, outsider.userId])
    const team = (await call({ action: 'create', name: 'Team A' }, owner.accessToken, 'team-groups-server')).body
    const teamB = (await call({ action: 'create', name: 'Team B' }, outsider.accessToken, 'team-groups-server')).body
    a.equal((await call({ action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken, 'team-groups-server')).status, 200)
    const projectId = randomUUID(), repositoryId = 'primary'
    const definition = { name: 'iCode Teams', description: 'Real shared project', businessOwnerId: owner.userId, visibility: 'team', repository: { repositoryId, remoteUrl: 'https://github.com/Example-Org/Sample-Project.git', identity: 'github.com/Example-Org/Sample-Project' }, resources: [{ resourceId: 'agents', title: 'AGENTS.md', kind: 'agents', repositoryId, path: 'AGENTS.md' }] }
    const create = { action: 'project.create', operationId: 'create-a', projectId, teamId: team.id, definition }
    const created = await observed.run(() => call(create, owner.accessToken)); a.equal(created.status, 200, JSON.stringify(created.body)); a.equal(created.body.project.revision, 1)
    a.equal((await call({ action: 'project.star', projectId, starred: true })).status, 401)
    a.equal((await call({ action: 'project.star', projectId, starred: true }, outsider.accessToken)).status, 403)
    a.equal((await call({ action: 'project.star', projectId, starred: true }, member.accessToken)).status, 200)
    a.equal((await call({ action: 'project.get', projectId }, member.accessToken)).body.starred, true)
    a.equal((await call({ action: 'project.get', projectId }, owner.accessToken)).body.starred, false)
    a.equal((await call({ action: 'project.list' }, member.accessToken)).body.projects[0].starred, true)
    a.equal((await call({ action: 'project.list' }, owner.accessToken)).body.projects[0].starred, false)
    a.equal((await call({ action: 'project.star', projectId, starred: false }, member.accessToken)).status, 200)
    a.equal((await call({ action: 'project.get', projectId }, member.accessToken)).body.starred, false)
    const legacyStore = new Pool({ connectionString: testPgOptions().url, max: 1 })
    try {
      const { repositories, ...fields } = created.body.project
      const legacy = { ...fields, repository: repositories[0] }
      await legacyStore.query('UPDATE project_management.projects SET document=$2::jsonb WHERE id=$1',[projectId, JSON.stringify(legacy)])
      await legacyStore.query('UPDATE project_management.operations SET request=$3::jsonb,result=$4::jsonb WHERE subject=$1 AND operation_id=$2',[owner.userId,create.operationId,JSON.stringify(create),JSON.stringify(legacy)])
      a.deepEqual((await call({ action:'project.get', projectId },owner.accessToken)).body.project,created.body.project)
    } finally { await legacyStore.end() }
    a.deepEqual((await call(create, owner.accessToken)).body.project, created.body.project)
    a.equal((await call({ ...create, definition: { ...definition, name: 'Other' } }, owner.accessToken)).status, 409)
    a.equal((await call({ ...create, operationId: 'create-b', projectId: randomUUID(), teamId: teamB.id, definition: { ...definition, businessOwnerId: outsider.userId } }, outsider.accessToken)).status, 200)
    const memberProjects = (await call({ action: 'project.list' }, member.accessToken)).body.projects
    a.equal(memberProjects.length, 1); a.equal(memberProjects[0].permissions.write, false)
    a.equal((await call({ action: 'project.get', projectId }, outsider.accessToken)).status, 403)
    const publicProjectId = randomUUID()
    a.equal((await call({ ...create, operationId: 'invalid-owner', projectId: randomUUID(), definition: { ...definition, businessOwnerId: outsider.userId } }, owner.accessToken)).status, 400)
    a.equal((await call({ ...create, operationId: 'create-public', projectId: publicProjectId, definition: { ...definition, businessOwnerId: member.userId, visibility: 'public' } }, owner.accessToken)).status, 200)
    const outsiderProjects = (await call({ action: 'project.list', teamId: team.id }, outsider.accessToken)).body.projects
    a.deepEqual(outsiderProjects.map((item: any) => item.project.projectId), [publicProjectId], 'public discovery does not expose private projects in the same team')
    const firstPage = await call({ action: 'project.search', teamId: team.id, query: 'TEAMS', limit: 1 }, member.accessToken)
    a.equal(firstPage.status, 200); a.equal(firstPage.body.projects.length, 1); a.equal(firstPage.body.hasMore, true)
    const nextPage = await call({ action: 'project.search', teamId: team.id, query: 'TEAMS', limit: 1, cursor: firstPage.body.nextCursor }, member.accessToken)
    a.equal(nextPage.status, 200); a.equal(nextPage.body.hasMore, false)
    a.deepEqual(new Set([...firstPage.body.projects, ...nextPage.body.projects].map((item: any) => item.project.projectId)), new Set([projectId, publicProjectId]))
    a.equal((await call({ action: 'project.search', teamId: team.id, query: 'OTHER', limit: 1, cursor: firstPage.body.nextCursor }, member.accessToken)).status, 409)
    a.equal((await call({ action: 'project.search', teamId: team.id, query: 'TEAMS', limit: 1, cursor: firstPage.body.nextCursor }, outsider.accessToken)).status, 409)
    a.equal(outsiderProjects[0].permissions.write, false)
    a.equal((await call({ action: 'project.get', projectId: publicProjectId }, outsider.accessToken)).status, 200)
    a.equal((await call({ action: 'project.resources', projectId: publicProjectId }, outsider.accessToken)).status, 200)
    a.equal((await call({ action: 'project.get', projectId: publicProjectId }, owner.accessToken)).body.permissions.write, false, 'team administration does not confer project maintenance')
    a.equal((await call({ action: 'project.get', projectId: publicProjectId }, member.accessToken)).body.permissions.write, true)
    const maintain = { action: 'project.update', projectId: publicProjectId, operationId: 'business-owner-maintains', expectedRevision: 1, definition: { ...definition, businessOwnerId: member.userId, visibility: 'public', description: 'Maintained by the member business owner' } }
    a.equal((await call(maintain, member.accessToken)).status, 200, 'ordinary team member business owner may maintain the project')
    a.equal((await call({ ...maintain, operationId: 'team-admin-must-not-write', expectedRevision: 2 }, owner.accessToken)).status, 403)
    const publicTaskId = randomUUID(), publicTaskScope = { projectId: publicProjectId, taskId: publicTaskId }
    const publicTask = (token: string) => call({ contractVersion: 1, action: 'task.view.get', scope: publicTaskScope }, token, 'team-collaboration-server')
    a.equal((await call({ contractVersion: 1, action: 'task.create', scope: publicTaskScope, operationId: 'public-task', input: { title: 'Discovered public task', goal: 'Browse from project home', scope: 'Public project visibility', completionCriteria: 'Current visibility' } }, member.accessToken, 'team-collaboration-server')).status, 200)
    a.equal((await publicTask(outsider.accessToken)).status, 200)
    const access = (token: string) => call({ action: 'project.access.resolve', projectId: publicProjectId }, token)
    const ownerAccess = (await access(owner.accessToken)).body
    a.equal(ownerAccess.subject, owner.userId); a.equal(ownerAccess.access, 'member'); a.equal(ownerAccess.permissions.manage, false)
    const businessOwnerAccess = (await access(member.accessToken)).body
    a.equal(businessOwnerAccess.subject, member.userId); a.equal(businessOwnerAccess.permissions.manage, true)
    const publicAccess = (await access(outsider.accessToken)).body
    a.equal(publicAccess.subject, outsider.userId); a.equal(publicAccess.access, 'public'); a.equal(publicAccess.membershipRevision, 0); a.deepEqual(publicAccess.permissions, { read: true, contribute: false, manage: false, loadContext: false })
    a.equal(JSON.stringify(publicAccess).includes('AGENTS.md'), false); a.equal(JSON.stringify(publicAccess).includes('remoteUrl'), false)
    const checkedMembers = (await call({ action: 'project.members.check', projectId: publicProjectId, memberIds: [member.userId, outsider.userId] }, owner.accessToken)).body
    a.equal(checkedMembers.subject, owner.userId); a.equal(checkedMembers.members[0].eligible, true); a.equal(checkedMembers.members[1].eligible, false)
    a.equal((await call({ action: 'project.members.check', projectId: publicProjectId, memberIds: [member.userId] }, outsider.accessToken)).status, 403)
    a.equal((await call({ action: 'project.access.resolve', projectId: publicProjectId, actor: member.userId }, outsider.accessToken)).status, 400)
    a.equal((await call({ action: 'project.members.check', projectId: publicProjectId, memberIds: [member.userId], principal: { subject: owner.userId } }, outsider.accessToken)).status, 400)
    a.equal((await call({ action: 'project.access.resolve', projectId: publicProjectId })).status, 401)
    a.equal((await call({ action: 'membership.resolve', groupId: team.id, memberIds: [member.userId] }, owner.accessToken, 'team-groups-server')).status, 403)
    a.equal((await call({ action: 'membership.resolve', groupId: team.id, memberIds: [member.userId], caller: { componentId: 'project-management-server' } }, owner.accessToken, 'team-groups-server')).status, 403)
    a.deepEqual((await call({ action: 'project.membership', projectId, subjects: [owner.userId, member.userId, outsider.userId] }, member.accessToken)).body.subjects.map((s: any) => s.eligible), [true, true, false])
    a.equal((await call({ action: 'project.membership', projectId, subjects: [owner.userId] }, outsider.accessToken)).status, 403)
    a.equal((await call({ action: 'project.get', projectId })).status, 401)
    a.equal((await call({ ...create, projectId: randomUUID(), operationId: 'unauthorized' }, member.accessToken)).status, 403)
    a.equal((await call({ ...create, projectId: randomUUID(), operationId: 'path-leak', definition: { ...definition, root: '/private/home' } }, owner.accessToken)).status, 400)
    const update = { action: 'project.update', projectId, operationId: 'update-a', expectedRevision: 1, definition: { ...definition, description: 'Updated', repository: { ...definition.repository, defaultBranch: 'develop' } } }
    const parallel = await Promise.all([call(update, owner.accessToken), call({ ...update, operationId: 'update-race' }, owner.accessToken)])
    a.deepEqual(parallel.map(r => r.status).sort(), [200, 409])
    const winner = parallel[0]!.status === 200 ? update : { ...update, operationId: 'update-race' }
    const updatedView = await call(winner, owner.accessToken)
    a.equal(updatedView.body.project.revision, 2)
    a.equal(updatedView.body.project.repositories[0].defaultBranch, 'develop')
    a.equal((await call({ action: 'project.get', projectId }, member.accessToken)).body.project.repositories[0].defaultBranch, 'develop')
    a.equal((await call({ action: 'project.list' }, member.accessToken)).body.projects.find((item: any) => item.project.projectId === projectId)?.project.repositories[0]?.defaultBranch, 'develop')
    a.equal((await call({ action: 'project.resources', projectId, resourceIds: ['missing'] }, member.accessToken)).status, 404)
    core = await startCore({ credential: 'local', dataDir: join(root, 'core'), businessUrl: host.url, sourceLauncher: await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1'), sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })) })
    const sender = (id: string): BundleArtifact => ({ manifest: { id, version: '1.0.0', hostApi: '5', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer: 'business', id: 'agent-management' }, hostDispatch: true }, files: {
      'business.js': `export const version = '1.0.0'; export default function(ctx, config) { ctx.provide('${id}', { version:'1.0.0', health:()=>true, async call(input) { if (input.action !== 'prepare') throw new Error('unsupported fixture action'); return config.dispatch.call('project-management', input.command); } }); }`,
      'contract.js': 'export const commands = []',
    } })
    for (const artifact of [await packAccountAccess('1.3.5', join(root, 'account-client.json')), await packAgentAdapterIcode('1.0.0', join(root, 'chrys-client.json')), await packTeamCollaboration('1.0.0', join(root, 'collaboration-client.json')), await packProjectManagement('1.0.9', join(root, 'project-client.json')), sender('agent-execution'), sender('unrelated-preparer')]) {
      if (artifact.manifest.id === 'project-management') a.ok(artifact.manifest.peerActions?.includes('binding.member-list'))
      artifact.manifest.sourceKind ??= 'teams'
      const directory = join(root, `bundle-${artifact.manifest.id}`); await mkdir(directory)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
      await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(directory, name), content)))
      const response: Response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify({ manifest: artifact.manifest, artifactPath: directory }) })
      a.equal(response.status, 200, await response.text())
    }
    const login = async (username: string) => { const r = await client({ action: 'login', username, password: `${username}-password` }, 'account-access'); a.equal(r.status, 200, JSON.stringify(r)); return r }
    await login('owner')
    const cli = new CliRegistry()
    await registerPluginCommands(cli, async (path, input) => {
      const response = await fetch(`http://127.0.0.1:${core!.port}${path}`, { method: input === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) })
      const result = await response.json() as any
      if (!response.ok) throw Object.assign(new Error(String(result.error)), { status: response.status })
      return result
    })
    const cliRead = await cli.run(['business', 'projects', 'get', '--project', projectId, '--json'], 'icode-teams')
    a.equal(cliRead.exitCode, 0); a.equal((cliRead.value as any).value.project.projectId, projectId)
    const cliHelp = await cli.run(['business', 'projects', 'search', '--help', '--json'], 'icode-teams')
    a.equal((cliHelp.value as any).documentation.inputSchema.properties.limit.maximum, 200)
    const createHelp = await cli.run(['business', 'projects', 'create', '--help', '--json'], 'icode-teams')
    a.ok((createHelp.value as any).documentation.inputSchema.properties.definition.description.includes('repository'))
    a.ok((createHelp.value as any).documentation.examples[0].values.definition)
    const cliSearch = await cli.run(['business', 'projects', 'search', '--query', 'teams', '--limit', '1', '--json'], 'icode-teams')
    a.equal(cliSearch.exitCode, 0); a.equal((cliSearch.value as any).value.projects.length, 1); a.equal((cliSearch.value as any).value.hasMore, true)
    await login('member')
    const taskRead = (kind: string, input: object) => cli.run(['business', 'collaboration', 'task', 'read', '--kind', kind, '--input', JSON.stringify(input), '--json'], 'icode-teams')
    const taskWrite = (kind: string, operation: string, input: object) => cli.run(['business', 'collaboration', 'task', 'write', '--kind', kind, '--operation-id', operation, '--input', JSON.stringify(input), '--json'], 'icode-teams')
    const publicTaskView = await publicTask(member.accessToken)
    a.equal(publicTaskView.status, 200)
    const rootNode = publicTaskView.body.nodes.find((node: any) => !publicTaskView.body.flow.edges.some((edge: any) => edge.kind === 'dependency' && edge.to === node.nodeId)) ?? publicTaskView.body.nodes[0]
    const nodeScope = { ...publicTaskScope, nodeId: rootNode.nodeId }
    const taskHelp = await cli.run(['business', 'collaboration', 'task', 'write', '--kind', 'progress.append', '--help', '--json'], 'icode-teams')
    a.ok((taskHelp.value as any).documentation.inputSchema.properties.input)
    const initial = (await taskRead('node.context.get', { scope: nodeScope })).value as any
    a.equal(initial.status, 'ok'); a.equal(initial.value.requirement.completionCriteria, 'Current visibility')
    const roundId = initial.value.node.round.roundId
    const progressBody = { scope: nodeScope, input: { entryId: 'cli-progress', roundId, text: 'Reviewed context', requirementRevision: initial.value.task.requirementRevision, flowRevision: initial.value.task.flowRevision } }
    const progress = await taskWrite('progress.append', 'cli-progress-operation', progressBody)
    a.equal(progress.exitCode, 0); a.deepEqual((await taskWrite('progress.append', 'cli-progress-operation', progressBody)).value, progress.value)
    const invalid = await taskWrite('result.submit', 'cli-invalid-result', { scope: nodeScope, input: { resultId: 'cli-result' } })
    a.equal(invalid.exitCode, 1); a.equal((invalid.value as any).error.code, 'invalid-input')
    const result = await taskWrite('result.submit', 'cli-result-operation', { scope: nodeScope, input: { resultId: 'cli-result', roundId, text: 'Evidence recorded', requirementRevision: initial.value.task.requirementRevision, flowRevision: initial.value.task.flowRevision } })
    a.equal(result.exitCode, 0)
    const fresh = (await taskRead('node.context.get', { scope: nodeScope })).value as any
    a.equal(fresh.value.work.recentProgress[0].text, 'Reviewed context')
    const expected = { taskRevision: fresh.value.task.revision, nodeRevision: fresh.value.node.revision, roundId }
    const stale = await taskWrite('node.complete', 'cli-stale-completion', { scope: nodeScope, expected: { ...expected, nodeRevision: expected.nodeRevision + 1 }, input: { resultRefs: [{ resultId: 'cli-result', version: 1 }], reason: 'Done' } })
    a.equal(stale.exitCode, 1); a.equal((stale.value as any).error.code, 'revision-conflict')
    const complete = await taskWrite('node.complete', 'cli-completion', { scope: nodeScope, expected, input: { resultRefs: [{ resultId: 'cli-result', version: 1 }], reason: 'Done', taskGoalAchieved: true, analysisConfirmation: { flowRevision: fresh.value.task.flowRevision } } })
    a.equal(complete.exitCode, 0); a.equal((complete.value as any).value.data.node.round.state, 'completed')
    const cliRefusal = await cli.run(['business', 'projects', 'update', '--project', projectId, '--definition', JSON.stringify(definition), '--operation-id', 'cli-write-denied', '--expected-revision', '2', '--json'], 'icode-teams')
    a.equal(cliRefusal.exitCode, 1); a.equal((cliRefusal.value as any).error.code, 'permission-denied')
    await login('owner')
    const launch = (command: unknown, component = 'agent-execution') => client({ action: 'prepare', command }, component)
    a.equal((await launch({ action: 'launch.authority' })).result.subject, owner.userId)
    const forbiddenCaller = await launch({ action: 'launch.authority', caller: { componentId: 'agent-execution' } }, 'unrelated-preparer')
    a.equal(forbiddenCaller.status, 400); a.match(String(forbiddenCaller.error), /preparation-caller-denied/)
    const directPort = await client({ action: 'launch.authority', caller: { componentId: 'agent-execution' } })
    a.equal(directPort.status, 400); a.match(String(directPort.error), /preparation-caller-denied/)
    a.equal((await launch({ action: 'launch.project', projectId })).result.project.projectId, projectId)
    const checkout = join(root, 'checkout'), worktree = join(root, 'worktree'), wrong = join(root, 'wrong')
    await execute('git', ['init', checkout]); await execute('git', ['-C', checkout, 'remote', 'add', 'origin', 'git@github.com:Example-Org/Sample-Project.git'])
    await execute('git', ['-C', checkout, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial'])
    await execute('git', ['-C', checkout, 'worktree', 'add', '--detach', worktree])
    await execute('git', ['init', wrong]); await execute('git', ['-C', wrong, 'remote', 'add', 'origin', 'https://github.com/another/repository.git'])
    const workspaceTeam = (await call({ action:'create', name:'Workspace team' }, owner.accessToken, 'team-groups-server')).body
    const expectedIdentity = (await client({ action: 'request-identity' }, 'account-access')).result
    a.deepEqual((await client({ action: 'binding.member-list', expectedIdentity })).result, { ...expectedIdentity, bindings: [] })
    const inspected = await client({ action: 'workspace.inspect', root: worktree, teamId: workspaceTeam.id, expectedIdentity })
    a.equal(inspected.status, 200, JSON.stringify(inspected)); a.equal(inspected.result.repositories.length, 1)
    const adopted = inspected.result.repositories.map(({ repositoryId, identity, remoteUrl }: Record<string,string>) => ({ repositoryId, identity, remoteUrl }))
    const workspaceCreate = { action: 'workspace.create', operationId: randomUUID(), teamId: workspaceTeam.id, root: worktree, canonicalRoot: worktree, fingerprint: inspected.result.fingerprint, expectedIdentity,
      definition: { name: 'Created locally', description: '', visibility: 'public', businessOwnerId: owner.userId, repositories: adopted, resources: [] } }
    const staleScan = await client({ ...workspaceCreate, fingerprint: 'stale' })
    a.equal(staleScan.result.state, 'workspace-review-required'); a.equal((await call({ action: 'project.get', projectId:workspaceCreate.operationId }, owner.accessToken)).status,404)
    const bindingParent = join(root,'core','plugins','project-management','data')
    await mkdir(bindingParent, {recursive: true}); await writeFile(join(bindingParent,'bindings'), 'occupied')
    const partial = await client(workspaceCreate); a.match(String(partial.error),/项目已创建，本机目录绑定未确认/)
    a.equal((await call({ action:'project.get', projectId:workspaceCreate.operationId },owner.accessToken)).body.project.revision,1)
    await rm(join(bindingParent,'bindings'))
    const completed = await client(workspaceCreate)
    a.equal(completed.status,200,JSON.stringify(completed)); a.equal(completed.result.project.revision,1)
    a.deepEqual((await client(workspaceCreate)).result,completed.result)
    a.equal((await launch({ action:'launch.directory-resolve', projectId:workspaceCreate.operationId })).result.root,worktree)
    const switched = await client({ action:'binding.set', projectId:workspaceCreate.operationId, bindingId:'other', operationId:'switch-created-dir', root:checkout, expectedRevision:0, expectedSelectionRevision:1 })
    a.equal(switched.result.root,checkout)
    const acknowledged = await client({ ...workspaceCreate, action:'workspace.reconcile' })
    a.equal(acknowledged.result.root,checkout)
    a.equal((await client({...workspaceCreate, action:'workspace.reconcile', fingerprint:'changed-intent'})).status,400)
    const publicView = (await call({ action:'project.get', projectId:workspaceCreate.operationId },outsider.accessToken)).body
    a.deepEqual(publicView.project.repositories,adopted); a.equal(JSON.stringify(publicView).includes(root),false)
    const plain = join(root,'plain-project'); await mkdir(plain)
    const emptyScan = (await client({ action:'workspace.inspect', teamId:workspaceTeam.id, expectedIdentity, root:plain })).result
    const empty = await client({ ...workspaceCreate, operationId:randomUUID(), root:plain, canonicalRoot:plain, fingerprint:emptyScan.fingerprint, definition:{...workspaceCreate.definition,repositories:[]} })
    a.equal(empty.status,200,JSON.stringify(empty)); a.deepEqual(empty.result.project.repositories,[])
    a.equal((await launch({ action:'launch.directory-resolve', projectId:empty.result.project.projectId })).result.root,plain)
    const multi = join(root,'multi-workspace'); await mkdir(multi)
    for (const name of ['api','ui']) {
      await execute('git',['init',join(multi,name)])
      await execute('git',['-C',join(multi,name),'remote','add','origin','https://example.invalid/multi/'+name])
    }
    const inspectMulti = { action:'workspace.inspect', teamId:workspaceTeam.id, expectedIdentity, root:multi }
    a.equal((await client({ ...inspectMulti, expectedIdentity: { ...expectedIdentity, subject:member.userId } })).status,400)
    const multiScan = (await client(inspectMulti)).result
    const repositories = multiScan.repositories.map(({directories: _paths, ...repo}: { directories: string[]; repositoryId:string; identity:string; remoteUrl:string }) => repo)
    const multiCreate = { ...workspaceCreate, operationId:randomUUID(), root:multi, canonicalRoot:multi, fingerprint:multiScan.fingerprint, definition:{...workspaceCreate.definition, repositories,
      resources:[{resourceId:'ui-skill',kind:'repository-skill',title:'Browser Skill',repositoryId:repositories[1].repositoryId,path:'.agents/skills/ui'}]} }
    a.equal((await client({...multiCreate,teamId:team.id})).result.state,'workspace-review-required','a directory confirmation is specific to its team')
    const multiCreated = await client(multiCreate); a.equal(multiCreated.status,200,JSON.stringify(multiCreated))
    a.deepEqual(multiCreated.result.project.repositories,repositories); a.equal(repositories.length,2)
    const multiRoot = (await launch({action:'launch.directory-resolve',projectId:multiCreate.operationId})).result
    a.equal(multiRoot.root,multi)
    a.equal((await launch({...multiRoot.binding, action:'launch.repository-resolve',repositoryId:repositories[1].repositoryId})).result.root,join(multi,'ui'))
    const searched = await call({action:'project.search',teamId:workspaceTeam.id, query:'multi/ui',limit:20}, outsider.accessToken)
    a.deepEqual(searched.body.projects.map((r:{project:{projectId:string}}) => r.project.projectId),[multiCreate.operationId])
    const bind = (bindingId: string, directory: string) => client({ action: 'binding.set', projectId, operationId: `bind-${bindingId}`, bindingId, root: directory, expectedRevision: 0 })
    const resolve = (bindingId?: string, expectedRevision?: number) => client({ action: 'binding.resolve', projectId, ...(bindingId ? { bindingId } : {}), ...(expectedRevision === undefined ? {} : { expectedRevision }) })
    a.equal((await resolve()).result.reason, 'binding-missing')
    const missingSelected = (await client({ action: 'binding.selected', projectId })).result
    a.equal(missingSelected.valid, false); a.equal(missingSelected.reason, 'binding-missing'); a.equal(missingSelected.subject, owner.userId); a.equal(missingSelected.project.projectId, projectId)
    const normal = await bind('checkout', checkout); a.equal(normal.status, 200, JSON.stringify(normal)); a.equal(normal.result.revision, 1)
    a.deepEqual((await bind('checkout', checkout)).result, normal.result)
    a.equal((await bind('worktree', worktree)).result.revision, 1)
    a.equal((await launch({ action: 'launch.directory-resolve', projectId, bindingId: 'checkout', expectedRevision: 1 })).result.subject, owner.userId)
    a.equal((await resolve('worktree')).result.valid, true)
    a.equal((await bind('wrong', wrong)).result.revision, 1)
    a.equal((await bind('missing', join(root, 'absent'))).result.reason, 'directory-missing')
    await mkdir(join(checkout, 'sub'))
    a.equal((await bind('sub', join(checkout, 'sub'))).result.revision, 1)
    const selection = (bindingId: string, expectedRevision: number, operationId: string) => client({ action: 'binding.select', projectId, bindingId, expectedRevision, operationId })
    a.equal((await selection('checkout', 0, 'select-one')).result.revision, 1)
    const sessionSnapshot = (await resolve()).result
    a.equal(sessionSnapshot.subject, owner.userId)
    const verifySnapshot = () => client({ action: 'binding.verify-snapshot', ...sessionSnapshot.binding })
    a.equal((await verifySnapshot()).result.bindingState, 'unchanged')
    a.equal((await selection('worktree', 1, 'select-two')).result.revision, 2)
    a.equal((await resolve()).result.root, worktree)
    a.equal(sessionSnapshot.root, checkout)
    a.equal((await client({ action: 'binding.set', projectId, operationId: 'move-binding', bindingId: 'checkout', root: worktree, expectedRevision: 1 })).result.revision, 2)
    const originalDirectory = (await verifySnapshot()).result
    a.equal(originalDirectory.valid, true); a.equal(originalDirectory.root, checkout); a.equal(originalDirectory.bindingState, 'changed'); a.equal(originalDirectory.currentRevision, 2)
    const launchVerified = (await launch({ action: 'launch.directory-verify', ...sessionSnapshot.binding })).result
    a.equal(launchVerified.root, checkout); a.equal(launchVerified.binding.revision, 1); a.equal(launchVerified.bindingState, 'changed'); a.equal(launchVerified.currentRevision, 2)
    a.equal((await resolve('checkout', 99)).result.reason, 'binding-revision-conflict')
    await writeFile(join(checkout, 'uncommitted.txt'), 'keep')
    await resolve('checkout'); a.equal(await readFile(join(checkout, 'uncommitted.txt'), 'utf8'), 'keep')
    await login('member')
    a.equal((await verifySnapshot()).result.subject, member.userId, 'E must compare the authenticated returned subject with its original receipt')
    a.equal((await client({ action: 'binding.list', projectId })).result.bindings.length, 0)
    const memberMissingSelected = (await client({ action: 'binding.selected', projectId })).result
    a.equal(memberMissingSelected.valid, false); a.equal(memberMissingSelected.reason, 'binding-missing'); a.equal(memberMissingSelected.subject, member.userId); a.equal(memberMissingSelected.project.projectId, projectId)
    a.equal((await bind('member', worktree)).result.root, worktree)
    const publicBinding = await client({ action: 'binding.set', projectId: publicProjectId, operationId: 'public-bind', bindingId: 'checkout', root: checkout, expectedRevision: 0 })
    a.equal(publicBinding.result.root, checkout)
    const memberIdentity = (await client({ action: 'request-identity' }, 'account-access')).result
    const memberList = { action: 'binding.member-list', expectedIdentity: memberIdentity }
    const memberBindings = (await client(memberList)).result.bindings
    a.deepEqual(memberBindings.map((item: { projectId: string }) => item.projectId).sort(), [projectId, publicProjectId].sort())
    const publicSnapshot = memberBindings.find((item: { projectId: string }) => item.projectId === publicProjectId)
    a.equal(publicSnapshot.valid, true)
    a.match(publicSnapshot.lifecycleId, /^[a-f0-9]{64}$/)
    const memberResolve = { action: 'binding.resolve', projectId: publicProjectId, bindingId: 'checkout', expectedRevision: 1, expectedRoot: checkout, expectedLifecycleId: publicSnapshot.lifecycleId, expectedIdentity: memberIdentity }
    a.equal((await client(memberResolve)).result.root, checkout)
    await login('owner')
    a.equal((await client(memberList)).status, 400)
    a.equal((await client(memberResolve)).status, 400)
    a.equal((await client({ action: 'binding.list', projectId })).result.bindings.length, 4)
    await core.close(); core = await startCore({ credential: 'local', dataDir: join(root, 'core'), businessUrl: host.url, sourceLauncher: await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1'), sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })) })
    a.equal((await resolve()).result.root, worktree, 'selection and user bindings restore after client restart')
    await rm(worktree, { recursive: true, force: true })
    a.equal((await resolve()).result.reason, 'directory-missing')
    const pg = new Pool({ connectionString: testPgOptions().url, max: 1 })
    try { const stored = JSON.stringify((await pg.query('SELECT document FROM project_management.projects')).rows); a.equal(stored.includes(root), false) } finally { await pg.end() }
    const port = Number(new URL(host.url).port)
    await host.close(); host = await createBusinessHost({ ...options, port })
    a.equal((await call({ action: 'project.get', projectId }, member.accessToken)).body.project.revision, 2)
    const moved = join(root, 'moved-checkout')
    await rename(checkout, moved); await symlink(moved, checkout, process.platform === 'win32' ? 'junction' : 'dir')
    a.equal((await verifySnapshot()).result.reason, 'directory-root-changed')
    await rm(checkout, { force: true }); await rename(moved, checkout); await rm(checkout, { recursive: true, force: true })
    a.equal((await verifySnapshot()).result.reason, 'directory-missing')
    a.equal((await call({ action: 'project.update', projectId, operationId: 'change-remote', expectedRevision: 2, definition: { ...definition, repository: { ...definition.repository, remoteUrl: 'https://github.com/another/repository', identity: 'github.com/another/repository' } } }, owner.accessToken)).status, 200)
    a.equal((await verifySnapshot()).result.reason, 'directory-missing', 'source changes do not replace the saved session directory')
    const transfer = { action: 'project.update', projectId: publicProjectId, operationId: 'transfer-owner', expectedRevision: 2, definition: { ...definition, businessOwnerId: owner.userId, visibility: 'public' } }
    const handedOver = await call(transfer, member.accessToken); a.equal(handedOver.status, 200, JSON.stringify(handedOver.body)); a.equal(handedOver.body.project.revision, 3); a.equal(handedOver.body.permissions.write, false)
    const handoverReplay = await call(transfer, member.accessToken); a.equal(handoverReplay.status, 200); a.deepEqual(handoverReplay.body.project, handedOver.body.project); a.equal(handoverReplay.body.permissions.write, false)
    a.equal((await call({ ...transfer, definition: { ...transfer.definition, name: 'Changed retry' } }, member.accessToken)).status, 409)
    a.equal((await call({ ...transfer, operationId: 'old-owner-after-handover', expectedRevision: 3 }, member.accessToken)).status, 403, 'new writes use the locked current business owner')
    a.equal((await call({ action: 'project.get', projectId: publicProjectId }, owner.accessToken)).body.permissions.write, true)

    const peerPool = new Pool({ connectionString: testPgOptions().url, max: 2 })
    const peerObserved = observedTestContext('project-foundation-peer-groups')
    try {
      const peerDatabase: PluginDatabase = { dialect: 'postgres', schema: 'team_groups',
        query: async (sql, params) => {
          const client = await peerPool.connect()
          try { await client.query('SET search_path TO team_groups'); return await client.query(sql, params as never[]) as any }
          finally { client.release() }
        },
        transaction: async body => {
          const client = await peerPool.connect()
          try {
            await client.query('BEGIN')
            await client.query('SET LOCAL search_path TO team_groups')
            const result = await body({ dialect: 'postgres', schema: 'team_groups', query: (sql, params) => client.query(sql, params as never[]) as any } as PluginDatabaseTransaction)
            await client.query('COMMIT')
            return result
          } catch (error) { await client.query('ROLLBACK'); throw error }
          finally { client.release() }
        },
      }
      const groupArtifact = JSON.parse(await readFile(join(root, 'team-groups-server.json'), 'utf8')) as { files: Record<string, string> }
      const groupModule = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(groupArtifact.files['server.js']!).toString('base64')}`)
      await groupModule.default(peerObserved.context, { dataDir: join(root, 'peer-groups'), database: peerDatabase, initialization: { version: 1, providers: [] } })
      const peerGroups = (peerObserved.context as unknown as Record<string, { call(input: unknown, principal: { subject: string }, callPlugin: () => Promise<never>): Promise<unknown> }>)['team-groups-server']
      await peerGroups.call({ action: 'remove-member', groupId: team.id, userId: member.userId }, { subject: owner.userId }, async () => { throw new Error('unexpected peer call') })
    } finally { await peerObserved.context.fiber.dispose(); await peerPool.end() }
    const directoryAfterRemoval = await call({ action: 'project.members.search', projectId, query: 'member', limit: 20 }, owner.accessToken)
    a.equal(directoryAfterRemoval.status, 200, JSON.stringify(directoryAfterRemoval.body)); a.equal(directoryAfterRemoval.body.totalMatches, 0); a.deepEqual(directoryAfterRemoval.body.members, [])
    const revokedPublic = (await access(member.accessToken)).body
    a.equal(revokedPublic.access, 'public'); a.equal(revokedPublic.membershipRevision, 0); a.equal(revokedPublic.permissions.manage, false); a.equal(revokedPublic.permissions.loadContext, false)
    a.equal((await call({ action: 'project.access.resolve', projectId }, member.accessToken)).status, 403)
    a.equal((await call({ action: 'project.get', projectId }, member.accessToken)).status, 403)
    a.equal((await call(transfer, member.accessToken)).status, 403)
    a.equal((await access(owner.accessToken)).body.permissions.manage, true)
    a.equal((await access(member.accessToken)).body.permissions.manage, false)
    const makePrivate = { ...transfer, operationId: 'private-project', expectedRevision: 3, definition: { ...transfer.definition, visibility: 'team' } }
    a.equal((await call(makePrivate, owner.accessToken)).status, 200)
    a.equal((await access(outsider.accessToken)).status, 403)
    a.equal((await call({ action: 'project.get', projectId: publicProjectId }, outsider.accessToken)).status, 403)
    a.deepEqual((await call({ action: 'project.list', teamId: team.id }, outsider.accessToken)).body.projects, [])
    a.equal((await publicTask(outsider.accessToken)).status, 403, 'Task authority immediately follows a project becoming private')
    const makePublic = { ...transfer, operationId: 'public-project', expectedRevision: 4 }
    a.equal((await call(makePublic, owner.accessToken)).status, 200)
    a.equal((await access(outsider.accessToken)).body.access, 'public')
    a.equal((await publicTask(outsider.accessToken)).status, 200)
    await login('member')
    const revokedPublicBinding = await client({ action: 'binding.list', projectId: publicProjectId })
    a.equal(revokedPublicBinding.status, 400); a.equal(JSON.stringify(revokedPublicBinding).includes(checkout), false)
    a.deepEqual((await client(memberList)).result, { ...memberIdentity, bindings: [] })
    const revokedResolve = await client(memberResolve)
    a.equal(revokedResolve.status, 400)
    a.equal(JSON.stringify(revokedResolve).includes(checkout), false)
    a.equal((await launch({ action: 'launch.project', projectId: publicProjectId })).status, 400)
    a.equal((await launch({ action: 'launch.authority' })).result.subject, member.userId)
    const revokedLaunch = await launch({ action: 'launch.project', projectId })
    a.equal(revokedLaunch.status, 400); a.match(String(revokedLaunch.error), /403|forbidden/)
    a.equal((await call({ action: 'project.membership', projectId, subjects: [member.userId, randomUUID()] }, owner.accessToken)).body.subjects.every((s: any) => s.eligible === false), true)
    a.equal((await client({ action: 'binding.list', projectId })).status, 400, 'local saved bindings do not bypass fresh project authorization')
    a.equal((await client({ action: 'binding.selected', projectId })).status, 400, 'aggregated directory inspection also requires current membership')
    a.equal((await call({ action: 'project.launch-view', projectId: publicProjectId }, outsider.accessToken)).status, 403, 'public reading never grants launch authority')
    const corruption = new Pool({ connectionString: testPgOptions().url, max: 1 })
    try {
      const original = (await corruption.query('SELECT document FROM project_management.projects WHERE id=$1', [publicProjectId])).rows[0]!.document
      await corruption.query("UPDATE project_management.projects SET document=jsonb_set(document,'{teamId}',to_jsonb($2::text)) WHERE id=$1", [publicProjectId, teamB.id])
      a.equal((await access(outsider.accessToken)).status, 500, 'corrupt scope cannot grant public or team access')
      a.equal((await call({ action: 'project.list' }, owner.accessToken)).status, 500, 'list cannot expose a corrupt project under another team scope')
      await corruption.query('UPDATE project_management.projects SET document=$2::jsonb WHERE id=$1', [publicProjectId, JSON.stringify(original)])
      const restored = await access(outsider.accessToken)
      a.equal(restored.status, 200, JSON.stringify(restored.body)); a.equal(restored.body.access, 'public')
    } finally { await corruption.end() }
    await client({ action: 'logout' }, 'account-access')
    a.equal((await client({ action: 'binding.list', projectId })).status, 400)
  } finally {
    await core?.close(); await host?.close(); await receiver.close(); await rm(root, { recursive: true, force: true })
  }
  })
})
