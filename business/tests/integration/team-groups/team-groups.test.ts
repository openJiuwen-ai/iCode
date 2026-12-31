// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { checkedAdministrators, checkedGroupPage } from '../../../foundation/team-groups/src/client/response-guards.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import { packTeamGroups } from '../../../foundation/team-groups/src/client/pack.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../foundation/account-access/contracts/session.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { addModuleScript, assertLocatorCount, launchTestBrowser, selectAntdOption } from '../../../../engineering/testing/browser.js'

function mockGroupPage<T extends { id: string; name: string; description?: string }>(items: T[], input: { query?: unknown; offset?: unknown; limit?: unknown }) {
  const paged = input.query !== undefined || input.offset !== undefined || input.limit !== undefined
  if (!paged) return items
  const query = typeof input.query === 'string' ? input.query.toLowerCase() : undefined
  const offset = typeof input.offset === 'number' ? input.offset : 0
  const limit = typeof input.limit === 'number' ? input.limit : 20
  const matching = query === undefined ? [...items] : items.filter(item => item.name.toLowerCase().includes(query) || Boolean(item.description?.toLowerCase().includes(query)))
  matching.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const groups = matching.slice(offset, offset + limit)
  const hasMore = offset + limit < matching.length
  return { groups, total: matching.length, revision: 1, offset, limit, hasMore, ...(hasMore ? { nextOffset: offset + limit } : {}) }
}

caseTest('team CLI declares fixed authenticated actions', { category: 'unit', reason: 'Protects installed team routes and rejects undeclared dispatch before the service call.' }, async () => {
  const { teamCliContributions, executeTeamCli } = await import('../../../foundation/team-groups/src/client/cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  checkpoint.equal(checkedCliContributions(teamCliContributions).length, 25)
  const teamId = '11111111-1111-4111-8111-111111111111'
  const userId = '22222222-2222-4222-8222-222222222222'
  let calls = 0
  const forward = async (command: unknown) => { calls++; return (command as { action?: string }).action === 'administrators' ? [{ id: userId, username: 'owner-account', employeeNumber: 'E0001' }] : command }
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.members', values: { team: teamId } }, forward), { status: 'ok', value: { action: 'members', groupId: teamId } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.list', values: { query: '研发', limit: 10 } }, forward), { status: 'ok', value: { action: 'list', query: '研发', limit: 10 } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.list', values: {} }, forward), { status: 'ok', value: { action: 'list', limit: 20 } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.pending', values: {} }, forward), { status: 'ok', value: { action: 'pending' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.discover', values: {} }, forward), { status: 'ok', value: { action: 'discover' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.users', values: { query: 'alice' } }, forward), { status: 'ok', value: { action: 'users', query: 'alice' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.employee', values: { 'employee-number': 'E10001' } }, forward), { status: 'ok', value: { action: 'employee', employeeNumber: 'E10001' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.employee', values: { 'employee-number': 'E1', team: teamId } }, forward), { status: 'ok', value: { action: 'employee', employeeNumber: 'E1', groupId: teamId } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.administrators', values: {} }, forward), { status: 'ok', value: [{ id: userId, username: 'owner-account', employeeNumber: 'E0001' }] })
  const legacyForward = async (command: unknown) => (command as { action?: string }).action === 'administrators' ? [userId] : command
  checkpoint.match(JSON.stringify(await executeTeamCli({ action: 'team-cli.administrators', values: {} }, legacyForward)), /当前服务端不支持仲裁者详情/)
  await checkpoint.rejects(async () => checkedAdministrators(['owner']), /当前服务端不支持仲裁者详情/)
  await checkpoint.rejects(async () => checkedAdministrators([{ id: 'owner' }]), /invalid administrators response/)
  checkpoint.deepEqual(checkedAdministrators([{ id: 'owner', username: 'owner-account', employeeNumber: 'E0001', displayName: '群主昵称' }]), [{ id: 'owner', username: 'owner-account', employeeNumber: 'E0001', displayName: '群主昵称' }])
  await checkpoint.rejects(async () => checkedGroupPage([]), /当前服务端不支持团队目录分页/)
  await checkpoint.rejects(async () => checkedGroupPage({ groups: [], revision: 1, offset: 0, limit: 18, hasMore: false }), /当前服务端不支持团队目录分页/)
  await checkpoint.rejects(async () => checkedGroupPage({ groups: 'bad' }), /invalid group page response/)
  checkpoint.deepEqual(checkedGroupPage({ groups: [{ id: 'g1' }], total: 1, revision: 2, offset: 0, limit: 18, hasMore: false }), { groups: [{ id: 'g1' }], total: 1, revision: 2, offset: 0, limit: 18, hasMore: false })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.delete', values: { team: teamId, 'operation-id': 'op-del' } }, forward), { status: 'ok', value: { action: 'delete', groupId: teamId, operationId: 'op-del' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.add-member', values: { team: teamId, user: userId, role: 'admin', 'operation-id': 'op-add' } }, forward), { status: 'ok', value: { action: 'add-member', groupId: teamId, userId, role: 'admin', operationId: 'op-add' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.add-domain-member', values: { team: teamId, 'domain-account': 'alice.corp', role: 'member', 'enterprise-revision': 2, 'operation-id': 'op-dom' } }, forward), { status: 'ok', value: { action: 'add-domain-member', groupId: teamId, domainAccount: 'alice.corp', enterpriseRevision: 2, role: 'member', operationId: 'op-dom' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.add-employee', values: { team: teamId, 'employee-number': 'E10001', 'expected-subject': 'emp-1', 'directory-revision': 3, role: 'admin', 'operation-id': 'op-emp' } }, forward), { status: 'ok', value: { action: 'add-employee', groupId: teamId, employeeNumber: 'E10001', expectedSubject: 'emp-1', directoryRevision: 3, role: 'admin', operationId: 'op-emp' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.remove-member', values: { team: teamId, user: userId, 'operation-id': 'op-rem' } }, forward), { status: 'ok', value: { action: 'remove-member', groupId: teamId, userId, operationId: 'op-rem' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.set-member-role', values: { team: teamId, user: userId, role: 'member', 'operation-id': 'op-role' } }, forward), { status: 'ok', value: { action: 'set-member-role', groupId: teamId, userId, role: 'member', operationId: 'op-role' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.request-join', values: { team: teamId, 'operation-id': 'op-req' } }, forward), { status: 'ok', value: { action: 'request-join', groupId: teamId, operationId: 'op-req' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.approve-join', values: { team: teamId, user: userId, 'operation-id': 'op-app' } }, forward), { status: 'ok', value: { action: 'approve-join', groupId: teamId, userId, operationId: 'op-app' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.reject-join', values: { team: teamId, user: userId, 'operation-id': 'op-rej' } }, forward), { status: 'ok', value: { action: 'reject-join', groupId: teamId, userId, operationId: 'op-rej' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.cancel-pending', values: { team: teamId, 'operation-id': 'op-can-1' } }, forward), { status: 'ok', value: { action: 'cancel-pending', groupId: teamId, operationId: 'op-can-1' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.cancel-pending', values: { team: teamId, user: userId, 'operation-id': 'op-can-2' } }, forward), { status: 'ok', value: { action: 'cancel-pending', groupId: teamId, userId, operationId: 'op-can-2' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.leave-group', values: { team: teamId, 'operation-id': 'op-leave' } }, forward), { status: 'ok', value: { action: 'leave-group', groupId: teamId, operationId: 'op-leave' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.grant-administrator', values: { user: userId, 'operation-id': 'op-grant' } }, forward), { status: 'ok', value: { action: 'grant-administrator', userId, operationId: 'op-grant' } })
  checkpoint.deepEqual(await executeTeamCli({ action: 'team-cli.revoke-administrator', values: { user: userId, 'operation-id': 'op-revoke' } }, forward), { status: 'ok', value: { action: 'revoke-administrator', userId, operationId: 'op-revoke' } })
  for (const values of [{ limit: 51 }, { query: ' ' }, { offset: -1 }]) checkpoint.equal((await executeTeamCli({ action: 'team-cli.list', values }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.delete', values: { team: 'team-1', 'operation-id': 'op-bad-team' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.delete', values: { team: teamId } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.add-member', values: { team: teamId, user: 'not-a-uuid', 'operation-id': 'op-bad-user' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.set-member-role', values: { team: teamId, user: userId, role: 'owner', 'operation-id': 'op-bad-role' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.employee', values: { 'employee-number': 'E1' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.add-domain-member', values: { team: teamId, 'domain-account': 'alice', 'enterprise-revision': -1, 'operation-id': 'op-bad-rev' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.grant-administrator', values: { user: 'not-a-uuid', 'operation-id': 'op-bad-admin' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeTeamCli({ action: 'team-cli.members', values: { team: 'team-1', actor: 'admin' } }, forward)).status, 'rejected')
  const denied = await executeTeamCli({ action: 'team-cli.delete', values: { team: teamId, 'operation-id': 'op-403' } }, async () => { throw Object.assign(new Error('group owner access required'), { status: 403 }) })
  checkpoint.equal(denied.status, 'rejected')
  if (denied.status === 'rejected') checkpoint.equal(denied.error.code, 'permission-denied')
  checkpoint.equal(calls, 23)
})


flowTest('Daemon rejects retired group directory routes without touching Control business data', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-groups-'))
  const records: TelemetryRecord[] = []
  const rejected = bindObservedOperation(flow, () => records, { name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'error', checkpoints: {
    retired: { event: 'http.request.result', attributes: { 'http.response.status_code': 404 } },
  } })
  await rejected.checkpoint('retired', async (checkpoint: Assertions) => {
  const artifact = await packTeamGroups('1.0.0', join(root, 'team-groups.json'))
  checkpoint.equal(artifact.manifest.id, 'team-groups')
  checkpoint.deepEqual(new Set(artifact.manifest.contributions.map(item => item.slot)), new Set(['page', 'region']))
  checkpoint.equal(typeof (await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']).toString('base64')}`)).mount, 'function')

  const server = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'server.json'), baselineComponents: [] })
  const post = <T>(path: string, body: unknown, accessToken?: string) => requestJson<T>(`${server.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) }, body: JSON.stringify(body),
  })
  const owner = await post<Session>('/api/admin/bootstrap', { username: 'group-owner', password: 'group-owner-password' })
  const ownerNode = await post<NodeRegistration>('/api/nodes/register', { hostname: 'owner-client', platform: process.platform }, owner.accessToken)
  const daemon = await startDaemon({
    port: 0, corePort: 45992, credential: 'groups-local', serverUrl: server.url,
    nodeId: ownerNode.nodeId, nodeCredential: ownerNode.credential, nodeHostname: 'owner-client', heartbeatMs: 60_000, dataDir: join(root, 'client'), recordTelemetry: record => records.push(record),
  })
  try {
    const businessState = async () => {
      const { users, groups, groupMembers } = JSON.parse(await readFile(server.dataFile, 'utf8'))
      return { users, groups, groupMembers }
    }
    const before = await businessState()
    for (const [method, path] of [
      ['GET', '/api/users?q=pilot'], ['GET', '/api/groups'], ['POST', '/api/groups'],
      ['PATCH', '/api/groups/1234'], ['DELETE', '/api/groups/1234'],
      ['GET', '/api/groups/1234/members'], ['POST', '/api/groups/1234/members'],
      ['DELETE', '/api/groups/1234/members/5678'],
    ]) {
      const invoke = () => {
        const headers = { authorization: 'Bearer groups-local', 'content-type': 'application/json' }
        if (path === '/api/users?q=pilot') traceHeaders(headers)
        return fetch(`http://127.0.0.1:${daemon.port}${path}`, {
          method, headers,
          ...(['POST', 'PATCH'].includes(method) ? { body: JSON.stringify({ name: 'retired writer', userId: owner.userId }) } : {}),
        })
      }
      const response = path === '/api/users?q=pilot' ? await rejected.run(invoke) : await invoke()
      checkpoint.equal(response.status, 404, `${method} ${path}`)
    }
    checkpoint.deepEqual(await businessState(), before)
  } finally {
    await daemon.close()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})

caseTest('shipped team-groups UI keeps the permission matrix and denies unrecognized roles by default', { category: 'unit', reason: 'Guards the spec evolution guarantee against the real bundled UI surface: a role an old client cannot recognize must resolve to least privilege.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-groups-abilities-'))
  try {
    const artifact = await packTeamGroups('2.0.0', join(root, 'team-groups.json'))
    const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']).toString('base64')}`)
    checkpoint.equal(typeof module.mount, 'function')
    checkpoint.deepEqual(module.groupAbilities('owner'), { canEditGroup: true, canManageMembers: true, canDeleteGroup: true })
    checkpoint.deepEqual(module.groupAbilities('admin'), { canEditGroup: true, canManageMembers: true, canDeleteGroup: false })
    checkpoint.deepEqual(module.groupAbilities('member'), { canEditGroup: false, canManageMembers: false, canDeleteGroup: false })
    checkpoint.deepEqual(module.groupAbilities('auditor'), { canEditGroup: false, canManageMembers: false, canDeleteGroup: false })
    checkpoint.deepEqual(module.groupAbilities(undefined), { canEditGroup: false, canManageMembers: false, canDeleteGroup: false })
    checkpoint.deepEqual(module.groupAbilities('Owner'), { canEditGroup: false, canManageMembers: false, canDeleteGroup: false })
    checkpoint.equal(module.groupRoleLabel('owner'), '所有者')
    checkpoint.equal(module.groupRoleLabel('admin'), '管理员')
    checkpoint.equal(module.groupRoleLabel('member'), '成员')
    checkpoint.equal(module.groupRoleLabel('auditor'), '未识别身份')
    checkpoint.equal(module.groupRoleTone('owner'), 'group-role-owner')
    checkpoint.equal(module.groupRoleTone('admin'), 'group-role-admin')
    checkpoint.equal(module.groupRoleTone('member'), '')
    checkpoint.equal(module.groupRoleTone('auditor'), '')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('team settings directly add employees and keep application approval, role gates and destructive confirmations', { category: 'unit', reason: 'Chromium runs the shipped UI with controlled directory responses to verify real controls, direct domain-account submission, membership updates, role gates and navigation leases.', timeout: 60_000 }, async () => {
  const { uiCss } = await import('../../../../framework/client/ui/src/styles.js')
  const root = await mkdtemp(join(tmpdir(), 'team-settings-ui-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packTeamGroups('1.0.0', join(root, 'team-groups.json'))
    const { teamRoute } = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']).toString('base64')}`)
    checkpoint.equal(teamRoute('#projects?team=old&project=p&tab=delivery&selection=t&node=n', 'team/b'), '#projects?team=team%2Fb')
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const calls: Array<Record<string, any>> = []
    let enterpriseLogin = true
    let failMembers = false
    let delayedMembers: Promise<void> | undefined
    let readFailure = 0
    let loseWriteResponse = 0
    let discoverPending = false
    const groups = ['a', 'b'].map((id, index) => ({ id, name: `团队 ${id}`, description: '企业研发团队', myRole: index ? 'member' : 'owner', ownerUserId: 'owner', ownerUsername: 'owner-account', ownerEmployeeNumber: 'E10001', createdAt: '2026-10-20T00:00:00.000Z', memberCount: 1 }))
    const members = [{ id: 'member', userId: 'member', groupId: 'a', username: 'member-account', employeeNumber: 'E10101', role: 'member', createdAt: '2026-10-22T00:00:00.000Z' }]
    const requests = [{ groupId: 'a', groupName: '团队 a', userId: 'applicant', username: 'applicant', employeeNumber: 'E10401', createdAt: '2026-11-09T00:00:00.000Z' }]
    await page.route('http://teams.test/**', async route => {
      if (route.request().resourceType() === 'document') { await route.fulfill({ contentType: 'text/html', body: '<div id="selector"></div><main id="page" style="padding:24px"></main>' }); return }
      if (route.request().url().endsWith('/__ui.js')) { await route.fulfill({ contentType: 'text/javascript', body: artifact.files['ui.js']! }); return }
      const input = route.request().postDataJSON(); calls.push(input)
      checkpoint.deepEqual(JSON.parse(route.request().headers()['x-icode-expected-identity']), { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) })
      const path = new URL(route.request().url()).pathname
      const expectedPath = input.action === 'enterprise' ? '/api/bundles/account-access/call-bound' : '/api/bundles/team-groups/call-bound'
      checkpoint.equal(path, expectedPath)
      if (path !== expectedPath) { await route.fulfill({ status: 400, json: { error: 'bundle is not loaded' } }); return }
      if (input.action === 'enterprise') {
        checkpoint.deepEqual(input, { action: 'enterprise', input: { action: 'get' } })
        if (readFailure) { await route.fulfill({ status: readFailure, json: { error: `enterprise read failed (${readFailure})` } }); return }
      }
      if (input.action === 'members' && failMembers) { await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'member access revoked' }) }); return }
      if (input.action === 'members' && delayedMembers) await delayedMembers
      let result: unknown
      if (input.action === 'employee') {
        checkpoint.equal(enterpriseLogin, false, 'enterprise additions must never query personnel')
        result = { id: 'local-result', username: input.employeeNumber, employeeNumber: input.employeeNumber }
      } else if (input.action === 'add-member') {
        members.push({ id: input.userId, userId: input.userId, groupId: input.groupId, username: 'local-employee', employeeNumber: 'local-employee', role: input.role, createdAt: '2026-11-09T00:00:00.000Z' }); result = {}
      } else if (input.action === 'add-domain-member') {
        if (members.some(member => member.username === input.domainAccount)) { await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'business request failed (409): 该账号已在团队中' }) }); return }

        members.push({ id: 'new-result', userId: 'new-result', groupId: input.groupId, username: input.domainAccount, employeeNumber: '', role: input.role, createdAt: '2026-11-09T00:00:00.000Z' }); groups[0].memberCount++; result = {}
      } else if (input.action === 'update') {
        groups[0].name = input.name; groups[0].description = input.description; result = {}
        if (loseWriteResponse) { const status = loseWriteResponse; loseWriteResponse = 0; await route.fulfill({ status, json: { error: '请求结果尚未确认', outcome: 'unknown' } }); return }
      }
      else if (input.action === 'create') result = { id: 'created' }
      else if (input.action === 'approve-join') { requests.splice(0); result = {} }
      else if (input.action === 'set-member-role') { members.find(member => member.id === input.userId)!.role = input.role; result = {} }
      else if (input.action === 'remove-member') { members.splice(members.findIndex(member => member.id === input.userId), 1); result = {} }
      else if (input.action === 'request-join') { discoverPending = true; result = {} }
      else if (input.action === 'cancel-pending') { discoverPending = false; result = {} }
      else if (['delete', 'leave-group', 'grant-administrator', 'revoke-administrator'].includes(input.action)) result = {}
      else {
        const discoverItems = [{ id: 'discover', name: '平台团队', ownerUsername: 'platform-owner', memberCount: 4, ...(discoverPending ? { myPending: 'request' as const } : {}) }]
        const values: Record<string, unknown> = { enterprise: { revision: 7, canManage: true, credentials: { login: enterpriseLogin, directory: false }, config: enterpriseLogin ? { login: { name: '企业登录' } } : null }, list: mockGroupPage(groups, input), permissions: { arbitrator: true }, discover: mockGroupPage(discoverItems, input), pending: { requests }, administrators: [{ id: 'owner', username: 'owner-account', employeeNumber: 'E0001', displayName: '群主昵称', department: '平台研发部' }, { id: '33333333-3333-4333-8333-333333333333', username: '33333333-3333-4333-8333-333333333333', employeeNumber: '' }], members }
        checkpoint.ok(Object.hasOwn(values, input.action), `unexpected command: ${input.action}`)
        result = values[input.action]
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result }) })
    })
    await page.goto('http://teams.test/#team-settings?team=a&tab=basics')
    await page.addStyleTag({ content: uiCss })
    await addModuleScript(page, `import { mount, teamRoute } from 'http://teams.test/__ui.js';
      { let disposePage, disposeSelector, abort;
      const teams = ${JSON.stringify(groups)};
      const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
      const render = () => {
        abort?.abort(); disposePage?.(); disposeSelector?.(); abort = new AbortController();
        const query = new URLSearchParams(location.hash.split('?')[1]);
        const snapshot = { revision: 1, status: 'ready', value: { identity, identityRevision: 'identity-1', selectionRevision: 'selection-1', teams, teamId: query.get('team') || undefined } };
        const state = { signal: abort.signal, read() { return snapshot }, subscribe() { return () => {} }, async request(_ref, action) { if (action?.type === 'refresh') return snapshot.value; location.hash = teamRoute(location.hash, action.teamId) } };
        const context = { state, navigation: { async go(hash) { location.hash = hash; return true } }, appearance: { mode: () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', subscribe(listener) { const observer = new MutationObserver(listener); observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); return () => observer.disconnect() } }, device: 'local', preview: false, teamId: query.get('team') || undefined, tab: query.get('tab') || undefined, signal: abort.signal, setDirty(value) { window.dirty = value }, reportError(error) { throw error }, observation: { async tracedJson(_name, ...args) { const input = JSON.parse(args[1].body); try { const response = await fetch(...args); return { response, value: await response.json() } } finally { (window.settledCalls ??= []).push({ action: input.action, groupId: input.groupId, aborted: args[1].signal?.aborted === true }) } } } };
        disposePage = mount(document.querySelector('main'), { ...context, contributionId: 'team-settings' });
        disposeSelector = mount(document.querySelector('#selector'), { ...context, contributionId: 'team-selector' });
      }; addEventListener('hashchange', render); render(); }`)
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.locator('[data-edit]').isVisible(), true)
    if (process.env.ICODE_UI_SCREENSHOTS) await page.screenshot({ path: join(process.env.ICODE_UI_SCREENSHOTS, 'basics-light.png'), fullPage: true, animations: 'disabled' })
    await page.getByRole('textbox', { name: '团队名称', exact: true }).fill('更新后的团队')
    checkpoint.equal(await page.evaluate(() => (window as any).dirty), true)
    checkpoint.equal(calls.some(input => ['discover', 'administrators', 'permissions'].includes(input.action)), false, 'team basics do not load directory-only data')
    await page.getByRole('button', { name: '保存修改' }).click()
    await page.getByText('团队资料已保存', { exact: true }).waitFor()
    checkpoint.equal(await page.evaluate(() => (window as any).dirty), false)
    await page.getByRole('tab', { name: '成员与角色' }).click()
    await page.locator('[data-team-members]').waitFor()
    checkpoint.equal(calls.some(input => ['discover', 'administrators', 'permissions'].includes(input.action)), false, 'the members tab preserves its roster without directory-only requests')
    if (process.env.ICODE_UI_SCREENSHOTS) await page.screenshot({ path: join(process.env.ICODE_UI_SCREENSHOTS, 'members-light.png'), fullPage: true, animations: 'disabled' })
    await page.getByRole('button', { name: '添加成员', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '添加成员' })
    checkpoint.equal(await dialog.getByRole('button', { name: '添加成员', exact: true }).isEnabled(), false)
    checkpoint.equal(await dialog.getByRole('button', { name: '查询', exact: true }).count(), 0)
    await dialog.getByRole('textbox', { name: '域账号', exact: true }).fill(' z00000001 ')
    checkpoint.equal(await dialog.getByRole('button', { name: '添加成员', exact: true }).isEnabled(), true)
    await selectAntdOption(page, dialog.getByRole('combobox', { name: '团队角色' }), '管理员')
    if (process.env.ICODE_UI_SCREENSHOTS) { await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' }); await dialog.getByText('更新后的团队', { exact: true }).click(); await page.screenshot({ path: join(process.env.ICODE_UI_SCREENSHOTS, 'add-member-dark.png'), fullPage: true, animations: 'disabled' }) }
    await dialog.getByRole('button', { name: '添加成员', exact: true }).click()
    await page.getByRole('cell').filter({ has: page.getByText('z00000001', { exact: true }) }).waitFor()
    checkpoint.deepEqual(calls.find(input => input.action === 'add-domain-member'), { action: 'add-domain-member', groupId: 'a', domainAccount: 'z00000001', enterpriseRevision: 7, role: 'admin' })
    checkpoint.equal(calls.some(input => input.action === 'employee'), false, 'adding a domain account never needs a directory lookup')
    checkpoint.equal(calls.some(input => ['invite-member', 'accept-invite', 'decline-invite'].includes(input.action)), false)
    await page.getByRole('button', { name: '添加成员', exact: true }).click()
    await dialog.getByRole('textbox', { name: '域账号', exact: true }).fill('z00000001')
    await dialog.getByRole('button', { name: '添加成员', exact: true }).click()
    await dialog.getByText('该账号已在团队中', { exact: true }).waitFor()
    checkpoint.equal(await dialog.getByRole('textbox', { name: '域账号', exact: true }).inputValue(), 'z00000001')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '管理 member-account', exact: true }).click()
    await page.getByRole('menuitem', { name: '设为管理员', exact: true }).click()
    await page.getByText('成员角色已更新', { exact: true }).waitFor()
    checkpoint.deepEqual(calls.find(input => input.action === 'set-member-role'), { action: 'set-member-role', groupId: 'a', userId: 'member', role: 'admin' })
    await page.getByRole('textbox', { name: '搜索成员', exact: true }).fill('z00000001')
    checkpoint.equal(await page.getByRole('cell').filter({ has: page.getByText('member-account', { exact: true }) }).count(), 0)
    checkpoint.equal(await page.getByRole('cell').filter({ has: page.getByText('z00000001', { exact: true }) }).count(), 1)
    await page.getByRole('textbox', { name: '搜索成员', exact: true }).fill('')
    await page.getByRole('button', { name: '管理 member-account', exact: true }).click()
    await page.getByRole('menuitem', { name: '移出团队' }).click()
    const removeDialog = page.getByRole('dialog', { name: '移出团队' })
    await removeDialog.getByText(/分工交接/).waitFor()
    await removeDialog.getByRole('button', { name: '移出团队', exact: true }).click()
    await page.getByText('成员已移出团队', { exact: true }).waitFor()
    checkpoint.equal(calls.filter(input => input.action === 'remove-member').length, 1, 'removing a member completes in one confirmation with handover guidance')
    await page.getByRole('tab', { name: /加入申请/ }).click()
    await page.getByRole('cell', { name: 'E10401', exact: true }).waitFor()
    await page.getByRole('button', { name: '批准', exact: true }).click()
    await page.getByText('已批准加入申请', { exact: true }).waitFor()
    checkpoint.equal(calls.filter(input => input.action === 'approve-join').length, 1)
    await page.getByRole('button', { name: '切换团队' }).click()
    await page.getByRole('menuitem', { name: '团队 b' }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).isDisabled(), true)
    await page.getByRole('tab', { name: '成员与角色' }).click()
    checkpoint.equal(await page.getByRole('button', { name: '添加成员', exact: true }).count(), 0)
    checkpoint.equal(await page.getByRole('button', { name: /^管理 / }).count(), 0)
    await page.getByRole('button', { name: '团队目录 ↗' }).click()
    await page.getByRole('region', { name: '团队目录', exact: true }).waitFor()
    for (const action of ['administrators', 'permissions']) checkpoint.ok(calls.some(input => input.action === action), `directory loads ${action}`)
    checkpoint.equal(calls.some(input => input.action === 'discover'), false, 'discover stays lazy until the discover tab is opened')
    await page.getByRole('button', { name: '平台仲裁者', exact: true }).click()
    const arbitratorsDialog = page.getByRole('dialog', { name: '平台仲裁者' })
    await arbitratorsDialog.getByText('群主昵称', { exact: true }).waitFor()
    checkpoint.equal(await arbitratorsDialog.getByText('群主昵称', { exact: true }).getAttribute('title'), 'owner-account · 平台研发部', 'the arbitrator row keeps account and department as identity tooltip')
    checkpoint.equal(await arbitratorsDialog.getByText('工号 E0001', { exact: true }).count(), 1, 'the arbitrator row shows the employee number as secondary text')
    checkpoint.equal(await arbitratorsDialog.locator('.team-avatar').first().textContent(), '群', 'the avatar initial comes from the display name')
    const orphanRow = arbitratorsDialog.locator('.team-arbitrator-row').filter({ hasText: '33333333-3333-4333-8333-333333333333' })
    checkpoint.equal(await orphanRow.count(), 1, 'an unmatched administrator UUID stays visible in the dialog')
    checkpoint.equal(await orphanRow.getByRole('button', { name: '移除', exact: true }).isEnabled(), true, 'an unmatched administrator UUID remains removable in-product')
    await arbitratorsDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.evaluate(() => { (window as any).selectionEvents = 0; window.addEventListener('teams-groups-changed', () => { (window as any).selectionEvents++ }) })
    await page.getByRole('tab', { name: '发现团队', exact: true }).click()
    await page.getByRole('button', { name: '申请加入', exact: true }).waitFor()
    checkpoint.ok(calls.some(input => input.action === 'discover' && input.offset === 0 && input.limit === 18), 'opening the discover tab loads paged discover on demand')
    await page.getByRole('button', { name: '申请加入', exact: true }).click()
    await page.getByText('申请已提交', { exact: true }).waitFor()
    checkpoint.equal(calls.filter(input => input.action === 'request-join').length, 1)
    checkpoint.equal(await page.getByRole('tab', { name: '发现团队', exact: true }).getAttribute('aria-selected'), 'true', 'applying keeps the directory on the discover tab')
    checkpoint.equal(await page.evaluate(() => (window as any).selectionEvents), 0, 'pending-only mutations never invalidate team selection')
    await page.getByRole('button', { name: '撤回申请', exact: true }).click()
    await page.getByText('已撤回申请', { exact: true }).waitFor()
    checkpoint.equal(calls.filter(input => input.action === 'cancel-pending').length, 1)
    checkpoint.equal(await page.getByRole('tab', { name: '发现团队', exact: true }).getAttribute('aria-selected'), 'true', 'withdrawing keeps the directory on the discover tab')
    checkpoint.equal(await page.evaluate(() => (window as any).selectionEvents), 0, 'withdrawing never invalidates team selection')
    await page.getByRole('button', { name: '申请加入', exact: true }).waitFor()
    checkpoint.equal(await page.getByText('邀请待接受', { exact: true }).count(), 0)
    if (process.env.ICODE_UI_SCREENSHOTS) await page.screenshot({ path: join(process.env.ICODE_UI_SCREENSHOTS, 'directory-dark.png'), fullPage: true, animations: 'disabled' })
    await page.setViewportSize({ width: 440, height: 900 })
    checkpoint.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'the directory fits a narrow viewport')
    if (process.env.ICODE_UI_SCREENSHOTS) await page.screenshot({ path: join(process.env.ICODE_UI_SCREENSHOTS, 'directory-narrow.png'), fullPage: true, animations: 'disabled' })
    enterpriseLogin = false
    await page.evaluate(() => { location.hash = '#team-settings?team=a&tab=members' })
    await page.getByRole('button', { name: '添加成员', exact: true }).click()
    await dialog.getByRole('textbox', { name: '账号', exact: true }).fill('local-employee')
    checkpoint.equal(await dialog.getByRole('button', { name: '查询', exact: true }).count(), 0)
    await dialog.getByRole('button', { name: '添加成员', exact: true }).click()
    await page.getByRole('cell').filter({ has: page.getByText('local-employee', { exact: true }) }).first().waitFor()
    checkpoint.deepEqual(calls.find(input => input.action === 'add-member'), { action: 'add-member', groupId: 'a', userId: 'local-result', role: 'member' })
    await page.getByRole('tab', { name: '基础信息', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).fill('已提交但响应丢失')
    const writesBefore = calls.filter(input => input.action === 'update').length
    loseWriteResponse = 504
    await page.getByRole('button', { name: '保存修改' }).click()
    await page.getByRole('button', { name: '重新读取', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('button', { name: '保存修改' }).count(), 0)
    for (const status of [403, 409, 504]) {
      readFailure = status
      await page.getByRole('button', { name: '重新读取', exact: true }).click()
      await page.getByText(`enterprise read failed (${status})`, { exact: true }).waitFor()
      checkpoint.equal(await page.getByRole('button', { name: '保存修改' }).count(), 0)
    }
    readFailure = 0
    await page.getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), '已提交但响应丢失')
    checkpoint.equal(calls.filter(input => input.action === 'update').length, writesBefore + 1)
    checkpoint.equal(await page.getByRole('button', { name: '保存修改' }).isDisabled(), true)
    loseWriteResponse = 400
    await page.getByRole('textbox', { name: '团队名称', exact: true }).fill('Core 响应不确定')
    await page.getByRole('button', { name: '保存修改' }).click()
    await page.getByRole('button', { name: '重新读取', exact: true }).waitFor()
    await page.getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), 'Core 响应不确定')
    checkpoint.equal(calls.filter(input => input.action === 'update').length, writesBefore + 2)
    readFailure = 504
    await page.getByRole('textbox', { name: '团队名称', exact: true }).fill('提交成功但读取失败')
    await page.getByRole('button', { name: '保存修改' }).click()
    await page.getByRole('button', { name: '重新读取', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('button', { name: '保存修改' }).count(), 0)
    readFailure = 0
    await page.getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), '提交成功但读取失败')
    checkpoint.equal(calls.filter(input => input.action === 'update').length, writesBefore + 3)
    await page.getByRole('tab', { name: '成员与角色' }).click()
    await page.locator('[data-team-members]').waitFor()
    failMembers = true
    await page.evaluate(() => { location.hash = '#team-settings?team=a&tab=basics' })
    await page.getByText('member access revoked', { exact: true }).waitFor()
    checkpoint.equal(await page.locator('[data-team-basics]').count(), 0, 'failed authoritative roster must not leave usable stale settings')
    failMembers = false
    await page.getByRole('button', { name: '重新读取' }).click()
    await page.locator('[data-team-basics]').waitFor()
    let releaseMembers!: () => void
    delayedMembers = new Promise<void>(resolve => { releaseMembers = resolve })
    const settledBefore = await page.evaluate(() => ((window as any).settledCalls ?? []).filter((call: any) => call.action === 'members' && call.groupId === 'a').length)
    const memberRequest = page.waitForRequest(request => request.url().endsWith('/team-groups/call-bound') && request.postDataJSON().action === 'members')
    await page.getByRole('tab', { name: '成员与角色' }).click()
    await memberRequest
    delayedMembers = undefined
    groups[1].myRole = 'member'
    await page.evaluate(() => { location.hash = '#team-settings?team=b&tab=basics' })
    await page.locator('[data-team-basics]').waitFor()
    releaseMembers()
    await page.waitForFunction(count => ((window as any).settledCalls ?? []).filter((call: any) => call.action === 'members' && call.groupId === 'a').length > count, settledBefore)
    checkpoint.equal(await page.evaluate(() => (window as any).settledCalls.filter((call: any) => call.action === 'members' && call.groupId === 'a').at(-1).aborted), true, 'the previous team read actually settles with its original signal aborted')
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), '团队 b')
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).isDisabled(), true, 'late previous-team reads cannot restore management permissions')
    checkpoint.deepEqual(errors, [])
  } finally { await browser.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('team settings and directory navigation preserve remembered team selection while explicit empty team clears it', { category: 'unit', reason: 'Visiting team-settings or the team directory without an explicit empty team parameter must preserve the active remembered team so returning to projects never loses team context, while explicit team= clearing and cold directory entry keep their semantics.', timeout: 30_000 }, async () => {
  const { installTeamSelection } = await import('../../../foundation/team-groups/src/client/ui/selection-provider.js')
  const { teamSelectionState } = await import('../../../foundation/team-groups/src/contract.js')
  const { accountIdentityState } = await import('../../../foundation/account-access/src/contract.js')
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const memoryKey = `team-groups.selection.v1:${identity.serviceBindingId}:${identity.subject}`
  const teams = [{ id: 'team-a', name: '团队 A', description: '', myRole: 'owner', ownerUserId: 'owner', ownerUsername: 'owner-account', ownerEmployeeNumber: 'E1', createdAt: '2026-11-01T00:00:00.000Z', memberCount: 2 }]
  const install = (remembered?: string) => {
    const store = new Map<string, string>(remembered ? [[memoryKey, remembered]] : [])
    let provider: { prepare(location: unknown, preparation: unknown): Promise<{ value?: { teamId?: string }; commit(): void }> } | undefined
    const config = {
      signal: new AbortController().signal,
      observation: { tracedJson: async () => ({ response: { ok: true }, value: { result: teams } }) },
      provide: () => ({
        begin: () => ({ publish: () => {}, signal: new AbortController().signal }),
        publish: () => {}, pending: () => {}, fail: () => {},
      }),
      state: {
        request: async () => {},
        read: (ref: { id: string }) => ref.id === accountIdentityState.id
          ? { status: 'ready', value: { identity, identityRevision: 'i-1' } }
          : { status: 'pending', revision: 0 },
        subscribe: () => () => {},
      },
      navigate: { go: async () => true },
      navigation: (_ref: unknown, value: unknown) => { provider = value as typeof provider },
      onRefresh: () => () => {},
    }
    installTeamSelection(config as never, {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    } as never)
    checkpoint.ok(provider !== undefined, 'the selection navigation guard is registered')
    return { provider: provider!, store }
  }
  const prepare = async (provider: { prepare(location: unknown, preparation: unknown): Promise<{ value?: { teamId?: string }; commit(): void }> }, path: string, params: Record<string, string> = {}) =>
    provider.prepare({ hash: `#${path}${Object.keys(params).length ? `?${new URLSearchParams(params)}` : ''}`, path, params },
      { signal: new AbortController().signal, inputs: [], prepared: () => { throw new Error('unused') }, snapshot: () => ({ status: 'pending' }) })
  const settings = install()
  const directoryEntry = await prepare(settings.provider, 'team-settings')
  checkpoint.equal(directoryEntry.value?.teamId, undefined, 'a cold settings entry with no remembered team resolves the directory')
  directoryEntry.commit()
  checkpoint.equal(settings.store.size, 0, 'a cold directory entry grants no selection and keeps no remembered team')
  const explicit = install()
  const teamEntry = await prepare(explicit.provider, 'team-settings', { team: 'team-a' })
  checkpoint.equal(teamEntry.value?.teamId, 'team-a', 'an explicit team parameter keeps resolving that team')
  teamEntry.commit()
  checkpoint.equal(explicit.store.get(memoryKey), 'team-a', 'an explicit team selection is remembered for team-context destinations')
  const inherited = install('team-a')
  const settingsInherited = await prepare(inherited.provider, 'team-settings')
  checkpoint.equal(settingsInherited.value?.teamId, 'team-a', 'visiting team-settings without a team parameter keeps the remembered team')
  settingsInherited.commit()
  checkpoint.equal(inherited.store.get(memoryKey), 'team-a', 'visiting team-settings does not clear the remembered team from storage')
  const directoryInherited = await prepare(inherited.provider, 'team-settings', { tab: 'directory' })
  checkpoint.equal(directoryInherited.value?.teamId, 'team-a', 'visiting team directory via tab=directory keeps the remembered team')
  directoryInherited.commit()
  checkpoint.equal(inherited.store.get(memoryKey), 'team-a', 'visiting team directory does not clear the remembered team from storage')
  const otherEntry = await prepare(inherited.provider, 'projects')
  checkpoint.equal(otherEntry.value?.teamId, 'team-a', 'returning to projects after team-settings keeps the selected team')
  const cleared = await prepare(inherited.provider, 'team-settings', { team: '', tab: 'directory' })
  checkpoint.equal(cleared.value?.teamId, undefined, 'an explicit empty team parameter still clears selection')
  cleared.commit()
  checkpoint.equal(inherited.store.size, 0, 'an explicit empty team parameter removes the remembered team from storage')
})

caseTest('team-settings retains mounted state across tab switches without redundant RPCs and loads directory on demand', {
  category: 'unit',
  reason: 'Verifies retained routeLifecycle tab switching in real Chromium without relying on timing thresholds.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'team-settings-retained-'))
  const artifact = await packTeamGroups('1.0.0', join(root, 'team-groups.json'))
  const browser = await launchTestBrowser()
  const calls: Array<{ action: string }> = []
  let pendingRequests: Array<{ groupId:string; groupName:string; userId:string; username:string; employeeNumber:string; createdAt:string }> = []
  try {
    const page = await browser.newPage()
    await page.route('http://teams.test/**', async route => {
      const url = new URL(route.request().url())
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><main></main></body></html>' })
      if (url.pathname === '/__ui.js') return route.fulfill({ contentType: 'text/javascript', body: artifact.files['ui.js']! })
      const input = JSON.parse(route.request().postData() ?? '{}') as { action: string; query?: string; offset?: number; limit?: number }
      calls.push({ action: input.action })
      const listItems = [{ id: 'a', name: '团队 a', description: '', ownerUserId: 'owner', ownerUsername: 'owner-account', memberCount: 1, myRole: 'owner', createdAt: '2026-09-01T00:00:00Z' }]
      const values: Record<string, unknown> = {
        enterprise: { revision: 1, canManage: true, credentials: { login: false, directory: false }, config: null },
        list: mockGroupPage(listItems, input),
        pending: { requests: pendingRequests },
        members: [{ id: 'm1', username: 'member-1', employeeNumber: 'E01', role: 'member', createdAt: '2026-09-02T00:00:00Z' }],
        discover: mockGroupPage([], input),
        administrators: [{ id: 'owner', username: 'owner-account', employeeNumber: 'E0001' }],
        permissions: { arbitrator: false },
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: values[input.action] }) })
    })
    await page.goto('http://teams.test/#team-settings?team=a&tab=basics')
    await addModuleScript(page, `import { mount } from 'http://teams.test/__ui.js';
      {
        const abort = new AbortController();
        const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
        const snapshot = { revision: 1, status: 'ready', value: { identity, identityRevision: 'i1', selectionRevision: 's1', teams: [{ id: 'a', name: '团队 a' }], teamId: 'a' } };
        const state = { signal: abort.signal, read() { return snapshot }, subscribe() { return () => {} }, async request() {} };
        const listeners = new Set();
        let currentLoc = { hash: location.hash, path: 'team-settings', params: Object.fromEntries(new URLSearchParams(location.hash.split('?')[1])) };
        const navigation = {
          current: () => currentLoc,
          subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
          async go(hash) {
            history.pushState({}, '', hash);
            currentLoc = { hash, path: hash.replace(/^#/, '').split('?')[0], params: Object.fromEntries(new URLSearchParams(hash.split('?')[1])) };
            for (const fn of listeners) fn();
            return true;
          },
        };
        const context = { state, navigation, appearance: { mode: () => 'light', subscribe() { return () => {} } }, device: 'local', preview: false, teamId: 'a', tab: 'basics', signal: abort.signal, setDirty() {}, reportError(e) { throw e }, observation: { async tracedJson(_n, ...args) { const r = await fetch(...args); return { response: r, value: await r.json() } } } };
        const tabs = [{
          key: 'extension:demo:report', title: '测试报告',
          mount(container) {
            container.textContent = '独立报告内容';
            return () => { document.body.dataset.reportClosed = 'yes' };
          },
        }];
        const regions = { tabs(target) {
          if (target !== 'team-settings.tabs.members') throw Error('unexpected target');
          return { read: () => tabs, subscribe: () => () => {} };
        }};
        mount(document.querySelector('main'), { ...context, regions, contributionId: 'team-settings' });
      }`)
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    const callsAfterInitial = calls.length
    checkpoint.equal(callsAfterInitial, 4, 'initial basics load issues list, pending, members, and enterprise')

    await page.getByRole('textbox', { name: '团队名称', exact: true }).fill('尚未保存的本地团队名')
    await page.getByRole('textbox', { name: '团队说明', exact: true }).fill('切页刷新待办不能丢弃这份草稿')
    pendingRequests = [{groupId:'a',groupName:'团队 a',userId:'late-user',username:'late-member',employeeNumber:'E20401',createdAt:'2026-11-29T00:00:00Z'}]
    await page.getByRole('tab', { name: '成员与角色' }).click()
    await page.locator('[data-team-members]').waitFor()
    await page.getByRole('tab', { name: /加入申请\s*1/ }).waitFor()
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'))
    checkpoint.deepEqual(calls.slice(callsAfterInitial).map(call=>call.action), ['pending'], 'members entry refreshes only the stale pending snapshot, without reloading team basics or directory')
    checkpoint.deepEqual((await page.getByRole('tab').allTextContents()).map(text => text.replace(/[\s\d]/g, '')), ['基础信息', '成员与角色', '测试报告', '加入申请'])
    await assertLocatorCount(page.getByText('独立报告内容'), 0)
    await page.getByRole('tab', { name: '测试报告' }).click()
    await page.getByText('独立报告内容').waitFor()
    checkpoint.equal(new URLSearchParams(page.url().split('?')[1]).get('tab'), 'extension:demo:report')
    await assertLocatorCount(page.locator('[data-team-members]'), 0)
    const afterMembers = calls.length
    await page.getByRole('tab', { name: /加入申请/ }).click()
    await page.waitForFunction(() => document.body.dataset.reportClosed === 'yes')
    await assertLocatorCount(page.getByText('独立报告内容'), 0)
    await page.getByRole('button', { name: '刷新申请' }).waitFor()
    await page.getByRole('cell', { name: 'E20401', exact: true }).waitFor()
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'))
    checkpoint.deepEqual(calls.slice(afterMembers).map(call=>call.action), ['pending'], 'requests entry still refreshes only pending join requests')
    await page.getByRole('tab', { name: '基础信息', exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'))
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), '尚未保存的本地团队名', 'pending-only refresh preserves the dirty name')
    checkpoint.equal(await page.getByRole('textbox', { name: '团队说明', exact: true }).inputValue(), '切页刷新待办不能丢弃这份草稿', 'pending-only refresh preserves the dirty description')

    await page.getByRole('button', { name: '团队目录 ↗' }).click()
    await page.getByRole('region', { name: '团队目录', exact: true }).waitFor()
    checkpoint.ok(calls.some(c => c.action === 'administrators') && calls.some(c => c.action === 'permissions'), 'entering directory loads directory-only metadata on demand')
    checkpoint.equal(calls.some(c => c.action === 'discover'), false, 'discover is deferred until the discover tab is clicked')
    await page.getByRole('tab', { name: '发现团队', exact: true }).click()
    await page.getByText('没有可加入的团队', { exact: true }).waitFor()
    checkpoint.ok(calls.some(c => c.action === 'discover'), 'switching to discover loads discover page on demand')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('team settings handles pending selection, team creation transition, member addition, and explicit failure recovery without uncaught errors', {
  category: 'unit',
  reason: 'Regression for #880: mounts real UiStateRuntime, UiNavigationController, and packed team-groups UI in Chromium to verify pending selection on mount, creating a team and switching to its settings, adding a member, updating basics, deleting the team, and explicit failure recovery produce zero uncaught errors.',
  timeout: 60_000,
}, async () => {
  const { build } = await import('esbuild')
  const { uiCss } = await import('../../../../framework/client/ui/src/styles.js')
  const root = await mkdtemp(join(tmpdir(), 'team-settings-880-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packTeamGroups('1.0.0', join(root, 'team-groups.json'))
    const runtimeBundle = (await build({
      stdin: {
        contents: `
          export { UiStateRuntime } from './framework/client/ui/src/ui-state-runtime.ts'
          export { UiNavigationController, navigationLocation } from './framework/client/ui/src/ui-navigation.ts'
        `,
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
    })).outputFiles[0].text
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.addInitScript(() => {
      ;(window as unknown as { __unhandledRejections: string[] }).__unhandledRejections = []
      window.addEventListener('unhandledrejection', event => {
        ;(window as unknown as { __unhandledRejections: string[] }).__unhandledRejections.push(String(event.reason))
      })
    })
    const groups: Array<Record<string, unknown>> = [
      { id: 'team-existing', name: '已有团队', description: '已有说明', myRole: 'owner', ownerUserId: 'owner', ownerUsername: 'owner-account', ownerEmployeeNumber: 'E10001', createdAt: '2026-10-20T00:00:00.000Z', memberCount: 0 },
    ]
    const membersByGroup = new Map<string, Array<Record<string, unknown>>>([['team-existing', []]])
    let releaseInitialList!: () => void
    const initialListGate = new Promise<void>(resolve => { releaseInitialList = resolve })
    let initialListArrived!: () => void
    const initialListStarted = new Promise<void>(resolve => { initialListArrived = resolve })
    let initialListHeld = true

    let holdSecondListAfterCreate = false
    let listsAfterCreate = 0
    let releasePostCreateList!: () => void
    const postCreateListGate = new Promise<void>(resolve => { releasePostCreateList = resolve })
    let postCreateListArrived!: () => void
    const postCreateListStarted = new Promise<void>(resolve => { postCreateListArrived = resolve })

    let failList = false
    let createdCount = 0

    await page.route('http://teams.test/**', async route => {
      const url = new URL(route.request().url())
      if (url.pathname === '/') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="selector"></div><main id="page" style="padding:24px"></main></body></html>' })
        return
      }
      if (url.pathname === '/runtime.js') {
        await route.fulfill({ contentType: 'text/javascript', body: runtimeBundle })
        return
      }
      if (url.pathname === '/team-groups.js') {
        await route.fulfill({ contentType: 'text/javascript', body: artifact.files['ui.js'] })
        return
      }
      const input = route.request().postDataJSON() as Record<string, unknown>
      if (url.pathname === '/api/bundles/account-access/call-bound' && input.action === 'enterprise') {
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { revision: 7, canManage: true, credentials: { login: true, directory: false }, config: { login: { name: '企业登录' } } } }) })
        return
      }
      if (input.action === 'list') {
        if (initialListHeld) {
          initialListHeld = false
          initialListArrived()
          await initialListGate
        } else if (holdSecondListAfterCreate) {
          listsAfterCreate++
          if (listsAfterCreate === 2) {
            holdSecondListAfterCreate = false
            postCreateListArrived()
            await postCreateListGate
          }
        }
        if (failList) {
          await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'team directory unavailable' }) })
          return
        }
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: mockGroupPage(groups as Array<{ id: string; name: string; description?: string }>, input) }) })
        return
      }
      if (input.action === 'create') {
        const id = `created-${++createdCount}`
        groups.push({ id, name: input.name, description: input.description ?? '', myRole: 'owner', ownerUserId: 'owner', ownerUsername: 'owner-account', ownerEmployeeNumber: 'E10001', createdAt: '2026-11-24T00:00:00.000Z', memberCount: 0 })
        membersByGroup.set(id, [])
        listsAfterCreate = 0
        holdSecondListAfterCreate = true
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { id } }) })
        return
      }
      if (input.action === 'update') {
        const target = groups.find(item => item.id === input.groupId)
        if (target) { target.name = input.name; target.description = input.description }
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: {} }) })
        return
      }
      if (input.action === 'delete') {
        const index = groups.findIndex(item => item.id === input.groupId)
        if (index >= 0) groups.splice(index, 1)
        membersByGroup.delete(String(input.groupId))
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: {} }) })
        return
      }
      if (input.action === 'add-domain-member') {
        const groupId = String(input.groupId)
        const list = membersByGroup.get(groupId) ?? []
        list.push({ id: `user-${list.length + 1}`, userId: `user-${list.length + 1}`, groupId, username: input.domainAccount, employeeNumber: '', role: input.role, createdAt: '2026-11-24T00:00:00.000Z' })
        membersByGroup.set(groupId, list)
        const target = groups.find(item => item.id === groupId)
        if (target) target.memberCount = list.length
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: {} }) })
        return
      }
      const values: Record<string, unknown> = {
        members: membersByGroup.get(String(input.groupId)) ?? [],
        pending: { requests: [] },
        discover: mockGroupPage([], input),
        administrators: [{ id: 'owner', username: 'owner-account', employeeNumber: 'E0001' }],
        permissions: { arbitrator: true },
      }
      checkpoint.ok(Object.hasOwn(values, String(input.action)), `unexpected action: ${String(input.action)}`)
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: values[String(input.action)] }) })
    })

    await page.goto('http://teams.test/#team-settings')
    await page.addStyleTag({ content: uiCss })
    await addModuleScript(page, `
        import { UiStateRuntime, UiNavigationController, navigationLocation } from '/runtime.js'
        import teamGroupsUi, { mount, uiExtensions } from '/team-groups.js'

        const accountRef = { id: 'account-access.identity', version: 1 }
        const teamRef = { id: 'team-groups.selection', version: 1 }
        const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
        const identitySnapshot = { identity, identityRevision: 'identity-1' }

        const runtime = new UiStateRuntime()
        const observation = {
          async tracedJson(_name, url, init) {
            const response = await fetch(url, init)
            return { response, value: await response.json() }
          },
        }
        const appearance = { mode: () => 'light', subscribe: () => () => {} }
        const reportErrors = []
        window.__reportErrors = reportErrors
        window.__readTeamState = () => runtime.read(teamRef)

        const accountLease = runtime.prepare('account-access', { provides: [accountRef], consumes: [] })
        const accountOwner = accountLease.provide(accountRef, async () => identitySnapshot)
        accountOwner.publish(identitySnapshot)
        runtime.activate(accountLease)

        let acceptedLocation = navigationLocation(location.hash || '#team-settings')
        let mountedTeamKey = Symbol('unmounted')
        let disposePage, abortPage

        const controller = new UiNavigationController(
          (loc, signal) => runtime.prepareNavigation(loc, signal),
          async () => true,
          (loc, replace) => {
            if (replace) history.replaceState({}, '', loc.hash)
            else history.pushState({}, '', loc.hash)
            acceptedLocation = loc
            syncPage()
          },
        )
        const navigation = {
          current: () => controller.read() ?? acceptedLocation,
          subscribe: listener => controller.subscribe(listener),
          go: (hash, options) => controller.go(hash, options),
        }

        const teamLease = runtime.prepare('team-groups', uiExtensions)
        const config = {
          register: () => () => {},
          signal: teamLease.controller.signal,
          observation,
          onRefresh: teamLease.onRefresh.bind(teamLease),
          navigate: { go: (hash, options) => controller.go(hash, options) },
          state: teamLease.access,
          provide: teamLease.provide.bind(teamLease),
          navigation: teamLease.navigation.bind(teamLease),
        }
        teamGroupsUi(null, config)
        runtime.activate(teamLease)

        const syncPage = () => {
          const ctx = runtime.context()
          const nextTeamId = ctx.teamId
          const nextKey = JSON.stringify({ teamId: nextTeamId ?? null })
          if (mountedTeamKey === nextKey) return
          mountedTeamKey = nextKey
          abortPage?.abort()
          disposePage?.()
          abortPage = new AbortController()
          disposePage = mount(document.querySelector('main'), {
            state: teamLease.access,
            navigation,
            appearance,
            device: 'local',
            preview: false,
            teamId: nextTeamId,
            tab: acceptedLocation.params.tab,
            signal: abortPage.signal,
            setDirty() {},
            reportError(error) { reportErrors.push(error instanceof Error ? error.message : String(error)) },
            observation,
            contributionId: 'team-settings',
          })
        }

        mount(document.querySelector('#selector'), {
          state: teamLease.access,
          navigation,
          appearance,
          device: 'local',
          preview: false,
          signal: teamLease.controller.signal,
          setDirty() {},
          reportError(error) { reportErrors.push(error instanceof Error ? error.message : String(error)) },
          observation,
          contributionId: 'team-selector',
        })
        runtime.subscribe(syncPage)
        syncPage()
      `)

    await initialListStarted
    checkpoint.equal(await page.evaluate(() => (window as any).__readTeamState().status), 'pending', 'initial team selection is pending while list RPC is in flight')
    await page.getByText('正在读取团队…', { exact: true }).waitFor()
    checkpoint.deepEqual(pageErrors, [], 'pending selection on mount produces zero uncaught pageerror')
    checkpoint.deepEqual(await page.evaluate(() => (window as any).__unhandledRejections), [], 'pending selection on mount produces zero unhandledrejection')

    releaseInitialList()
    await page.getByRole('region', { name: '团队目录', exact: true }).waitFor()

    await page.getByRole('button', { name: '创建团队', exact: true }).click()
    const createModal = page.getByRole('dialog', { name: '创建团队' })
    await createModal.getByRole('textbox').first().fill('新建测试团队')
    await createModal.getByRole('textbox').nth(1).fill('回归测试团队')
    await createModal.getByRole('button', { name: '创建团队', exact: true }).click()

    await postCreateListStarted
    checkpoint.deepEqual(pageErrors, [], 'creating a team while selection refresh is in flight produces zero pageerror')
    checkpoint.deepEqual(await page.evaluate(() => (window as any).__unhandledRejections), [], 'creating a team while selection refresh is in flight produces zero unhandledrejection')

    releasePostCreateList()
    await page.waitForURL('**/#team-settings?team=created-1&tab=basics')
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), '新建测试团队', 'Team Settings displays the newly created team')
    checkpoint.equal(await page.evaluate(() => location.hash), '#team-settings?team=created-1&tab=basics', 'URL navigates cleanly to the new team settings')
    checkpoint.equal(await page.evaluate(() => (window as any).__readTeamState().status), 'ready')
    checkpoint.equal(await page.evaluate(() => (window as any).__readTeamState().value.teamId), 'created-1', 'teamSelectionState switches to the newly created team')
    checkpoint.ok((await page.getByRole('button', { name: '切换团队' }).textContent())?.includes('新建测试团队'), 'TeamSelector shows the newly created team')

    await page.getByRole('tab', { name: /成员与角色/ }).click()
    await page.locator('[data-team-members]').waitFor()
    await page.getByRole('button', { name: '添加成员', exact: true }).click()
    const addDialog = page.getByRole('dialog', { name: /添加成员/ })
    await addDialog.getByRole('textbox', { name: '域账号', exact: true }).fill('z00999999')
    await addDialog.getByRole('button', { name: '添加成员', exact: true }).click()
    await page.getByRole('cell').filter({ has: page.getByText('z00999999', { exact: true }) }).waitFor()

    await page.getByRole('tab', { name: '基础信息', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).fill('更新后的测试团队')
    await page.getByRole('button', { name: '保存修改' }).click()
    await page.getByText('团队资料已保存', { exact: true }).waitFor()
    await page.waitForFunction(() => document.querySelector('#selector')?.textContent?.includes('更新后的测试团队'))

    failList = true
    await page.evaluate(() => window.dispatchEvent(new Event('teams-groups-changed')))
    await page.locator('#page').getByText('team directory unavailable', { exact: true }).waitFor()
    const failedSelector = page.locator('#selector [data-team-selector-state="error"]')
    await failedSelector.waitFor()
    checkpoint.ok((await failedSelector.textContent())?.includes('团队不可用'), 'topbar selector converges raw failure text into compact error label')
    checkpoint.equal(await page.evaluate(() => (window as any).__readTeamState().status), 'failed')
    failList = false
    await page.locator('#page').getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    checkpoint.equal(await page.getByRole('textbox', { name: '团队名称', exact: true }).inputValue(), '更新后的测试团队')

    await page.getByRole('button', { name: '删除团队', exact: true }).click()
    await page.getByRole('dialog', { name: '删除团队' }).getByRole('button', { name: '删除团队', exact: true }).click()
    await page.getByRole('dialog', { name: '再次确认删除团队' }).getByRole('button', { name: '仍要删除团队', exact: true }).click()
    await page.getByRole('region', { name: '团队目录', exact: true }).waitFor()
    checkpoint.equal(await page.evaluate(() => (window as any).__readTeamState().value.teamId), undefined, 'deleting a team clears the selected team')
    checkpoint.equal(await page.evaluate(() => (window as any).__readTeamState().value.teams.some((t: any) => t.id === 'created-1')), false, 'deleted team is removed from teamSelectionState')

    checkpoint.deepEqual(pageErrors, [], 'entire #880 lifecycle produces zero uncaught pageerror')
    checkpoint.deepEqual(await page.evaluate(() => (window as any).__unhandledRejections), [], 'entire #880 lifecycle produces zero unhandledrejection')
    checkpoint.deepEqual(await page.evaluate(() => (window as any).__reportErrors), [], 'entire #880 lifecycle produces zero reported plugin errors')
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('team selection background poll skips volatile memberCount churn without invalidating downstream consumers while keeping revocation and explicit refresh', {
  category: 'unit',
  reason: 'Verifies that periodic/focus background polls in team-groups do not republish and tear down mounted child workspaces when only volatile display metadata like memberCount changes, while role/membership changes and explicit refreshes still propagate immediately.',
  timeout: 30_000,
}, async () => {
  const { UiStateRuntime } = await import('../../../../framework/client/ui/src/ui-state-runtime.js')
  const { installTeamSelection, uiExtensions } = await import('../../../foundation/team-groups/src/client/ui/selection-provider.js')
  const { teamSelectionState } = await import('../../../foundation/team-groups/src/contract.js')
  const { accountIdentityState } = await import('../../../foundation/account-access/src/contract.js')

  const identity = { contractVersion: 1 as const, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const memoryKey = `team-groups.selection.v1:${identity.serviceBindingId}:${identity.subject}`
  const store = new Map<string, string>([[memoryKey, 'team-a']])
  const fakeWindow = new EventTarget()
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  const previousWindow = (globalThis as unknown as { window?: unknown }).window
  ;(globalThis as unknown as { window: unknown }).window = fakeWindow
  const realDateNow = Date.now
  let clockOffset = 0
  Date.now = () => realDateNow() + clockOffset

  let teams = [
    { id: 'team-a', name: '主团队', description: '说明 A', myRole: 'owner', ownerUserId: 'owner', ownerUsername: 'owner-a', ownerEmployeeNumber: 'E1', createdAt: '2026-11-01T00:00:00.000Z', memberCount: 2 },
    { id: 'team-b', name: '隔离团队', description: '说明 B', myRole: 'owner', ownerUserId: 'owner', ownerUsername: 'owner-a', ownerEmployeeNumber: 'E1', createdAt: '2026-11-01T00:00:00.000Z', memberCount: 2 },
  ]
  let listCount = 0
  let listWaiter: (() => void) | undefined
  const waitNextList = () => new Promise<void>(resolve => { listWaiter = resolve })

  const runtime = new UiStateRuntime()
  const accountLease = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] })
  const accountOwner = accountLease.provide(accountIdentityState, async () => ({ identity, identityRevision: 'id-1' }))
  accountOwner.publish({ identity, identityRevision: 'id-1' })
  runtime.activate(accountLease)

  const teamLease = runtime.prepare('team-groups', uiExtensions)
  const childRef = { id: 'child-workspace.selection', version: 1 } as const
  const childLease = runtime.prepare('child-workspace', {
    provides: [childRef],
    consumes: [accountIdentityState, teamSelectionState],
    navigation: { state: childRef.id, contextKeys: ['projectId'] },
  })
  const childOwner = childLease.provide(childRef)
  childLease.navigation(childRef, {
    async prepare() { return { value: { projectId: 'proj-1' }, commit() {} } },
    context: value => ({ projectId: (value as { projectId?: string }).projectId }),
  })

  try {
    const initialDone = waitNextList()
    installTeamSelection({
      register: () => () => {},
      signal: teamLease.controller.signal,
      state: teamLease.access,
      provide: teamLease.provide.bind(teamLease),
      navigation: teamLease.navigation.bind(teamLease),
      onRefresh: teamLease.onRefresh.bind(teamLease),
      navigate: { go: async () => true },
      observation: {
        tracedJson: async () => {
          listCount++
          const result = structuredClone(teams)
          queueMicrotask(() => { listWaiter?.(); listWaiter = undefined })
          return { response: { ok: true, status: 200 }, value: { result } }
        },
      },
    } as never, {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    } as never)
    runtime.activate(teamLease)
    await initialDone
    await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.equal(runtime.read(teamSelectionState).status, 'ready')
    checkpoint.equal((runtime.read(teamSelectionState) as { value: { teamId?: string } }).value.teamId, 'team-a')

    childOwner.publish({ projectId: 'proj-1' })
    runtime.activate(childLease)
    checkpoint.equal(runtime.context().projectId, 'proj-1')

    let childInvalidations = 0
    runtime.subscribe(() => {
      if (runtime.read(childRef).status !== 'ready') childInvalidations++
    })

    fakeWindow.dispatchEvent(new Event('focus'))
    await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.equal(listCount, 1, 'rapid focus within 60s throttle does not issue redundant list request')

    const revisionBefore = runtime.read(teamSelectionState).revision
    teams[1].memberCount = 1
    teams[1].name = '隔离团队已改名'
    teams[1].description = '更新后的无关团队说明'
    teams[1].ownerUsername = 'owner-renamed'
    teams.push({ id: 'team-c', name: '并发新建无关团队', description: '', myRole: 'owner', ownerUserId: 'owner', ownerUsername: 'owner-a', ownerEmployeeNumber: 'E1', createdAt: '2026-11-02T00:00:00.000Z', memberCount: 1 })
    clockOffset += 60_001
    const bgDone = waitNextList()
    fakeWindow.dispatchEvent(new Event('focus'))
    await bgDone
    await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.equal(listCount, 2, 'background focus poll issued a list request')
    checkpoint.equal(runtime.read(teamSelectionState).revision, revisionBefore, 'volatile metadata and unrelated team changes on background poll do not republish teamSelectionState')
    checkpoint.equal(childInvalidations, 0, 'downstream project workspace is never invalidated by unrelated team churn')
    checkpoint.equal(runtime.context().projectId, 'proj-1', 'active projectId context stays intact')

    await teamLease.access.request(teamSelectionState, { type: 'refresh' })
    const afterExplicit = runtime.read(teamSelectionState) as { status: string; value: { teams: Array<{ id: string; memberCount: number }> } }
    checkpoint.equal(afterExplicit.status, 'ready')
    checkpoint.equal(afterExplicit.value.teams.find(t => t.id === 'team-b')?.memberCount, 1, 'explicit refresh publishes updated memberCount')
    checkpoint.ok(afterExplicit.value.teams.some(t => t.id === 'team-c'), 'explicit refresh surfaces newly created teams')
    childOwner.publish({ projectId: 'proj-1' })
    childInvalidations = 0

    teams[0].myRole = 'member'
    clockOffset += 60_001
    const roleDone = waitNextList()
    fakeWindow.dispatchEvent(new Event('focus'))
    await roleDone
    await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.ok(childInvalidations > 0, 'role change on background poll invalidates downstream consumers')
    checkpoint.equal((runtime.read(teamSelectionState) as { value: { teams: Array<{ id: string; myRole: string }> } }).value.teams[0].myRole, 'member')
    childOwner.publish({ projectId: 'proj-1' })
    childInvalidations = 0

    teams = teams.filter(t => t.id !== 'team-a')
    clockOffset += 60_001
    const revokeDone = waitNextList()
    fakeWindow.dispatchEvent(new Event('focus'))
    await revokeDone
    await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.ok(childInvalidations > 0, 'membership revocation on background poll invalidates downstream consumers')
    checkpoint.equal((runtime.read(teamSelectionState) as { value: { teamId?: string } }).value.teamId, undefined)
  } finally {
    Date.now = realDateNow
    childLease.dispose()
    teamLease.dispose()
    accountLease.dispose()
    if (hadWindow) (globalThis as unknown as { window?: unknown }).window = previousWindow
    else delete (globalThis as unknown as { window?: unknown }).window
  }
})

caseTest('team switcher scales to 100+ teams with search and sticky footer, while requests tab auto-refreshes with localized empty state', {
  category: 'unit',
  reason: 'Real Chromium verifies high-scale top-bar team switching (search, bounded height, pinned footer), automatic join-request refresh on retained tab switches, localized empty state, and anchored directory actions.',
  timeout: 60_000,
}, async () => {
  const { uiCss } = await import('../../../../framework/client/ui/src/styles.js')
  const { mkdir } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'team-groups-scale-ux-'))
  const browser = await launchTestBrowser()
  try {
    const artifact = await packTeamGroups('1.0.0', join(root, 'team-groups.json'))
    const page = await browser.newPage({ viewport: { width: 1440, height: 800 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))

    const groups = Array.from({ length: 120 }, (_, index) => {
      const n = String(index + 1).padStart(3, '0')
      const day = String((index % 28) + 1).padStart(2, '0')
      const month = String(Math.floor(index / 28) + 1).padStart(2, '0')
      return {
        id: `team-${n}`,
        name: `协作团队 ${n}`,
        description: `企业协作团队 ${n}`,
        myRole: 'owner',
        ownerUserId: 'owner',
        ownerUsername: 'owner-account',
        ownerEmployeeNumber: 'E10001',
        createdAt: `2026-${month}-${day}T00:00:00.000Z`,
        memberCount: 2,
      }
    })
    const discoverGroups = Array.from({ length: 40 }, (_, index) => {
      const n = String(index + 1).padStart(3, '0')
      return {
        id: `discover-${n}`,
        name: `可发现团队 ${n}`,
        description: `开放协作团队 ${n}`,
        ownerUserId: 'other-owner',
        ownerUsername: 'other-owner',
        ownerEmployeeNumber: 'E20001',
        createdAt: '2026-10-01T00:00:00.000Z',
        memberCount: 3,
      } as { id: string; name: string; description: string; ownerUserId: string; ownerUsername: string; ownerEmployeeNumber: string; createdAt: string; memberCount: number; myPending?: 'request' }
    })
    let legacyDiscoverArray = false
    let pendingRequests: Array<{ groupId: string; groupName: string; userId: string; username: string; employeeNumber: string; displayName?: string; department?: string; createdAt: string }> = []
    let teamMembers: Array<{ id: string; userId: string; groupId: string; username: string; employeeNumber: string; displayName?: string; department?: string; role: 'member' | 'admin'; createdAt: string }> = []
    const calls: Array<{ action: string; groupId?: string; query?: string; offset?: number; limit?: number }> = []

    await page.route('http://teams.test/**', async route => {
      if (route.request().resourceType() === 'document') {
        await route.fulfill({ contentType: 'text/html', body: '<header style="height:56px;display:flex;align-items:center;padding:0 16px;border-bottom:1px solid var(--ui-color-divider)"><div id="selector"></div></header><main id="page" style="padding:24px"></main>' })
        return
      }
      if (route.request().url().endsWith('/__ui.js')) {
        await route.fulfill({ contentType: 'text/javascript', body: artifact.files['ui.js']! })
        return
      }
      const input = route.request().postDataJSON()
      calls.push({ action: input.action, groupId: input.groupId, query: input.query, offset: input.offset, limit: input.limit })
      let result: unknown
      if (input.action === 'enterprise') result = { revision: 1, canManage: true, credentials: { login: true, directory: false }, config: { login: { name: '企业登录' } } }
      else if (input.action === 'list') result = mockGroupPage(groups, input)
      else if (input.action === 'pending') result = { requests: pendingRequests }
      else if (input.action === 'members') result = teamMembers
      else if (input.action === 'discover') result = legacyDiscoverArray ? discoverGroups : mockGroupPage(discoverGroups, input)
      else if (input.action === 'administrators') result = [{ id: 'owner', username: 'owner-account', employeeNumber: 'E0001' }]
      else if (input.action === 'permissions') result = { arbitrator: true }
      else if (input.action === 'request-join') {
        const target = discoverGroups.find(item => item.id === input.groupId)
        if (target) target.myPending = 'request'
        result = {}
      } else if (input.action === 'cancel-pending') {
        const target = discoverGroups.find(item => item.id === input.groupId)
        if (target) delete target.myPending
        result = {}
      } else if (input.action === 'approve-join') {
        pendingRequests = pendingRequests.filter(item => !(item.groupId === input.groupId && item.userId === input.userId))
        result = {}
      } else {
        throw new Error(`unexpected action: ${input.action}`)
      }
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ result }) })
    })

    await page.goto('http://teams.test/#team-settings?team=team-042&tab=members')
    await page.addStyleTag({ content: uiCss })
    await addModuleScript(page, `import { mount, teamRoute } from 'http://teams.test/__ui.js';
      {
        const teams = ${JSON.stringify(groups)};
        const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
        const listeners = new Set();
        const navListeners = new Set();
        const readLocation = () => {
          const [rawPath, rawQuery = ''] = location.hash.replace(/^#\\/?/, '').split('?');
          return { hash: location.hash, path: rawPath || 'team-settings', params: Object.fromEntries(new URLSearchParams(rawQuery)) };
        };
        let currentTeamId = readLocation().params.team || undefined;
        let revision = 1;
        const makeSnapshot = () => ({ revision, status: 'ready', value: { identity, identityRevision: 'id-1', selectionRevision: 'sel-' + revision, teams, teamId: currentTeamId } });
        let currentSnapshot = makeSnapshot();
        const emitState = () => { revision++; currentSnapshot = makeSnapshot(); for (const l of listeners) l(); };
        const emitNav = () => { for (const l of navListeners) l(); };
        const state = {
          signal: new AbortController().signal,
          read() { return currentSnapshot },
          subscribe(ref, listener) { listeners.add(listener); return () => listeners.delete(listener) },
          async request(_ref, action) {
            if (action.type === 'select') {
              window.__selectedTeams = [...(window.__selectedTeams || []), action.teamId];
              currentTeamId = action.teamId;
              location.hash = teamRoute(location.hash, action.teamId);
              emitState();
            }
          },
        };
        const navigation = {
          current: readLocation,
          subscribe(listener) { navListeners.add(listener); return () => navListeners.delete(listener) },
          async go(hash) {
            location.hash = hash;
            const loc = readLocation();
            const nextTeam = Object.hasOwn(loc.params, 'team') ? (loc.params.team || undefined) : currentTeamId;
            if (nextTeam !== currentTeamId) { currentTeamId = nextTeam; emitState(); syncPage(); }
            emitNav();
            return true;
          },
        };
        const appearance = {
          mode: () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
          subscribe(listener) { const o = new MutationObserver(listener); o.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); return () => o.disconnect() },
        };
        const observation = {
          async tracedJson(_name, ...args) { const response = await fetch(...args); return { response, value: await response.json() } },
        };
        let disposePage, abortPage, mountedTeamKey = null;
        const syncPage = () => {
          const loc = readLocation();
          const key = JSON.stringify({ teamId: currentTeamId ?? null });
          if (mountedTeamKey === key) return;
          mountedTeamKey = key;
          abortPage?.abort(); disposePage?.();
          abortPage = new AbortController();
          disposePage = mount(document.querySelector('main'), {
            state, navigation, appearance, device: 'local', preview: false,
            teamId: currentTeamId, tab: loc.params.tab, signal: abortPage.signal,
            setDirty() {}, reportError(error) { throw error }, observation, contributionId: 'team-settings',
          });
        };
        mount(document.querySelector('#selector'), {
          state, navigation, appearance, device: 'local', preview: false,
          signal: new AbortController().signal, setDirty() {}, reportError(error) { throw error },
          observation, contributionId: 'team-selector',
        });
        addEventListener('hashchange', () => { emitNav(); syncPage(); });
        syncPage();
      }
    `)

    await page.locator('[data-team-members]').waitFor()

    await page.getByRole('button', { name: '切换团队' }).click()
    const popup = page.locator('[data-team-switcher-popup]')
    await popup.waitFor()
    const popupBox = (await popup.boundingBox())!
    const listBox = (await page.locator('[data-team-switcher-list]').boundingBox())!
    const footerButton = popup.getByRole('menuitem', { name: '创建或加入团队', exact: true })
    const footerBox = (await footerButton.boundingBox())!
    checkpoint.ok(popupBox.height <= 460, `team switcher popup must stay bounded (${popupBox.height}px) instead of overflowing viewport`)
    checkpoint.ok(listBox.height <= 360, `team switcher scrollable list must stay bounded (${listBox.height}px)`)
    checkpoint.ok(footerBox.y + footerBox.height <= 800, 'sticky footer "创建或加入团队" must remain visible inside the viewport')
    checkpoint.ok(await page.locator('[data-team-switcher-list]').evaluate(el => el.scrollHeight > el.clientHeight), '120-team list scrolls internally')
    checkpoint.equal(await page.locator('[data-team-switcher-list] [role="menuitem"]').first().innerText(), '协作团队 042', 'selected team is pinned at the top')
    if (process.env.ICODE_PKG4_SCREENSHOTS) {
      await mkdir(process.env.ICODE_PKG4_SCREENSHOTS, { recursive: true })
      await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'team-switcher-120-light.png'), animations: 'disabled' })
      await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
      await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'team-switcher-120-dark.png'), animations: 'disabled' })
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    }
    const searchInput = popup.getByRole('textbox', { name: '搜索团队', exact: true })
    await searchInput.fill('协作团队 088')
    checkpoint.equal(await page.locator('[data-team-switcher-list] [role="menuitem"]').count(), 1)
    checkpoint.equal(await page.locator('[data-team-switcher-list] [role="menuitem"]').first().innerText(), '协作团队 088')
    checkpoint.equal(await footerButton.isVisible(), true)
    await searchInput.fill('不存在的团队名称')
    await popup.getByText('没有匹配的团队', { exact: true }).waitFor()
    checkpoint.equal(await footerButton.isVisible(), true)
    await searchInput.fill('协作团队 088')
    await popup.getByRole('menuitem', { name: '协作团队 088', exact: true }).click()
    await popup.waitFor({ state: 'hidden' })
    checkpoint.deepEqual(await page.evaluate(() => (window as any).__selectedTeams), ['team-088'])
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()

    await page.getByRole('button', { name: '切换团队' }).click()
    await page.locator('[data-team-switcher-popup]').getByRole('textbox', { name: '搜索团队', exact: true }).fill('协作团队 042')
    await page.locator('[data-team-switcher-popup]').getByRole('menuitem', { name: '协作团队 042', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    await page.getByRole('tab', { name: /成员与角色/ }).click()
    await page.locator('[data-team-members]').waitFor()

    pendingRequests = [{ groupId: 'team-042', groupName: '协作团队 042', userId: 'late-user', username: 'late-member', employeeNumber: 'E20401', createdAt: '2026-11-25T00:00:00.000Z' }]
    const pendingBefore = calls.filter(call => call.action === 'pending').length
    await page.getByRole('tab', { name: /加入申请/ }).click()
    await page.getByRole('cell', { name: 'E20401', exact: true }).waitFor()
    checkpoint.ok(calls.filter(call => call.action === 'pending').length > pendingBefore, 'switching to requests tab automatically refreshes pending join requests')
    await page.getByRole('button', { name: '批准', exact: true }).click()
    await page.getByText('已批准加入申请', { exact: true }).waitFor()
    await page.getByText('暂无待处理的加入申请', { exact: true }).waitFor()
    checkpoint.equal(await page.getByText('No data', { exact: true }).count(), 0, 'requests empty state must be localized to Chinese')
    if (process.env.ICODE_PKG4_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'requests-empty-localized-light.png'), animations: 'disabled' })
    }

    await page.getByRole('button', { name: '切换团队' }).click()
    await page.locator('[data-team-switcher-popup]').getByRole('menuitem', { name: '创建或加入团队', exact: true }).click()
    const directoryRegion = page.getByRole('region', { name: '团队目录', exact: true })
    await directoryRegion.waitFor()
    checkpoint.equal(await page.evaluate(() => location.hash), '#team-settings?team=team-042&tab=directory', 'opening directory from team switcher preserves the active team selection')
    await directoryRegion.getByRole('heading', { name: '协作团队 001', exact: true }).waitFor()
    checkpoint.equal(await directoryRegion.locator('.team-directory-card').count(), 18, 'my teams page 1 renders exactly 18 cards out of 120')
    checkpoint.equal(await directoryRegion.getByRole('tab', { name: '我的团队 120', exact: true }).count(), 1, 'my teams tab label shows total count 120')
    checkpoint.equal(calls.some(call => call.action === 'discover'), false, 'entering directory on mine tab does not eagerly call discover')
    await directoryRegion.locator('.team-directory-foot').getByText('2', { exact: true }).click()
    await directoryRegion.getByRole('heading', { name: '协作团队 019', exact: true }).waitFor()
    checkpoint.equal(await directoryRegion.locator('.team-directory-card').count(), 18, 'my teams page 2 renders 18 cards')
    checkpoint.ok(calls.some(call => call.action === 'list' && call.offset === 18 && call.limit === 18), 'switching to page 2 requests offset 18 limit 18')
    await directoryRegion.getByRole('textbox', { name: '搜索团队', exact: true }).fill('协作团队 042')
    await directoryRegion.getByRole('heading', { name: '协作团队 042', exact: true }).waitFor()
    checkpoint.equal(await directoryRegion.locator('.team-directory-card').count(), 1, 'debounced search resets to page 1 and filters server-side')
    checkpoint.equal(await directoryRegion.getByRole('tab', { name: '我的团队 120', exact: true }).count(), 1, 'searching keeps total my teams count on the tab')
    checkpoint.equal(await directoryRegion.locator('.team-directory-foot').count(), 0, 'single-page search result hides pagination')
    checkpoint.ok(calls.some(call => call.action === 'list' && call.query === '协作团队 042' && call.offset === 0 && call.limit === 18), 'search resets offset to 0')
    await directoryRegion.getByRole('textbox', { name: '搜索团队', exact: true }).fill('不存在的目录搜索词')
    await page.getByText('没有匹配的团队', { exact: true }).waitFor()
    const arbitratorButton = page.locator('.team-page-head').getByRole('button', { name: '平台仲裁者', exact: true })
    checkpoint.equal(await arbitratorButton.count(), 1, '平台仲裁者 button is anchored inside the directory page header')
    const arbBox = (await arbitratorButton.boundingBox())!
    const emptyBox = (await page.locator('.ant-empty').boundingBox())!
    checkpoint.ok(arbBox.y < emptyBox.y, '平台仲裁者 sits cleanly in the header above the empty state rather than floating below it')
    if (process.env.ICODE_PKG4_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.ICODE_PKG4_SCREENSHOTS, 'directory-empty-search-light.png'), animations: 'disabled' })
    }
    await directoryRegion.getByRole('tab', { name: '发现团队', exact: true }).click()
    await directoryRegion.getByRole('heading', { name: '可发现团队 001', exact: true }).waitFor()
    checkpoint.equal(await directoryRegion.locator('.team-directory-card').count(), 18, 'discover page 1 renders 18 cards out of 40')
    checkpoint.equal(await directoryRegion.getByRole('textbox', { name: '搜索团队', exact: true }).inputValue(), '', 'switching tab clears search box')
    await directoryRegion.locator('.team-directory-foot').getByText('2', { exact: true }).click()
    await directoryRegion.getByRole('heading', { name: '可发现团队 019', exact: true }).waitFor()
    const adminsBeforeApply = calls.filter(call => call.action === 'administrators').length
    const card19 = directoryRegion.locator('.team-directory-card').filter({ has: page.getByRole('heading', { name: '可发现团队 019', exact: true }) })
    await card19.getByRole('button', { name: '申请加入', exact: true }).click()
    await page.getByText('申请已提交', { exact: true }).waitFor()
    await card19.getByRole('button', { name: '撤回申请', exact: true }).waitFor()
    checkpoint.equal(calls.filter(call => call.action === 'administrators').length, adminsBeforeApply, 'request-join on discover refreshes only the active discover page')
    checkpoint.ok(calls.filter(call => call.action === 'discover' && call.offset === 18 && call.limit === 18).length >= 2, 'request-join stays on discover page 2')
    await directoryRegion.locator('.team-directory-foot').getByText('3', { exact: true }).click()
    await directoryRegion.getByRole('heading', { name: '可发现团队 037', exact: true }).waitFor()
    checkpoint.equal(await directoryRegion.locator('.team-directory-card').count(), 4, 'discover page 3 renders the remaining 4 cards')
    legacyDiscoverArray = true
    await directoryRegion.locator('.team-directory-foot').getByText('1', { exact: true }).click()
    await directoryRegion.getByText('当前服务端不支持团队目录分页，请先将服务端升级到匹配版本', { exact: true }).waitFor()
    checkpoint.equal(await directoryRegion.locator('.team-directory-card').count(), 0, 'failed discover page clears stale cards')
    legacyDiscoverArray = false
    await directoryRegion.getByRole('button', { name: '重试', exact: true }).click()
    await directoryRegion.getByRole('heading', { name: '可发现团队 001', exact: true }).waitFor()
    await page.getByRole('button', { name: '切换团队' }).click()
    await page.locator('[data-team-switcher-popup]').getByRole('textbox', { name: '搜索团队', exact: true }).fill('协作团队 042')
    await page.locator('[data-team-switcher-popup]').getByRole('menuitem', { name: '协作团队 042', exact: true }).click()
    await page.getByRole('textbox', { name: '团队名称', exact: true }).waitFor()
    const team042 = groups.find(item => item.id === 'team-042') as Record<string, unknown>
    team042.ownerDisplayName = '群主新昵称'
    team042.ownerDepartment = '核心平台部'
    teamMembers = [{ id: 'member-1', userId: 'member-1', groupId: 'team-042', username: 'member-account', employeeNumber: 'E20403', displayName: '成员新昵称', department: '研发一部', role: 'member', createdAt: '2026-11-26T00:00:00.000Z' }]
    pendingRequests = [{ groupId: 'team-042', groupName: '协作团队 042', userId: 'nick-applicant', username: 'applicant-account', employeeNumber: 'E20402', displayName: '申请人昵称', department: '创新部', createdAt: '2026-11-26T00:00:00.000Z' }]
    await page.evaluate(() => window.dispatchEvent(new Event('teams-account-profile-changed')))
    await page.locator('.team-facts').getByText('群主新昵称', { exact: true }).waitFor()
    await page.getByRole('tab', { name: /成员与角色/ }).click()
    const membersRegion = page.locator('[data-team-members]')
    await membersRegion.getByText('群主新昵称', { exact: true }).waitFor()
    await membersRegion.getByText('核心平台部', { exact: true }).waitFor()
    await membersRegion.getByText('成员新昵称', { exact: true }).waitFor()
    await membersRegion.getByText('研发一部', { exact: true }).waitFor()
    await page.getByRole('tab', { name: /加入申请/ }).click()
    await page.getByRole('cell').filter({ has: page.getByText('申请人昵称', { exact: true }) }).waitFor()
    await page.getByRole('button', { name: '团队目录 ↗' }).click()
    const refreshedDirectory = page.getByRole('region', { name: '团队目录', exact: true })
    await refreshedDirectory.waitFor()
    await refreshedDirectory.getByRole('textbox', { name: '搜索团队', exact: true }).fill('协作团队 042')
    await refreshedDirectory.getByText('所有者 · 群主新昵称', { exact: true }).first().waitFor()
    const xssName = '<img src=x onerror="window.__teamXss=1">'
    team042.ownerDisplayName = xssName
    teamMembers = [{ id: 'member-1', userId: 'member-1', groupId: 'team-042', username: 'member-account', employeeNumber: 'E20403', displayName: xssName, department: '研发一部', role: 'member', createdAt: '2026-11-26T00:00:00.000Z' }]
    await page.evaluate(() => window.dispatchEvent(new Event('teams-account-profile-changed')))
    await refreshedDirectory.getByText(`所有者 · ${xssName}`, { exact: true }).first().waitFor()
    checkpoint.equal(await page.locator('.team-settings img').count(), 0, 'HTML-like nicknames render strictly as text in team views')
    checkpoint.equal(await page.evaluate(() => (window as unknown as { __teamXss?: number }).__teamXss), undefined)
    checkpoint.deepEqual(errors, [])
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('offline team selection unblocks personal/local routes with zero wait, rejects explicit ?team= deep links, and renders converged TeamSelector & SettingsGate states', {
  category: 'unit',
  reason: 'Verifies offline team navigation zero-blocking on local routes, non-forgery of ?team= deep links, converged TeamSelector button & retry recovery, and 401/403/500 non-masking.',
  timeout: 45_000,
}, async () => {
  const { UiStateRuntime } = await import('../../../../framework/client/ui/src/ui-state-runtime.js')
  const { navigationLocation } = await import('../../../../framework/client/ui/src/ui-navigation.js')
  const { uiCss } = await import('../../../../framework/client/ui/src/styles.js')
  const { accountIdentityState, BUSINESS_CALL_TIMEOUT_CODE } = await import('../../../foundation/account-access/src/contract.js')
  const { teamSelectionState } = await import('../../../foundation/team-groups/src/contract.js')
  const { installTeamSelection, uiExtensions } = await import('../../../foundation/team-groups/src/client/ui/selection-provider.js')

  const runtime = new UiStateRuntime()
  const identity = { contractVersion: 1 as const, subject: 'offline-user', serviceBindingId: `sha256:${'b'.repeat(64)}` }
  const accountLease = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] })
  const accountOwner = accountLease.provide(accountIdentityState, async action => {
    if ((action as { type?: string }).type !== 'refresh') throw new Error('unexpected')
    return { identity, identityRevision: 'id-1' }
  })
  accountOwner.publish({ identity, identityRevision: 'id-1' })
  runtime.activate(accountLease)

  let listCalls = 0
  const teamLease = runtime.prepare('team-groups', uiExtensions)
  const observation = {
    tracedJson: async () => {
      listCalls += 1
      return {
        response: new Response(null, { status: 400 }),
        value: { error: 'business call exceeded its 10000ms budget', code: BUSINESS_CALL_TIMEOUT_CODE },
      }
    },
  }
  const memory = new Map<string, string>()
  installTeamSelection({
    register: () => () => {},
    signal: teamLease.controller.signal,
    observation: observation as never,
    onRefresh: listener => teamLease.onRefresh(listener),
    navigate: { go: async () => true },
    state: teamLease.access,
    provide: teamLease.provide.bind(teamLease),
    navigation: teamLease.navigation.bind(teamLease),
  }, {
    getItem: key => memory.get(key) ?? null,
    setItem: (key, value) => { memory.set(key, value) },
    removeItem: key => { memory.delete(key) },
  })
  runtime.activate(teamLease)

  for (let i = 0; i < 40 && runtime.read(teamSelectionState).status !== 'failed'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const failedSnap = runtime.read(teamSelectionState)
  checkpoint.equal(failedSnap.status, 'failed')
  checkpoint.equal(failedSnap.status === 'failed' ? failedSnap.errorCode : undefined, BUSINESS_CALL_TIMEOUT_CODE)

  const callsBeforeLocalNav = listCalls
  const localHashes = ['#home', '#agent', '#agent-sessions', '#subscriptions', '#extension/scheduled-tasks/scheduled-tasks-page', '#account', '#settings', '#diagnostics', '#extensions']
  for (const hash of localHashes) {
    const commit = await runtime.prepareNavigation(navigationLocation(hash), new AbortController().signal)
    commit()
  }
  checkpoint.equal(listCalls, callsBeforeLocalNav, 'personal/local navigation must not issue remote team list calls while offline')
  checkpoint.equal(runtime.read(teamSelectionState).status, 'failed', 'local navigation preserves explicit failed state and forges no team selection')
  checkpoint.equal(runtime.context().teamId, undefined, 'no forged teamId enters context')

  let deepLinkError: unknown
  try {
    await runtime.prepareNavigation(navigationLocation('#team-settings?team=team-a'), new AbortController().signal)
  } catch (cause) {
    deepLinkError = cause
  }
  checkpoint.ok(deepLinkError instanceof Error, 'explicit ?team= deep link rejects when offline')
  checkpoint.equal((deepLinkError as { code?: string }).code, BUSINESS_CALL_TIMEOUT_CODE)
  checkpoint.equal(runtime.context().teamId, undefined)

  const root = await mkdtemp(join(tmpdir(), 'team-groups-offline-ui-'))
  const browser = await launchTestBrowser()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const errors: string[] = []
  page.on('pageerror', err => errors.push(String(err)))
  try {
    const artifact = await packTeamGroups('1.0.0', join(root, 'team-groups.json'))
    await page.route('http://teams-offline.test/**', async route => {
      const url = new URL(route.request().url())
      if (url.pathname === '/__ui.js') return route.fulfill({ status: 200, contentType: 'text/javascript', body: artifact.files['ui.js']! })
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><div id="selector"></div><main id="settings"></main></body></html>' })
    })
    await page.goto('http://teams-offline.test/#team-settings')
    await page.addStyleTag({ content: uiCss })
    await addModuleScript(page, `
      import { mount } from 'http://teams-offline.test/__ui.js';
      let snapshot = { revision: 1, status: 'failed', error: 'business call exceeded its 10000ms budget', errorCode: 'business-call-timeout' };
      const listeners = new Set();
      const emit = (next) => { snapshot = { ...next, revision: snapshot.revision + 1 }; for (const fn of listeners) fn(); };
      window.__setSnapshot = emit;
      window.__refreshCount = 0;
      const state = {
        signal: new AbortController().signal,
        read() { return snapshot },
        subscribe(_ref, listener) { listeners.add(listener); return () => listeners.delete(listener) },
        async request(_ref, action) {
          if (action?.type === 'refresh') {
            window.__refreshCount += 1;
            if (window.__nextSnapshot) { emit(window.__nextSnapshot); return window.__nextSnapshot.value }
          }
          return undefined;
        },
      };
      const appearance = { mode: () => 'light', subscribe: () => () => {} };
      const context = {
        state,
        navigation: { async go(hash) { location.hash = hash; return true }, subscribe: () => () => {}, current: () => ({ hash: location.hash, path: 'team-settings', params: {} }) },
        appearance,
        device: 'local',
        preview: false,
        signal: new AbortController().signal,
        setDirty() {},
        reportError(cause) { window.__reported = String(cause) },
        observation: { async tracedJson() { return { response: new Response('{}', { status: 200 }), value: { result: [] } } } },
      };
      mount(document.querySelector('#selector'), { ...context, contributionId: 'team-selector' });
      mount(document.querySelector('#settings'), { ...context, contributionId: 'team-settings' });
    `)

    const selectorBtn = page.locator('#selector').getByRole('button', { name: '团队离线，点击重试', exact: true })
    await selectorBtn.waitFor()
    const selectorText = (await page.locator('#selector').textContent()) ?? ''
    const selectorStateAttr = await selectorBtn.getAttribute('data-team-selector-state')
    const settingsText = (await page.locator('#settings').textContent()) ?? ''
    checkpoint.equal(selectorText.includes('团队离线'), true)
    checkpoint.equal(selectorText.includes('10000ms budget'), false, 'raw timeout budget error must not sprawl in topbar')
    checkpoint.equal(selectorStateAttr, 'offline')
    checkpoint.equal(settingsText.includes('云端服务暂不可达'), true, 'SettingsGate shows clear offline notice')
    checkpoint.equal(settingsText.includes('重新读取'), true, 'SettingsGate offers retry action')

    for (const [status, expectedLabel] of [[401, '登录失效'], [403, '无权访问'], [500, '团队不可用']] as const) {
      await page.evaluate((st) => {
        (window as unknown as { __setSnapshot: (s: unknown) => void }).__setSnapshot({
          status: 'failed',
          error: `business request failed (${st}): rejected`,
          errorStatus: st,
        })
      }, status)
      const btn = page.locator('#selector').getByRole('button', { name: `${expectedLabel}，点击重试`, exact: true })
      await btn.waitFor()
      const stateAttr = await btn.getAttribute('data-team-selector-state')
      checkpoint.equal(stateAttr, 'error', `HTTP ${status} must render error state, not offline`)
    }

    await page.evaluate(() => {
      (window as unknown as { __setSnapshot: (s: unknown) => void; __nextSnapshot: unknown }).__setSnapshot({
        status: 'failed',
        error: 'business call exceeded its 10000ms budget',
        errorCode: 'business-call-timeout',
      });
      (window as unknown as { __nextSnapshot: unknown }).__nextSnapshot = {
        status: 'ready',
        value: {
          identity: { contractVersion: 1, subject: 'offline-user', serviceBindingId: 'sha256:' + 'b'.repeat(64) },
          identityRevision: 'id-1',
          selectionRevision: 'sel-1',
          teamId: 'team-a',
          teams: [{ id: 'team-a', name: '恢复后的团队', ownerUserId: 'offline-user', myRole: 'owner', createdAt: '2026-12-01T00:00:00.000Z' }],
        },
      }
    })
    await page.locator('#selector').getByRole('button', { name: '团队离线，点击重试', exact: true }).click()
    await page.locator('#selector').getByRole('button', { name: '切换团队', exact: true }).waitFor()
    checkpoint.deepEqual(errors, [])
  } finally {
    await browser.close()
    await rm(root, { recursive: true, force: true })
    teamLease.dispose()
    accountLease.dispose()
  }
})
