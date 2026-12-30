// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { personSecondaryLabel } from '@icode-teams/plugin-sdk/ui/workspace'
import assert from 'node:assert/strict'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { registerProjectCommands, projectCliInput, projectCliResult, projectCliContributions } from '../../../foundation/project-management/src/client/cli.js'
import { checkedRepository, command, repositoryIdentity, projectLaunchInput } from '../../../foundation/project-management/src/shared/validation.js'
import { fenceProjectWriter } from '../../../foundation/project-management/src/service/project-lifecycle.js'
import type { PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { projectMembersPage } from '../../../foundation/project-management/src/service/project-members.js'
import { projectCliError } from '../../../foundation/project-management/src/client/cli.js'
import {
  editableOverviewCardSettings,
  isProjectOverviewCardId,
  resolveProjectOverviewCards,
  type DirectoryBindingSnapshot,
  type DirectoryResolution,
  type MemberBindingCheckCommand,
  type MemberBindingList,
  type ProjectLocalCommand,
  type Project,
} from '@icode-teams/plugin-sdk/foundation/workspace'
import { checkedTaskKernelCommand } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import type { WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import type { PluginCliResult } from '../../../../framework/shared/plugin-contracts/cli-contribution.js'
caseTest('project CLI validates command shape before dispatch and preserves directory failure exit status', { category: 'unit', reason: 'The public CLI schema must reject identity injection and forward only declared plugin commands; a failed directory inspection must have a failing exit status.' }, async () => {
  const registry = new CliRegistry(), requests: unknown[] = []
  registerProjectCommands(registry, async input => { requests.push(input); return { contractVersion: 1, valid: false, reason: 'binding-missing', diagnostic: 'Select checkout' } })
  const result = await registry.run(['projects', 'binding', 'resolve', '--project', 'p1', '--json'], 'icode-teams')
  assert.equal(result.exitCode, 1); assert.equal(result.json, true)
  assert.deepEqual(requests, [{ action: 'binding.resolve', projectId: 'p1' }])
  await assert.rejects(registry.run(['projects', 'get', '--project', 'p1', '--subject', 'someone-else'], 'icode-teams'), /unknown option/)
  assert.throws(() => projectCliInput({ action: 'project.get', values: { project: 'p1' }, actor: 'admin' }), /unexpected field/)
  assert.throws(() => projectCliInput({ action: 'project.get', values: { project: 'p1', action: 'project.list' } }), /unexpected field/)
  assert.equal(requests.length, 1)
})

caseTest('project member query ranks real names without inventing aliases and preserves ambiguity across bounded pages', { category: 'unit', reason: 'Isolate deterministic matching and pagination over an exact scoped provider snapshot; no business authorization is simulated as verified.' }, async () => {
  const project = { projectId: 'p', teamId: 't', revision: 1 } as Project
  const people = [{ userId: 'owner', role: 'owner', username: 'Owner', displayName: '项目负责人', employeeNumber: 'E001' }, { userId: 'a', role: 'member', username: 'member_a', displayName: '成员甲', employeeNumber: 'E002' }, { userId: 'b', role: 'admin', username: 'member-a' }, { userId: 'c', role: 'member', username: 'MemberA', displayName: '成员甲' }]
  const calls: unknown[] = []
  const peer = async (component: string, input: unknown) => {
    calls.push({ component, input })
    if (component === 'team-groups-server') return { groupId: 't', revision: 7, members: people.map(({ userId, role }) => ({ userId, role })) }
    const request = input as { action: string; userIds: string[] }; assert.equal(request.action, 'lookup-employees')
    return people.filter(person => request.userIds.includes(person.userId)).map(({ userId, username, displayName, employeeNumber }) => ({ id: userId, username, employeeNumber: employeeNumber ?? '', ...(displayName ? { displayName } : {}) }))
  }
  const search = { action: 'project.members.search' as const, projectId: 'p', query: 'member a', limit: 1 }
  const first = await projectMembersPage(search, project, 'owner', peer)
  assert.equal(first.match, 'normalized'); assert.equal(first.totalMatches, 3); assert.equal(first.members.length, 1); assert.equal(first.hasMore, true)
  const second = await projectMembersPage({ ...search, cursor: first.nextCursor! }, project, 'owner', peer)
  assert.equal(second.totalMatches, 3); assert.equal(second.hasMore, true); assert.notEqual(second.members[0].userId, first.members[0].userId)
  const third = await projectMembersPage({ ...search, cursor: second.nextCursor! }, project, 'owner', peer)
  assert.equal(third.members.length, 1); assert.equal(third.totalMatches, 3); assert.equal(third.hasMore, false); assert.equal(third.nextCursor, null)
  const exact = await projectMembersPage({ ...search, query: 'MEMBER_A' }, project, 'owner', peer)
  assert.equal(exact.match, 'exact'); assert.equal(exact.totalMatches, 1); assert.equal(exact.members[0].userId, 'a')
  const unicode = await projectMembersPage({ ...search, query: 'ｍｅｍｂｅｒ＿ａ' }, project, 'owner', peer)
  assert.equal(unicode.match, 'exact'); assert.equal(unicode.members[0].userId, 'a')
  assert.equal((await projectMembersPage({ ...search, query: 'mem' }, project, 'owner', peer)).match, 'partial')
  assert.equal((await projectMembersPage({ ...search, query: 'team mascot' }, project, 'owner', peer)).match, 'none')
  assert.equal((await projectMembersPage({ ...search, query: '---' }, project, 'owner', peer)).totalMatches, 0)
  assert.equal((await projectMembersPage({ ...search, query: 'owner' }, project, 'owner', peer)).members[0].role, 'owner')
  const byName = await projectMembersPage({ ...search, query: '成员甲', limit: 20 }, project, 'owner', peer)
  assert.equal(byName.match, 'exact'); assert.deepEqual(byName.members.map(member => member.userId), ['a', 'c']); assert.deepEqual(byName.members.map(member => member.displayName), ['成员甲', '成员甲'])
  const byEmployeeNumber = await projectMembersPage({ ...search, query: 'E002', limit: 20 }, project, 'owner', peer)
  assert.equal(byEmployeeNumber.match, 'exact'); assert.equal(byEmployeeNumber.members[0].userId, 'a'); assert.equal(byEmployeeNumber.members[0].employeeNumber, 'E002')
  const byOwnerName = await projectMembersPage({ ...search, query: '项目负责人', limit: 20 }, project, 'owner', peer)
  assert.equal(byOwnerName.match, 'exact'); assert.equal(byOwnerName.members[0].userId, 'owner'); assert.equal(byOwnerName.members[0].username, 'Owner')
  const roster = await projectMembersPage({ ...search, query: undefined, limit: 20 }, project, 'owner', peer)
  assert.deepEqual(roster.members.map(member => [member.userId, member.displayName, member.employeeNumber]), [['a', '成员甲', 'E002'], ['b', undefined, undefined], ['c', '成员甲', undefined], ['owner', '项目负责人', 'E001']])
  await assert.rejects(projectMembersPage({ ...search, cursor: first.nextCursor! }, project, 'a', peer), /cursor scope/)
  await assert.rejects(projectMembersPage({ ...search, query: 'other', cursor: first.nextCursor! }, project, 'owner', peer), /cursor scope/)
  await assert.rejects(projectMembersPage({ ...search, cursor: first.nextCursor! }, { ...project, revision: 2 }, 'owner', peer), /cursor scope/)
  await assert.rejects(projectMembersPage({ ...search, cursor: first.nextCursor! }, { ...project, projectId: 'other' }, 'owner', peer), /cursor scope/)
  people[1].username = 'Renamed'
  await assert.rejects(projectMembersPage({ ...search, cursor: first.nextCursor! }, project, 'owner', peer), /cursor scope/)
  assert.ok(calls.every((raw: any) => raw.component === 'team-groups-server' || raw.input.action === 'lookup-employees'))
  for (const input of [{ ...search, limit: 0 }, { ...search, limit: 101 }, { ...search, limit: 1.5 }, { ...search, query: ' ' }, { ...search, query: ' x' }, { ...search, query: 'x'.repeat(129) }, { ...search, cursor: '$bad' }, { ...search, subject: 'other' }]) assert.throws(() => command(input))
})

caseTest('member directory refusals and corrupt providers fail explicitly instead of returning an empty or partial roster', { category: 'unit', reason: 'Fault injection isolates public provider response validation and CLI outcome mapping, including a missing owner and truncated account lookups.' }, async () => {
  const project = { projectId: 'p', teamId: 't', revision: 1 } as Project
  const request = { action: 'project.members.search' as const, projectId: 'p', limit: 20 }
  const members = [{ userId: 'owner', role: 'owner' }, { userId: 'a', role: 'member' }]
  const roster = { groupId: 't', revision: 1, members }
  for (const invalid of [null, { ...roster, groupId: 'other' }, { ...roster, revision: -1 }, { ...roster, members: members.slice(1) }, { ...roster, members: [members[0], members[0]] }, { ...roster, members: [...members, { userId: 'bad', role: 'manager' }] }]) {
    await assert.rejects(projectMembersPage(request, project, 'owner', async () => invalid), /invalid project member directory/)
  }
  const users = [{ id: 'owner', username: 'Owner' }, { id: 'a', username: 'member_a' }]
  for (const invalid of [null, [], users.slice(1), [...users, { id: 'extra', username: 'outsider' }], [users[0], users[0]], [users[0], { id: 'a', username: '' }], [users[0], { id: 'other', username: 'member_a' }],
    [users[0], { id: 'a', username: 'member_a', displayName: ' untrimmed' }], [users[0], { id: 'a', username: 'member_a', employeeNumber: 'x'.repeat(129) }], [users[0], { id: 'a', username: 'member_a', department: 'x'.repeat(257) }]]) {
    await assert.rejects(projectMembersPage(request, project, 'owner', async component => component === 'team-groups-server' ? roster : invalid), /invalid project member account directory/)
  }
  await assert.rejects(projectMembersPage(request, project, 'outsider', async () => roster), error => (error as { status: number }).status === 403)
  for (const component of ['team-groups-server', 'account-access-server']) {
    for (const status of [403, 503, 500]) {
      const failure = Object.assign(new Error('directory provider failed'), { status })
      await assert.rejects(projectMembersPage(request, project, 'owner', async target => { if (target === component) throw failure; return roster }), error => error === failure)
      const result = projectCliError(failure); assert.notEqual(result.status, 'ok'); assert.equal(result.status === 'ok' ? '' : result.error.code, status === 403 ? 'permission-denied' : status === 503 ? 'unsupported' : 'result-unknown')
    }
  }
})

caseTest('member resolution searches the entire team beyond one account lookup batch and rejects an incomplete later batch', { category: 'unit', reason: 'A controlled 205-member provider catches hidden first-page uniqueness and partial-success errors without a live business directory.' }, async () => {
  const project = { projectId: 'p', teamId: 't', revision: 1 } as Project
  const people = Array.from({ length: 205 }, (_, index) => ({ userId: `user-${index}`, role: index === 0 ? 'owner' : 'member', username: index === 204 ? 'member_a' : `account-${index}` }))
  const batches: string[][] = []; let truncateLast = false
  const peer = async (component: string, input: unknown) => {
    if (component === 'team-groups-server') return { groupId: 't', revision: 1, members: people.map(({ userId, role }) => ({ userId, role })) }
    const request = input as { action: string; userIds: string[] }; assert.equal(request.action, 'lookup-employees'); batches.push(request.userIds)
    return people.filter(person => request.userIds.includes(person.userId) && !(truncateLast && person.userId === 'user-204')).map(person => ({ id: person.userId, username: person.username }))
  }
  const request = { action: 'project.members.search' as const, projectId: 'p', query: 'member a', limit: 1 }
  const page = await projectMembersPage(request, project, 'user-0', peer)
  assert.equal(page.totalMatches, 1); assert.equal(page.hasMore, false); assert.equal(page.members[0].userId, 'user-204'); assert.deepEqual(batches.map(batch => batch.length), [200, 5])
  truncateLast = true
  await assert.rejects(projectMembersPage(request, project, 'user-0', peer), /invalid project member account directory/)
})

caseTest('project member CLI overrides launch project while rejecting account and service mismatches before forwarding', { category: 'unit', reason: 'Exercise the actual client handler with a controlled account provider to verify the identity fence without treating context as a permission credential.' }, async t => {
  const binding = 'sha256:' + 'a'.repeat(64)
  const context: WorkInvocationContext = { contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'p', taskId: 'task' }, authority: { subject: 'owner', serviceBindingId: binding }, source: { sessionId: 'session', cwd: '/isolated', owner: { adapterId: 'chrys', instanceId: 'fixture', environment: 'local' } }, locator: { requestId: 'request', componentId: 'team-collaboration' } }
  const input = { action: 'project.members.search', values: { context: JSON.stringify(context), query: 'member a', limit: 20 } }
  assert.deepEqual(projectCliInput(input), { action: 'project.members.search', projectId: 'p', query: 'member a', limit: 20 })
  assert.deepEqual(projectCliInput({ ...input, values: { ...input.values, project: 'other' } }), {action:'project.members.search',projectId:'other',query:'member a',limit:20})
  assert.throws(() => projectCliInput({ ...input, values: { ...input.values, context: '{}' } }))
  assert.throws(() => projectCliInput({ ...input, values: { query: 'member a', limit: 20 } }))
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.9' })
  const carrier = observedTestContext('project-members-client-fence'); t.after(() => carrier.context.fiber.dispose())
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js')
  setup(carrier.context, { dataDir: '/isolated-project-member-cli' })
  const client = carrier.context.get('project-management') as { call(input: unknown, peer: (component: string, input: unknown) => Promise<unknown>): Promise<PluginCliResult> }
  let current = { contractVersion: 1, subject: 'owner', serviceBindingId: binding }, forwards: any[] = []
  const peer = async (component: string, value: unknown) => {
    assert.equal(component, 'account-access')
    const request = value as { action: string }; if (request.action === 'request-identity') return current
    forwards.push(value); return { contractVersion: 1, members: [] }
  }
  assert.equal((await client.call(input, peer)).status, 'ok')
  assert.deepEqual(forwards, [{ action: 'invoke-bound', expectedIdentity: current, componentId: 'project-management-server', input: { action: 'project.members.search', projectId: 'p', query: 'member a', limit: 20 } }])
  assert.equal((await client.call({...input,values:{...input.values,project:'other'}},peer)).status,'ok')
  const explicitTarget = forwards.at(-1)
  assert.ok(explicitTarget)
  assert.equal(explicitTarget.input.projectId, 'other'); assert.deepEqual(explicitTarget.expectedIdentity, current)
  for (const identity of [{ contractVersion: 1, subject: 'other', serviceBindingId: binding }, { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'b'.repeat(64) }]) {
    current = identity; forwards = []
    const result = await client.call(input, peer); assert.equal(result.status, 'rejected'); assert.equal(result.error.code, 'permission-denied'); assert.equal(forwards.length, 0)
  }
})
caseTest('repository identities preserve repository case and reject local paths and embedded credentials', { category: 'unit', reason: 'Remote identity normalization bridges SSH/HTTPS transports but must never equate different repositories or accept local/private credential-bearing configuration.' }, () => {
  assert.equal(repositoryIdentity('git@GitHub.com:Org/Repo.git'), repositoryIdentity('https://github.com/Org/Repo/'))
  assert.equal(repositoryIdentity('ssh://git@github.com:22/Org/Repo.git'), 'github.com/Org/Repo')
  assert.notEqual(repositoryIdentity('https://github.com/Org/Repo'), repositoryIdentity('https://github.com/org/repo'))
  assert.notEqual(repositoryIdentity('ssh://git@github.com:2222/Org/Repo'), repositoryIdentity('https://github.com/Org/Repo'))
  for (const remote of ['/tmp/repo', 'file:///tmp/repo', 'https://token@github.com/Org/Repo', 'https://github.com/Org/Repo?token=secret', 'ssh://git:pass@github.com/Org/Repo']) assert.throws(() => repositoryIdentity(remote))
  assert.throws(() => command({ action: 'project.membership', projectId: 'p', subjects: ['x'], principal: { subject: 'admin' } }), /unexpected field/)
})
caseTest('binding storage rejects damaged state and accepts directories without changing repository connections', { category: 'unit', reason: 'Corrupt persisted JSON cannot reset user state; a local project directory does not require or mutate repository remotes.' }, async () => {
  const { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-store-contract-')))
  try {
    const execute = promisify(execFile), checkout = join(root, 'checkout'); await execute('git', ['init', checkout])
    const project = { projectId: 'p', teamId: 't', revision: 1, name: 'test', description: '', businessOwnerId: 'user-a', visibility: 'team' as const, repositories: [{ repositoryId: 'primary', remoteUrl: 'https://github.com/Org/Repo', identity: 'github.com/Org/Repo' }], resources: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
    const store = bindingStore(root, 'https://service.example', 'user-a')
    const request = { action: 'binding.set' as const, projectId: 'p', bindingId: 'checkout', operationId: 'set-1', expectedRevision: 0, root: checkout }
    assert.equal((await store.call(request, project) as any).revision, 1)
    await execute('git', ['-C', checkout, 'remote', 'add', 'upstream', project.repositories[0].remoteUrl])
    assert.equal((await store.call(request, project) as any).revision, 1)
    await execute('git', ['-C', checkout, 'remote', 'add', 'origin', project.repositories[0].remoteUrl])
    assert.equal((await store.call(request, project) as any).revision, 1)
    await assert.rejects(store.call({ ...request, root: join(root, 'other') }, project), /operation-conflict/)
    const list = { action: 'binding.list' as const, projectId: 'p' }
    assert.equal((await bindingStore(root, 'https://other.example', 'user-a').call(list, project) as any).bindings.length, 0)
    assert.equal((await bindingStore(root, 'https://service.example', 'user-b').call(list, project) as any).bindings.length, 0)
    const [namespace] = await readdir(join(root, 'bindings'))
    const file = join(root, 'bindings', namespace!, 'state.json')
    const persisted = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(persisted.bindings[0].root, checkout)
    assert.deepEqual(persisted.operations[request.operationId].result, persisted.bindings[0])
    await writeFile(file, '{broken')
    await assert.rejects(store.call(list, project), SyntaxError)
    assert.equal(await readFile(file, 'utf8'), '{broken')
    await mkdir(join(checkout, 'sub'))
    assert.equal((await execute('git', ['-C', checkout, 'remote'])).stdout.trim(), 'origin\nupstream')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('saving and selecting a checkout is atomic, replayable and rejects stale selection without a partial binding', { category: 'unit', reason: 'The iCode preparation path needs one recoverable local operation; a concurrent selection or invalid checkout cannot leave a new binding behind or switch the user to the wrong directory.' }, async () => {
  const { mkdtemp, realpath, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-binding-select-')))
  try {
    const execute = promisify(execFile), checkout = join(root, 'checkout'); await execute('git', ['init', checkout]); await execute('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/Org/Repo'])
    const project = { projectId: 'p', teamId: 't', revision: 1, name: 'test', description: '', businessOwnerId: 'user-a', visibility: 'team' as const, repositories: [{ repositoryId: 'primary', remoteUrl: 'https://github.com/Org/Repo', identity: 'github.com/Org/Repo' }], resources: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
    const store = bindingStore(root, 'https://service.example', 'user-a')
    const request = { action: 'binding.set' as const, projectId: 'p', bindingId: 'checkout', operationId: 'set-and-use', expectedRevision: 0, expectedSelectionRevision: 0, root: checkout }
    assert.deepEqual(command(request), request)
    assert.throws(() => command({ ...request, expectedSelectionRevision: -1 }))
    const result = await store.call(request, project)
    assert.deepEqual(await store.call(request, project), result)
    assert.deepEqual(await bindingStore(root, 'https://service.example', 'user-a').call({ action: 'binding.list', projectId: 'p' }, project), { contractVersion: 1, bindings: [result], selection: { revision: 1, bindingId: 'checkout' } })
    await assert.rejects(store.call({ ...request, bindingId: 'other', operationId: 'stale-set-and-use' }, project), /selection changed/)
    const invalid = await store.call({ ...request, bindingId: 'missing', operationId: 'invalid-set-and-use', expectedSelectionRevision: 1, root: join(root, 'missing') }, project) as { valid: boolean }
    assert.equal(invalid.valid, false)
    assert.deepEqual(await store.call({ action: 'binding.list', projectId: 'p' }, project), { contractVersion: 1, bindings: [result], selection: { revision: 1, bindingId: 'checkout' } })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('project CLI separates declared rejections from unknown transport outcomes without retrying writes', { category: 'unit', reason: 'The installed plugin protocol must preserve permission/CAS refusal and must not claim an unstructured transport error was a known failed write.' }, async () => {
  const registry = new CliRegistry(); let calls = 0
  registerProjectCommands(registry, async () => { calls++; if (calls === 1) throw Object.assign(new Error('not authorized'), { status: 403 }); throw new Error('connection lost') })
  const argv = ['projects', 'binding', 'select', '--project', 'p', '--binding', 'a', '--expected-revision', '0', '--operation-id', 'op-1', '--json']
  const denied = await registry.run(argv, 'icode-teams')
  assert.equal(denied.exitCode, 1); assert.deepEqual(denied.value, { status: 'rejected', error: { code: 'permission-denied', message: 'not authorized' } })
  const unknown = await registry.run(argv, 'icode-teams')
  assert.equal(unknown.exitCode, 3); assert.deepEqual(unknown.value, { status: 'unknown', error: { code: 'result-unknown', message: 'connection lost' } })
  assert.equal(calls, 2)
  assert.throws(() => projectCliResult({ valid: false }), /Invalid project directory result/)
})

caseTest('project launch preparation ports reject caller spoofing before any account or directory access', { category: 'unit', reason: 'The dedicated host-dispatch capability must reject browser and unrelated peer callers and cannot use a JSON actor to bypass the real project/account path.' }, async () => {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: projectManagement } = await import('../../../foundation/project-management/src/client/index.js')
  let provided!: { call(input: unknown, peer?: (target: string, input: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<unknown> }
  projectManagement({ provide(_name: string, value: typeof provided) { provided = value } } as never, { dataDir: '/unused', businessUrl: 'https://service.example' })
  let calls = 0
  const peer = async () => { calls++; throw new Error('must not call account transport') }
  await assert.rejects(provided.call({ action: 'launch.authority' }, peer), /preparation-caller-denied/)
  await assert.rejects(provided.call({ action: 'launch.authority', caller: { componentId: 'agent-execution' } }, peer, { componentId: 'another-plugin' }), /preparation-caller-denied/)
  await assert.rejects(provided.call({ action: 'launch.project', projectId: 'p', actor: 'admin' }, peer, { componentId: 'agent-execution' }), /unexpected field/)
  assert.equal(calls, 0)
  assert.deepEqual(projectLaunchInput({ action: 'launch.directory-resolve', projectId: 'p', bindingId: 'b', expectedRevision: 2 }), { action: 'binding.resolve', projectId: 'p', bindingId: 'b', expectedRevision: 2 })
  assert.throws(() => projectLaunchInput({ action: 'launch.project', projectId: 'p', target: 'other-plugin' }), /unexpected field/)
})

caseTest('project root accepts multi-repository and ordinary directories while preserving snapshots and isolation', { category: 'unit', reason: 'Real temporary directories and Git worktrees exercise local binding persistence, access failures, canonical paths and independent repository resource verification.' }, async () => {
  const { mkdtemp, mkdir, realpath, rm, writeFile, rename, symlink, chmod, readdir, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { execFile } = await import('node:child_process'), { promisify } = await import('node:util')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-root-contract-'))), execute = promisify(execFile)
  const project = { projectId: 'p', teamId: 't', revision: 1, name: 'test', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [{ repositoryId: 'source', remoteUrl: 'https://github.com/Org/Repo', identity: 'github.com/Org/Repo' }], resources: [], createdAt: '', updatedAt: '' }
  const workspace = join(root, 'workspace'), ordinary = join(root, 'ordinary'), frontend = join(workspace, 'frontend'), worktree = join(root, 'worktree'), denied = join(root, 'denied')
  const store = bindingStore(join(root, 'device-a'), 'https://service.example/', 'alice')
  const set = (bindingId: string, path: string, expectedRevision = 0) => ({ action: 'binding.set' as const, projectId: 'p', bindingId, root: path, expectedRevision, operationId: `set-${bindingId}-${expectedRevision}` })
  try {
    await mkdir(join(workspace, 'documents'), { recursive: true }); await mkdir(ordinary); await mkdir(denied)
    for (const path of [frontend, join(workspace, 'backend')]) await execute('git', ['init', path])
    await execute('git', ['-C', frontend, 'remote', 'add', 'origin', project.repositories[0].remoteUrl])
    await execute('git', ['-C', frontend, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'initial'])
    await execute('git', ['-C', frontend, 'worktree', 'add', '--detach', worktree])
    const saved = await store.call({ ...set('root', workspace), expectedSelectionRevision: 0 }, project) as any
    assert.deepEqual(saved, { projectId: 'p', bindingId: 'root', root: workspace, revision: 1 })
    assert.equal((await store.call({ action: 'binding.resolve', projectId: 'p' }, project) as any).root, workspace)
    for (const [key, path] of [['plain', ordinary], ['git', frontend], ['worktree', worktree]]) assert.equal((await store.call(set(key, path), project) as any).root, path)
    const snapshot = { action: 'binding.verify-snapshot' as const, ...saved }
    await store.call(set('root', ordinary, 1), project)
    const resumed = await store.call(snapshot, { ...project, repositories: [{ ...project.repositories[0], identity: 'github.com/Elsewhere/Source', remoteUrl: 'https://github.com/Elsewhere/Source' }] }) as any
    assert.equal(resumed.root, workspace); assert.equal(resumed.bindingState, 'changed'); assert.equal(resumed.currentRevision, 2)
    assert.equal((await store.call({ action: 'binding.resolve', projectId: 'p', expectedRevision: 1 }, project) as any).reason, 'binding-revision-conflict')
    const repository = (binding: any) => store.call({ ...binding, action: 'binding.repository-resolve', repositoryId: 'source' }, project) as Promise<any>
    assert.equal((await repository(saved)).root, frontend, 'resolve the exact matching checkout below the project root')
    assert.equal((await repository({ ...saved, root: frontend })).valid, true)
    assert.equal((await repository({ ...saved, root: join(workspace, 'backend') })).reason, 'repository-unresolved')
    await assert.rejects(store.call({ ...saved, action: 'binding.repository-resolve', repositoryId: 'other' }, project), /repository-reference-mismatch/)
    await writeFile(join(root, 'file'), 'preserve')
    assert.equal((await store.call(set('file', join(root, 'file')), project) as any).reason, 'not-directory')
    assert.equal((await store.call(set('missing', join(root, 'missing')), project) as any).reason, 'directory-missing')
    if (process.getuid && process.getuid() !== 0) {
      await chmod(denied, 0)
      assert.equal((await store.call(set('denied', denied), project) as any).reason, 'directory-inaccessible')
      await chmod(denied, 0o700)
    }
    await symlink(workspace, join(root, 'alias'), 'junction')
    assert.equal((await store.call(set('alias', join(root, 'alias')), project) as any).root, workspace)
    await rename(workspace, join(root, 'moved'))
    assert.equal((await store.call(snapshot, project) as any).reason, 'directory-missing')
    await symlink(ordinary, workspace, 'junction')
    assert.equal((await store.call(snapshot, project) as any).reason, 'directory-root-changed')
    const list = { action: 'binding.list' as const, projectId: 'p' }
    for (const [device, service, user] of [['device-b', 'https://service.example/', 'alice'], ['device-a', 'https://other.example/', 'alice'], ['device-a', 'https://service.example/', 'bob']]) assert.equal((await bindingStore(join(root, device), service, user).call(list, project) as any).bindings.length, 0)
    const [partition] = await readdir(join(root, 'device-a', 'bindings'))
    const file = join(root, 'device-a', 'bindings', partition!, 'state.json'), current = JSON.parse(await readFile(file, 'utf8'))
    const request = { ...set('legacy', frontend), repositoryId: 'source' }, legacy = { projectId: 'p', repositoryId: 'source', bindingId: 'legacy', root: frontend, revision: 1 }
    await writeFile(file, JSON.stringify({ schema: 1, bindings: [legacy], selections: { p: { revision: 1, bindingId: 'legacy' } }, operations: { [request.operationId]: { request: JSON.stringify(request), result: legacy } } }))
    const migrated = await bindingStore(join(root, 'device-a'), 'https://service.example/', 'alice').call(list, project) as any
    assert.deepEqual(migrated.bindings, [{ projectId: 'p', bindingId: 'legacy', root: frontend, revision: 1 }])
    assert.deepEqual(await store.call(set('legacy', frontend), project), migrated.bindings[0])
    await store.call(set('persist-migration', ordinary), project)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).schema, 2); assert.equal(current.schema, 2)
  } finally { await chmod(denied, 0o700); await rm(root, { recursive: true, force: true }) }
})

caseTest('workspace discovery deduplicates checkouts, redacts origins and rejects partial scans', { category:'unit', reason:'Filesystem and Git evidence must distinguish no remote from unreadable, incomplete or corrupt checkouts without exposing secrets.' }, async t => {
  const { discoverWorkspace } = await import('../../../foundation/project-management/src/client/repository.js')
  const { mkdtemp, mkdir, realpath, chmod, writeFile, symlink, rm } = await import('node:fs/promises')
  const { join } = await import('node:path'), { tmpdir } = await import('node:os')
  const git = (await import('node:util')).promisify((await import('node:child_process')).execFile)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-scan-'))); t.after(() => rm(root, { recursive:true, force:true }))
  const workspace = join(root, 'chosen'); await mkdir(workspace)
  assert.deepEqual((await discoverWorkspace(workspace)).repositories, [])
  const one = join(workspace,'one'), two = join(workspace,'two'), bare = join(workspace,'no-origin')
  for (const dir of [one,two,bare]) await git('git',['init',dir])
  assert.deepEqual((await discoverWorkspace(bare)).repositories, [])
  await git('git',['-C',one,'remote','add','origin','https://user:secret@example.org/org/one.git'])
  await git('git',['-C',one,'-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-m','init'])
  await git('git',['-C',one,'worktree','add','--detach',join(workspace,'linked')])
  await git('git',['-C',two,'remote','add','origin','git@example.org:org/two.git'])
  const single = await discoverWorkspace(one), scan = await discoverWorkspace(workspace)
  assert.equal(single.repositories[0].remoteUrl,'https://example.org/org/one.git')
  assert.deepEqual(scan.repositories.map(r => r.directories), [['linked','one'],['two']])
  assert.equal(JSON.stringify(scan).includes('secret'),false)
  await mkdir(join(workspace,'node_modules','broken','.git'), {recursive:true})
  await symlink(root,join(workspace,'outside'),'junction')
  assert.equal((await discoverWorkspace(workspace)).fingerprint,scan.fingerprint)
  await assert.rejects(discoverWorkspace(join(root,'absent')),/directory-missing/)
  if (process.getuid && process.getuid() !== 0) {
    await chmod(two,0)
    try { await assert.rejects(discoverWorkspace(two),/directory-inaccessible/); await assert.rejects(discoverWorkspace(workspace)) } finally { await chmod(two,0o700) }
  }
  await writeFile(join(workspace,'.git'),'broken git metadata')
  await assert.rejects(discoverWorkspace(workspace),/repository-unreadable/)
  await rm(join(workspace,'.git'))
  await mkdir(join(workspace,...Array(10).fill('deep')), {recursive:true})
  await assert.rejects(discoverWorkspace(workspace),/workspace-scan-incomplete/)
})

caseTest('workspace discovery refreshes Windows persisted PATH, handles Unicode/space paths and classifies git-unavailable and dubious ownership without leaking stderr', { category:'unit', reason:'Regression for Windows long-lived daemon stale PATH causing spawn git ENOENT to surface as repository-unreadable; validates current Windows PATH ordering/deletions, Unicode/space paths and safe error classification.' }, async t => {
  const { buildGitEnvironment, discoverWorkspace, resolveGitEnvironment } = await import('../../../foundation/project-management/src/client/repository.js')
  const { chmod, mkdir, mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path'), { tmpdir } = await import('node:os')
  const git = (await import('node:util')).promisify((await import('node:child_process')).execFile)

  const winEnv = await resolveGitEnvironment({
    platform: 'win32',
    baseEnv: {
      Path: 'C:\\Windows\\System32;C:\\Tools\\Python',
      GIT_DIR: 'C:\\stale\\.git',
      git_work_tree: 'C:\\stale',
      SYSTEMROOT: 'C:\\Windows',
    },
    readWindowsPersisted: async () => ({
      PATH: 'C:\\windows\\system32;C:\\Tools\\MinGit\\cmd',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    }),
  })
  assert.equal(winEnv.PATH, 'C:\\windows\\system32;C:\\Tools\\MinGit\\cmd')
  assert.equal(winEnv.Path, undefined)
  assert.equal(winEnv.PATHEXT, '.COM;.EXE;.BAT;.CMD')
  assert.equal(winEnv.GIT_DIR, undefined)
  assert.equal(winEnv.git_work_tree, undefined)
  assert.equal(winEnv.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(winEnv.GIT_CONFIG_GLOBAL, 'NUL')
  assert.equal(buildGitEnvironment({ PATH: 'C:\\removed', PATHEXT: '.OLD' }, {}, 'win32').PATH, '')
  assert.equal(buildGitEnvironment({ PATH: 'C:\\removed', PATHEXT: '.OLD' }, {}, 'win32').PATHEXT, undefined)
  assert.equal(buildGitEnvironment({ PATH: '/usr/bin', GIT_DIR: '/bad' }, undefined, 'linux').GIT_CONFIG_GLOBAL, '/dev/null')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-unicode-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const unicodeRepo = join(root, '协作验收 Golden Repo')
  await mkdir(unicodeRepo, { recursive: true })
  await git('git', ['init', unicodeRepo])
  await git('git', ['-C', unicodeRepo, 'remote', 'add', 'origin', 'https://example.org/team/golden-repo.git'])
  const scanned = await discoverWorkspace(unicodeRepo)
  assert.equal(scanned.repositories.length, 1)
  assert.equal(scanned.repositories[0]!.identity, 'example.org/team/golden-repo')
  assert.deepEqual(scanned.repositories[0]!.directories, ['.'])

  const emptyBin = join(root, 'empty-bin')
  await mkdir(emptyBin)
  await assert.rejects(
    discoverWorkspace(unicodeRepo, { resolveEnv: async () => buildGitEnvironment({ PATH: emptyBin }, undefined, process.platform) }),
    /git-unavailable:.*Git/,
  )

  if (process.platform !== 'win32') {
    const fakeBin = join(root, 'fake-git-bin')
    await mkdir(fakeBin)
    const fakeGit = join(fakeBin, 'git')
    await writeFile(fakeGit, '#!/bin/sh\nif [ "$1" = "config" ]; then exit 1; fi\necho "fatal: detected dubious ownership in repository at /secret-owner-path" >&2\nexit 128\n')
    await chmod(fakeGit, 0o755)
    await assert.rejects(
      discoverWorkspace(unicodeRepo, { resolveEnv: async () => buildGitEnvironment({ PATH: fakeBin }, undefined, process.platform) }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        assert.match(message, /repository-ownership-untrusted/)
        assert.equal(message.includes('secret-owner-path'), false)
        return true
      },
    )
  }
})

caseTest('workspace discovery keeps user-level Git configuration isolated even when Git ignores GIT_CONFIG_GLOBAL', { category: 'unit', reason: 'Regression for issue #1505: Git versions before 2.32 ignore GIT_CONFIG_GLOBAL, so a user-global include.path (for example written by git-mm) leaked into the strict repository discovery contract and made every repository unrecognizable; HOME and XDG_CONFIG_HOME redirection must isolate the discovery contract for every Git version, and the isolated home must stay an unguessable never-created path that no other local account can pre-populate on a shared tmpdir host (code review finding).' }, async t => {
  const { buildGitEnvironment } = await import('@icode-teams/plugin-sdk/node')
  const { discoverWorkspace } = await import('../../../foundation/project-management/src/client/repository.js')
  const { mkdir, mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises')
  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path'), { tmpdir } = await import('node:os')
  const git = (await import('node:util')).promisify((await import('node:child_process')).execFile)

  const isolatedHomePrefix = join(tmpdir(), 'icode-git-isolated-home-')
  const pollutedBase = { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', HOME: 'C:\\polluted\\home', Home: 'C:\\polluted\\home', XDG_CONFIG_HOME: 'C:\\polluted\\xdg', xdg_config_home: 'C:\\polluted\\xdg' }
  const generatedHomes: string[] = []
  for (const platform of ['win32', 'linux'] as const) {
    const env = buildGitEnvironment(pollutedBase, platform === 'win32' ? { PATH: 'C:\\windows\\system32' } : undefined, platform)
    const homeKeys = Object.keys(env).filter(key => key.toUpperCase() === 'HOME' || key.toUpperCase() === 'XDG_CONFIG_HOME')
    assert.deepEqual(homeKeys, ['HOME', 'XDG_CONFIG_HOME'])
    assert.equal(env.HOME, env.XDG_CONFIG_HOME)
    assert.ok(env.HOME.startsWith(isolatedHomePrefix))
    assert.equal(existsSync(env.HOME), false)
    generatedHomes.push(env.HOME)
  }
  assert.equal(new Set(generatedHomes).size, generatedHomes.length)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-isolated-git-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const globalHome = join(root, 'user-home')
  await mkdir(join(globalHome, '.git-mm'), { recursive: true })
  await writeFile(join(globalHome, '.gitconfig'), '[include]\n\tpath = ~/.git-mm/gitconfig\n')
  await writeFile(join(globalHome, '.git-mm', 'gitconfig'), '[user]\n\tname = must-not-leak\n')
  const repo = join(root, 'repo')
  await git('git', ['init', '-q', repo])
  await git('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.org/team/isolated-repo.git'])
  const modernEnv = buildGitEnvironment({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, HOME: globalHome, XDG_CONFIG_HOME: globalHome }, undefined, process.platform)
  const legacyEnv: Record<string, string> = { ...modernEnv }
  delete legacyEnv.GIT_CONFIG_GLOBAL
  const scanned = await discoverWorkspace(repo, { resolveEnv: async () => legacyEnv })
  assert.equal(scanned.repositories.length, 1)
  assert.equal(scanned.repositories[0]!.identity, 'example.org/team/isolated-repo')
  assert.equal(JSON.stringify(scanned).includes('.git-mm'), false)
  assert.equal((await discoverWorkspace(repo, { resolveEnv: async () => modernEnv })).repositories.length, 1)
})

caseTest('project visits preserve personal order and isolate accounts services and teams', { category: 'unit', reason: 'Navigation history must reflect actual visits without substituting project update times, and malformed or inaccessible browser storage must fail visibly.' }, async () => {
  const {readProjectVisits,recordProjectVisit}=await import('../../../foundation/project-management/src/client/ui/project-visits.js')
  const data=new Map<string,string>(),storage={getItem:(key:string)=>data.get(key)??null,setItem:(key:string,value:string)=>{data.set(key,value)}}
  const identity={contractVersion:1 as const,subject:'one',serviceBindingId:'sha256:'+'a'.repeat(64)}
  recordProjectVisit(identity,'team','project-a',storage,'2026-11-12T01:00:00Z')
  recordProjectVisit(identity,'team','project-b',storage,'2026-11-12T02:00:00Z')
  recordProjectVisit(identity,'team','project-a',storage,'2026-11-12T03:00:00Z')
  assert.deepEqual(readProjectVisits(identity,'team',storage).map(item=>item.projectId),['project-a','project-b'])
  assert.deepEqual(readProjectVisits({...identity,subject:'two'},'team',storage),[])
  assert.deepEqual(readProjectVisits({...identity,serviceBindingId:'sha256:'+'b'.repeat(64)},'team',storage),[])
  assert.deepEqual(readProjectVisits(identity,'another-team',storage),[])
  const key=[...data.keys()][0];data.set(key,'{"schema":1,"visits":[{"projectId":"a","visitedAt":"bad"}]}')
  assert.throws(()=>readProjectVisits(identity,'team',storage),/损坏/)
  assert.throws(()=>recordProjectVisit(identity,'team','new',{getItem:()=>null,setItem:()=>{throw new Error('storage denied')}}),/storage denied/)
})

caseTest('project CLI supports dual-mode output hints, cwd path resolution, repeatable filters, input files and binding.selected', { category: 'unit', reason: 'Verify every project-management CLI contribution passes manifest validation, renders human-readable table/record output, resolves relative --root paths and accepts both flat/file inputs and legacy JSON flags.' }, async t => {
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { formatPluginCliOutput, registerPluginCommands } = await import('../../../../framework/client/cli/src/plugin-commands.js')
  const { CliRegistry: ClientCliRegistry } = await import('../../../../framework/client/cli/src/registry.js')
  const { mkdtemp, rm, writeFile, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')

  const validated = checkedCliContributions(projectCliContributions)
  assert.equal(validated.length, 32)
  assert.equal(validated.some(item=>item.id.startsWith('architecture-')),false)
  for (const contribution of validated) {
    assert.ok(contribution.output, `${contribution.id}: missing output hint`)
    assert.ok(contribution.documentation, `${contribution.id}: missing documentation`)
  }
  assert.deepEqual(
    projectCliInput({ action: 'project.api-token.list', values: { project: 'p1' } }),
    { action: 'project.api-token.list', projectId: 'p1' },
  )
  assert.deepEqual(
    projectCliInput({ action: 'project.api-token.create', values: { project: 'p1', name: 'GitHub CI', scope: ['quality:report', 'blueprint:write'], 'expires-in-days': 90 } }),
    { action: 'project.api-token.create', projectId: 'p1', name: 'GitHub CI', scopes: ['blueprint:write', 'quality:report'], expiresInDays: 90 },
  )
  assert.deepEqual(
    projectCliInput({ action: 'project.api-token.create', values: { project: 'p1', name: 'Environment worker', scope: ['env:maintain', 'env:read', 'env:lease'], 'expires-in-days': 30 } }),
    { action: 'project.api-token.create', projectId: 'p1', name: 'Environment worker', scopes: ['env:lease', 'env:maintain', 'env:read'], expiresInDays: 30 },
  )
  assert.throws(() => projectCliInput({ action: 'project.api-token.create', values: { project: 'p1', name: 'Invalid Syntax', scope: ['INVALID_SCOPE'], 'expires-in-days': 30 } }))
  assert.deepEqual(
    projectCliInput({ action: 'project.api-token.revoke', values: { project: 'p1', 'token-id': '22222222-2222-4222-8222-222222222222' } }),
    { action: 'project.api-token.revoke', projectId: 'p1', tokenId: '22222222-2222-4222-8222-222222222222' },
  )
  assert.throws(() => projectCliInput({ action: 'project.api-token.create', values: { project: 'p1', name: 'Bad TTL', scope: ['quality:read'], 'expires-in-days': 0 } }))
  assert.throws(() => projectCliInput({ action: 'project.api-token.create', values: { project: 'p1', name: 'Over Cap', scope: ['quality:read'], 'expires-in-days': 366 } }))
  assert.throws(() => projectCliInput({ action: 'project.api-token.revoke', values: { project: 'p1', 'token-id': 'not-a-uuid' } }))
  const bindingSet = validated.find(item => item.id === 'binding-set')!
  const bindingVerify = validated.find(item => item.id === 'binding-verify-snapshot')!
  const bindingMatch = validated.find(item => item.id === 'binding-match')!
  const workspaceInspect = validated.find(item => item.id === 'workspace-inspect')!
  const workspaceCreate = validated.find(item => item.id === 'workspace-create')!
  const workspaceReconcile = validated.find(item => item.id === 'workspace-reconcile')!
  const bindingRepoResolve = validated.find(item => item.id === 'binding-repository-resolve')!
  assert.equal(bindingSet.definition.options?.find(option => option.name === 'root')?.resolvePath, 'cwd')
  assert.equal(bindingSet.definition.options?.find(option => option.name === 'expected-selection-revision')?.type, 'integer')
  assert.equal(bindingVerify.definition.options?.find(option => option.name === 'root')?.resolvePath, 'cwd')
  assert.equal(bindingMatch.definition.options?.find(option => option.name === 'cwd')?.resolvePath, 'cwd')
  assert.equal(workspaceInspect.definition.options?.find(option => option.name === 'root')?.resolvePath, 'cwd')
  assert.equal(workspaceCreate.definition.options?.find(option => option.name === 'root')?.resolvePath, 'cwd')
  assert.equal(workspaceReconcile.definition.options?.find(option => option.name === 'root')?.resolvePath, 'cwd')
  assert.equal(bindingRepoResolve.definition.options?.find(option => option.name === 'root')?.resolvePath, 'cwd')
  assert.deepEqual(
    projectCliInput({ action: 'project.access.resolve', values: { project: 'p1' } }),
    { action: 'project.access.resolve', projectId: 'p1' },
  )
  assert.deepEqual(
    projectCliInput({ action: 'binding.set', values: { project: 'p1', binding: 'b1', root: '/work/repo', 'operation-id': 'op-1', 'expected-revision': 0, 'expected-selection-revision': 0 } }),
    { action: 'binding.set', projectId: 'p1', bindingId: 'b1', root: '/work/repo', operationId: 'op-1', expectedRevision: 0, expectedSelectionRevision: 0 },
  )
  assert.throws(() => projectCliInput({ action: 'binding.set', values: { project: 'p1', binding: 'b1', root: '/work/repo', 'operation-id': 'op-1', 'expected-revision': 0, 'expected-selection-revision': -1 } }))
  assert.deepEqual(
    projectCliInput({ action: 'binding.repository-resolve', values: { project: 'p1', repository: 'repo-1', binding: 'b1', 'binding-revision': 1, root: '/work/repo' } }),
    { action: 'binding.repository-resolve', projectId: 'p1', repositoryId: 'repo-1', bindingId: 'b1', revision: 1, root: '/work/repo' },
  )
  const expectedIdentity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` }
  assert.deepEqual(
    projectCliInput({ action: 'workspace.inspect', values: { team: 't1', root: '/work/repo' } }, expectedIdentity),
    { action: 'workspace.inspect', teamId: 't1', root: '/work/repo', expectedIdentity },
  )
  const wsDef = { name: 'Demo', description: '', businessOwnerId: 'alice', visibility: 'team' as const, repositories: [], resources: [] }
  assert.deepEqual(
    projectCliInput({ action: 'workspace.create', values: { team: 't1', root: '/work/repo', fingerprint: 'a'.repeat(64), input: JSON.stringify(wsDef), 'operation-id': 'ws-op-1' } }, expectedIdentity),
    { action: 'workspace.create', teamId: 't1', root: '/work/repo', canonicalRoot: '/work/repo', fingerprint: 'a'.repeat(64), definition: wsDef, operationId: 'ws-op-1', expectedIdentity },
  )
  assert.deepEqual(
    projectCliInput({ action: 'workspace.reconcile', values: { team: 't1', root: '/work/link', 'canonical-root': '/work/real', fingerprint: 'a'.repeat(64), definition: JSON.stringify(wsDef), 'operation-id': 'ws-op-1' } }, expectedIdentity),
    { action: 'workspace.reconcile', teamId: 't1', root: '/work/link', canonicalRoot: '/work/real', fingerprint: 'a'.repeat(64), definition: wsDef, operationId: 'ws-op-1', expectedIdentity },
  )
  assert.throws(() => projectCliInput({ action: 'workspace.create', values: { team: 't1', root: '/work/repo', fingerprint: 'a'.repeat(64), 'operation-id': 'ws-op-1' } }, expectedIdentity), /either --definition or --input/)
  assert.throws(() => projectCliInput({ action: 'workspace.reconcile', values: { team: 't1', root: '/work/repo', fingerprint: 'a'.repeat(64), definition: JSON.stringify(wsDef), input: JSON.stringify(wsDef), 'operation-id': 'ws-op-1' } }, expectedIdentity), /at most one/)

  const def = { name: 'Demo', description: '', businessOwnerId: 'alice', visibility: 'team', repositories: [], resources: [] }
  assert.deepEqual(
    projectCliInput({ action: 'project.create', values: { project: 'p1', team: 't1', input: JSON.stringify(def), 'operation-id': 'op-1' } }),
    projectCliInput({ action: 'project.create', values: { project: 'p1', team: 't1', definition: JSON.stringify(def), 'operation-id': 'op-1' } }),
  )
  assert.throws(() => projectCliInput({ action: 'project.create', values: { project: 'p1', team: 't1', 'operation-id': 'op-1' } }), /either --definition or --input/)
  assert.throws(() => projectCliInput({ action: 'project.create', values: { project: 'p1', team: 't1', definition: JSON.stringify(def), input: JSON.stringify(def), 'operation-id': 'op-1' } }), /at most one of --definition or --input/)
  assert.deepEqual(
    projectCliInput({ action: 'project.resources', values: { project: 'p1', 'resource-id': ['r1', 'r2'] } }),
    { action: 'project.resources', projectId: 'p1', resourceIds: ['r1', 'r2'] },
  )
  assert.throws(() => projectCliInput({ action: 'project.resources', values: { project: 'p1', 'resource-id': ['r1'], 'resource-ids': '["r2"]' } }), /at most one/)
  assert.deepEqual(
    projectCliInput({ action: 'project.membership', values: { project: 'p1', subject: ['alice', 'bob'] } }),
    { action: 'project.membership', projectId: 'p1', subjects: ['alice', 'bob'] },
  )
  assert.throws(() => projectCliInput({ action: 'project.membership', values: { project: 'p1' } }), /either --subjects or --subject/)
  assert.throws(() => projectCliInput({ action: 'project.membership', values: { project: 'p1', subject: ['alice'], subjects: '["bob"]' } }), /at most one/)
  assert.deepEqual(
    projectCliInput({ action: 'binding.selected', values: { project: 'p1' } }),
    { action: 'binding.selected', projectId: 'p1' },
  )

  const dir = await mkdtemp(join(tmpdir(), 'project-cli-dual-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const defFile = join(dir, 'project.json')
  await writeFile(defFile, JSON.stringify(def), 'utf8')

  const calls: Array<{ commandId: string; values: Record<string, unknown> }> = []
  let lastHint: import('../../../../framework/shared/plugin-contracts/cli-contribution.js').PluginCliOutput | undefined
  const cliRegistry = new ClientCliRegistry()
  await registerPluginCommands(cliRegistry, async (path, body) => {
    if (path === '/api/cli/commands') {
      return { commands: validated.map(item => ({ ...item, componentId: 'project-management', componentVersion: '1.0.0' })) }
    }
    const payload = body as { commandId: string; values: Record<string, unknown> }
    calls.push({ commandId: payload.commandId, values: payload.values })
    if (payload.commandId === 'project-list') {
      return {
        result: {
          status: 'ok',
          value: {
            contractVersion: 1,
            projects: [{
              contractVersion: 1,
              subject: 'alice',
              project: { projectId: 'p1', teamId: 't1', name: 'Demo', description: '', businessOwnerId: 'alice', visibility: 'team', revision: 2, repositories: [], resources: [], createdAt: '', updatedAt: '' },
              permissions: { read: true, write: true },
            }],
          },
        },
      }
    }
    if (payload.commandId === 'binding-set') {
      return { result: { status: 'ok', value: { projectId: 'p1', bindingId: 'main', revision: 1, root: payload.values.root } } }
    }
    return { result: { status: 'ok', value: { contractVersion: 1, subject: 'alice', project: { ...def, projectId: 'p1', teamId: 't1', revision: 1, createdAt: '', updatedAt: '' }, permissions: { read: true, write: true } } } }
  }, hint => { lastHint = hint })

  const createRes = await cliRegistry.run(['business', 'projects', 'create', '--project', 'p1', '--team', 't1', '--input-file', defFile, '--operation-id', 'op-1'], 'icode-teams')
  assert.equal(createRes.exitCode, 0)
  assert.equal(calls[0]?.commandId, 'project-create')
  assert.deepEqual(JSON.parse(String(calls[0]?.values.input)), def)

  const setRes = await cliRegistry.run(['business', 'projects', 'binding', 'set', '--project', 'p1', '--binding', 'main', '--root', '.', '--operation-id', 'op-2', '--expected-revision', '0'], 'icode-teams')
  assert.equal(setRes.exitCode, 0)
  assert.equal(calls[1]?.values.root, resolve('.'))
  const recordText = formatPluginCliOutput(setRes.value as PluginCliResult, lastHint)
  assert.match(recordText, /projectId: p1/)
  assert.match(recordText, /bindingId: main/)

  const listRes = await cliRegistry.run(['business', 'projects', 'list'], 'icode-teams')
  assert.equal(listRes.exitCode, 0)
  const tableText = formatPluginCliOutput(listRes.value as PluginCliResult, lastHint)
  assert.match(tableText, /project\.projectId/)
  assert.match(tableText, /p1\s+Demo\s+t1\s+team\s+2\s+true/)

  const bindingResolve = validated.find(item => item.id === 'binding-resolve')!
  assert.equal(bindingResolve.definition.options?.find(option => option.name === 'path')?.resolvePath, 'cwd')
  assert.equal(bindingResolve.definition.options?.find(option => option.name === 'cwd')?.resolvePath, 'cwd')
  const pathResolveRes = await cliRegistry.run(['business', 'projects', 'binding', 'resolve', '--path', '.', '--json'], 'icode-teams')
  assert.equal(pathResolveRes.exitCode, 0)
  assert.equal(calls.at(-1)?.commandId, 'binding-resolve')
  assert.equal(calls.at(-1)?.values.path, resolve('.'))

  const cwdResolveRes = await cliRegistry.run(['business', 'projects', 'binding', 'resolve', '--cwd', '.', '--json'], 'icode-teams')
  assert.equal(cwdResolveRes.exitCode, 0)
  assert.equal(calls.at(-1)?.commandId, 'binding-resolve')
  assert.equal(calls.at(-1)?.values.cwd, resolve('.'))

  assert.equal(bindingMatch.definition.options?.find(option => option.name === 'path')?.resolvePath, 'cwd')
  assert.equal(bindingMatch.definition.options?.find(option => option.name === 'cwd')?.resolvePath, 'cwd')
  const matchRes = await cliRegistry.run(['business', 'projects', 'binding', 'match', '--cwd', '.'], 'icode-teams')
  assert.equal(matchRes.exitCode, 0)
  assert.equal(calls.at(-1)?.commandId, 'binding-match')
  assert.equal(calls.at(-1)?.values.cwd, resolve('.'))

  const matchByPathRes = await cliRegistry.run(['business', 'projects', 'binding', 'match', '--path', '.', '--json'], 'icode-teams')
  assert.equal(matchByPathRes.exitCode, 0)
  assert.equal(calls.at(-1)?.commandId, 'binding-match')
  assert.equal(calls.at(-1)?.values.path, resolve('.'))
})

caseTest('standalone binding.resolve --path resolves exact and nested bound directories with server authorization and rejects ambiguity or unbound paths', { category: 'unit', reason: 'Standalone CLI users in a bound local directory must resolve projectId/teamId in one read-only call without scanning private state files, while preserving authorization and explicit errors.' }, async t => {
  const { mkdir, mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const { projectCliPathResolveInput } = await import('../../../foundation/project-management/src/client/cli.js')

  assert.throws(() => projectCliInput({ action: 'binding.resolve', values: {} }), /either --project or --path/)
  assert.throws(() => projectCliPathResolveInput({ action: 'binding.resolve', values: { project: 'p1', path: '/tmp/a' } }), /at most one of --project or --path/)
  assert.throws(() => projectCliPathResolveInput({ action: 'binding.resolve', values: { project: 'p1', cwd: '/tmp/a' } }), /at most one of --project or --path/)
  assert.throws(() => projectCliPathResolveInput({ action: 'binding.resolve', values: { path: '/tmp/a', cwd: '/tmp/a' } }), /at most one of --path or --cwd/)
  assert.throws(() => projectCliPathResolveInput({ action: 'binding.resolve', values: { path: '/tmp/a', binding: 'b1' } }), /cannot be combined with --path/)
  assert.deepEqual(projectCliPathResolveInput({ action: 'binding.resolve', values: { path: '/tmp/a' } }), { path: '/tmp/a' })
  assert.deepEqual(projectCliPathResolveInput({ action: 'binding.resolve', values: { cwd: '/tmp/a' } }), { path: '/tmp/a' })
  assert.equal(projectCliPathResolveInput({ action: 'binding.resolve', values: { project: 'p1' } }), undefined)
  assert.deepEqual(projectCliInput({ action: 'binding.match', values: { path: '/tmp/a' } }), { action: 'binding.match', cwd: '/tmp/a' })
  assert.throws(() => projectCliInput({ action: 'binding.match', values: {} }), /either --path or --cwd/)
  assert.throws(() => projectCliInput({ action: 'binding.match', values: { path: '/tmp/a', cwd: '/tmp/a' } }), /at most one of --path or --cwd/)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-path-resolve-')))
  const dataDir = join(root, 'data')
  const repoA = join(root, 'workspace')
  const subA = join(repoA, 'packages', 'app')
  const nestedB = join(repoA, 'nested-project')
  const sibling = join(root, 'workspace-other')
  const shared = join(root, 'shared-dir')
  const plainFile = join(root, 'plain.txt')
  await mkdir(subA, { recursive: true })
  await mkdir(nestedB, { recursive: true })
  await mkdir(sibling, { recursive: true })
  await mkdir(shared, { recursive: true })
  await writeFile(plainFile, 'not a dir')

  const authorityUrl = 'https://service.example/'
  const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const projects: Record<string, Project> = {
    'proj-a': { projectId: 'proj-a', teamId: 'team-a', revision: 3, name: 'Project A', description: '', businessOwnerId: 'alice', visibility: 'team', repositories: [], resources: [], createdAt: '', updatedAt: '' },
    'proj-b': { projectId: 'proj-b', teamId: 'team-b', revision: 1, name: 'Project B', description: '', businessOwnerId: 'alice', visibility: 'team', repositories: [], resources: [], createdAt: '', updatedAt: '' },
    'proj-c': { projectId: 'proj-c', teamId: 'team-a', revision: 2, name: 'Project C', description: '', businessOwnerId: 'alice', visibility: 'team', repositories: [], resources: [], createdAt: '', updatedAt: '' },
  }
  const store = bindingStore(dataDir, authorityUrl, identity.subject)
  await store.call({ action: 'binding.set', projectId: 'proj-a', bindingId: 'main', operationId: 'set-a', expectedRevision: 0, expectedSelectionRevision: 0, root: repoA }, projects['proj-a']!)
  await store.call({ action: 'binding.set', projectId: 'proj-b', bindingId: 'nested', operationId: 'set-b', expectedRevision: 0, expectedSelectionRevision: 0, root: nestedB }, projects['proj-b']!)
  await store.call({ action: 'binding.set', projectId: 'proj-a', bindingId: 'shared-a', operationId: 'set-sa', expectedRevision: 0, root: shared }, projects['proj-a']!)
  await store.call({ action: 'binding.set', projectId: 'proj-c', bindingId: 'shared-c', operationId: 'set-sc', expectedRevision: 0, root: shared }, projects['proj-c']!)

  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.9' })
  const carrier = observedTestContext('project-path-resolve-client')
  t.after(async () => { await carrier.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js')
  setup(carrier.context, { dataDir, businessUrl: authorityUrl })
  const client = carrier.context.get('project-management') as { call(input: unknown, peer: (component: string, input: unknown) => Promise<unknown>): Promise<PluginCliResult> }

  let denyProjectId: string | undefined
  const peer = async (component: string, value: unknown) => {
    assert.equal(component, 'account-access')
    const req = value as { action: string; input?: { action: string; projectId: string } }
    if (req.action === 'request-identity') return identity
    assert.equal(req.action, 'invoke-bound')
    const projectId = req.input!.projectId
    if (denyProjectId === projectId) throw Object.assign(new Error('not authorized for project'), { status: 403 })
    const project = projects[projectId]
    assert.ok(project, `unexpected projectId ${projectId}`)
    return { contractVersion: 1, subject: identity.subject, project, permissions: { read: true, write: true } }
  }

  const exact = await client.call({ action: 'binding.resolve', values: { path: repoA } }, peer)
  assert.equal(exact.status, 'ok', JSON.stringify(exact))
  assert.deepEqual(exact.value, {
    contractVersion: 1,
    valid: true,
    subject: 'alice',
    root: repoA,
    matchedPath: repoA,
    binding: { projectId: 'proj-a', bindingId: 'main', revision: 1, root: repoA },
    project: { projectId: 'proj-a', teamId: 'team-a', name: 'Project A', revision: 3 },
  })

  const nested = await client.call({ action: 'binding.resolve', values: { path: subA } }, peer)
  assert.equal(nested.status, 'ok')
  assert.equal((nested.value as any).binding.projectId, 'proj-a')
  assert.equal((nested.value as any).matchedPath, subA)

  const deeper = await client.call({ action: 'binding.resolve', values: { path: nestedB } }, peer)
  assert.equal(deeper.status, 'ok')
  assert.equal((deeper.value as any).binding.projectId, 'proj-b')
  assert.equal((deeper.value as any).project.teamId, 'team-b')

  const unbound = await client.call({ action: 'binding.resolve', values: { path: sibling } }, peer)
  assert.equal(unbound.status, 'rejected')
  assert.equal(unbound.error.code, 'not-found')
  assert.match(unbound.error.message, /binding-missing/)

  const ambiguous = await client.call({ action: 'binding.resolve', values: { path: shared } }, peer)
  assert.equal(ambiguous.status, 'rejected')
  assert.equal(ambiguous.error.code, 'invalid-input')
  assert.match(ambiguous.error.message, /Multiple bound projects.*"Project A" \(proj-a\).*"Project C" \(proj-c\)/)

  const exactByCwd = await client.call({ action: 'binding.resolve', values: { cwd: repoA } }, peer)
  assert.equal(exactByCwd.status, 'ok')
  assert.equal((exactByCwd.value as any).project.projectId, 'proj-a')
  const ambiguousByCwd = await client.call({ action: 'binding.resolve', values: { cwd: shared } }, peer)
  assert.equal(ambiguousByCwd.status, 'rejected')
  assert.match(ambiguousByCwd.error.message, /"Project A" \(proj-a\).*"Project C" \(proj-c\)/)

  denyProjectId = 'proj-c'
  const filteredUnique = await client.call({ action: 'binding.resolve', values: { path: shared } }, peer)
  assert.equal(filteredUnique.status, 'ok')
  assert.equal((filteredUnique.value as any).project.projectId, 'proj-a')
  assert.equal((filteredUnique.value as any).project.name, 'Project A')
  denyProjectId = undefined

  denyProjectId = 'proj-a'
  const denied = await client.call({ action: 'binding.resolve', values: { path: repoA } }, peer)
  assert.equal(denied.status, 'rejected')
  assert.equal(denied.error.code, 'permission-denied')
  denyProjectId = undefined

  const missing = await client.call({ action: 'binding.resolve', values: { path: join(root, 'does-not-exist') } }, peer)
  assert.equal(missing.status, 'rejected')
  assert.equal(missing.error.code, 'invalid-input')
  assert.match(missing.error.message, /directory-missing/)

  const notDir = await client.call({ action: 'binding.resolve', values: { path: plainFile } }, peer)
  assert.equal(notDir.status, 'rejected')
  assert.equal(notDir.error.code, 'invalid-input')
  assert.match(notDir.error.message, /not-directory/)
})

caseTest('binding.match resolves exact, subdirectory, ambiguous, none, visibility-filtered and explicit-failure cases without guessing', { category: 'unit', reason: 'Verifies deterministic local directory-to-project matching across POSIX/Windows path rules, visibility filtering, and explicit error handling without live PostgreSQL.' }, async t => {
  const { mkdtemp, mkdir, realpath, rm, symlink, writeFile, readdir, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createHash } = await import('node:crypto')
  const { directoryMatchKind } = await import('../../../foundation/project-management/src/client/bindings.js')

  assert.equal(directoryMatchKind('/work/app', '/work/app', 'linux'), 'exact')
  assert.equal(directoryMatchKind('/work/app/', '/work/app', 'linux'), 'exact')
  assert.equal(directoryMatchKind('/work/app/pkg/sub', '/work/app', 'linux'), 'ancestor')
  assert.equal(directoryMatchKind('/work/app2', '/work/app', 'linux'), null)
  assert.equal(directoryMatchKind('c:\\work\\repo', 'C:\\Work\\Repo\\', 'win32'), 'exact')
  assert.equal(directoryMatchKind('C:\\WORK\\REPO\\packages\\sub', 'c:\\work\\repo', 'win32'), 'ancestor')
  assert.equal(directoryMatchKind('C:\\Work\\Repo2', 'C:\\Work\\Repo', 'win32'), null)
  assert.equal(directoryMatchKind('D:\\Work\\Repo', 'C:\\Work\\Repo', 'win32'), null)

  assert.deepEqual(projectCliInput({ action: 'binding.match', values: { cwd: '/work/repo' } }), { action: 'binding.match', cwd: '/work/repo' })
  assert.throws(() => command({ action: 'binding.match' }), /invalid-input/)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-binding-match-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'project binding match cleanup failed')
  })
  const dataDir = join(root, 'data')
  const repoA = join(root, 'repo-a')
  const repoASub = join(repoA, 'packages', 'sub')
  const repoASibling = join(root, 'repo-a-2')
  const nestedChild = join(repoA, 'nested-project-b')
  const conflictDir = join(root, 'conflict')
  const unboundDir = join(root, 'unbound')
  const plainFile = join(root, 'not-a-dir.txt')
  const symlinkDir = join(root, 'repo-a-link')
  await Promise.all([repoASub, repoASibling, nestedChild, conflictDir, unboundDir].map(dir => mkdir(dir, { recursive: true })))
  await writeFile(plainFile, 'hello', 'utf8')
  await symlink(repoA, symlinkDir, 'junction')

  const businessUrl = 'https://service.example/'
  const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')
  let identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId }
  let changeIdentityOnList = false
  const makeProject = (projectId: string, name: string) => ({
    contractVersion: 1 as const,
    subject: 'alice',
    project: {
      projectId,
      teamId: 'team-1',
      name,
      description: '',
      businessOwnerId: 'alice',
      visibility: 'team' as const,
      repositories: [],
      resources: [],
      revision: 1,
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    },
    permissions: { read: true as const, write: true },
  })
  const projectMap = new Map([
    ['proj-a', makeProject('proj-a', 'Project Alpha')],
    ['proj-b', makeProject('proj-b', 'Project Beta')],
    ['proj-hidden', makeProject('proj-hidden', 'Revoked Project')],
  ])
  let visibleIds = new Set(['proj-a', 'proj-b', 'proj-hidden'])
  let listFailure: Error | undefined

  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.9' })
  const carrier = observedTestContext('project-binding-match')
  cleanups.push(() => carrier.context.fiber.dispose())
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js')
  setup(carrier.context, { dataDir, businessUrl })
  const client = carrier.context.get('project-management') as { call(input: unknown, peer: (component: string, input: unknown) => Promise<unknown>): Promise<PluginCliResult> }
  const peer = async (component: string, value: unknown) => {
    assert.equal(component, 'account-access')
    const req = value as { action: string; input?: { action: string; projectId?: string } }
    if (req.action === 'request-identity') return identity
    if (req.action === 'invoke-bound' && req.input?.action === 'project.launch-view') {
      const found = projectMap.get(String(req.input.projectId))
      if (!found) throw Object.assign(new Error('not found'), { status: 404 })
      return found
    }
    if (req.action === 'invoke-bound' && req.input?.action === 'project.list') {
      if (listFailure) throw listFailure
      if (changeIdentityOnList) identity = { ...identity, serviceBindingId: 'sha256:' + '1'.repeat(64) }
      return { contractVersion: 1, projects: [...visibleIds].map(id => projectMap.get(id)!) }
    }
    throw new Error(`unexpected peer call: ${JSON.stringify(value)}`)
  }
  const setBinding = async (project: string, binding: string, dir: string, op: string) => {
    const res = await client.call({ action: 'binding.set', values: { project, binding, root: dir, 'operation-id': op, 'expected-revision': 0 } }, peer)
    assert.equal(res.status, 'ok', JSON.stringify(res))
  }
  const matchAt = async (cwd: string) => client.call({ action: 'binding.match', values: { cwd } }, peer)
  const matchValueAt = async (cwd: string) => {
    const result = await matchAt(cwd)
    assert.equal(result.status, 'ok', JSON.stringify(result))
    return result.value as any
  }

  await setBinding('proj-a', 'primary', repoA, 'op-a-1')
  await setBinding('proj-a', 'sub', repoASub, 'op-a-2')
  await setBinding('proj-b', 'nested', nestedChild, 'op-b-1')
  await setBinding('proj-a', 'conflict-a', conflictDir, 'op-a-c')
  await setBinding('proj-b', 'conflict-b', conflictDir, 'op-b-c')
  await setBinding('proj-hidden', 'hidden-root', unboundDir, 'op-h-1')
  visibleIds = new Set(['proj-a', 'proj-b'])

  const exact = await matchAt(repoA)
  assert.equal(exact.status, 'ok', JSON.stringify(exact))
  assert.equal((exact.value as any).resolution, 'unique')
  assert.equal((exact.value as any).cwd, repoA)
  assert.equal((exact.value as any).businessUrl, businessUrl)
  assert.equal((exact.value as any).subject, 'alice')
  assert.equal((exact.value as any).matches.length, 1)
  assert.equal((exact.value as any).matches[0].matchKind, 'exact')
  assert.equal((exact.value as any).matches[0].project.projectId, 'proj-a')

  const viaSymlink = await matchAt(symlinkDir)
  assert.equal(viaSymlink.status, 'ok')
  assert.equal((viaSymlink.value as any).resolution, 'unique')
  assert.equal((viaSymlink.value as any).cwd, repoA)

  const sameProjSub = await matchAt(repoASub)
  assert.equal(sameProjSub.status, 'ok')
  assert.equal((sameProjSub.value as any).resolution, 'unique')
  assert.equal((sameProjSub.value as any).matches.length, 1)
  assert.equal((sameProjSub.value as any).matches[0].matchKind, 'exact')
  assert.equal((sameProjSub.value as any).matches[0].binding.bindingId, 'sub')

  const deeper = join(repoA, 'other-sub')
  await mkdir(deeper)
  const ancestor = await matchAt(deeper)
  assert.equal(ancestor.status, 'ok')
  assert.equal((ancestor.value as any).resolution, 'unique')
  assert.equal((ancestor.value as any).matches[0].matchKind, 'ancestor')
  assert.equal((ancestor.value as any).matches[0].project.projectId, 'proj-a')

  const sibling = await matchAt(repoASibling)
  assert.equal(sibling.status, 'ok')
  assert.equal((sibling.value as any).resolution, 'none')
  assert.deepEqual((sibling.value as any).matches, [])

  const hiddenOnly = await matchAt(unboundDir)
  assert.equal(hiddenOnly.status, 'ok')
  assert.equal((hiddenOnly.value as any).resolution, 'none')
  assert.deepEqual((hiddenOnly.value as any).matches, [])

  const nestedAmbiguous = await matchAt(nestedChild)
  assert.equal(nestedAmbiguous.status, 'ok')
  assert.equal((nestedAmbiguous.value as any).resolution, 'ambiguous')
  assert.deepEqual((nestedAmbiguous.value as any).matches.map((m: any) => m.project.projectId), ['proj-b', 'proj-a'])

  const sameDirAmbiguous = await matchAt(conflictDir)
  assert.equal(sameDirAmbiguous.status, 'ok')
  assert.equal((sameDirAmbiguous.value as any).resolution, 'ambiguous')
  assert.deepEqual((sameDirAmbiguous.value as any).matches.map((m: any) => m.project.projectId).sort(), ['proj-a', 'proj-b'])

  const sameDirByPath = await client.call({ action: 'binding.match', values: { path: conflictDir } }, peer)
  assert.equal(sameDirByPath.status, 'ok')
  assert.equal((sameDirByPath.value as any).resolution, 'ambiguous')
  assert.deepEqual(
    (sameDirByPath.value as any).matches.map((m: any) => ({ id: m.project.projectId, name: m.project.name })),
    [{ id: 'proj-a', name: 'Project Alpha' }, { id: 'proj-b', name: 'Project Beta' }],
  )

  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const git = promisify(execFile)
  await git('git', ['init', repoA])
  await git('git', ['-C', repoA, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'])
  const linked = join(root, 'linked'), linkedSub = join(linked, 'packages', 'sub')
  await git('git', ['-C', repoA, 'worktree', 'add', '--detach', linked])
  await mkdir(linkedSub, { recursive: true })
  const [partitionBefore] = await readdir(join(dataDir, 'bindings'))
  const storePath = join(dataDir, 'bindings', partitionBefore!, 'state.json')
  const beforeMatch = await readFile(storePath, 'utf8')
  for (const cwd of [linked, linkedSub]) {
    const matched = await matchAt(cwd)
    assert.equal(matched.status, 'ok', JSON.stringify(matched))
    const value = matched.value as any
    assert.equal(value.resolution, 'unique')
    assert.equal(value.cwd, cwd)
    assert.equal(value.matches[0].matchKind, 'worktree')
    assert.equal(value.matches[0].binding.root, repoA)
    assert.equal(value.matches[0].project.projectId, 'proj-a')
    const resolved = await client.call({ action: 'binding.resolve', values: { path: cwd } }, peer)
    assert.equal(resolved.status, 'ok', JSON.stringify(resolved))
    assert.equal((resolved.value as any).matchedPath, cwd)
    assert.equal((resolved.value as any).root, repoA)
  }
  assert.equal(await readFile(storePath, 'utf8'), beforeMatch, 'read-only discovery never writes a binding')

  const clone = join(root, 'clone')
  await git('git', ['clone', '--no-local', repoA, clone])
  for (const dir of [repoA, clone]) await git('git', ['-C', dir, 'remote', ...(dir === repoA ? ['add', 'origin'] : ['set-url', 'origin']), 'https://example.invalid/same/repo.git'])
  assert.equal((await matchValueAt(clone)).resolution, 'none')

  const forged = join(root, 'forged')
  await mkdir(forged)
  await writeFile(join(forged, '.git'), await readFile(join(linked, '.git')))
  const forgedMatch = await matchAt(forged)
  assert.equal(forgedMatch.status, 'rejected')
  assert.match(forgedMatch.error.message, /repository-unreadable/)
  const marker = await readFile(join(linked, '.git'), 'utf8')
  await rm(join(linked, '.git'))
  await writeFile(join(linked, '.git'), 'gitdir: missing-metadata\n')
  const corruptGit = await matchAt(linked)
  assert.equal(corruptGit.status, 'rejected')
  assert.match(corruptGit.error.message, /repository-unreadable/)
  await writeFile(join(linked, '.git'), marker)

  changeIdentityOnList = true
  const changedIdentity = await matchAt(linked)
  assert.equal(changedIdentity.status, 'rejected')
  assert.match(changedIdentity.error.message, /account-request-identity-changed/)
  changeIdentityOnList = false
  identity = { ...identity, serviceBindingId }
  const savedIdentity = identity
  identity = { ...identity, subject: 'another-account' }
  visibleIds = new Set()
  assert.equal((await matchValueAt(linked)).resolution, 'none')
  identity = savedIdentity
  visibleIds = new Set(['proj-a', 'proj-b'])
  listFailure = Object.assign(new Error('connection unavailable'), { code: 'ECONNREFUSED' })
  assert.notEqual((await matchAt(linked)).status, 'ok')
  listFailure = undefined

  await setBinding('proj-b', 'linked-root', linked, 'op-b-linked')
  const linkedAmbiguous = await matchAt(linkedSub)
  assert.equal(linkedAmbiguous.status, 'ok')
  assert.equal((linkedAmbiguous.value as any).resolution, 'ambiguous')
  assert.deepEqual((linkedAmbiguous.value as any).matches.map((m: any) => m.project.projectId).sort(), ['proj-a', 'proj-b'])
  const pathAmbiguous = await client.call({ action: 'binding.resolve', values: { path: linkedSub } }, peer)
  assert.equal(pathAmbiguous.status, 'rejected')
  assert.match(pathAmbiguous.error.message, /Multiple bound projects/)
  const mainAmbiguous = await matchAt(repoA)
  assert.equal(mainAmbiguous.status, 'ok')
  assert.equal((mainAmbiguous.value as any).resolution, 'ambiguous')
  visibleIds = new Set(['proj-a'])
  assert.equal((await matchValueAt(linked)).resolution, 'unique')
  visibleIds = new Set(['proj-a', 'proj-b'])

  const staleUnrelated = join(root, 'stale-unrelated')
  await mkdir(staleUnrelated)
  await setBinding('proj-b', 'stale-dir', staleUnrelated, 'op-b-stale')
  await rm(staleUnrelated, { recursive: true, force: true })
  const withStaleUnrelated = await matchAt(repoA)
  assert.equal(withStaleUnrelated.status, 'ok', JSON.stringify(withStaleUnrelated))
  assert.equal((withStaleUnrelated.value as any).resolution, 'ambiguous')
  assert.equal((await matchValueAt(clone)).resolution, 'none')
  const conflictWithStale = await matchAt(conflictDir)
  assert.equal(conflictWithStale.status, 'ok', JSON.stringify(conflictWithStale))
  assert.equal((conflictWithStale.value as any).resolution, 'ambiguous')
  await rm(linked, { recursive: true, force: true })
  const mainAfterVanishedWorktree = await matchAt(repoA)
  assert.equal(mainAfterVanishedWorktree.status, 'ok', JSON.stringify(mainAfterVanishedWorktree))
  assert.equal((mainAfterVanishedWorktree.value as any).resolution, 'unique')
  assert.equal((mainAfterVanishedWorktree.value as any).matches[0].project.projectId, 'proj-a')
  const { sameCanonicalPath } = await import('../../../foundation/project-management/src/client/repository.js')
  assert.equal(sameCanonicalPath('C:\\Work\\Repo\\', 'c:\\work\\repo', 'win32'), true)
  assert.equal(sameCanonicalPath('C:\\Work\\Repo', 'D:\\Work\\Repo', 'win32'), false)
  assert.equal(sameCanonicalPath('/work/Repo', '/work/repo', 'linux'), false)

  const missing = await matchAt(join(root, 'does-not-exist'))
  assert.equal(missing.status, 'rejected')
  assert.match(missing.error.message, /directory-missing/)

  const notDir = await matchAt(plainFile)
  assert.equal(notDir.status, 'rejected')
  assert.match(notDir.error.message, /not-directory/)

  listFailure = Object.assign(new Error('not authenticated'), { status: 401 })
  const authDenied = await matchAt(repoA)
  assert.equal(authDenied.status, 'rejected')
  assert.equal(authDenied.error.code, 'permission-denied')
  listFailure = undefined

  const [partition] = await readdir(join(dataDir, 'bindings'))
  await writeFile(join(dataDir, 'bindings', partition!, 'state.json'), '{corrupt', 'utf8')
  const corrupt = await matchAt(repoA)
  assert.equal(corrupt.status, 'unknown')
})

caseTest('binding.member-list 只核查当前身份的成员目录，失权、离线和查询期间改绑互不混淆', {
  category: 'unit', reason: '以真实客户端和隔离项目目录验证批量请求次数、身份边界、目录改指和读取范围。',
}, async t => {
  const { mkdir, mkdtemp, realpath, rename, rm, symlink } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'member-directories-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'member directories cleanup failed')
  })
  const businessUrl = 'https://service.example/'
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const store = bindingStore(root, businessUrl, identity.subject)
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.9' })
  const carrier = observedTestContext('project-member-bindings')
  cleanups.push(() => carrier.context.fiber.dispose())
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js')
  setup(carrier.context, { dataDir: root, businessUrl })
  const client = carrier.context.get('project-management') as { call(input: unknown, callPlugin: typeof peer): Promise<unknown> }
  const view = (projectId: string, access = 'member') => ({
    contractVersion: 1, subject: identity.subject, access, project: { projectId, name: '项目-' + projectId }, permissions: { read: true },
  })
  let current = identity
  const remote: unknown[] = []
  const record = view('p')
  const projects = [...Array.from({ length: 1000 }, (_, index) => view('other-' + index)), view('public', 'public'), record]
  let duringRequest: (() => Promise<void>) | undefined
  async function peer(component: string, raw: unknown) {
    assert.equal(component, 'account-access')
    const request = raw as { action: string; input: { action: string; projectId?: string } }
    if (request.action === 'request-identity') return current
    const list = request.input.action === 'project.list'
    assert.deepEqual(request, { action: 'invoke-bound', componentId: 'project-management-server', expectedIdentity: identity,
      input: list ? { action: 'project.list' } : { action: 'project.launch-view', projectId: 'p' } })
    remote.push(request.input)
    await duringRequest?.()
    return list ? { contractVersion: 1, projects } : record
  }
  const list = (bindings?: DirectoryBindingSnapshot[]) =>
    client.call({ action: 'binding.member-list', expectedIdentity: identity, bindings }, peer) as Promise<MemberBindingList>
  assert.deepEqual(await list(), { ...identity, bindings: [] })
  const a = join(root, 'a'), b = join(root, 'b'), hidden = join(root, 'private')
  const set = async (projectId: string, bindingId: string, path: string, expectedRevision = 0) => {
    await store.call({ action: 'binding.set', projectId, bindingId, root: path, expectedRevision, operationId: `${projectId}-${bindingId}-${expectedRevision}` }, { projectId } as Project)
  }
  for (const path of [a, b, hidden]) await mkdir(path)
  await set('p', 'a', a)
  await set('p', 'b', b)
  await set('public', 'b', hidden)
  await set('invisible', 'a', hidden)
  assert.deepEqual((await list([])).bindings, [])
  assert.equal(remote.length, 0)
  const all = await list()
  assert.deepEqual(remote, [{ action: 'project.list' }])
  assert.deepEqual(all.bindings.map(item => [item.projectId, item.projectName, item.bindingId, item.root, item.valid]), [
    ['p', '项目-p', 'a', a, true], ['p', '项目-p', 'b', b, true],
  ])
  assert.doesNotMatch(JSON.stringify(all), /private|public|invisible|operations|operationId/)
  const snapshot: DirectoryBindingSnapshot = { projectId: 'p', bindingId: 'b', revision: 1, root: b, lifecycleId: all.bindings[1]!.lifecycleId! }
  const resolve = { action: 'binding.resolve', expectedIdentity: { ...identity, contractVersion: 1 }, projectId: 'p', bindingId: 'b', expectedRoot: b, expectedRevision: 1, expectedLifecycleId: snapshot.lifecycleId } satisfies ProjectLocalCommand
  const verify = { action: 'binding.verify-snapshot', expectedIdentity: identity, projectId: 'p', bindingId: 'b', revision: 1, root: b, expectedLifecycleId: snapshot.lifecycleId } satisfies MemberBindingCheckCommand
  for (const invalid of [
    { action: 'binding.member-list' }, { ...resolve, expectedRevision: 0 }, { ...resolve, bindingId: undefined },
    { ...resolve, expectedRoot: undefined }, { ...resolve, expectedLifecycleId: 'bad' }, { ...verify, expectedIdentity: undefined },
    { ...resolve, expectedIdentity: { subject: identity.subject, serviceBindingId: identity.serviceBindingId } },
    ...[[snapshot, snapshot], [{ ...snapshot, revision: 0 }], [{ ...snapshot, projectName: 'extra' }], [{ ...snapshot, lifecycleId: null }]].map(bindings => ({ action: 'binding.member-list', expectedIdentity: identity, bindings })),
  ]) assert.throws(() => command(invalid), /invalid-input/)
  record.project.name = '新项目名'
  assert.deepEqual((await list([snapshot])).bindings, [{ ...snapshot, valid: true, projectName: '新项目名' }])
  const check = (input: unknown) => client.call(input, peer) as Promise<DirectoryResolution>
  assert.deepEqual(await check(verify), { contractVersion: 1, valid: true, subject: identity.subject, root: b, binding: { projectId: 'p', bindingId: 'b', revision: 1, root: b }, lifecycleId: snapshot.lifecycleId, bindingState: 'unchanged', currentRevision: 1 })
  assert.deepEqual(remote.slice(1), [{ action: 'project.list' }, { action: 'project.launch-view', projectId: 'p' }])
  for (const switched of [{ ...identity, subject: 'bob' }, { ...identity, serviceBindingId: 'sha256:' + 'b'.repeat(64) }]) {
    current = switched
    const before: number = remote.length
    await assert.rejects(list(), /account-request-identity-changed/)
    await assert.rejects(check(resolve), /account-request-identity-changed/)
    assert.equal(remote.length, before)
    duringRequest = async () => { current = switched }
    current = identity
    await assert.rejects(list(), /account-request-identity-changed/)
    current = identity
    await assert.rejects(check(verify), /account-request-identity-changed/)
    current = identity
  }
  duringRequest = async () => { throw new Error('offline') }
  await assert.rejects(list([snapshot]), /offline/)
  await assert.rejects(check(resolve), /offline/)
  duringRequest = undefined
  record.subject = 'bob'
  await assert.rejects(list(), /Invalid project list entry/)
  record.subject = identity.subject
  record.access = 'unknown'
  await assert.rejects(list(), /Invalid project membership response/)
  await assert.rejects(check(resolve), /Invalid project membership response/)
  record.access = 'public'
  assert.deepEqual((await list()).bindings, [])
  await assert.rejects(check(resolve), /project-context-forbidden/)
  await assert.rejects(check(verify), /project-context-forbidden/)
  record.access = 'member'
  const wrongRoot = await check({ ...resolve, expectedRoot: a })
  assert.equal(!wrongRoot.valid && wrongRoot.reason, 'binding-revision-conflict')
  const moved = join(root, 'moved')
  await rename(b, moved)
  assert.deepEqual((await list([snapshot])).bindings, [{ ...snapshot, valid: false, reason: 'directory-missing', projectName: '新项目名' }])
  await symlink(b, b, 'junction')
  assert.deepEqual((await list()).bindings.map(item => item.valid || item.reason), [true, 'directory-inaccessible'])
  for (const input of [resolve, verify]) {
    const loop = await check(input)
    assert.equal(!loop.valid && loop.reason, 'directory-inaccessible')
    assert.equal(JSON.stringify(loop).includes('member-directories-'), false)
  }
  await rm(b)
  await symlink(moved, b, 'junction')
  assert.deepEqual((await list()).bindings.map(item => item.valid || item.reason), [true, 'directory-root-changed'])
  for (const input of [resolve, verify]) {
    const rejected = await check(input)
    assert.equal(!rejected.valid && rejected.reason, 'directory-root-changed')
  }
  duringRequest = () => set('p', 'b', a, 1)
  assert.deepEqual((await list([snapshot])).bindings, [])
  duringRequest = undefined
  const changed = await check(resolve)
  assert.equal(!changed.valid && changed.reason, 'binding-revision-conflict')
  assert.equal('binding' in changed, false)
})

caseTest('同路径重建使旧绑定快照失效，切换当前目录、重放和操作枚举顺序不影响生命周期', {
  category: 'unit', reason: '用隔离持久化快照验证创建证据的保留与校验，以及历史目录复核的兼容语义。',
}, async t => {
  const { mkdtemp, mkdir, realpath, rm, readdir, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path'), { createHash } = await import('node:crypto')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'binding-creation-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = bindingStore(root, 'https://service.example/', 'alice')
  const project = { projectId: 'p' } as Project
  const list = (bindings?: DirectoryBindingSnapshot[]) => store.memberList(bindings, async () => new Map([['p', '项目']]))
  const a = join(root, 'a'), b = join(root, 'b')
  await mkdir(a)
  await mkdir(b)
  const create = { action: 'binding.set' as const, projectId: 'p', bindingId: 'b', operationId: 'z-create', expectedRevision: 0, root: b }
  await store.call({ ...create, bindingId: 'a', operationId: 'create-a', root: a, expectedSelectionRevision: 0 }, project)
  await store.call(create, project)
  const digest = (ids: string[]) => createHash('sha256').update(JSON.stringify(ids)).digest('hex')
  const original = { projectId: 'p', bindingId: 'b', root: b, revision: 1 }
  const snapshot = { ...original, lifecycleId: digest(['z-create']) }
  const expectedIdentity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const verify = { action: 'binding.verify-snapshot', ...original, expectedIdentity, expectedLifecycleId: snapshot.lifecycleId } satisfies MemberBindingCheckCommand
  const resolve = { action: 'binding.resolve', projectId: 'p', bindingId: 'b', expectedIdentity, expectedRevision: 1, expectedRoot: b, expectedLifecycleId: snapshot.lifecycleId } satisfies MemberBindingCheckCommand
  assert.deepEqual(await list([snapshot]), [{ ...snapshot, projectName: '项目', valid: true }])
  await store.call({ action: 'binding.select', projectId: 'p', bindingId: 'b', operationId: 'switch', expectedRevision: 1 }, project)
  await store.call(create, project)
  assert.deepEqual(await list([snapshot]), [{ ...snapshot, projectName: '项目', valid: true }])
  await store.call({ action: 'binding.remove', projectId: 'p', bindingId: 'b', operationId: 'remove', expectedRevision: 1, expectedSelectionRevision: 2 }, project)
  assert.deepEqual(await list([snapshot]), [])
  assert.equal((await store.call(verify, project) as { reason: string }).reason, 'binding-missing')
  const recreate = { ...create, operationId: 'a-recreate' }
  await store.call(recreate, project)
  await store.call(recreate, project)
  assert.deepEqual(await list([snapshot]), [])
  for (const input of [verify, resolve]) assert.equal((await store.call(input, project) as { reason: string }).reason, 'binding-revision-conflict')
  assert.equal((await store.call({ action: 'binding.verify-snapshot', ...original }, project) as { bindingState: string }).bindingState, 'unchanged')
  const renewed = { ...original, lifecycleId: digest(['a-recreate', 'z-create']) }
  assert.deepEqual(await list([renewed]), [{ ...renewed, projectName: '项目', valid: true }])
  const file = join(root, 'bindings', (await readdir(join(root, 'bindings')))[0]!, 'state.json')
  const state = JSON.parse(await readFile(file, 'utf8'))
  const persist = (operations: object) => writeFile(file, JSON.stringify({ ...state, operations }))
  await persist(Object.fromEntries(Object.entries(state.operations).reverse()))
  assert.deepEqual(await list([renewed]), [{ ...renewed, projectName: '项目', valid: true }])
  const op = state.operations[create.operationId]
  for (const operations of [
    {}, { other: op }, { 'z-create': op, remove: state.operations.remove },
    { 'z-create': { ...op, result: { ...original, projectId: 'other' } } },
    { 'z-create': { ...op, result: { ...original, root: a } } },
    { 'z-create': { ...op, result: { ...original, valid: false } } },
    { 'z-create': { ...op, result: { ...original, revision: 2 } } },
  ]) {
    await persist(operations)
    assert.deepEqual(await list([snapshot]), [])
    assert.deepEqual((await list()).find(item => item.bindingId === 'b'), { ...original, projectName: '项目', valid: false, lifecycleId: null, reason: 'binding-lifecycle-unverified' })
    assert.equal((await store.call(resolve, project) as { reason: string }).reason, 'binding-lifecycle-unverified')
  }
})

caseTest('binding metadata inventory and guarded removal preserve account/service isolation, permissions and replay after root deletion', { category: 'unit', reason: 'Public local-state lifecycle checks exercise the real store and client boundary without a live business service.' }, async t => {
  const { mkdtemp, mkdir, realpath, rm, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'), { join } = await import('node:path'), { createHash } = await import('node:crypto')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'binding-lifecycle-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'binding lifecycle cleanup failed')
  })
  const businessUrl = 'https://service.example/', identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const project = { projectId: 'p', teamId: 't', revision: 1, repositories: [], resources: [] } as unknown as Project
  const store = bindingStore(root, businessUrl, identity.subject), checkout = join(root, 'checkout')
  await mkdir(checkout)
  await store.call({ action: 'binding.set', projectId: 'p', bindingId: 'primary', operationId: 'create', expectedRevision: 0, expectedSelectionRevision: 0, root: checkout }, project)
  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.9' })
  const carrier = observedTestContext('binding-lifecycle-client'); cleanups.push(() => carrier.context.fiber.dispose())
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js'); setup(carrier.context, { dataDir: root, businessUrl })
  const client = carrier.context.get('project-management') as { call(input: unknown, peer: (component: string, input: unknown) => Promise<unknown>): Promise<PluginCliResult> }
  let current = identity, deny = false
  const peer = async (_component: string, raw: unknown) => {
    const request = raw as { action: string; expectedIdentity: typeof identity; input: { projectId: string; action: string } }
    if (request.action === 'request-identity') return current
    if (JSON.stringify(request.expectedIdentity) !== JSON.stringify(current)) throw Object.assign(new Error('identity changed'), { status: 409 })
    if (deny) throw Object.assign(new Error('permission denied'), { status: 403 })
    assert.equal(request.input.action, 'project.launch-view'); assert.equal(request.input.projectId, 'p')
    return { contractVersion: 1, subject: current.subject, project, permissions: { read: true } }
  }
  const inventory = await client.call({ action: 'binding.inventory', values: {} }, peer)
  assert.equal(inventory.status, 'ok'); assert.equal((inventory as any).value.count, 1)
  assert.doesNotMatch(JSON.stringify(inventory), /checkout|projectId|bindingId/)
  await rm(checkout, { recursive: true })
  const values = { project: 'p', binding: 'primary', 'operation-id': 'remove', 'expected-revision': 1, 'expected-selection-revision': 1, 'expected-identity': JSON.stringify(identity) }
  const remove = () => client.call({ action: 'binding.remove', values }, peer)
  deny = true; assert.equal((await remove()).status, 'rejected'); assert.equal((await store.inventory()).count, 1); deny = false
  current = { ...identity, subject: 'other' }; assert.equal((await remove()).status, 'rejected'); current = identity
  current = { ...identity, serviceBindingId: 'sha256:' + 'b'.repeat(64) }; assert.equal((await remove()).status, 'rejected'); current = identity
  assert.equal((await client.call({ action: 'binding.remove', values: { ...values, 'expected-selection-revision': 0 } }, peer)).status, 'rejected')
  const removed = await remove(); assert.equal(removed.status, 'ok', JSON.stringify(removed)); assert.deepEqual(await remove(), removed)
  assert.equal((await store.inventory()).count, 0)
  assert.deepEqual((await store.call({ action: 'binding.list', projectId: 'p' }, project) as any).selection, { bindingId: null, revision: 2 })
  assert.equal((await client.call({ action: 'binding.remove', values: { ...values, 'expected-revision': 2 } }, peer)).status, 'rejected')
  const stateFile = join(root, 'bindings', createHash('sha256').update(JSON.stringify([businessUrl, identity.subject])).digest('hex'), 'state.json')
  const saved = await readFile(stateFile, 'utf8'); await writeFile(stateFile, '{broken')
  assert.equal((await client.call({ action: 'binding.inventory', values: {} }, peer)).status, 'unknown')
  await writeFile(stateFile, saved)
})

caseTest('the secondary identity prefers the employee number and falls back to the account name so same-name members stay distinguishable', { category: 'unit', reason: 'Pure label rule: an employee number equal to the account name is still shown, same-name local accounts fall back to the account name, and nothing repeats the display name.', timeout: 10_000 }, async () => {
  const label = (name: string, username: string, employeeNumber?: string) => personSecondaryLabel({ id: 'member', name, username, ...(employeeNumber ? { employeeNumber } : {}) })
  assert.equal(label('张伟', '00123456', '00123456'), '00123456', 'an employee number that is also the account name is still the secondary identity')
  assert.equal(label('张伟', 'zhangwei.a'), 'zhangwei.a', 'a member without an employee number falls back to the account name')
  assert.equal(label('张伟', 'zhangwei.a', 'zhangwei.a'), 'zhangwei.a', 'a local account whose employee number mirrors the account name still shows the account name')
  assert.equal(label('zhangwei', 'zhangwei', 'zhangwei'), '', 'nothing repeats the display name')
})

caseTest('project blueprint contract validates v2 YAML blueprints, rejects cycles/unsafe links and maps CLI inputs', {
  category: 'unit',
  reason: 'Verifies public project blueprint schema validation, hierarchy/link constraints, v2 YAML parsing and CLI input mapping.',
}, async () => {
  const { checkedProjectBlueprint } = await import('@icode-teams/plugin-sdk/foundation/workspace')
  const { parseBlueprintYaml } = await import('../../../../engineering/testing/project-testing/blueprint-yaml.js')

  const sampleBlueprintYaml = [
    'schemaVersion: 2',
    'repository: https://github.com/example/icode-teams',
    'layers:',
    '  - key: business',
    '    title: 业务层',
    '  - key: platform',
    '    title: 平台层',
    '  - key: engineering',
    '    title: 工程层',
    'domains:',
    '  - key: area-collaboration',
    '    layerKey: business',
    '    title: 团队协作',
    '    summary: 任务协作与工作流领域',
    '    boundaries:',
    '      - kind: in',
    '        text: 负责任务协作与需求接入',
    '      - kind: out',
    '        text: 不直接操作宿主持久化',
    '    owners:',
    '      - 协作域 Owner',
    '    modules:',
    '      - business/domain/team-collaboration',
    '    docs:',
    '      - title: 架构总览',
    '        path: docs/architecture/overview.md',
    '        kind: architecture',
    '  - key: mod-team-collaboration',
    '    layerKey: business',
    '    parentKey: area-collaboration',
    '    title: 团队协作模块',
    '    summary: 核心协作子模块',
    '    boundaries:',
    '      - kind: in',
    '        text: 维护任务与交接契约',
    '    owners:',
    '      - 协作模块 Owner',
    '    modules:',
    '      - business/domain/team-collaboration',
    '  - key: plat-framework',
    '    layerKey: platform',
    '    title: 平台框架',
    '    summary: 客户端与服务端宿主底座',
    '    boundaries:',
    '      - kind: in',
    '        text: 提供插件运行宿主与公开契约',
    '    owners:',
    '      - 框架 Owner',
    '    modules:',
    '      - framework',
    'flows:',
    '  - key: main-flow',
    '    title: 核心主链路',
    '    steps:',
    '      - key: step-1',
    '        title: 协作发起',
    '        domainKeys:',
    '          - mod-team-collaboration',
    '      - key: step-2',
    '        title: 宿主承载',
    '        domainKeys:',
    '          - plat-framework',
  ].join('\n')
  const repoBlueprint = parseBlueprintYaml(sampleBlueprintYaml, {
    sourceId: 'repository',
    revision: 'a'.repeat(40),
    sourcePath: '.agents/teams/blueprint.yaml',
  })
  assert.equal(repoBlueprint.schemaVersion, 2)
  assert.equal(repoBlueprint.layers.length, 3)
  assert.equal(repoBlueprint.domains.length, 3)
  assert.equal(repoBlueprint.flows?.length, 1)

  const minimal = {
    schemaVersion: 1 as const,
    sourceId: 'repository',
    repository: 'https://github.com/example/project',
    revision: 'a'.repeat(40),
    sourcePath: 'docs/project-blueprint.json',
    layers: [{ key: 'business', title: '业务层' }, { key: 'platform', title: '平台层' }],
    domains: [
      {
        key: 'root-domain',
        layerKey: 'business',
        title: '主域',
        summary: '主域定位',
        boundaries: [{ kind: 'in' as const, text: '负责主域业务' }, { kind: 'out' as const, text: '不负责底座' }],
        owners: ['主域 Owner'],
        modules: ['business/domain/example'],
        docs: [{ title: '架构文档', path: 'docs/architecture/overview.md', kind: 'architecture' as const }],
      },
    ],
    flows: [{
      key: 'main-flow',
      title: '主链路',
      steps: [{ key: 'step-1', title: '第一步', domainKeys: ['root-domain'] }],
    }],
  }
  assert.deepEqual(checkedProjectBlueprint(minimal), minimal)

  assert.throws(() => checkedProjectBlueprint({ ...minimal, schemaVersion: 3 }), /unsupported blueprint schemaVersion/)
  assert.throws(() => checkedProjectBlueprint({
    ...minimal,
    domains: [
      { ...minimal.domains[0]!, parentKey: 'child-domain' },
      { ...minimal.domains[0]!, key: 'child-domain', parentKey: 'root-domain' },
    ],
  }), /cycle/)
  assert.throws(() => checkedProjectBlueprint({
    ...minimal,
    domains: [
      minimal.domains[0]!,
      { ...minimal.domains[0]!, key: 'wrong-layer', layerKey: 'platform', parentKey: 'root-domain' },
    ],
  }), /different layer/)
  assert.throws(() => checkedProjectBlueprint({
    ...minimal,
    flows: [{ key: 'bad', title: '坏流程', steps: [{ key: 's1', title: '步', domainKeys: ['missing-domain'] }] }],
  }), /unknown domain/)
  assert.throws(() => checkedProjectBlueprint({
    ...minimal,
    domains: [{ ...minimal.domains[0]!, docs: [{ title: 'Bad', url: 'https://example.com/doc?token=secret' }] }],
  }), /credential-free HTTP\(S\) URL/)
  assert.throws(() => checkedProjectBlueprint({
    ...minimal,
    domains: [{ ...minimal.domains[0]!, docs: [{ title: 'Traversal', path: '../secret.md' }] }],
  }), /repository-relative path/)

  const withValidRepos = {
    ...minimal,
    domains: [{
      ...minimal.domains[0]!,
      sourceRepo: 'https://github.com/acme/example.git',
      repos: [
        { repo: 'acme/example', paths: ['services/billing/**', 'docs/*.md', '**'] },
        { repo: 'https://github.com/acme/sub-repo.git', paths: ['src/**'] },
        { repo: 'ssh://git@gitlab.corp.com:2222/acme/sub-repo.git', paths: ['lib/**'] },
        { repo: 'git@github.com:acme/scp-repo.git', paths: ['pkg/**'] },
        { repo: 'gitlab.corp.com:8443/acme/port-repo', paths: ['app/**'] },
      ],
    }],
  }
  assert.deepEqual(checkedProjectBlueprint(withValidRepos), withValidRepos)
  for (const unsafeRepoSpec of [
    'https://user:pass@github.com/acme/example.git',
    'https://token@github.com/acme/example.git',
    'https://:@github.com/acme/example.git',
    'http://user:pass@gitlab.internal/acme/example.git',
    'ssh://git:secret@github.com/acme/example.git',
    'ssh://alice@github.com/acme/example.git',
    'user:pass@github.com:acme/example.git',
    'alice@github.com:acme/example.git',
    'https://github.com/acme/example.git?token=secret',
    'https://github.com/acme/example.git#secret',
    'acme/example?token=secret',
    'file:///tmp/repo',
  ]) {
    assert.throws(() => checkedProjectBlueprint({
      ...minimal,
      domains: [{
        ...minimal.domains[0]!,
        repos: [{ repo: unsafeRepoSpec, paths: ['**'] }],
      }],
    }), /invalid-input/, `expected repos[].repo to reject ${unsafeRepoSpec}`)
    assert.throws(() => checkedProjectBlueprint({
      ...minimal,
      domains: [{
        ...minimal.domains[0]!,
        sourceRepo: unsafeRepoSpec,
      }],
    }), /invalid-input/, `expected sourceRepo to reject ${unsafeRepoSpec}`)
  }
  for (const unsafeRepoPath of [
    '../escape',
    'src/../secret',
    './src/**',
    '/etc/passwd',
    'src\\file.ts',
    '\\server\\share',
    'C:/Windows/System32',
    'd:relative',
    'src/\u0000bad',
    'src/\nbad',
    'src/\x7fbad',
  ]) {
    assert.throws(() => checkedProjectBlueprint({
      ...minimal,
      domains: [{
        ...minimal.domains[0]!,
        repos: [{ repo: 'acme/example', paths: [unsafeRepoPath] }],
      }],
    }), /invalid-input/)
  }

  const extended = {
    ...minimal,
    layers: [
      { key: 'business', title: '业务层', placement: 'band' as const },
      { key: 'governance', title: '治理层', placement: 'pillar' as const },
      { key: 'ecosystem', title: '外部生态', placement: 'external' as const },
    ],
    domains: [
      {
        ...minimal.domains[0]!,
        status: 'stable' as const,
        objects: ['Project', 'Task'],
        guardrails: ['业务插件不直连 pg'],
      },
      {
        ...minimal.domains[0]!,
        key: 'gov-domain',
        layerKey: 'governance',
        title: '治理域',
        status: 'evolving' as const,
      },
      {
        ...minimal.domains[0]!,
        key: 'ext-domain',
        layerKey: 'ecosystem',
        title: '外部生态域',
        status: 'planned' as const,
      },
    ],
    relations: [
      { from: 'root-domain', to: 'gov-domain', label: '上报观测', kind: 'emits' as const, object: 'TelemetrySpan' },
      { from: 'root-domain', to: 'ext-domain', label: '协议适配', kind: 'adapts' as const },
    ],
  }
  assert.deepEqual(checkedProjectBlueprint(extended), extended)

  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    layers: [{ key: 'business', title: '业务层', placement: 'sidebar' }],
  }), /placement must be band, pillar, external, stage or support/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    domains: [{ ...extended.domains[0]!, status: 'deprecated' }],
  }), /status must be stable, evolving or planned/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    domains: [{ ...extended.domains[0]!, objects: ['A'.repeat(65)] }],
  }), /objects\[0\]/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    domains: [{ ...extended.domains[0]!, guardrails: ['重复', '重复'] }],
  }), /duplicate entries/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    relations: [{ from: 'missing-domain', to: 'gov-domain', label: '悬空' }],
  }), /from references unknown domain/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    relations: [{ from: 'root-domain', to: 'missing-domain', label: '悬空' }],
  }), /to references unknown domain/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    relations: [{ from: 'root-domain', to: 'root-domain', label: '自环' }],
  }), /self-reference/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    relations: [
      { from: 'root-domain', to: 'gov-domain', label: '关系一' },
      { from: 'root-domain', to: 'gov-domain', label: '关系二' },
    ],
  }), /duplicate relation/)
  assert.throws(() => checkedProjectBlueprint({
    ...extended,
    relations: [{ from: 'root-domain', to: 'gov-domain', label: '非法类型', kind: 'calls' }],
  }), /kind must be depends, emits, adapts, pipeline or feedback/)

  assert.throws(
    () => projectCliInput({ action: 'project.blueprint.get', values: { project: 'proj-1' } }),
    /unsupported-action/,
  )
})

caseTest('project repository external identity accepts valid extensible connector IDs and rejects malformed ones', { category: 'unit', reason: 'Validates extensible connector external repository contract via isValidConnectorId at the wire-validation boundary without a service.' }, () => {
  const github = checkedRepository({ repositoryId: 'github-repo', remoteUrl: 'https://github.com/example/repo.git', identity: 'github.com/example/repo', external: { provider: 'github', instance: 'https://api.github.com', repositoryId: '123' } })
  assert.deepEqual(github.external, { provider: 'github', instance: 'https://api.github.com', repositoryId: '123' })
  const codehub = checkedRepository({ repositoryId: 'codehub-repo', remoteUrl: 'https://g.codehub.example.com/Example-Org/Sample-Project/repo.git', identity: 'g.codehub.example.com/Example-Org/Sample-Project/repo', external: { provider: 'codehub', instance: 'https://g.codehub.example.com/api/v4', repositoryId: '5001000' } })
  assert.deepEqual(codehub.external, { provider: 'codehub', instance: 'https://g.codehub.example.com/api/v4', repositoryId: '5001000' })
  const gitcode = checkedRepository({ repositoryId: 'gitcode-repo', remoteUrl: 'https://gitcode.com/org/repo.git', identity: 'gitcode.com/org/repo', external: { provider: 'gitcode', instance: 'https://api.gitcode.com/api/v5', repositoryId: '20001' } })
  assert.deepEqual(gitcode.external, { provider: 'gitcode', instance: 'https://api.gitcode.com/api/v5', repositoryId: '20001' })
  const gitlab = checkedRepository({ repositoryId: 'gitlab-repo', remoteUrl: 'https://gitlab.example.com/org/repo.git', identity: 'gitlab.example.com/org/repo', external: { provider: 'gitlab', instance: 'https://gitlab.example.com/api/v4', repositoryId: '42' } })
  assert.deepEqual(gitlab.external, { provider: 'gitlab', instance: 'https://gitlab.example.com/api/v4', repositoryId: '42' })
  for (const external of [{ provider: 'Invalid_Provider', instance: 'https://gitlab.example.com/api/v4', repositoryId: '1' }, { provider: '', instance: 'https://gitlab.example.com/api/v4', repositoryId: '1' }, { provider: 'codehub', instance: 'https://user:pass@g.codehub.example.com/api/v4', repositoryId: '1' }, { provider: 'github', instance: 'https://api.github.com?query=1', repositoryId: '1' }]) {
    assert.throws(() => checkedRepository({ repositoryId: 'repo', remoteUrl: 'https://example.com/repo.git', identity: 'example.com/repo', external }), /invalid external repository identity/)
  }
})

caseTest('project overview card policy, overviewConfig validation and task.overview.summary command contract enforce strict boundaries', {
  category: 'unit',
  reason: 'Verifies deterministic card ordering/auto-hide defaults, Owner overviewConfig schema checks, public member-only filtering and task.overview.summary command input validation.',
}, () => {
  const memberDefaultWithBp = resolveProjectOverviewCards(undefined, { access: 'member', hasBlueprint: true })
  assert.deepEqual(memberDefaultWithBp.map(c => c.meta.id), ['my-work', 'task-summary', 'quality', 'environments', 'domains', 'ai-guide'])
  assert.deepEqual(memberDefaultWithBp.map(c => c.autoHideWhenEmpty), [false, false, true, true, true, true])

  const memberDefaultNoBp = resolveProjectOverviewCards(undefined, { access: 'member', hasBlueprint: false })
  assert.deepEqual(memberDefaultNoBp.map(c => c.meta.id), ['my-work', 'task-summary', 'quality', 'environments', 'ai-guide'])

  const publicDefault = resolveProjectOverviewCards(undefined, { access: 'public', hasBlueprint: true })
  assert.deepEqual(publicDefault.map(c => c.meta.id), ['task-summary', 'domains'])
  assert.equal(publicDefault.some(c => c.meta.memberOnly), false)

  const custom = resolveProjectOverviewCards(
    { cards: [{ id: 'domains', enabled: true }, { id: 'quality', enabled: false }, { id: 'task-summary', enabled: true }] },
    { access: 'owner', hasBlueprint: true },
  )
  assert.deepEqual(custom.map(c => c.meta.id), ['domains', 'task-summary'])
  assert.equal(custom.find(c => c.meta.id === 'domains')?.autoHideWhenEmpty, false)

  const editable = editableOverviewCardSettings({ cards: [{ id: 'domains', enabled: true }, { id: 'quality', enabled: false }] }, { hasBlueprint: true })
  assert.deepEqual(editable.map(item => [item.id, item.enabled]), [
    ['domains', true],
    ['quality', false],
    ['my-work', false],
    ['task-summary', false],
    ['environments', false],
    ['ai-guide', false],
  ])
  assert.equal(isProjectOverviewCardId('task-summary'), true)
  assert.equal(isProjectOverviewCardId('unknown-card'), false)

  const validUpdate = command({
    action: 'project.update',
    projectId: 'proj-1',
    operationId: 'op-overview-1',
    expectedRevision: 1,
    definition: {
      name: 'Demo',
      description: '',
      businessOwnerId: 'owner-1',
      visibility: 'team',
      repositories: [],
      resources: [],
      overviewConfig: { cards: [{ id: 'task-summary', enabled: true }, { id: 'quality', enabled: false }], checklistDismissed: true },
    },
  })
  assert.equal(validUpdate.action, 'project.update')
  assert.deepEqual(validUpdate.definition.overviewConfig, {
    cards: [{ id: 'task-summary', enabled: true }, { id: 'quality', enabled: false }],
    checklistDismissed: true,
  })
  const baseDef = { name: 'Demo', description: '', businessOwnerId: 'owner-1', visibility: 'team' as const, repositories: [], resources: [] }
  assert.throws(() => command({ action: 'project.update', projectId: 'proj-1', operationId: 'op-overview-2', expectedRevision: 1, definition: { ...baseDef, overviewConfig: { cards: [{ id: 'bogus', enabled: true }] } } }), /invalid overview card entry/)
  assert.throws(() => command({ action: 'project.update', projectId: 'proj-1', operationId: 'op-overview-3', expectedRevision: 1, definition: { ...baseDef, overviewConfig: { cards: [{ id: 'quality', enabled: true }, { id: 'quality', enabled: false }] } } }), /duplicate overview card entry/)
  assert.throws(() => command({ action: 'project.update', projectId: 'proj-1', operationId: 'op-overview-4', expectedRevision: 1, definition: { ...baseDef, overviewConfig: { cards: [{ id: 'quality', enabled: 'yes' }] } } }), /invalid overview card entry/)
  assert.throws(() => command({ action: 'project.update', projectId: 'proj-1', operationId: 'op-overview-5', expectedRevision: 1, definition: { ...baseDef, overviewConfig: { checklistDismissed: 'no' } } }), /invalid checklistDismissed/)
  assert.throws(() => command({ action: 'project.update', projectId: 'proj-1', operationId: 'op-overview-6', expectedRevision: 1, definition: { ...baseDef, overviewConfig: { extra: 1 } } }), /unexpected field/)

  const summaryDefault = checkedTaskKernelCommand({ action: 'task.overview.summary', contractVersion: 1, scope: { projectId: 'proj-1' }, input: {} })
  assert.equal(summaryDefault.action, 'task.overview.summary')
  const summaryWithToday = checkedTaskKernelCommand({ action: 'task.overview.summary', contractVersion: 1, scope: { projectId: 'proj-1' }, input: { today: '2026-12-16' } })
  assert.equal(summaryWithToday.action, 'task.overview.summary')
  assert.deepEqual(summaryWithToday.input, { today: '2026-12-16' })
  assert.throws(() => checkedTaskKernelCommand({ action: 'task.overview.summary', contractVersion: 1, scope: { projectId: 'proj-1' }, input: { today: '12/16/2026' } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ action: 'task.overview.summary', contractVersion: 1, scope: { projectId: 'proj-1' }, input: { today: '2026-12-16', extra: true } }), /invalid task command/)
})

caseTest('project AI guide reads only the selected project root and separates metadata from source', {
  category: 'unit',
  reason: 'Exercises the project plugin with isolated bindings, local files and a controlled membership provider.',
}, async t => {
  const { mkdtemp, mkdir, realpath, rm, writeFile, symlink } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const base = await realpath(await mkdtemp(join(tmpdir(), 'project-guide-')))
  const root = join(base, 'checkout'), dataDir = join(base, 'data'), businessUrl = 'https://service.example/'
  const carrier = observedTestContext('ai-guide-read')
  t.after(async () => { await carrier.context.fiber.dispose(); await rm(base, { recursive: true, force: true }) })
  const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } as const
  const project: Project = { projectId: 'p', teamId: 'team', revision: 1, name: 'Demo', description: '', businessOwnerId: 'alice', visibility: 'team', repositories: [], resources: [], createdAt: '', updatedAt: '' }
  const input = { action: 'ai-guide.read', projectId: 'p', expectedIdentity: identity }
  assert.throws(() => command({ ...input, root: base }), /unexpected field/)
  assert.throws(() => command({ ...input, expectedIdentity: undefined }), /identity/)
  for (const path of ['../AGENTS.md', '/etc/passwd', '.agents/skills/../SKILL.md', '.agent/skills/a\\b/SKILL.md', '.agents/skills/helper/config.json']) {
    assert.throws(() => command({ ...input, path }), /invalid-input/)
  }

  Object.assign(globalThis, { BUNDLE_VERSION: 'test' })
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js')
  setup(carrier.context, { dataDir, businessUrl, resources: { skills: async () => [{
    artifact: { schemaVersion: 1, componentId: 'skill-included', name: 'included', version: '1.0.0', type: 'skill', hostApi: 'skill-v1', dependencies: [], files: [] }, sha256: 'a'.repeat(64),
  }] } })
  const manager = carrier.context.get('project-management') as { call(input: unknown, peer: (component: string, input: unknown) => Promise<unknown>): Promise<unknown> }
  let access = 'member'
  let activeSubject: string = identity.subject
  const read = (path?: string, fileId?: string) => manager.call({ ...input, path, fileId }, async (component, message) => {
    assert.equal(component, 'account-access')
    const request = message as { action: string; expectedIdentity?: unknown; input?: unknown }
    if (request.action === 'request-identity') return { ...identity, subject: activeSubject }
    assert.deepEqual(request.expectedIdentity, identity)
    assert.deepEqual(request.input, { action: 'project.launch-view', projectId: 'p' })
    return { contractVersion: 1, subject: identity.subject, project, access, permissions: { read: true } }
  })
  assert.deepEqual(await read(), { directory: '', hasRules: false, skills: [] })
  await mkdir(root)
  await bindingStore(dataDir, businessUrl, identity.subject).call({ action: 'binding.set', projectId: 'p', bindingId: 'main', operationId: 'bind', expectedRevision: 0, expectedSelectionRevision: 0, root }, project)
  assert.deepEqual(await read(), { directory: 'checkout', hasRules: false, skills: [] })
  const skill = async (directory: string, name: string, content: string) => {
    await mkdir(join(directory, name), { recursive: true })
    await writeFile(join(directory, name, 'SKILL.md'), content)
  }
  const skills = join(root, '.agents/skills')
  const text = '---\nname: teams-local\ndescription: |\n  提交前检查\nmetadata:\n  example: 核对本次提交\n---\n# 代码自检\n内部步骤'
  await skill(skills, 'teams-local', text)
  await skill(skills, 'included', '---\nname: included\ndescription: 全局\n---\n')
  await skill(join(root, '.agent/skills'), 'broken', '---\ninvalid: [\n---\n')
  await skill(join(root, 'subrepo/.agents/skills'), 'other', text)
  await skill(base, 'outside', text)
  await symlink(join(base, 'outside'), join(skills, 'linked'), 'junction')
  await writeFile(join(root, 'AGENTS.md'), '# 协作规范')
  const guide = await read() as import('../../../foundation/project-management/src/client/ai-guide.js').ProjectAiGuide
  assert.equal(guide.hasRules, true)
  assert.equal(guide.skills.length, 2)
  assert.ok(guide.skills.find(item => item.name === 'broken')?.error)
  const path = '.agents/skills/teams-local/SKILL.md'
  assert.deepEqual(guide.skills.find(item => item.path === path), { name: 'teams-local', title: '代码自检', path, description: '提交前检查', example: '核对本次提交' })
  assert.ok(!JSON.stringify(guide).includes('内部步骤'))
  const nested = join(skills, 'teams-local', 'references', 'nested')
  await mkdir(nested, { recursive: true })
  await writeFile(join(nested, 'usage.md'), '# 使用说明')
  await writeFile(join(nested, 'logo.png'), Buffer.from([0, 1, 255]))
  await writeFile(join(nested, '.env'), 'hidden')
  await writeFile(join(nested, 'large.txt'), Buffer.alloc(512 * 1024 + 1))
  await symlink(join(base, 'outside'), join(nested, 'linked'), 'junction')
  for (const invalid of [{ fileId: 'a'.repeat(64) }, { path: 'AGENTS.md', fileId: 'a'.repeat(64) }, { path, fileId: '../outside' }]) {
    assert.throws(() => command({ ...input, ...invalid }), /invalid-input/)
  }
  const source = await read(path) as import('../../../foundation/project-management/src/client/ai-guide.js').GuideSource
  assert.equal(source.content, text)
  assert.deepEqual(source.files.map(item => item.path), ['references/nested/large.txt', 'references/nested/logo.png', 'references/nested/usage.md'])
  assert.ok(!JSON.stringify(source.files).includes('使用说明'))
  const [large, image, usage] = source.files
  await assert.rejects(read(path, large.id), /guide-too-large/)
  assert.deepEqual(await read(path, image.id), { base64: 'AAH/' })
  assert.deepEqual(await read(path, usage.id), { base64: Buffer.from('# 使用说明').toString('base64') })
  await assert.rejects(read('.agent/skills/broken/SKILL.md', usage.id), /guide-source-missing/)
  await assert.rejects(read('.agents/skills/included/SKILL.md', usage.id), /guide-source-missing/)
  await writeFile(join(nested, 'usage.md'), '# 已经替换的使用说明')
  await assert.rejects(read(path, usage.id), /guide-source-missing/)
  access = 'public'
  await assert.rejects(read(path, image.id), /project-context-forbidden/)
  access = 'member'
  assert.equal(source.content.slice(source.bodyOffset), '# 代码自检\n内部步骤')
  assert.equal((await read('AGENTS.md') as { content: string }).content, '# 协作规范')
  await assert.rejects(read('.agents/skills/linked/SKILL.md'), /guide-source-missing/)
  await assert.rejects(read('.agents/skills/included/SKILL.md'), /guide-source-missing/)
  access = 'public'
  await assert.rejects(read(), /project-context-forbidden/)
  access = 'member'
  activeSubject = 'bob'
  await assert.rejects(read('AGENTS.md'), /account-request-identity-changed/)
})

caseTest('fenceProjectWriter acquires MySQL authorization_lock row and fails when missing', {
  category: 'unit',
  reason: 'Verifies MySQL authorization_lock fencing contract without requiring a live MySQL instance.',
}, async () => {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  let hasRow = true
  const tx: PluginDatabaseTransaction = {
    dialect: 'mysql',
    schema: 'project_management',
    query: async <Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => {
      calls.push({ sql, values })
      if (sql.includes('authorization_lock')) {
        return { rows: (hasRow ? [{ id: 1 }] : []) as Row[], rowCount: hasRow ? 1 : 0 }
      }
      if (sql.includes('directory_lock')) {
        return { rows: [{ id: 1 }] as unknown as Row[], rowCount: 1 }
      }
      return { rows: [] as Row[], rowCount: 0 }
    },
  }
  await fenceProjectWriter(tx)
  assert.ok(calls.some(entry => entry.sql.includes('authorization_lock') && entry.sql.includes('FOR UPDATE')))
  hasRow = false
  await assert.rejects(fenceProjectWriter(tx), /Missing project authorization lock/)
})

caseTest('project API token commands validate dynamic scopes without static enum allowlists', {
  category: 'unit',
  reason: 'Verifies project.api-token.scopes and project.api-token.create accept arbitrary syntactically valid plugin scopes and reject invalid scope syntax.',
}, () => {
  assert.deepEqual(command({ action: 'project.api-token.scopes' }), { action: 'project.api-token.scopes' })
  assert.deepEqual(command({ action: 'project.api-token.scopes', projectId: 'proj-1' }), { action: 'project.api-token.scopes', projectId: 'proj-1' })
  assert.deepEqual(
    command({
      action: 'project.api-token.create',
      projectId: 'proj-1',
      name: 'ci-sync',
      scopes: ['custom-plugin:write', 'blueprint:write'],
      expiresInDays: 30,
    }),
    {
      action: 'project.api-token.create',
      projectId: 'proj-1',
      name: 'ci-sync',
      scopes: ['blueprint:write', 'custom-plugin:write'],
      expiresInDays: 30,
    },
  )
  assert.throws(() => command({
    action: 'project.api-token.create',
    projectId: 'proj-1',
    name: 'bad-scope',
    scopes: ['INVALID_SCOPE'],
    expiresInDays: 30,
  }), /invalid-input/)
  assert.deepEqual(
    command({
      action: 'project.api-token.create',
      projectId: 'proj-1',
      name: 'dup-scope',
      scopes: ['blueprint:write', 'blueprint:write'],
      expiresInDays: 30,
    }),
    {
      action: 'project.api-token.create',
      projectId: 'proj-1',
      name: 'dup-scope',
      scopes: ['blueprint:write'],
      expiresInDays: 30,
    },
  )
  const createCmd = projectCliContributions.find(entry => entry.id === 'project-api-token-create')
  assert.ok(createCmd)
  const scopeOption = createCmd.definition.options?.find(option => option.name === 'scope')
  assert.ok(scopeOption)
  assert.equal(scopeOption.enum, undefined)
  assert.deepEqual(
    projectCliInput({
      action: 'project.api-token.create',
      values: { project: 'proj-1', name: 'sync', scope: ['custom:read', 'blueprint:write'], 'expires-in-days': 30 },
    }),
    {
      action: 'project.api-token.create',
      projectId: 'proj-1',
      name: 'sync',
      scopes: ['blueprint:write', 'custom:read'],
      expiresInDays: 30,
    },
  )
})

caseTest('project-management domain.resolve-attribution resolves project-level attribution without project-blueprint', {
  category: 'unit',
  reason: 'Verifies slimmed project-management resolves cwd to projectId and repoIdentity with attributionSource project-fallback without calling project-blueprint.',
}, async t => {
  const { mkdtemp, mkdir, realpath, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { bindingStore } = await import('../../../foundation/project-management/src/client/bindings.js')
  const base = await realpath(await mkdtemp(join(tmpdir(), 'project-attribution-')))
  const root = join(base, 'checkout'), dataDir = join(base, 'data'), businessUrl = 'https://service.example/'
  const carrier = observedTestContext('project-attribution')
  t.after(async () => { await carrier.context.fiber.dispose(); await rm(base, { recursive: true, force: true }) })
  const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'b'.repeat(64) } as const
  const project: Project = { projectId: 'proj-attr', teamId: 'team-1', revision: 1, name: 'Attr', description: '', businessOwnerId: 'alice', visibility: 'team', repositories: [], resources: [], createdAt: '', updatedAt: '' }
  await mkdir(root)
  await bindingStore(dataDir, businessUrl, identity.subject).call({
    action: 'binding.set',
    projectId: project.projectId,
    bindingId: 'main',
    operationId: 'bind-attr',
    expectedRevision: 0,
    expectedSelectionRevision: 0,
    root,
  }, project)
  Object.assign(globalThis, { BUNDLE_VERSION: 'test' })
  const { default: setup } = await import('../../../foundation/project-management/src/client/index.js')
  setup(carrier.context, { dataDir, businessUrl })
  const manager = carrier.context.get('project-management') as { call(input: unknown, peer: (component: string, input: unknown) => Promise<unknown>): Promise<unknown> }
  const componentsCalled: string[] = []
  const result = await manager.call(
    { action: 'domain.resolve-attribution', cwd: root, expectedIdentity: identity },
    async (component, message) => {
      componentsCalled.push(component)
      assert.equal(component, 'account-access')
      const req = message as { action: string; componentId?: string; input?: { action: string } }
      if (req.action === 'request-identity') return identity
      assert.equal(req.action, 'invoke-bound')
      assert.equal(req.componentId, 'project-management-server')
      assert.equal(req.input?.action, 'project.list')
      return {
        contractVersion: 1,
        subject: identity.subject,
        projects: [{ contractVersion: 1, subject: identity.subject, project, access: 'member', permissions: { read: true, write: true } }],
      }
    },
  ) as Record<string, unknown>
  assert.equal(result.matched, true)
  assert.equal(result.projectId, 'proj-attr')
  assert.equal(result.domainKey, null)
  assert.equal(result.attributionSource, 'project-fallback')
  assert.equal(componentsCalled.includes('project-blueprint'), false)
})

caseTest('project repository defaultBranch and project.star command validation enforce strict schema contracts', {
  category: 'unit',
  reason: 'Verifies optional defaultBranch on repositories preserves backward compatibility while validating branch names, and project.star strictly requires a boolean starred flag.',
}, () => {
  const baseRepo = {
    repositoryId: 'primary',
    remoteUrl: 'https://github.com/Org/Repo.git',
    identity: 'github.com/Org/Repo',
  }
  const withoutDefault = checkedRepository(baseRepo)
  assert.equal('defaultBranch' in withoutDefault, false)
  const withDefault = checkedRepository({ ...baseRepo, defaultBranch: 'release/2026' })
  assert.equal(withDefault.defaultBranch, 'release/2026')
  const withBoth = checkedRepository({ ...baseRepo, mainBranch: 'main', defaultBranch: 'develop' })
  assert.equal(withBoth.mainBranch, 'main')
  assert.equal(withBoth.defaultBranch, 'develop')
  for (const badBranch of ['', ' ', '-leading-dash', 'bad..branch', 'with space', 'bad@{1}']) {
    assert.throws(() => checkedRepository({ ...baseRepo, defaultBranch: badBranch }))
  }

  assert.deepEqual(command({ action: 'project.star', projectId: 'proj-1', starred: true }), {
    action: 'project.star',
    projectId: 'proj-1',
    starred: true,
  })
  assert.deepEqual(command({ action: 'project.star', projectId: 'proj-1', starred: false }), {
    action: 'project.star',
    projectId: 'proj-1',
    starred: false,
  })
  for (const invalid of [
    { action: 'project.star', projectId: 'proj-1' },
    { action: 'project.star', projectId: 'proj-1', starred: 'true' },
    { action: 'project.star', projectId: 'proj-1', starred: 1 },
    { action: 'project.star', projectId: 'proj-1', starred: true, extra: true },
  ]) {
    assert.throws(() => command(invalid))
  }
})
