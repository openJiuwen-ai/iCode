// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { registerPluginCommands } from '../../../../framework/client/cli/src/plugin-commands.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/pack.js'
import { packProjectManagement, packProjectManagementService } from '../../../foundation/project-management/pack.js'
import { packTeamCollaboration } from '../../../domain/team-collaboration/pack.js'
import { packTeamCollaborationService } from '../../../domain/team-collaboration/src/service/pack.js'
import { packCollaborationWorkflowService } from '../../../domain/collaboration-workflow/pack.js'
import { packDataPlatformServer } from '../../../domain/data-platform/src/service/pack.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import versions from '../../../../engineering/release/versions.json' with { type: 'json' }
import type { TaskNodeContext, TaskReceipt, TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import type { ProjectMembersPage } from '@icode-teams/plugin-sdk/foundation/workspace'
import type { WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { PluginCliResult } from '../../../../framework/shared/plugin-contracts/cli-contribution.js'

flowTest('bound project member search resolves one real account once for three node assignments and rejects stale eligibility', { category: 'business', timeout: 120_000 }, async (flow, t) => {
  await resetPluginStores()
  const root = await mkdtemp(join(tmpdir(), 'project-members-')), receiver = await telemetryReceiver()
  const records: TelemetryRecord[] = [], readRecords = () => records
  const parents = (componentId: string, cli = true) => [
    ...(cli ? [{ name: 'core.local_api', componentId: 'client-core' }, { name: 'plugin.call', componentId: componentId.replace(/-server$/, '') }] : []),
    { name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'business.request', componentId }, { name: 'service.business.call', componentId },
  ]
  const signing = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined, core: Awaited<ReturnType<typeof startCore>> | undefined
  t.after(async () => { await core?.close(); await host?.close(); await receiver.close(); await rm(root, { recursive: true, force: true }) })
  const service = async (component: string, input: unknown, token?: string) => {
    const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
    const response: Response = await fetch(`${host!.url}/business/${component}/call`, { method: 'POST', headers, body: JSON.stringify({ input }) })
    return { status: response.status, body: await response.json() as any }
  }
  const client = async (component: string, input: unknown) => {
    const headers = { authorization: 'Bearer local', 'content-type': 'application/json' }; traceHeaders(headers)
    const response: Response = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/${component}/call`, { method: 'POST', headers, body: JSON.stringify(input) })
    return { status: response.status, body: await response.json() as any }
  }
  let owner: any, member: any, outsider: any, team: any, otherTeam: any
  const projectId = randomUUID(), publicProjectId = randomUUID()
  await flow.precondition('Create isolated real account/team/project providers and install their public CLI contributions', async (a: Assertions) => {
    host = await createBusinessHost({ dataDir: join(root, 'service'), publicKey: signing.publicKey, token: 'management', callToken: 'service', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: receiver.url, recordTelemetry: record => records.push(record),
      githubApp: { tokenEncryptionKey: 'project-member-test-only' }, objectStorage: { schemaVersion: 1, stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'members/' } }, bindings: {
        'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        'team-collaboration-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        'data-platform-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 256 * 1024 * 1024, maxAccessTtlSeconds: 300 },
      } } })
    for (const [componentId, pack] of [['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService], ['project-management-server', packProjectManagementService], ['data-platform-server', packDataPlatformServer], ['collaboration-workflow-server', packCollaborationWorkflowService], ['team-collaboration-server', packTeamCollaborationService]] as const) {
      const version = versions.components[componentId], path = join(root, `${componentId}.json`)
      await pack(version, path); const bytes = await readFile(path), artifact = JSON.parse(bytes.toString())
      const release = { componentId, version, dependencies: artifact.dependencies, hostApi: artifact.hostApi, type: 'feature', publisher: 'test', artifact: 'artifact.json', sha256: sha256(bytes), signature: signRelease(signing.privateKey, componentId, version, sha256(bytes)) }
      const response: Response = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      a.equal(response.status, 200, await response.text())
    }
    for (const username of ['owner', 'member_a', 'outsider']) {
      const result = await service('account-access-server', { action: 'register', username, password: `${username}-password` }); a.equal(result.status, 200)
      if (username === 'owner') owner = result.body; else if (username === 'member_a') member = result.body; else outsider = result.body
    }
    const named = await service('account-access-server', { action: 'profile-update', displayName: '成员甲', department: '研发部' }, member.accessToken); a.equal(named.status, 200); a.equal(named.body.displayName, '成员甲')
    team = (await service('team-groups-server', { action: 'create', name: 'Assignment team' }, owner.accessToken)).body
    otherTeam = (await service('team-groups-server', { action: 'create', name: 'Other team' }, outsider.accessToken)).body
    a.equal((await service('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)).status, 200)
    for (const [id, teamId, businessOwnerId, visibility, token] of [[projectId, team.id, owner.userId, 'team', owner.accessToken], [publicProjectId, otherTeam.id, outsider.userId, 'public', outsider.accessToken]]) {
      a.equal((await service('project-management-server', { action: 'project.create', projectId: id, teamId, operationId: `create-${id}`, definition: { name: 'Assignment project', description: '', businessOwnerId, visibility, repository: { repositoryId: 'primary', remoteUrl: 'https://github.com/example/repo', identity: 'github.com/example/repo' }, resources: [] } }, token)).status, 200)
    }
    core = await startCore({ credential: 'local', dataDir: join(root, 'core'), businessUrl: host.url, recordTelemetry: record => records.push(record),
      sourceLauncher: await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1'), sourceUiHostCapabilities: () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })) })
    for (const artifact of [await packAccountAccess(versions.components['account-access'], join(root, 'account-client.json')), await packProjectManagement(versions.components['project-management'], join(root, 'project-client.json')), await packTeamCollaboration(versions.components['team-collaboration'], join(root, 'collaboration-client.json'))]) {
      artifact.manifest.sourceKind ??= 'teams'
      const directory = join(root, `bundle-${artifact.manifest.id}`); await mkdir(directory)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
      await Promise.all(Object.entries(artifact.files).map(([name, content]) => writeFile(join(directory, name), content)))
      const response: Response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: JSON.stringify({ manifest: artifact.manifest, artifactPath: directory }) })
      a.equal(response.status, 200, await response.text())
    }
    a.equal((await client('account-access', { action: 'login', username: 'owner', password: 'owner-password' })).status, 200)
  })
  const registry = new CliRegistry(), executions: Array<{ command: string; kind?: string; requestBytes: number; responseBytes: number }> = []
  let loseAssignmentResponse = false
  await registerPluginCommands(registry, async (path, input) => {
    const headers = { authorization: 'Bearer local', 'content-type': 'application/json' }; traceHeaders(headers)
    const response: Response = await fetch(`http://127.0.0.1:${core!.port}${path}`, { method: input === undefined ? 'GET' : 'POST', headers, ...(input === undefined ? {} : { body: JSON.stringify(input) }) })
    const result = await response.json() as any
    if (!response.ok) throw Object.assign(new Error(String(result.error)), { status: response.status })
    if (path === '/api/cli/execute') {
      const value = input as { commandId: string; values: { kind?: string } }
      executions.push({ command: value.commandId, kind: value.values.kind, requestBytes: Buffer.byteLength(JSON.stringify(input)), responseBytes: Buffer.byteLength(JSON.stringify(result)) })
      if (loseAssignmentResponse && value.values.kind === 'node.assign') { loseAssignmentResponse = false; throw new Error('test: response lost after committed assignment') }
    }
    return result
  })
  const taskId = randomUUID()
  const identity = (await client('account-access', { action: 'request-identity' })).body.result
  const context: WorkInvocationContext = { contractVersion: 1, componentId: 'team-collaboration', scope: { projectId, taskId }, authority: { subject: identity.subject, serviceBindingId: identity.serviceBindingId }, source: { sessionId: 'assignment-session', cwd: root, owner: { adapterId: 'chrys', instanceId: 'isolated-test', environment: 'local' } }, locator: { requestId: 'assignment-request', componentId: 'team-collaboration' } }
  const run = (argv: string[], bound = context) => registry.run([...argv, '--context', JSON.stringify(bound), '--json'], 'icode-teams')
  const search = (query?: string, limit = 20, cursor?: string, bound = context) => run(['business', 'projects', 'members', 'search', '--limit', String(limit), ...(query === undefined ? [] : ['--query', query]), ...(cursor ? ['--cursor', cursor] : [])], bound)
  const task = (effect: 'read' | 'write', kind: string, body?: object, operationId?: string, nodeId?: string) => run(['business', 'collaboration', 'task', effect, '--kind', kind, ...(body ? ['--input', JSON.stringify(body)] : []), ...(operationId ? ['--operation-id', operationId] : []), ...(nodeId ? ['--node', nodeId] : [])])
  const value = <T>(result: { value?: unknown }) => (result.value as Extract<PluginCliResult, { status: 'ok' }>).value as T
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const help = await registry.run(['business', 'projects', 'members', 'search', '--help', '--json'], 'icode-teams')
    a.equal((help.value as any).documentation.inputSchema.properties.limit.maximum, 100)
    a.ok((help.value as any).documentation.inputSchema.properties.context)
    const page = value<ProjectMembersPage>(await search()); a.equal(page.totalMatches, 2); a.deepEqual(page.members.map(member => member.role).sort(), ['member', 'owner'])
    a.deepEqual(page.members.map(member => member.username).sort(), ['member_a', 'owner']); a.equal(page.hasMore, false)
    const namedMember = page.members.find(row => row.userId === member.userId)!, unnamedOwner = page.members.find(row => row.userId === owner.userId)!
    a.deepEqual(Object.keys(unnamedOwner).sort(), ['employeeNumber', 'role', 'userId', 'username'], 'an account without a confirmed name carries only its identity')
    a.equal(unnamedOwner.displayName, undefined); a.equal(unnamedOwner.username, 'owner'); a.equal(unnamedOwner.employeeNumber, 'owner', 'a local account mirrors its username as employee number')
    a.deepEqual(Object.keys(namedMember).sort(), ['department', 'displayName', 'employeeNumber', 'role', 'userId', 'username'])
    a.equal(namedMember.displayName, '成员甲'); a.equal(namedMember.department, '研发部'); a.equal(namedMember.employeeNumber, 'member_a'); a.equal(namedMember.username, 'member_a')
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const byName = value<ProjectMembersPage>(await search('成员甲')); a.equal(byName.match, 'exact'); a.equal(byName.totalMatches, 1); a.equal(byName.members[0].userId, member.userId); a.equal(byName.members[0].displayName, '成员甲')
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const byPartialName = value<ProjectMembersPage>(await search('成员')); a.equal(byPartialName.match, 'partial'); a.equal(byPartialName.totalMatches, 1); a.equal(byPartialName.members[0].userId, member.userId)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const page = value<ProjectMembersPage>(await search('MEMBER_A')); a.equal(page.match, 'exact'); a.equal(page.totalMatches, 1); a.equal(page.members[0].userId, member.userId); a.equal(page.members[0].employeeNumber, 'member_a', 'the employee number is part of the exact-match keys')
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server', false) }, async (a: Assertions) => {
    const result = await service('project-management-server', { action: 'project.members.search', projectId, limit: 20 }, member.accessToken)
    a.equal(result.status, 200); a.equal(result.body.subject, member.userId); a.equal(result.body.members.find((person: any) => person.userId === owner.userId).role, 'owner')
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const page = value<ProjectMembersPage>(await search('mem')); a.equal(page.match, 'partial'); a.equal(page.totalMatches, 1)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const page = value<ProjectMembersPage>(await search('absent')); a.equal(page.match, 'none'); a.equal(page.totalMatches, 0); a.deepEqual(page.members, []); a.equal(page.nextCursor, null)
  })
  let first!: ProjectMembersPage
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    first = value<ProjectMembersPage>(await search(undefined, 1)); a.equal(first.members.length, 1); a.equal(first.totalMatches, 2); a.equal(first.hasMore, true); a.ok(first.nextCursor)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const page = value<ProjectMembersPage>(await search(undefined, 1, first.nextCursor!)); a.equal(page.totalMatches, 2); a.equal(page.hasMore, false); a.notEqual(page.members[0].userId, first.members[0].userId)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'error', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const result = await search('member a', 1, first.nextCursor!); a.equal(result.exitCode, 1); a.equal((result.value as any).error.code, 'revision-conflict')
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'error', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const result = await search(undefined, 20, undefined, { ...context, scope: { projectId: publicProjectId } }); a.equal(result.exitCode, 1); a.equal((result.value as any).error.code, 'permission-denied')
  })
  await observedOperation(flow, readRecords, { name: 'collab.task.task.create', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => {
    const result = await task('write', 'task.create', { scope: { taskId }, input: { title: '修复测试问题', typeKey: 'bug', goal: '完成修复', completionCriteria: '回归通过' } }, 'assignment-task-create'); a.equal(result.exitCode, 0)
  })
  let view!: TaskView
  await observedOperation(flow, readRecords, { name: 'collab.task.task.view.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => {
    view = value<TaskView>(await task('read', 'task.view.get')); a.deepEqual(view.flow.nodes.map(node => node.title), ['定位与根因分析', '修复与回归验证', 'PR 审查与合入'])
  })
  const sequenceStart = executions.length
  let resolved!: ProjectMembersPage
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    resolved = value<ProjectMembersPage>(await search('member a')); a.equal(resolved.match, 'normalized'); a.equal(resolved.totalMatches, 1); a.equal(resolved.members[0].userId, member.userId)
  })
  let lastAssignment: { body: object; operationId: string; nodeId: string; receipt: TaskReceipt } | undefined
  for (const node of view.nodes) {
    let fresh!: TaskNodeContext
    await observedOperation(flow, readRecords, { name: 'collab.task.node.context.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => { fresh = value<TaskNodeContext>(await task('read', 'node.context.get', undefined, undefined, node.nodeId)); a.equal(fresh.node.nodeId, node.nodeId) })
    const body = { expected: { taskRevision: fresh.task.revision, nodeRevision: fresh.node.revision, roundId: fresh.node.round.roundId }, input: { ownerId: resolved.members[0].userId, reason: '交给 member a' } }, operationId = `assign-${node.nodeId}`
    await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => {
      const result = await task('write', 'node.assign', body, operationId, node.nodeId); const receipt = value<TaskReceipt>(result)
      a.equal(result.exitCode, 0); a.equal(receipt.data.node!.ownerId, member.userId)
      lastAssignment = { body, operationId, nodeId: node.nodeId, receipt }
    })
  }
  await observedOperation(flow, readRecords, { name: 'collab.task.task.view.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => {
    const sequence = executions.slice(sequenceStart)
    a.equal(sequence.filter(item => item.command === 'project-members-search').length, 1); a.equal(sequence.length, 7)
    a.ok(sequence.find(item => item.command === 'project-members-search')!.responseBytes < 4096)
    console.info(JSON.stringify({ metric: 'named-three-node-assignment', startingPoint: 'known task and returned node mapping', publicCliExecutions: sequence.length, memberResolutions: 1, cliRequestBytes: sequence.map(item => item.requestBytes), responseBytes: sequence.map(item => item.responseBytes), modelToolCalls: 'not measured by this CLI/service test' }))
    const result = value<TaskView>(await task('read', 'task.view.get')); a.ok(result.nodes.every(node => node.ownerId === member.userId)); a.equal(result.task.revision, lastAssignment!.receipt.data.task.revision)
  })
  await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => {
    const replay = value<TaskReceipt>(await task('write', 'node.assign', lastAssignment!.body, lastAssignment!.operationId, lastAssignment!.nodeId)); a.deepEqual(replay, lastAssignment!.receipt)
  })
  await observedOperation(flow, readRecords, { name: 'collab.task.node.context.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => { const fresh = value<TaskNodeContext>(await task('read', 'node.context.get', undefined, undefined, view.nodes[0].nodeId)); a.ok(fresh.node); a.equal(fresh.task.revision, lastAssignment!.receipt.data.task.revision); view = { ...view, task: fresh.task, nodes: [fresh.node] } })
  const unknownBody = { expected: { taskRevision: view.task.revision, nodeRevision: view.nodes[0].revision, roundId: view.nodes[0].round.roundId }, input: { ownerId: owner.userId, reason: '可恢复的交接' } }
  await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => { loseAssignmentResponse = true; const result = await task('write', 'node.assign', unknownBody, 'assignment-unknown', view.nodes[0].nodeId); a.equal(result.exitCode, 3); a.equal((result.value as any).status, 'unknown') })
  let committed!: TaskReceipt
  await observedOperation(flow, readRecords, { name: 'collab.task.operation.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => { committed = value<TaskReceipt>(await task('read', 'operation.get', { input: { operationId: 'assignment-unknown' } })); a.equal(committed.state, 'committed'); a.equal(committed.data.node!.ownerId, owner.userId) })
  await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => { const replay = value<TaskReceipt>(await task('write', 'node.assign', unknownBody, 'assignment-unknown', view.nodes[0].nodeId)); a.equal(replay.changeSequence, committed.changeSequence) })
  await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server', false) }, async (a: Assertions) => {
    const result = await service('team-collaboration-server', { contractVersion: 1, action: 'node.assign', scope: { ...context.scope, nodeId: view.nodes[0].nodeId }, expected: { taskRevision: committed.data.task.revision, nodeRevision: committed.data.node!.revision, roundId: committed.data.node!.round.roundId }, input: unknownBody.input, operationId: 'member-can-assign' }, member.accessToken)
    a.equal(result.status, 200); a.equal(result.body.data.node.ownerId, owner.userId)
  })
  let alternative: any
  await flow.precondition('Add a second actual account with the same separator-normalized name to exercise ambiguity', async (a: Assertions) => {
    const account = await service('account-access-server', { action: 'register', username: 'member-a', password: 'alternative-password' }); a.equal(account.status, 200); alternative = account.body
    a.equal((await service('team-groups-server', { action: 'add-member', groupId: team.id, userId: alternative.userId }, owner.accessToken)).status, 200)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const page = value<ProjectMembersPage>(await search('member a', 1)); a.equal(page.match, 'normalized'); a.equal(page.totalMatches, 2); a.equal(page.members.length, 1); a.equal(page.hasMore, true)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'ok', parentOperations: parents('project-management-server') }, async (a: Assertions) => {
    const page = value<ProjectMembersPage>(await search('member_a')); a.equal(page.match, 'exact'); a.equal(page.totalMatches, 1); a.equal(page.members[0].userId, member.userId)
  })
  await observedOperation(flow, readRecords, { name: 'groups.members.directory', componentId: 'team-groups-server', terminal: 'error', parentOperations: parents('team-groups-server', false) }, async (a: Assertions) => {
    a.equal((await service('team-groups-server', { action: 'members.directory', groupId: team.id, caller: { componentId: 'project-management-server' } }, owner.accessToken)).status, 403)
  })
  await observedOperation(flow, readRecords, { name: 'groups.leave-group', componentId: 'team-groups-server', terminal: 'ok', parentOperations: parents('team-groups-server', false) }, async (a: Assertions) => { a.equal((await service('team-groups-server', { action: 'leave-group', groupId: team.id }, member.accessToken)).status, 200) })
  let fresh!: TaskNodeContext
  await observedOperation(flow, readRecords, { name: 'collab.task.node.context.get', componentId: 'team-collaboration-server', terminal: 'ok', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => { fresh = value<TaskNodeContext>(await task('read', 'node.context.get', undefined, undefined, view.nodes[0].nodeId)); a.equal(fresh.node.ownerId, owner.userId) })
  await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'error', parentOperations: parents('team-collaboration-server') }, async (a: Assertions) => {
    const result = await task('write', 'node.assign', { expected: { taskRevision: fresh.task.revision, nodeRevision: fresh.node.revision, roundId: fresh.node.round.roundId }, input: { ownerId: resolved.members[0].userId, reason: '过期身份' } }, 'assign-departed', fresh.node.nodeId)
    a.equal(result.exitCode, 1); a.match((result.value as any).error.message, /current project member/)
  })
  await observedOperation(flow, readRecords, { name: 'collab.task.node.assign', componentId: 'team-collaboration-server', terminal: 'error', parentOperations: parents('team-collaboration-server', false) }, async (a: Assertions) => {
    const result = await service('team-collaboration-server', { contractVersion: 1, action: 'node.assign', scope: { ...context.scope, nodeId: fresh.node.nodeId }, expected: { taskRevision: fresh.task.revision, nodeRevision: fresh.node.revision, roundId: fresh.node.round.roundId }, input: { ownerId: owner.userId, reason: '退出后不能分派' }, operationId: 'departed-actor-cannot-assign' }, member.accessToken)
    a.equal(result.status, 403)
  })
  await observedOperation(flow, readRecords, { name: 'projects.project.members.search', componentId: 'project-management-server', terminal: 'error', parentOperations: parents('project-management-server') }, async (a: Assertions) => { const result = await search(undefined, 1, first.nextCursor!); a.equal(result.exitCode, 1); a.equal((result.value as any).error.code, 'revision-conflict') })
})
