// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { configureGroupAdministrators, singleAccountFixture } from '../../../../engineering/testing/service-pg.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { RemoteBusinessHost } from '../../../../operations/tests/support/applications/deployment/remote-business-host.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
flowTest('Service group ownership and member references survive persistence failures and restart independently of Control', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-service-groups-'))
  const receiver = await telemetryReceiver()
  const fixture = await singleAccountFixture()
  const admin = fixture.admin
  const sql = async (query: string, params: unknown[] = []) => (await admin.query(query, params as never[])).rows
  const accountCommits = async () => (await sql('SELECT id, operation_id, action, actor_id, node_id, version, committed_at FROM account_access.account_commits ORDER BY revision')).map((row: any) => ({
    id: row.id, operationId: row.operation_id, action: row.action, actorId: row.actor_id,
    ...(row.node_id === null ? {} : { nodeId: row.node_id }), version: row.version, committedAt: row.committed_at.toISOString(),
  }))
  const mapGroup = (row: any) => ({ id: row.id, name: row.name, ...(row.description === null ? {} : { description: row.description }), ownerUserId: row.owner_user_id,
    ...(row.capabilities?.length ? { capabilities: row.capabilities } : {}), createdAt: row.created_at.toISOString() })
  const mapMember = (row: any) => ({ groupId: row.group_id, userId: row.user_id, role: row.role, createdAt: row.created_at.toISOString() })
  const mapCommit = (row: any) => {
    const action = typeof row.detail_action === 'string' && row.detail_action ? row.detail_action : row.action
    return { id: row.id, operationId: row.operation_id,
      action: LEGACY.has(action) ? action : 'update', ...(LEGACY.has(action) ? {} : { detailAction: action }),
      actorId: row.actor_id, groupId: row.group_id,
      ...(row.member_id === null ? {} : { memberId: row.member_id }), revision: Number(row.revision), version: row.version, committedAt: row.committed_at.toISOString() }
  }
  const mapPending = (row: any) => ({ groupId: row.group_id, userId: row.user_id, direction: row.direction, actorId: row.actor_id, createdAt: row.created_at.toISOString() })
  const LEGACY = new Set(['create', 'update', 'delete', 'add-member', 'remove-member', 'set-member-role', 'set-capability'])
  const pendingRows = async () => (await sql('SELECT group_id, user_id, direction, actor_id, created_at FROM team_groups.pending_members ORDER BY created_at, group_id, user_id')).map(mapPending)
  const arbitrationCommits = async () => (await sql('SELECT id, operation_id, action, actor_id, target_user_id, committed_at FROM team_groups.administrator_commits ORDER BY committed_at, id'))
    .map((row: any) => ({ id: row.id, operationId: row.operation_id, action: row.action, actorId: row.actor_id, targetUserId: row.target_user_id, committedAt: row.committed_at.toISOString() }))
  const store = async () => ({
    groups: (await sql('SELECT id, name, description, owner_user_id, capabilities, created_at FROM team_groups.groups ORDER BY created_at, id')).map(mapGroup),
    members: (await sql('SELECT group_id, user_id, role, created_at FROM team_groups.members ORDER BY created_at, group_id, user_id')).map(mapMember),
    commits: (await sql('SELECT id, operation_id, action, detail_action, actor_id, group_id, member_id, revision, version, committed_at FROM team_groups.commits ORDER BY revision')).map(mapCommit),
  })
  const projection = (state: Awaited<ReturnType<typeof store>>) => ({ revision: state.commits.at(-1)?.revision ?? 0, groups: state.groups, members: state.members,
    ...(state.commits.length ? { commits: { records: state.commits.slice(-100), total: state.commits.length } } : {}) })
  const bindHttpObservation = () => bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: {
    committed: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } },
  } })
  const observed = bindHttpObservation()
  await observed.checkpoint('committed', async (checkpoint: Assertions) => {
  const options = { dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: fixture.pg, controlUrl: receiver.url }
  const hosts: { close(): Promise<void> }[] = []
  const startHost = async () => { const host = await createBusinessHost(options); hosts.push(host); management = new RemoteBusinessHost(host.url, options.token); return host }
  const stopHost = async (host: { close(): Promise<void> }) => { hosts.splice(hosts.indexOf(host), 1); await host.close() }
  let management!: RemoteBusinessHost
  let app = await startHost()
  const request = (path: string, input: unknown, credential?: string) => {
    const headers = { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}), 'x-icode-user-id': 'owner' }
    traceHeaders(headers)
    return fetch(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(input) })
  }
  const call = async (input: unknown, credential?: string, component = 'team-groups-server') => {
    const response = await request(`/business/${component}/call`, { input }, credential)
    return { status: response.status, body: await response.json() }
  }
  const install = async (componentId: string, version: string, bytes: Buffer) => {
    const release = { componentId, version, dependencies: JSON.parse(bytes.toString('utf8')).dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
    const response = await request('/components/apply', { release, artifact: bytes.toString('base64') }, options.token)
    checkpoint.equal(response.status, 200, await response.text())
  }
  try {
    for (const [id, pack] of [['account-access-server', packAccountService], ['team-groups-server', packTeamGroupsService]] as const) {
      const artifact = join(root, `${id}.json`)
      const version = id === 'account-access-server' ? '3.1.4' : '2.0.0'
      await pack(version, artifact)
      await install(id, version, await readFile(artifact))
    }
    const owner = (await call({ action: 'register', username: 'owner', password: 'owner-password' }, undefined, 'account-access-server')).body
    const other = (await call({ action: 'register', username: 'other', password: 'other-password' }, undefined, 'account-access-server')).body
    checkpoint.ok(owner.accessToken && other.accessToken)
    checkpoint.equal((await call({ action: 'list' })).status, 401)
    checkpoint.equal((await call({ action: 'list' }, options.token)).status, 401)
    const group = (await call({ action: 'create', name: 'Review', description: 'Pilot', ownerUserId: other.userId }, owner.accessToken)).body
    checkpoint.equal(group.ownerUserId, owner.userId)
    checkpoint.equal(group.memberCount, 0)
    const firstCommit = (await store()).commits.find(commit => commit.groupId === group.id)!
    checkpoint.equal(firstCommit.action, 'create')
    checkpoint.equal(firstCommit.actorId, owner.userId)
    checkpoint.equal(firstCommit.revision, 1, 'the first commit opens the revision sequence')
    checkpoint.ok(firstCommit.id && firstCommit.operationId && firstCommit.committedAt)
    checkpoint.equal(JSON.stringify(firstCommit).includes('password'), false)
    const open = (await call({ action: 'create', name: 'open-group' }, other.accessToken)).body
    checkpoint.equal(open.ownerUserId, other.userId, 'a signed-in subject creates a group without official status')
    checkpoint.equal((await call({ action: 'delete', groupId: open.id }, other.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'create', name: 'review' }, owner.accessToken)).status, 409)
    const othersGroup = (await call({ action: 'create', name: 'Review', discoverable: true }, other.accessToken)).body
    await configureGroupAdministrators(app.url, options.token, [owner.userId])
    const denied = await store()
    for (const action of ['update', 'delete', 'members', 'add-member', 'remove-member', 'set-member-role']) checkpoint.equal((await call({ action, groupId: group.id, name: 'stolen', userId: other.userId, role: 'admin', principal: { subject: owner.userId } }, other.accessToken)).status, 403)
    checkpoint.deepEqual(await store(), denied, 'rejected commands never touch the durable store')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: randomUUID() }, owner.accessToken)).status, 404)
    const users = (await call({ action: 'users', query: 'OTHER' }, owner.accessToken)).body
    checkpoint.deepEqual(users, [{ id: other.userId, username: 'other' }])
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: other.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: other.userId }, owner.accessToken)).status, 409, 'adding an existing member conflicts')
    const members = (await call({ action: 'members', groupId: group.id }, owner.accessToken)).body
    checkpoint.equal(members.length, 1)
    checkpoint.equal(members[0].username, 'other')
    checkpoint.equal(members[0].role, 'member', 'membership defaults to the plain member role')
    const register = async (username: string) => (await call({ action: 'register', username, password: `${username}-password` }, undefined, 'account-access-server')).body
    const manager = await register('manager')
    const plain = await register('plain')
    const outsider = await register('outsider')
    const spare = await register('spare')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: manager.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'set-member-role', groupId: group.id, userId: manager.userId, role: 'admin' }, owner.accessToken)).status, 200, '组管理员授予不再要求官方资格')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: plain.userId }, manager.accessToken)).status, 200, '组管理员可直接添加成员')
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, plain.accessToken)).status, 409, '已有成员不能再次申请')
    checkpoint.deepEqual((await call({ action: 'members', groupId: group.id }, owner.accessToken)).body.map((member: any) => [member.id, member.role]),
      [[other.userId, 'member'], [manager.userId, 'admin'], [plain.userId, 'member']], 'the roster carries per-member roles')
    const tokens = { owner: owner.accessToken, manager: manager.accessToken, plain: plain.accessToken, outsider: outsider.accessToken }
    const attempts: Array<[keyof typeof tokens, string, Record<string, unknown>, number]> = [
      ['owner', 'update', { description: 'owner note', discoverable: true }, 200],
      ['owner', 'members', {}, 200],
      ['owner', 'add-member', { userId: spare.userId }, 200],
      ['owner', 'remove-member', { userId: spare.userId }, 200],
      ['owner', 'set-member-role', { userId: plain.userId, role: 'member' }, 200],
      ['manager', 'update', { description: 'admin note' }, 200],
      ['manager', 'members', {}, 200],
      ['manager', 'add-member', { userId: spare.userId }, 200],
      ['manager', 'remove-member', { userId: spare.userId }, 200],
      ['manager', 'set-member-role', { userId: plain.userId, role: 'admin' }, 200],
      ['owner', 'set-member-role', { userId: plain.userId, role: 'member' }, 200],
      ['manager', 'delete', {}, 403],
      ['plain', 'update', { description: 'plain note' }, 403],
      ['plain', 'members', {}, 200],
      ['plain', 'add-member', { userId: spare.userId }, 403],
      ['plain', 'approve-join', { userId: spare.userId }, 403],
      ['plain', 'remove-member', { userId: spare.userId }, 403],
      ['plain', 'set-member-role', { userId: plain.userId, role: 'admin' }, 403],
      ['plain', 'delete', {}, 403],
      ['outsider', 'update', { description: 'outsider note' }, 403],
      ['outsider', 'members', {}, 403],
      ['outsider', 'add-member', { userId: spare.userId }, 403],
      ['outsider', 'approve-join', { userId: spare.userId }, 403],
      ['outsider', 'remove-member', { userId: spare.userId }, 403],
      ['outsider', 'set-member-role', { userId: plain.userId, role: 'admin' }, 403],
      ['outsider', 'delete', {}, 403],
    ]
    for (const [who, action, extra, status] of attempts) {
      checkpoint.equal((await call({ action, groupId: group.id, ...extra }, tokens[who])).status, status, `${who} ${action}`)
    }
    const discoverOf = async (token: string) => (await call({ action: 'discover' }, token)).body as Array<{ id: string; name: string; ownerUsername: string; memberCount: number; myPending?: string }>
    const outsiderDiscover = await discoverOf(outsider.accessToken)
    const listed = outsiderDiscover.find(entry => entry.id === group.id)
    checkpoint.ok(listed !== undefined, '非成员可在发现列表看到群组')
    checkpoint.equal(listed!.ownerUsername, 'owner')
    checkpoint.equal(listed!.memberCount, 3)
    checkpoint.equal(listed!.myPending, undefined)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, outsider.accessToken)).status, 200, '非成员可申请加入')
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, outsider.accessToken)).status, 409, '重复申请冲突')
    checkpoint.equal((await discoverOf(outsider.accessToken)).find(entry => entry.id === group.id)!.myPending, 'request', '申请后待办方向可见')
    checkpoint.equal((await call({ action: 'cancel-pending', groupId: group.id }, outsider.accessToken)).status, 200, '可撤回自己的申请')
    checkpoint.equal((await discoverOf(outsider.accessToken)).find(entry => entry.id === group.id)!.myPending, undefined, '撤回后待办标记消失')
    await configureGroupAdministrators(app.url, options.token, [owner.userId, other.userId])
    checkpoint.equal((await call({ action: 'update', groupId: group.id, description: 'revoked' }, manager.accessToken)).status, 200, 'group management follows the group role, not arbitration status')
    checkpoint.equal(((await call({ action: 'permissions' }, manager.accessToken)).body as { arbitrator?: boolean }).arbitrator, false, 'permissions separates arbitration from group roles')
    await configureGroupAdministrators(app.url, options.token, [owner.userId, other.userId, manager.userId])
    for (const [action, extra] of [['add-member', {}], ['remove-member', {}], ['set-member-role', { role: 'member' }]] as const) {
      checkpoint.equal((await call({ action, groupId: group.id, userId: owner.userId, ...extra }, owner.accessToken)).status, 403, `owner protection ${action}`)
    }
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, owner.accessToken)).status, 403, 'owner protection request-join')
    checkpoint.equal((await call({ action: 'set-member-role', groupId: group.id, userId: outsider.userId, role: 'admin' }, owner.accessToken)).status, 404, 'only existing members carry a role')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: spare.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: spare.userId }, manager.accessToken)).status, 409, 'a duplicate member conflicts')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: plain.userId }, owner.accessToken)).status, 409, 'existing members cannot be added twice')
    checkpoint.deepEqual((await call({ action: 'pending' }, spare.accessToken)).body, { requests: [] }, 'direct additions create no acceptance inbox')
    checkpoint.ok((await call({ action: 'members', groupId: group.id }, owner.accessToken)).body.some((member: any) => member.id === spare.userId), 'added employees are immediately active')
    checkpoint.equal((await pendingRows()).length, 0, 'direct additions create no pending rows')
    for (const action of ['invite-member', 'accept-invite', 'decline-invite']) checkpoint.equal((await call({ action, groupId: group.id, userId: outsider.userId }, owner.accessToken)).status, 400, 'retired invitation commands are rejected')
    const employee = (await call({ action: 'employee', employeeNumber: 'spare' }, owner.accessToken)).body
    checkpoint.deepEqual(employee, { id: spare.userId, username: 'spare', employeeNumber: 'spare' })
    checkpoint.equal((await call({ action: 'employee', employeeNumber: 'spa' }, owner.accessToken)).status, 404, 'employee lookup is exact, never a substring search')
    checkpoint.equal((await call({ action: 'employee', employeeNumber: 'SPARE' }, owner.accessToken)).status, 404, 'employee numbers are case sensitive')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: outsider.userId, role: 'owner' }, owner.accessToken)).status, 400)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, outsider.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, outsider.accessToken)).status, 409, 'a duplicate request conflicts')
    checkpoint.equal((await call({ action: 'approve-join', groupId: group.id, userId: outsider.userId }, plain.accessToken)).status, 403, 'members cannot approve requests')
    checkpoint.equal((await call({ action: 'profile-update', displayName: '申请人昵称', department: '外围部门' }, outsider.accessToken, 'account-access-server')).status, 200)
    const ownerInbox = (await call({ action: 'pending' }, owner.accessToken)).body as { requests: Array<{ groupId: string; groupName: string; userId: string; username: string; displayName?: string; department?: string }> }
    checkpoint.deepEqual(ownerInbox.requests.map(entry => [entry.groupId, entry.groupName, entry.username, entry.displayName, entry.department]), [[group.id, 'Review', 'outsider', '申请人昵称', '外围部门']], 'managed requests carry the applicant profile and the group name')
    checkpoint.equal((await call({ action: 'approve-join', groupId: group.id, userId: outsider.userId }, manager.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'remove-member', groupId: group.id, userId: outsider.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, outsider.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: outsider.userId, role: 'admin' }, owner.accessToken)).status, 200)
    checkpoint.equal((await pendingRows()).some(entry => entry.userId === outsider.userId), false, 'adding an applicant consumes their application atomically')
    checkpoint.equal((await call({ action: 'members', groupId: group.id }, owner.accessToken)).body.find((member: any) => member.id === outsider.userId).role, 'admin')

    checkpoint.ok((await call({ action: 'members', groupId: group.id }, owner.accessToken)).body.some((member: any) => member.id === outsider.userId), 'approval makes membership immediately visible')
    checkpoint.equal((await call({ action: 'remove-member', groupId: group.id, userId: spare.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, spare.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'reject-join', groupId: group.id, userId: spare.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await pendingRows()).some(entry => entry.userId === spare.userId), false, 'rejecting clears the pending row without membership facts')
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, spare.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'cancel-pending', groupId: group.id }, spare.accessToken)).status, 200, 'the applicant withdraws their own request')
    checkpoint.equal((await pendingRows()).some(entry => entry.userId === spare.userId), false)
    checkpoint.equal((await call({ action: 'remove-member', groupId: group.id, userId: outsider.userId }, manager.accessToken)).status, 200, 'managers remove members without official status')
    checkpoint.equal((await call({ action: 'members', groupId: group.id }, owner.accessToken)).body.some((member: any) => member.id === outsider.userId), false, 'removal takes effect immediately')
    const visible = async (who: keyof typeof tokens) => (await call({ action: 'list' }, tokens[who])).body as Array<{ id: string; myRole: string; ownerUsername?: string }>
    checkpoint.equal((await visible('owner')).find(item => item.id === group.id)!.myRole, 'owner')
    const beforeQuery = await store()
    const teamPage = (await call({ action: 'list', query: 'review', limit: 1 }, owner.accessToken)).body
    checkpoint.equal(teamPage.groups[0].id, group.id); checkpoint.equal(teamPage.groups[0].ownerUsername, 'owner'); checkpoint.equal(teamPage.total, 1); checkpoint.equal(teamPage.hasMore, false); checkpoint.ok(Number.isSafeInteger(teamPage.revision))
    const emptyListPage = (await call({ action: 'list', query: 'review', limit: 1, offset: 1 }, owner.accessToken)).body
    checkpoint.deepEqual(emptyListPage.groups, []); checkpoint.equal(emptyListPage.total, 1); checkpoint.equal(emptyListPage.hasMore, false)
    checkpoint.deepEqual((await call({ action: 'list', query: '%_not-a-wildcard', limit: 10 }, owner.accessToken)).body.groups, [])
    checkpoint.deepEqual((await call({ action: 'list', query: 'Review', limit: 10 }, outsider.accessToken)).body.groups, [])
    checkpoint.equal((await call({ action: 'list', query: ' ', limit: 1 }, owner.accessToken)).status, 400)
    checkpoint.equal((await call({ action: 'list', limit: 51 }, owner.accessToken)).status, 400)
    checkpoint.equal((await call({ action: 'list', offset: -1, limit: 10 }, owner.accessToken)).status, 400)
    checkpoint.equal((await call({ action: 'list', limit: 10, extra: true }, owner.accessToken)).status, 400)
    const discoverPage1 = (await call({ action: 'discover', offset: 0, limit: 1 }, outsider.accessToken)).body
    checkpoint.equal(discoverPage1.total, 2); checkpoint.equal(discoverPage1.groups.length, 1); checkpoint.equal(discoverPage1.hasMore, true); checkpoint.equal(discoverPage1.nextOffset, 1); checkpoint.ok(Number.isSafeInteger(discoverPage1.revision))
    const discoverPage2 = (await call({ action: 'discover', offset: 1, limit: 1 }, outsider.accessToken)).body
    checkpoint.equal(discoverPage2.total, 2); checkpoint.equal(discoverPage2.groups.length, 1); checkpoint.equal(discoverPage2.hasMore, false); checkpoint.equal(discoverPage2.nextOffset, undefined)
    checkpoint.deepEqual([discoverPage1.groups[0].id, discoverPage2.groups[0].id], [group.id, othersGroup.id].sort(), 'paged discover slices distinct teams deterministically by id across pages')
    const discoverByDesc = (await call({ action: 'discover', query: 'revoked', offset: 0, limit: 18 }, outsider.accessToken)).body
    checkpoint.equal(discoverByDesc.total, 1); checkpoint.equal(discoverByDesc.groups[0].id, group.id); checkpoint.equal(discoverByDesc.groups[0].memberCount, 3); checkpoint.equal(discoverByDesc.groups[0].ownerUsername, 'owner')
    checkpoint.deepEqual((await call({ action: 'discover', query: '%_not-a-wildcard', limit: 10 }, outsider.accessToken)).body.groups, [])
    const ownerDiscoverReview = (await call({ action: 'discover', query: 'Review', limit: 10 }, owner.accessToken)).body
    checkpoint.equal(ownerDiscoverReview.total, 1); checkpoint.equal(ownerDiscoverReview.groups[0].id, othersGroup.id, 'members never see their own group in paged discover')
    for (const invalid of [{ query: ' ' }, { query: ' review' }, { limit: 0 }, { limit: 51 }, { offset: -1 }, { extra: 1 }]) {
      checkpoint.equal((await call({ action: 'discover', ...invalid }, outsider.accessToken)).status, 400, `reject invalid discover query: ${JSON.stringify(invalid)}`)
    }
    checkpoint.equal((await call({ action: 'list', offset: 0, limit: 18 }, owner.accessToken)).body.total, 1)
    checkpoint.deepEqual(await store(), beforeQuery, 'team location does not write the directory')
    const firstId = discoverPage1.groups[0].id
    const firstOwner = firstId === group.id ? owner : other
    checkpoint.equal((await call({ action: 'update', groupId: firstId, discoverable: false }, firstOwner.accessToken)).status, 200)
    const remaining = (await call({ action: 'discover', query: 'review', offset: 0, limit: 1 }, outsider.accessToken)).body
    checkpoint.deepEqual(remaining, { groups: discoverPage2.groups, revision: discoverPage1.revision + 1, total: 1, offset: 0, limit: 1, hasMore: false }, 'a hidden first match must not consume a page slot')
    checkpoint.deepEqual((await call({ action: 'discover', offset: 1, limit: 1 }, outsider.accessToken)).body,
      { groups: [], revision: remaining.revision, total: 1, offset: 1, limit: 1, hasMore: false })
    checkpoint.equal((await call({ action: 'update', groupId: firstId, discoverable: true }, firstOwner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, outsider.accessToken)).status, 200)
    const discoverPendingPage = (await call({ action: 'discover', query: 'revoked', offset: 0, limit: 18 }, outsider.accessToken)).body
    checkpoint.equal(discoverPendingPage.total, 1); checkpoint.equal(discoverPendingPage.groups[0].myPending, 'request', 'paged discover carries pending join status')
    checkpoint.equal((await call({ action: 'update', groupId: group.id, discoverable: false }, manager.accessToken)).status, 200)
    checkpoint.deepEqual((await discoverOf(outsider.accessToken)).map(entry => entry.id), [othersGroup.id], 'a pending request does not grant directory visibility')
    checkpoint.equal((await call({ action: 'update', groupId: group.id, discoverable: true }, manager.accessToken)).status, 200)
    checkpoint.equal((await discoverOf(outsider.accessToken)).find(entry => entry.id === group.id)?.myPending, 'request')
    checkpoint.equal((await call({ action: 'cancel-pending', groupId: group.id }, outsider.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'discover', query: 'revoked', offset: 0, limit: 18 }, outsider.accessToken)).body.groups[0].myPending, undefined)
    checkpoint.equal((await visible('owner')).find(item => item.id === group.id)!.ownerUsername, 'owner', 'the listing resolves the owner username, never just the raw id')
    checkpoint.equal((await visible('manager')).find(item => item.id === group.id)!.myRole, 'admin')
    checkpoint.equal((await visible('plain')).find(item => item.id === group.id)!.myRole, 'member')
    checkpoint.equal((await visible('outsider')).some(item => item.id === group.id), false, 'non-members never see the group')
    for (const token of [owner.accessToken, options.callToken, 'invalid']) {
      const snapshotDenied = await fetch(`${app.url}/components/team-groups-server/snapshot`, { headers: { authorization: `Bearer ${token}` } })
      checkpoint.equal(snapshotDenied.status, 401)
    }
    checkpoint.deepEqual(await management.managementSnapshot('account-access-server'), { users: ([['owner', owner], ['other', other], ['manager', manager], ['plain', plain], ['outsider', outsider], ['spare', spare]] as const).map(([username, user]) => ({ id: user.userId, username })), commits: { records: await accountCommits(), total: 6 } }, 'management sees public user references, never password hashes or sessions')
    checkpoint.deepEqual(await management.managementSnapshot('team-groups-server'), projection(await store()))
    checkpoint.ok(((await management.managementSnapshot('team-groups-server')) as { commits?: { records: Array<{ action: string }> } }).commits!.records.every(commit => LEGACY.has(commit.action)), '管理快照投影动作值保持旧 Control 可读（插件市场/订阅依赖该读取）')
    checkpoint.equal((await request('/components/team-groups-server/snapshot', { action: 'delete', groupId: group.id }, options.token)).status, 404, 'management snapshot cannot become a business command endpoint')
    await sql(`REVOKE INSERT ON team_groups.commits FROM "${fixture.name}"`)
    const committed = await store()
    const updatesBeforeFailure = committed.commits.filter(commit => commit.action === 'update').length
    checkpoint.equal((await call({ action: 'update', groupId: group.id, name: 'Renamed', discoverable: false }, owner.accessToken)).status, 500)
    checkpoint.equal((await discoverOf(outsider.accessToken)).find(entry => entry.id === group.id)?.name, 'Review', 'failed changes do not replace the committed directory snapshot')
    checkpoint.deepEqual(await store(), committed, 'a failed transaction leaves no partial write behind')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: spare.userId, role: 'admin' }, owner.accessToken)).status, 500)
    checkpoint.deepEqual(await store(), committed, 'failed addition audit rolls back the membership insert too')
    checkpoint.equal((await pendingRows()).length, 0)
    checkpoint.equal((await call({ action: 'list' }, owner.accessToken)).body[0].name, 'Review')
    checkpoint.deepEqual(await management.managementSnapshot('team-groups-server'), projection(committed), 'projection exposes committed state after write failure')
    await sql(`GRANT INSERT ON team_groups.commits TO "${fixture.name}"`)
    checkpoint.equal((await call({ action: 'update', groupId: group.id, name: 'Renamed', description: '' }, owner.accessToken)).status, 200)
    for (const invalidProfile of [
      { action: 'profile-update' },
      { action: 'profile-update', displayName: null },
      { action: 'profile-update', displayName: 123 },
      { action: 'profile-update', displayName: {} },
      { action: 'profile-update', displayName: [] },
      { action: 'profile-update', displayName: '' },
      { action: 'profile-update', displayName: '   ' },
      { action: 'profile-update', displayName: '\u200b' },
      { action: 'profile-update', displayName: '\u200d' },
      { action: 'profile-update', displayName: '\u3164' },
      { action: 'profile-update', displayName: 'bad\u0000name' },
      { action: 'profile-update', displayName: 'bad\u007fname' },
      { action: 'profile-update', displayName: 'bad\u0085name' },
      { action: 'profile-update', displayName: '\u202eadmin' },
      { action: 'profile-update', displayName: 'a'.repeat(65) },
      { action: 'profile-update', displayName: '合法昵称', department: null },
      { action: 'profile-update', displayName: '合法昵称', department: 'bad\u0000dept' },
      { action: 'profile-update', displayName: '合法昵称', department: 'bad\u202edept' },
      { action: 'profile-update', displayName: '合法昵称', extra: 'forbidden' },
    ]) {
      checkpoint.equal((await call(invalidProfile, owner.accessToken, 'account-access-server')).status, 400, `reject invalid profile payload: ${JSON.stringify(invalidProfile)}`)
    }
    checkpoint.equal((await call({ action: 'profile-update', displayName: '群主昵称' }, undefined, 'account-access-server')).status, 401)
    const sqliNickname = "'; DROP TABLE account_access.users; --"
    const sqliDepartment = "研发'); DELETE FROM team_groups.groups; --"
    const sqliSaved = await call({ action: 'profile-update', displayName: sqliNickname, department: sqliDepartment }, other.accessToken, 'account-access-server')
    checkpoint.equal(sqliSaved.status, 200)
    checkpoint.equal(sqliSaved.body.displayName, sqliNickname)
    checkpoint.equal(sqliSaved.body.department, sqliDepartment)
    checkpoint.equal((await sql('SELECT count(*)::int AS count FROM account_access.users'))[0].count, 6, 'SQL-like nickname must not alter account_access.users')
    checkpoint.equal((await sql('SELECT count(*)::int AS count FROM team_groups.groups'))[0].count, 2, 'SQL-like department must not alter team_groups.groups')
    const membersWithSqli = (await call({ action: 'members', groupId: group.id }, owner.accessToken)).body as Array<{ id: string; displayName?: string; department?: string }>
    checkpoint.equal(membersWithSqli.find(member => member.id === other.userId)?.displayName, sqliNickname)
    checkpoint.equal(membersWithSqli.find(member => member.id === other.userId)?.department, sqliDepartment)
    const ownerProfile = await call({ action: 'profile-update', displayName: '群主昵称', department: '平台研发部' }, owner.accessToken, 'account-access-server')
    checkpoint.equal(ownerProfile.status, 200)
    checkpoint.equal(ownerProfile.body.displayName, '群主昵称')
    checkpoint.equal(ownerProfile.body.department, '平台研发部')
    const managerProfile = await call({ action: 'profile-update', displayName: '管理员昵称', department: '效能工程部' }, manager.accessToken, 'account-access-server')
    checkpoint.equal(managerProfile.status, 200)
    checkpoint.equal((await call({ action: 'profile-get' }, manager.accessToken, 'account-access-server')).body.displayName, '管理员昵称')
    const syncedList = (await call({ action: 'list' }, owner.accessToken)).body as Array<{ id: string; ownerDisplayName?: string; ownerDepartment?: string }>
    checkpoint.equal(syncedList.find(item => item.id === group.id)?.ownerDisplayName, '群主昵称')
    checkpoint.equal(syncedList.find(item => item.id === group.id)?.ownerDepartment, '平台研发部')
    const syncedDiscover = (await call({ action: 'discover' }, outsider.accessToken)).body as Array<{ id: string; ownerDisplayName?: string; ownerDepartment?: string }>
    checkpoint.equal(syncedDiscover.find(item => item.id === group.id)?.ownerDisplayName, '群主昵称')
    checkpoint.equal(syncedDiscover.find(item => item.id === group.id)?.ownerDepartment, '平台研发部')
    const syncedMembers = (await call({ action: 'members', groupId: group.id }, owner.accessToken)).body as Array<{ id: string; displayName?: string; department?: string }>
    checkpoint.equal(syncedMembers.find(member => member.id === manager.userId)?.displayName, '管理员昵称')
    checkpoint.equal(syncedMembers.find(member => member.id === manager.userId)?.department, '效能工程部')
    checkpoint.equal((await call({ action: 'profile-update', displayName: '管理员新昵称', department: '' }, manager.accessToken, 'account-access-server')).status, 200)
    const revisionBeforeRestart = (await store()).commits.at(-1)!.revision
    checkpoint.equal((await management.managementSnapshot('team-groups-server') as { revision: number }).revision, revisionBeforeRestart)
    await stopHost(app)
    app = await startHost()
    const restored = (await call({ action: 'list' }, owner.accessToken)).body
    checkpoint.equal(restored[0].id, group.id)
    checkpoint.equal(restored[0].name, 'Renamed')
    checkpoint.equal(restored[0].description, undefined)
    checkpoint.equal(restored[0].ownerDisplayName, '群主昵称')
    checkpoint.equal(restored[0].ownerDepartment, '平台研发部')
    const restoredHistory = (await store()).commits
    checkpoint.deepEqual(restoredHistory.find(commit => commit.id === firstCommit.id), firstCommit)
    checkpoint.equal(restoredHistory.filter(commit => commit.action === 'update').length, updatesBeforeFailure + 1, 'failed write cannot create a committed result')
    const restoredRoster = (await call({ action: 'members', groupId: group.id }, owner.accessToken)).body
    checkpoint.deepEqual(restoredRoster.map((member: any) => [member.id, member.role]), [[other.userId, 'member'], [manager.userId, 'admin'], [plain.userId, 'member']], 'member roles survive the restart')
    checkpoint.equal(restoredRoster.find((member: any) => member.id === manager.userId)?.displayName, '管理员新昵称', 'updated member nickname survives host restart')
    checkpoint.equal(restoredRoster.find((member: any) => member.id === manager.userId)?.department, undefined, 'explicitly cleared department stays cleared after restart')
    const peer = Buffer.from(JSON.stringify({ componentId: 'peer-test', featureId: 'peer-test', pluginScope: { layer: 'business', id: 'peer-test' }, dependencies: ['team-groups-server', 'account-access-server'].map(componentId => ({ componentId, range: componentId === 'team-groups-server' ? '>=2.0.0-0 <3.0.0-0' : '>=3.1.0-0 <4.0.0-0', ...(componentId === 'team-groups-server' ? { initializationActions: [] } : {}) })), version: '1.0.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', files: {
      'server.js': "export const version='1.0.0';let saved;export default ctx=>ctx.provide('peer-test',{version,health:()=>true,call:async(input,principal,call)=>{if(input.save){saved=call;return true}if(input.reuse)return saved('team-groups-server',{action:'list'});principal.subject=input.forged;return call(input.target,input.input)}})", 'contract.js': 'export {};',
    } }))
    await install('peer-test', '1.0.0', peer)
    checkpoint.equal((await call({ forged: owner.userId, target: 'team-groups-server', input: { action: 'delete', groupId: group.id } }, spare.accessToken, 'peer-test')).status, 403, 'the subject comes from the delegation chain, never from plugin-mutated state')
    checkpoint.equal((await call({ forged: owner.userId, target: 'peer-test', input: {} }, owner.accessToken, 'peer-test')).status, 500, 'self calls reject before dispatch')
    const peerCall = (input: unknown, credential?: string) => call({ target: 'team-groups-server', input }, credential, 'peer-test')
    checkpoint.equal((await peerCall({ action: 'can-write', groupId: randomUUID() }, owner.accessToken)).body.reason, 'unknown-group')
    checkpoint.deepEqual((await peerCall({ action: 'can-write', groupId: group.id }, plain.accessToken)).body, { revision: revisionBeforeRestart, allowed: false, role: 'member', capabilities: [], reason: 'not-an-admin' })
    checkpoint.equal((await peerCall({ action: 'can-write', groupId: group.id }, manager.accessToken)).body.allowed, true)
    checkpoint.deepEqual((await peerCall({ action: 'can-write', groupId: group.id }, owner.accessToken)).body, { revision: revisionBeforeRestart, allowed: true, role: 'owner', capabilities: [] })
    const scopePeer = Buffer.from(JSON.stringify({ componentId: 'data-access-server', featureId: 'data-access', pluginScope: { layer: 'business', id: 'data-access' }, dependencies: ['team-groups-server', 'account-access-server'].map(componentId => ({ componentId, range: componentId === 'team-groups-server' ? '>=2.0.0-0 <3.0.0-0' : '>=3.1.0-0 <4.0.0-0', ...(componentId === 'team-groups-server' ? { initializationActions: [] } : {}) })), version: '0.2.0', hostApi: 'server-v2', entry: 'server.js', contract: 'contract.js', files: {
      'server.js': "export const version='0.2.0';export default ctx=>ctx.provide('data-access-server',{version,health:()=>true,call:async(input,principal,call)=>call('team-groups-server',input.input)})", 'contract.js': 'export {};',
    } }))
    await install('data-access-server', '0.2.0', scopePeer)
    const scopeCall = (input: unknown, credential?: string) => call({ target: 'team-groups-server', input }, credential, 'data-access-server')
    checkpoint.deepEqual(((await scopeCall({ action: 'data-scope' }, plain.accessToken)).body as Array<{ id: string }>).map(group => group.id), [group.id], '普通成员按所在群组取得范围事实')
    checkpoint.deepEqual((await scopeCall({ action: 'data-scope' }, outsider.accessToken)).body, [], '无群主体的范围事实为空')
    const ownerScope = (await scopeCall({ action: 'data-scope' }, owner.accessToken)).body as Array<{ id: string }>
    checkpoint.deepEqual(ownerScope.map(group => group.id), [group.id], '无参调用只返回主体拥有或所在的群组')
    const legacyScope = (await scopeCall({ action: 'data-scope', groupIds: [othersGroup.id], all: true }, owner.accessToken)).body as Array<{ id: string }>
    checkpoint.deepEqual(legacyScope.map(group => group.id), [group.id, othersGroup.id].sort(), '遗留入参仅并入取数范围')
    checkpoint.equal((await peerCall({ action: 'data-scope' }, owner.accessToken)).status, 403, '其他对端组件身份不能读取范围事实')
    checkpoint.deepEqual((await peerCall({ action: 'visible-groups' }, plain.accessToken)).body, { revision: revisionBeforeRestart, groups: [{ id: group.id, name: 'Renamed', myRole: 'member', capabilities: [] }] })
    checkpoint.deepEqual((await peerCall({ action: 'principal-capabilities' }, plain.accessToken)).body, { revision: revisionBeforeRestart, capabilities: [], grants: [] })
    checkpoint.equal((await call({ action: 'set-capability', groupId: group.id, capability: 'peer-test:external-models', enabled: true }, owner.accessToken)).status, 403, 'direct user calls carry no plugin owner')
    checkpoint.equal((await peerCall({ action: 'set-capability', groupId: group.id, capability: 'team-groups:external-models', enabled: true }, owner.accessToken)).status, 403, 'foreign namespaces reject')
    checkpoint.equal((await peerCall({ action: 'set-capability', groupId: group.id, capability: 'peer-test:Bad_Key', enabled: true }, owner.accessToken)).status, 400)
    checkpoint.equal((await peerCall({ action: 'set-capability', groupId: randomUUID(), capability: 'peer-test:external-models', enabled: true }, owner.accessToken)).status, 404)
    checkpoint.equal((await peerCall({ action: 'set-capability', groupId: group.id, capability: 'peer-test:external-models', enabled: true })).status, 401, 'capability writes require a delegated principal')
    const enabled = await peerCall({ action: 'set-capability', groupId: group.id, capability: 'peer-test:external-models', enabled: true }, owner.accessToken)
    checkpoint.equal(enabled.status, 200)
    checkpoint.equal(enabled.body.revision, revisionBeforeRestart + 1, 'the revision counter resumes across restarts')
    const capabilityHistory = (await store()).commits
    const capabilityCommit = capabilityHistory.at(-1)!
    checkpoint.equal(capabilityCommit.action, 'set-capability')
    checkpoint.equal(capabilityCommit.actorId, owner.userId, 'the delegated principal, not the plugin, is the recorded actor')
    checkpoint.equal(capabilityCommit.groupId, group.id)
    checkpoint.deepEqual(await peerCall({ action: 'set-capability', groupId: group.id, capability: 'peer-test:external-models', enabled: true }, owner.accessToken), { status: 200, body: { revision: enabled.body.revision } }, 're-stating the switch commits nothing')
    checkpoint.equal((await store()).commits.length, capabilityHistory.length)
    checkpoint.deepEqual(await management.managementSnapshot('team-groups-server'), projection(await store()))
    checkpoint.ok(((await management.managementSnapshot('team-groups-server')) as { commits?: { records: Array<{ action: string }> } }).commits!.records.every(commit => LEGACY.has(commit.action)), '管理快照投影动作值保持旧 Control 可读（插件市场/订阅依赖该读取）')
    checkpoint.deepEqual((await peerCall({ action: 'visible-groups' }, plain.accessToken)).body, { revision: enabled.body.revision, groups: [{ id: group.id, name: 'Renamed', myRole: 'member', capabilities: ['peer-test:external-models'] }] })
    checkpoint.deepEqual((await peerCall({ action: 'principal-capabilities' }, plain.accessToken)).body, { revision: enabled.body.revision, capabilities: ['peer-test:external-models'], grants: [{ groupId: group.id, capability: 'peer-test:external-models' }] })
    checkpoint.deepEqual((await peerCall({ action: 'can-write', groupId: group.id }, plain.accessToken)).body.capabilities, ['peer-test:external-models'], 'decisions and facts travel together')
    const disabled = await peerCall({ action: 'set-capability', groupId: group.id, capability: 'peer-test:external-models', enabled: false }, manager.accessToken)
    checkpoint.equal(disabled.status, 200)
    checkpoint.equal(disabled.body.revision, enabled.body.revision + 1)
    checkpoint.deepEqual(await peerCall({ action: 'set-capability', groupId: group.id, capability: 'peer-test:external-models', enabled: false }, owner.accessToken), { status: 200, body: { revision: disabled.body.revision } }, 'idempotent disable')
    checkpoint.deepEqual((await peerCall({ action: 'visible-groups' }, plain.accessToken)).body.groups[0].capabilities, [], 'disabling clears the grant everywhere')
    checkpoint.equal((await call({ action: 'add-member', groupId: group.id, userId: spare.userId }, owner.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'leave-group', groupId: group.id }, spare.accessToken)).status, 200)
    checkpoint.equal((await call({ action: 'members', groupId: group.id }, owner.accessToken)).body.some((member: any) => member.id === spare.userId), false, 'leaving takes effect immediately')
    const ownerLeave = await call({ action: 'leave-group', groupId: group.id }, owner.accessToken)
    checkpoint.equal(ownerLeave.status, 403)
    checkpoint.equal((ownerLeave.body as { error?: string }).error, 'owner-cannot-leave')
    checkpoint.equal((await call({ action: 'leave-group', groupId: group.id }, outsider.accessToken)).status, 404, 'non-members have nothing to leave')
    const leaveRows = await sql('SELECT action, detail_action FROM team_groups.commits WHERE detail_action = \'leave-group\'')
    checkpoint.equal(leaveRows.length, 1, '退群提交折叠为占位列值')
    checkpoint.equal(leaveRows[0].action, 'update')
    checkpoint.equal((await call({ action: 'grant-administrator', userId: other.userId }, plain.accessToken)).status, 403, '非仲裁者不能管理仲裁名单')
    checkpoint.equal((await call({ action: 'revoke-administrator', userId: owner.userId }, spare.accessToken)).status, 403)
    await configureGroupAdministrators(app.url, options.token, [owner.userId])
    checkpoint.deepEqual((await call({ action: 'administrators' }, plain.accessToken)).body, [owner.userId], 'clients that predate the arbitrator details keep the id-only answer')
    checkpoint.equal((await call({ action: 'administrators', details: false }, plain.accessToken)).status, 400)
    checkpoint.deepEqual((await call({ action: 'administrators', details: true }, plain.accessToken)).body, [{ id: owner.userId, username: 'owner', employeeNumber: 'owner', displayName: '群主昵称', department: '平台研发部' }], 'the arbitration roster is readable while signed in and resolves the directory profile next to the account identity')
    const missingAdminId = randomUUID()
    checkpoint.equal((await call({ action: 'grant-administrator', userId: missingAdminId }, plain.accessToken)).status, 403)
    checkpoint.equal((await call({ action: 'grant-administrator', userId: missingAdminId }, owner.accessToken)).status, 404)
    checkpoint.equal((await call({ action: 'grant-administrator', userId: missingAdminId, operationId: 'grant-missing-user' }, owner.accessToken)).status, 404)
    await configureGroupAdministrators(app.url, options.token, [owner.userId, missingAdminId])
    checkpoint.deepEqual((await call({ action: 'administrators', details: true }, plain.accessToken)).body, [
      { id: owner.userId, username: 'owner', employeeNumber: 'owner', displayName: '群主昵称', department: '平台研发部' },
      { id: missingAdminId, username: missingAdminId, employeeNumber: '' },
    ].sort((a, b) => a.id.localeCompare(b.id)), 'an unmatched configured UUID remains readable by id without failing the roster')
    checkpoint.deepEqual((await call({ action: 'revoke-administrator', userId: missingAdminId }, owner.accessToken)).body, [owner.userId], 'an unmatched configured UUID can be revoked cleanly')
    const arbitrationBefore = await arbitrationCommits()
    checkpoint.deepEqual((await call({ action: 'grant-administrator', userId: other.userId }, owner.accessToken)).body, [owner.userId, other.userId].sort(), 'granting returns the current roster')
    checkpoint.deepEqual(((await call({ action: 'administrators', details: true }, plain.accessToken)).body as Array<{ id: string; displayName?: string }>).map(entry => [entry.id, entry.displayName]).sort(), [[owner.userId, '群主昵称'], [other.userId, sqliNickname]].sort(), 'every arbitrator row carries its confirmed display name')
    checkpoint.equal(((await call({ action: 'permissions' }, other.accessToken)).body as { arbitrator?: boolean }).arbitrator, true)
    const grantedArbitration = await arbitrationCommits()
    checkpoint.equal(grantedArbitration.length, arbitrationBefore.length + 1)
    checkpoint.equal(grantedArbitration.at(-1)!.action, 'grant')
    checkpoint.equal(grantedArbitration.at(-1)!.actorId, owner.userId)
    checkpoint.equal(grantedArbitration.at(-1)!.targetUserId, other.userId)
    checkpoint.ok(grantedArbitration.at(-1)!.id && grantedArbitration.at(-1)!.operationId && grantedArbitration.at(-1)!.committedAt)
    checkpoint.deepEqual((await call({ action: 'grant-administrator', userId: other.userId }, owner.accessToken)).body, [owner.userId, other.userId].sort(), 're-granting an existing arbitrator changes nothing')
    checkpoint.deepEqual(await arbitrationCommits(), grantedArbitration, 'idempotent grants write no audit rows')
    checkpoint.deepEqual((await call({ action: 'revoke-administrator', userId: other.userId }, owner.accessToken)).body, [owner.userId])
    checkpoint.equal(((await call({ action: 'permissions' }, other.accessToken)).body as { arbitrator?: boolean }).arbitrator, false)
    const revokedArbitration = await arbitrationCommits()
    checkpoint.equal(revokedArbitration.length, grantedArbitration.length + 1)
    checkpoint.equal(revokedArbitration.at(-1)!.action, 'revoke')
    checkpoint.deepEqual((await call({ action: 'revoke-administrator', userId: other.userId }, owner.accessToken)).body, [owner.userId], 'revoking an absent arbitrator changes nothing')
    checkpoint.deepEqual(await arbitrationCommits(), revokedArbitration, 'idempotent revocations write no audit rows')
    const hold = await admin.connect()
    try {
      await hold.query('BEGIN')
      await hold.query('LOCK TABLE team_groups.administrators IN EXCLUSIVE MODE')
      let settled = false
      const blocked = call({ action: 'grant-administrator', userId: spare.userId }, owner.accessToken).then(response => { settled = true; return response })
      await new Promise(resolve => setTimeout(resolve, 300))
      checkpoint.equal(settled, false, 'incremental arbitration waits on the roster table lock shared with configure')
      await hold.query('ROLLBACK')
      checkpoint.equal((await blocked).status, 200)
      checkpoint.equal((await call({ action: 'revoke-administrator', userId: spare.userId }, owner.accessToken)).status, 200)
    } finally { hold.release() }
    checkpoint.equal((await peerCall({ action: 'can-write', groupId: group.id }, manager.accessToken)).body.allowed, true, 'can-write follows the group role without arbitration status')
    const revisionBeforeForceDeletion = (await store()).commits.at(-1)!.revision
    const forcedDeletion = bindHttpObservation()
    await forcedDeletion.checkpoint('committed', async (checkpoint: Assertions) => {
      checkpoint.equal((await forcedDeletion.run(() => call({ action: 'delete', groupId: othersGroup.id }, owner.accessToken))).status, 200, '仲裁者解散非自己拥有的群')
    })
    const forceDeletion = (await store()).commits.at(-1)!
    checkpoint.equal(forceDeletion.action, 'delete')
    checkpoint.equal(forceDeletion.groupId, othersGroup.id)
    checkpoint.equal(forceDeletion.actorId, owner.userId, 'forced deletions record the arbitrator as the actor')
    checkpoint.equal(forceDeletion.revision, revisionBeforeForceDeletion + 1)
    const identitiesBeforeDelegation = await accountCommits()
    const delegation = await call({ target: 'account-access-server', input: { action: 'login', username: 'owner', password: 'owner-password' } }, owner.accessToken, 'peer-test')
    checkpoint.equal(delegation.status, 500)
    checkpoint.match(delegation.body.error, /delegation changed its principal/)
    checkpoint.deepEqual(await accountCommits(), identitiesBeforeDelegation, 'delegation authorization must run before the target side effect')
    checkpoint.equal((await call({ save: true }, owner.accessToken, 'peer-test')).status, 200)
    const expired = await call({ reuse: true }, owner.accessToken, 'peer-test')
    checkpoint.equal(expired.status, 500)
    checkpoint.match(expired.body.error, /context has ended/)
    checkpoint.equal((await call({ action: 'request-join', groupId: group.id }, spare.accessToken)).status, 200, 'a pending request exists when the group dissolves')
    const revisionBeforeDelete = (await store()).commits.at(-1)!.revision
    checkpoint.equal((await observed.run(() => call({ action: 'delete', groupId: group.id }, owner.accessToken))).status, 200)
    const deletedHistory = (await store()).commits
    const deletedCommit = deletedHistory.at(-1)!
    checkpoint.equal(deletedCommit.action, 'delete')
    checkpoint.equal(deletedCommit.groupId, group.id)
    checkpoint.equal(deletedCommit.revision, revisionBeforeDelete + 1, 'deletions extend the committed revision sequence')
    checkpoint.ok(deletedHistory.some(commit => commit.id === firstCommit.id), 'deletion preserves historical creation evidence')
    const control = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'isolated-control.json'), agentToken: 'test-agent-token', businessUrl: app.url, businessToken: options.token })
    try {
      const adminUser = await (await fetch(`${control.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'reviewer', password: 'review-password' }) })).json()
      const endpoint = `${control.url}/api/agent/operations?source=committed&componentId=team-groups-server`
      checkpoint.equal((await fetch(endpoint)).status, 401)
      const response = await fetch(endpoint, { headers: { authorization: `Bearer ${adminUser.accessToken}` } })
      checkpoint.equal(response.status, 200)
      const view = await response.json()
      checkpoint.equal(view.evidence.missing, true, 'business results do not require observation delivery')
      checkpoint.deepEqual(view.commits.records, deletedHistory)
      checkpoint.equal(view.commits.total, deletedHistory.length)
    } finally { await control.close() }
    checkpoint.deepEqual((await call({ action: 'list' }, owner.accessToken)).body, [])
    checkpoint.equal((await sql('SELECT group_id FROM team_groups.members'))[0], undefined, 'deleting the group cascades its membership rows')
    checkpoint.equal((await sql('SELECT group_id FROM team_groups.pending_members'))[0], undefined, 'deleting the group cascades its pending rows')
    await stopHost(app)
    await sql('UPDATE team_groups.commits SET revision = -revision')
    await checkpoint.rejects(createBusinessHost(options), /invalid group commit history/)
    checkpoint.equal(Number((await sql('SELECT revision FROM team_groups.commits WHERE id = $1', [firstCommit.id]))[0].revision), -firstCommit.revision, 'failed restore cannot discard damaged business facts')
    await sql('UPDATE team_groups.commits SET revision = -revision')
    await sql('DELETE FROM team_groups.commits')
    await sql('ALTER TABLE team_groups.commits DROP CONSTRAINT commits_action_check')
    await sql(`ALTER TABLE team_groups.commits ADD CONSTRAINT commits_action_check CHECK (action IN ('create', 'update', 'delete', 'add-member', 'remove-member', 'set-member-role', 'set-capability'))`)
    const legacyGroupId = randomUUID()
    const legacyCommitId = randomUUID()
    await sql(`INSERT INTO team_groups.commits (id, operation_id, action, actor_id, group_id, member_id, revision, version, committed_at) VALUES
      ($1, 'legacy-1.1.1-create', 'create', $2, $3, NULL, 1, '1.1.1', now()),
      ($4, 'legacy-1.1.1-add-member', 'add-member', $2, $3, $5, 2, '1.1.1', now())`,
      [randomUUID(), owner.userId, legacyGroupId, legacyCommitId, other.userId])
    app = await startHost()
    checkpoint.equal((await call({ action: 'create', name: 'migrated-actions' }, owner.accessToken)).status, 200)
    const migratedGroup = (await store()).groups.find(entry => entry.name === 'migrated-actions')!
    checkpoint.equal((await call({ action: 'add-member', groupId: migratedGroup.id, userId: other.userId }, owner.accessToken)).status, 200, 'upgraded store admits direct member additions')
    const migratedHistory = (await store()).commits
    checkpoint.ok(migratedHistory.some(commit => commit.id === legacyCommitId && commit.action === 'add-member'), 'legacy commits stay readable after the upgrade')
    checkpoint.equal(migratedHistory.at(-1)!.action, 'add-member')
    await sql("INSERT INTO team_groups.pending_members (group_id,user_id,direction,actor_id,created_at) VALUES ($1,$2,'invite',$4,now()),($1,$3,'request',$3,now())", [migratedGroup.id, spare.userId, outsider.userId, owner.userId])
    await stopHost(app)
    app = await startHost()
    checkpoint.equal((await pendingRows()).some(entry => entry.direction === 'invite'), false, 'upgrade retires unaccepted invitations')
    checkpoint.ok((await pendingRows()).some(entry => entry.userId === outsider.userId && entry.direction === 'request'), 'upgrade preserves voluntary applications')
    checkpoint.equal((await call({ action: 'members', groupId: migratedGroup.id }, owner.accessToken)).body.some((member: any) => member.id === spare.userId), false, 'upgrade never auto-enrols a previously invited employee')

    await stopHost(app)
    const storedCommits = await sql('SELECT action, detail_action FROM team_groups.commits ORDER BY revision')
    const LEGACY_ACTIONS_1_1_1 = ['create', 'update', 'delete', 'add-member', 'remove-member', 'set-member-role', 'set-capability']
    checkpoint.ok(storedCommits.every((row: any) => LEGACY_ACTIONS_1_1_1.includes(row.action)), 'commits.action 列值保持旧构建可读')
    checkpoint.ok(storedCommits.some((row: any) => row.action === 'add-member'), 'direct additions retain their real audit action')
    checkpoint.equal((await store()).commits.at(-1)!.action, 'add-member', 'audit records direct addition without an acceptance operation')
    const orphanGroupId = randomUUID()
    await sql('INSERT INTO team_groups.groups (id, name, owner_user_id, created_at) VALUES ($1, $2, $3, now())', [orphanGroupId, 'orphan-holder', owner.userId])
    await sql('INSERT INTO team_groups.members (group_id, user_id, created_at) VALUES ($1, $2, now())', [orphanGroupId, other.userId])
    const validateGroups = await fixture.orphanReferences('team_groups.groups', orphanGroupId)
    await checkpoint.rejects(createBusinessHost(options), /invalid group store/)
    checkpoint.equal((await sql('SELECT group_id FROM team_groups.members WHERE group_id = $1', [orphanGroupId]))[0].group_id, orphanGroupId, 'failed restore cannot discard damaged business facts')
    await sql('DELETE FROM team_groups.members WHERE group_id = $1', [orphanGroupId])
    await validateGroups()
    await sql('DROP SCHEMA team_groups CASCADE')
    app = await startHost()
    checkpoint.deepEqual((await call({ action: 'list' }, owner.accessToken)).body, [])
    checkpoint.deepEqual(await management.managementSnapshot('team-groups-server'), { revision: 0, groups: [], members: [] })
    const { executeTeamCli } = await import('../../../foundation/team-groups/src/client/cli.js')
    const forward = async (command: unknown) => { const response = await call(command, owner.accessToken); if (response.status !== 200) throw Object.assign(new Error('Service rejected request'), { status: response.status }); return response.body }
    const directory = await executeTeamCli({ action: 'team-cli.visible-groups', values: {} }, forward) as any
    checkpoint.equal(directory.value.revision, 0)
    const teamRequest = { action: 'team-cli.create', values: { name: 'CLI team', 'operation-id': 'team-create-once', 'expected-revision': 0 } }
    const [first, duplicate] = await Promise.all([executeTeamCli(teamRequest, forward), executeTeamCli(teamRequest, forward)]) as any[]
    checkpoint.equal(first.status, 'ok'); checkpoint.deepEqual(duplicate, first); checkpoint.equal(first.value.revision, 1)
    const lookup = await executeTeamCli({ action: 'team-cli.configuration.operation.get', values: { 'operation-id': 'team-create-once' } }, forward)
    checkpoint.deepEqual(lookup, first)
    checkpoint.equal((await call({ action: 'configuration.operation.get', operationId: 'team-create-once' }, other.accessToken)).status, 404)
    const changed = await executeTeamCli({ ...teamRequest, values: { ...teamRequest.values, name: 'Different' } }, forward) as any
    checkpoint.equal(changed.error.code, 'revision-conflict')
    const stale = await executeTeamCli({ action: 'team-cli.update', values: { team: first.value.group.id, name: 'Updated', 'operation-id': 'team-update-stale', 'expected-revision': 0 } }, forward) as any
    checkpoint.equal(stale.error.code, 'revision-conflict')
    const updated = await executeTeamCli({ action: 'team-cli.update', values: { team: first.value.group.id, name: 'Updated', 'operation-id': 'team-update', 'expected-revision': 1 } }, forward) as any
    checkpoint.equal(updated.value.group.name, 'Updated'); checkpoint.equal(updated.value.revision, 2)
    checkpoint.equal((await call({ action: 'update', groupId: first.value.group.id, name: 'Stolen', operationId: 'steal', expectedRevision: 2 }, other.accessToken)).status, 403)
    const lostRequest = { action: 'team-cli.update', values: { team: first.value.group.id, description: 'Saved after response loss', 'operation-id': 'team-lost', 'expected-revision': 2 } }
    const lost = await executeTeamCli(lostRequest, async command => { await forward(command); throw new Error('simulated response loss') })
    checkpoint.equal(lost.status, 'unknown')
    const recovered = await executeTeamCli({ action: 'team-cli.configuration.operation.get', values: { 'operation-id': 'team-lost' } }, forward) as any
    checkpoint.equal(recovered.value.group.description, 'Saved after response loss'); checkpoint.equal(recovered.value.revision, 3)
    checkpoint.deepEqual(await executeTeamCli(lostRequest, forward), recovered)

    const forwardOther = async (command: unknown) => { const response = await call(command, other.accessToken); if (response.status !== 200) throw Object.assign(new Error('Service rejected request'), { status: response.status }); return response.body }
    checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.discover', values: {} }, forwardOther), { status: 'ok', value: [] }, 'CLI discovery respects the default private setting')
    const usersRead = await executeTeamCli({ action: 'team-cli.users', values: { query: 'other' } }, forward) as any
    checkpoint.equal(usersRead.status, 'ok'); checkpoint.ok(usersRead.value.some((u: any) => u.id === other.userId))
    const adminsBefore = await executeTeamCli({ action: 'team-cli.administrators', values: {} }, forward) as any
    checkpoint.equal(adminsBefore.status, 'ok'); checkpoint.deepEqual(adminsBefore.value, [])

    const addReq = { action: 'team-cli.add-member', values: { team: first.value.group.id, user: other.userId, role: 'member', 'operation-id': 'team-add-once' } }
    const added = await executeTeamCli(addReq, forward) as any
    checkpoint.equal(added.status, 'ok'); checkpoint.equal(added.value.operationId, 'team-add-once'); checkpoint.equal(added.value.result.memberCount, 1)
    checkpoint.deepEqual(await executeTeamCli(addReq, forward), added, 'add-member replay returns original receipt instead of 409 already-member')
    checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.configuration.operation.get', values: { 'operation-id': 'team-add-once' } }, forward), added)
    const addConflict = await executeTeamCli({ action: 'team-cli.add-member', values: { team: first.value.group.id, user: other.userId, role: 'admin', 'operation-id': 'team-add-once' } }, forward) as any
    checkpoint.equal(addConflict.status, 'rejected'); checkpoint.equal(addConflict.error.code, 'revision-conflict')

    const roleReq = { action: 'team-cli.set-member-role', values: { team: first.value.group.id, user: other.userId, role: 'admin', 'operation-id': 'team-role-once' } }
    const roled = await executeTeamCli(roleReq, forward) as any
    checkpoint.equal(roled.status, 'ok'); checkpoint.deepEqual(await executeTeamCli(roleReq, forward), roled)

    const leaveReq = { action: 'team-cli.leave-group', values: { team: first.value.group.id, 'operation-id': 'team-leave-once' } }
    const left = await executeTeamCli(leaveReq, forwardOther) as any
    checkpoint.equal(left.status, 'ok'); checkpoint.deepEqual(left.value.result, { deleted: true })
    checkpoint.deepEqual(await executeTeamCli(leaveReq, forwardOther), left, 'leave-group replay returns committed receipt')
    checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.configuration.operation.get', values: { 'operation-id': 'team-leave-once' } }, forwardOther), left)

    const joinReq = { action: 'team-cli.request-join', values: { team: first.value.group.id, 'operation-id': 'team-join-once' } }
    const joined = await executeTeamCli(joinReq, forwardOther) as any
    checkpoint.equal(joined.status, 'ok'); checkpoint.deepEqual(await executeTeamCli(joinReq, forwardOther), joined)
    const cancelReq = { action: 'team-cli.cancel-pending', values: { team: first.value.group.id, 'operation-id': 'team-cancel-once' } }
    const cancelled = await executeTeamCli(cancelReq, forwardOther) as any
    checkpoint.equal(cancelled.status, 'ok'); checkpoint.deepEqual(await executeTeamCli(cancelReq, forwardOther), cancelled)

    const delReq = { action: 'team-cli.delete', values: { team: first.value.group.id, 'operation-id': 'team-del-once' } }
    const deleted = await executeTeamCli(delReq, forward) as any
    checkpoint.equal(deleted.status, 'ok'); checkpoint.deepEqual(deleted.value.result, { deleted: true })
    checkpoint.deepEqual(await executeTeamCli(delReq, forward), deleted, 'delete replay returns original receipt even after group is gone')
    checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.configuration.operation.get', values: { 'operation-id': 'team-del-once' } }, forward), deleted)
    const delConflict = await executeTeamCli({ action: 'team-cli.delete', values: { team: randomUUID(), 'operation-id': 'team-del-once' } }, forward) as any
    checkpoint.equal(delConflict.status, 'rejected'); checkpoint.equal(delConflict.error.code, 'revision-conflict')

    const configuredAdmins = await fetch(`${app.url}/components/team-groups-server/configure`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
      body: JSON.stringify({ values: { administratorUserIds: JSON.stringify([owner.userId]) } }),
    })
    checkpoint.equal(configuredAdmins.status, 200)
    const grantReq = { action: 'team-cli.grant-administrator', values: { user: other.userId, 'operation-id': 'admin-grant-once' } }
    const granted = await executeTeamCli(grantReq, forward) as any
    checkpoint.equal(granted.status, 'ok'); checkpoint.ok(granted.value.administrators.includes(other.userId))
    checkpoint.deepEqual(await executeTeamCli(grantReq, forward), granted)
    checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.configuration.operation.get', values: { 'operation-id': 'admin-grant-once' } }, forward), granted)
    const grantConflict = await executeTeamCli({ action: 'team-cli.grant-administrator', values: { user: owner.userId, 'operation-id': 'admin-grant-once' } }, forward) as any
    checkpoint.equal(grantConflict.status, 'rejected'); checkpoint.equal(grantConflict.error.code, 'revision-conflict')
    const revokeReq = { action: 'team-cli.revoke-administrator', values: { user: other.userId, 'operation-id': 'admin-revoke-once' } }
    const revoked = await executeTeamCli(revokeReq, forward) as any
    checkpoint.equal(revoked.status, 'ok'); checkpoint.deepEqual(revoked.value.administrators, [owner.userId])
    checkpoint.deepEqual(await executeTeamCli(revokeReq, forward), revoked)
  } finally {
    await Promise.allSettled(hosts.splice(0).map(host => host.close()))
    await sql('DROP SCHEMA IF EXISTS team_groups CASCADE')
    await sql('DROP SCHEMA IF EXISTS account_access CASCADE')
    await fixture.close()
    await receiver.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})
