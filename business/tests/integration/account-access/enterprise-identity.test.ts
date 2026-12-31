// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import { resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { traceHeaders, setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/pack.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { startEnterpriseMock } from '../../support/enterprise-upstream.js'
import { enterpriseMockEntrypoint } from '../../support/run-enterprise-mock.js'
import type { EnterpriseIdentityConfig, EmployeeCandidate } from '../../../foundation/account-access/src/contract.js'
import { readBusinessAccounts } from '../../../foundation/account-access/src/management/management-projection.js'

caseTest('standalone enterprise Mock CLI serves loopback HTTP and shuts down cleanly', { category: 'harness', reason: 'Verifies the manual development entrypoint starts the same independent HTTP fixture used by integration flows, with a real child process and shutdown signal.', timeout: 15_000 }, async t => {
  const child = spawn(process.execPath, ['--import','tsx',enterpriseMockEntrypoint], { env: { ...process.env, ICODE_ENTERPRISE_MOCK_PORT: '0' }, stdio: ['ignore','pipe','pipe'] })
  const exited = once(child, 'exit'), lines = createInterface({ input: child.stdout })
  t.after(() => { lines.close(); if (child.exitCode === null) child.kill('SIGTERM') })
  const [line] = await once(lines, 'line'), ready = JSON.parse(line)
  checkpoint.match(ready.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  checkpoint.equal((await (await fetch(`${ready.origin}/health`)).json()).service, 'enterprise-api-mock')
  child.kill('SIGTERM'); checkpoint.equal((await exited)[0], 0)
})

flowTest('enterprise configuration, HIS lookup, direct membership and first OAuth login share one verified account against an independent mock', { category: 'business', timeout: 90_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'enterprise-identity-'))
  const receiver = await telemetryReceiver(), mock = await startEnterpriseMock()
  const secrets = { oauth: process.env.ICODE_ACCOUNT_OAUTH_SECRET, directory: process.env.ICODE_ACCOUNT_DIRECTORY_SECRET, browser: process.env.ICODE_ACCOUNT_OAUTH_BROWSER }
  process.env.ICODE_ACCOUNT_OAUTH_SECRET = mock.fixture.oauth.clientSecret
  process.env.ICODE_ACCOUNT_DIRECTORY_SECRET = mock.fixture.person.secret
  process.env.ICODE_ACCOUNT_OAUTH_BROWSER = 'off'
  const sql = new Pool({ connectionString: testPgOptions().url, max: 2 })
  const options = { dataDir: join(root, 'service'), token: 'enterprise-management', callToken: 'enterprise-call', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: receiver.url }
  const hosts: Awaited<ReturnType<typeof createBusinessHost>>[] = [], clients: Context[] = []
  const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { committed: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  await observed.checkpoint('committed', async (checkpoint: Assertions) => {
    await resetPluginStores()
    let host = await createBusinessHost(options); hosts.push(host)
    const post = async (path: string, body: unknown, credential?: string) => {
      const headers = { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }; traceHeaders(headers)
      const response = await fetch(`${host.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    const call = (input: unknown, token?: string, id = 'account-access-server') => post(`/business/${id}/call`, { input }, token)
    const groupCall = (input: unknown, token: string) => call(input, token, 'team-groups-server')
    const configure = (values: unknown) => post('/components/account-access-server/configure', { values }, options.token)
    try {
      for (const [id, version, pack] of [['account-access-server','3.1.4',packAccountService], ['team-groups-server','2.0.4',packTeamGroupsService]] as const) {
        const file = join(root, `${id}.json`); const artifact = await pack(version, file), bytes = await readFile(file)
        const applied = await post('/components/apply', { release: { componentId: id, version, dependencies: artifact.dependencies, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', hostApi: artifact.hostApi }, artifact: bytes.toString('base64') }, options.token)
        checkpoint.equal(applied.status, 200, JSON.stringify(applied.body))
      }
      const owner = (await call({ action: 'register', username: 'enterprise-owner', password: 'enterprise-owner-password' })).body
      const ordinary = (await call({ action: 'register', username: 'ordinary-user', password: 'ordinary-user-password' })).body
      checkpoint.equal((await configure({ enterpriseAdministratorUserIds: JSON.stringify([owner.userId]) })).status, 200)
      const before = await call({ action: 'enterprise', input: { action: 'get' } }, owner.accessToken)
      checkpoint.equal(before.body.canManage, true); checkpoint.equal(before.body.revision, 0)
      const config: EnterpriseIdentityConfig = { enterpriseId: 'mock-enterprise', sourceId: 'mock-oauth', name: '演示企业', login: {
        name: '演示企业', clientId: mock.fixture.oauth.clientId, authorizeUrl: `${mock.origin}/oauth/authorize`, exchangeUrl: `${mock.origin}/oauth/token`, userinfoUrl: `${mock.origin}/oauth/userinfo`, userinfoMethod: 'post', subjectClaims: ['uid'], displayNameClaims: ['name'], employeeNumberClaim: 'employee_number', departmentClaim: 'department',
      }, directory: { provider: 'his', tokenUrl: `${mock.origin}/iam/auth/token`, personUrl: `${mock.origin}/hr/v2/projects/${mock.fixture.person.appId}/getBatchPersonInfo`, appId: mock.fixture.person.appId, tenantId: mock.fixture.person.tenantId, subjectClaim: 'uid', employeeNumberClaim: 'employee_number', displayNameClaim: 'cn_name', departmentClaims: ['depart1_name', 'depart2_name'], timeoutMs: 1000 } }
      const save = { action: 'save' as const, config, expectedRevision: 0, operationId: randomUUID() }
      checkpoint.equal((await call({ action: 'enterprise', input: save }, ordinary.accessToken)).status, 403)
      checkpoint.equal((await call({ action: 'enterprise', input: save })).status, 401)
      checkpoint.equal((await call({ action: 'enterprise', input: { ...save, operationId: '-'.repeat(36) } }, owner.accessToken)).status, 400)
      checkpoint.equal((await call({ action: 'enterprise', input: save }, owner.accessToken)).body.revision, 1)
      checkpoint.equal((await call({ action: 'enterprise', input: save }, owner.accessToken)).body.revision, 1, 'an identical replay does not apply configuration twice')
      checkpoint.equal((await call({ action: 'enterprise', input: { ...save, expectedRevision: 1 } }, owner.accessToken)).status, 409)
      checkpoint.equal((await call({ action: 'enterprise', input: { ...save, operationId: randomUUID() } }, owner.accessToken)).status, 409)
      checkpoint.equal((await call({ action: 'enterprise', input: { ...save, config: { ...config, secret: 'forbidden' }, operationId: randomUUID() } }, owner.accessToken)).status, 400)
      const state = (await call({ action: 'enterprise', input: { action: 'get' } }, owner.accessToken)).body
      checkpoint.equal(JSON.stringify(state).includes(mock.fixture.person.secret), false)
      checkpoint.deepEqual(state.credentials, { login: true, directory: true })
      checkpoint.equal((await call({ action: 'enterprise', input: { action: 'check', kind: 'login', expectedRevision: 1 } }, owner.accessToken)).body.outcome, 'configuration-ready')
      const checked = await call({ action: 'enterprise', input: { action: 'check', kind: 'directory', expectedRevision: 1, employeeNumber: '30010001' } }, owner.accessToken)
      checkpoint.equal(checked.body.outcome, 'passed'); checkpoint.equal(checked.body.employee.displayName, '张三')
      const group = (await groupCall({ action: 'create', name: '企业目录接入团队' }, owner.accessToken)).body
      const lookup = { action: 'employee', groupId: group.id, employeeNumber: '30010001' }
      checkpoint.equal((await groupCall(lookup, ordinary.accessToken)).status, 403)
      checkpoint.equal((await call({ action: 'employee.search', employeeNumber: '30010001' }, owner.accessToken)).status, 403, 'the provisioning peer cannot be fabricated at entry')
      const lookupResult = await groupCall(lookup, owner.accessToken)
      checkpoint.equal(lookupResult.status, 200, JSON.stringify(lookupResult.body))
      const person: EmployeeCandidate = lookupResult.body
      checkpoint.equal(person.employeeNumber, '30010001'); checkpoint.equal(person.enterpriseSubject, 'x30010001'); checkpoint.equal(person.id, undefined)
      checkpoint.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='x30010001'")).rows.length, 0, 'lookup creates no local account')
      checkpoint.equal((await groupCall({ ...lookup, employeeNumber: '300' }, owner.accessToken)).status, 404)
      const add = { action: 'add-employee', groupId: group.id, employeeNumber: person.employeeNumber, expectedSubject: person.enterpriseSubject, directoryRevision: person.directoryRevision, role: 'member' }
      checkpoint.equal((await groupCall({ ...add, expectedSubject: 'someone-else' }, owner.accessToken)).status, 409)
      checkpoint.equal((await groupCall({ ...add, role: 'owner' }, owner.accessToken)).status, 400)
      const added = await observed.run(() => groupCall(add, owner.accessToken)); checkpoint.equal(added.status, 200)
      const user = (await sql.query("SELECT id,password_hash,password_salt FROM account_access.users WHERE external_id='x30010001'")).rows[0]
      checkpoint.equal(user.password_hash, null); checkpoint.equal(user.password_salt, null)
      checkpoint.equal((await sql.query('SELECT user_id FROM account_access.sessions WHERE user_id=$1', [user.id])).rows.length, 0, 'preprovisioning grants no session')
      checkpoint.equal((await sql.query("SELECT actor_id,target_user_id FROM account_access.account_commits WHERE action='provision' ORDER BY revision LIMIT 1")).rows[0].actor_id, owner.userId)
      checkpoint.equal((await sql.query("SELECT target_user_id FROM account_access.account_commits WHERE action='provision' ORDER BY revision LIMIT 1")).rows[0].target_user_id, user.id)
      const projection = await readBusinessAccounts({ managementSnapshot: async componentId => {
        const response = await fetch(`${host.url}/components/${componentId}/snapshot`, { headers: { authorization: `Bearer ${options.token}` } })
        checkpoint.equal(response.status, 200); return response.json()
      } })
      checkpoint.equal(projection.commits!.records.find(commit => commit.action === 'provision')?.targetUserId, user.id, 'Control can read the actual account snapshot after preprovisioning')
      checkpoint.equal((await groupCall(add, owner.accessToken)).status, 409)
      checkpoint.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='x30010001'")).rows.length, 1)
      const members = (await groupCall({ action: 'members', groupId: group.id }, owner.accessToken)).body
      checkpoint.equal(members[0].id, user.id); checkpoint.equal(members[0].displayName, '张三'); checkpoint.equal(members[0].department, '平台研发部')
      checkpoint.deepEqual((await groupCall({ action: 'pending' }, owner.accessToken)).body.requests, [])
      checkpoint.equal(mock.requests.filter(request => request.path === '/iam/auth/token').length, 1, 'the application token is reused across lookups')

      const second = (await groupCall({ ...lookup, employeeNumber: '30010002' }, owner.accessToken)).body
      await sql.query("CREATE FUNCTION account_access.reject_provision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='provision' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$")
      await sql.query('CREATE TRIGGER reject_provision BEFORE INSERT ON account_access.account_commits FOR EACH ROW EXECUTE FUNCTION account_access.reject_provision()')
      checkpoint.equal((await groupCall({ ...add, employeeNumber: second.employeeNumber, expectedSubject: second.enterpriseSubject }, owner.accessToken)).status, 500)
      checkpoint.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='x30010002'")).rows.length, 0)
      await sql.query('DROP TRIGGER reject_provision ON account_access.account_commits'); await sql.query('DROP FUNCTION account_access.reject_provision()')

      const artifact = await packAccountAccess('1.2.0', join(root, 'client.json'))
      const clientModule = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['business.js']).toString('base64')}`)
      const ctx = new Context(); clients.push(ctx); setupTelemetry({ serviceName: 'enterprise-client' }).provide(ctx)
      await ctx.plugin(clientModule.default, { dataDir: join(root, 'client'), businessUrl: host.url })
      const account = ctx.get('account-access') as { call(input: unknown): Promise<any> }
      const started = await account.call({ action: 'oauth-login' })
      await (await fetch(started.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
      const completed = await account.call({ action: 'oauth-complete' })
      checkpoint.equal(completed.account.userId, user.id); checkpoint.equal(completed.registration, 'existing')
      const directoryUser = { id: user.id, username: 'x30010001' }
      checkpoint.deepEqual((await call({ action: 'users', query: '张三' }, owner.accessToken)).body, [directoryUser], 'display name search')
      checkpoint.deepEqual((await call({ action: 'users', query: '30010001' }, owner.accessToken)).body, [directoryUser], 'employee number search')
      checkpoint.deepEqual((await call({ action: 'users', query: 'X3001' }, owner.accessToken)).body, [directoryUser], 'account name search stays case-insensitive')
      checkpoint.deepEqual((await call({ action: 'users', query: '不存在的人' }, owner.accessToken)).body, [])
      checkpoint.equal((await account.call({ action: 'enterprise', input: { action: 'get' } })).canManage, false)
      checkpoint.equal((await call({ action: 'login', username: 'x30010001', password: 'mock-person-secret' })).status, 401)
      const loggedInGroups = await account.call({ action: 'invoke', componentId: 'team-groups-server', input: { action: 'list' } })
      checkpoint.equal(loggedInGroups[0].id, group.id)
      const secondGroup = (await groupCall({ action: 'create', name: '审批团队' }, owner.accessToken)).body
      await account.call({ action: 'invoke', componentId: 'team-groups-server', input: { action: 'request-join', groupId: secondGroup.id } })
      checkpoint.equal((await groupCall({ action: 'pending' }, owner.accessToken)).body.requests.length, 1)
      checkpoint.equal((await groupCall({ action: 'approve-join', groupId: secondGroup.id, userId: user.id }, owner.accessToken)).status, 200)
      const secondContext = new Context(); clients.push(secondContext); setupTelemetry({ serviceName: 'enterprise-second-client' }).provide(secondContext)
      await secondContext.plugin(clientModule.default, { dataDir: join(root, 'second-client'), businessUrl: host.url })
      const secondAccount = secondContext.get('account-access') as { call(input: unknown): Promise<any> }
      const firstLogin = await secondAccount.call({ action: 'oauth-login' }), selectPerson = new URL(firstLogin.authorizeUrl)
      selectPerson.searchParams.set('login_hint', 'x30010002')
      await (await fetch(selectPerson, { redirect: 'follow' })).arrayBuffer()
      const secondLoggedIn = await secondAccount.call({ action: 'oauth-complete' })
      checkpoint.equal(secondLoggedIn.registration, 'created')
      checkpoint.equal((await sql.query("SELECT employee_number FROM account_access.employee_profiles WHERE subject='x30010002'")).rows[0].employee_number, '30010002', 'first login obtains the employee number from the configured authenticated OAuth field')
      const pending = await secondAccount.call({ action: 'profile-get' })
      checkpoint.equal(pending.confirmationRequired, true); checkpoint.equal(pending.directoryConfigured, true); checkpoint.equal(pending.enterpriseIdentity, true); checkpoint.equal(pending.displayName, '李四'); checkpoint.equal(pending.department, '产品部')
      const localOnIntranet = (await call({ action: 'profile-get', confirmation: true }, owner.accessToken)).body
      checkpoint.equal(localOnIntranet.directoryConfigured, true); checkpoint.equal(localOnIntranet.enterpriseIdentity, false, 'a local account never qualifies for directory sync')
      mock.faults.personStatus = 503
      await checkpoint.rejects(secondAccount.call({ action: 'profile-sync' }), /企业人员目录请求失败 \(503\)/)
      mock.faults.personStatus = 200
      checkpoint.equal((await secondAccount.call({ action: 'profile-get' })).confirmationRequired, true, 'a failed sync changes nothing')
      checkpoint.equal((await sql.query('SELECT count(*) AS total FROM account_access.profile_changes WHERE user_id=$1', [secondLoggedIn.account.userId])).rows[0].total, '0', 'a failed sync writes no audit')
      mock.fixture.users.find(person => person.uid === 'x30010002')!.depart2_name = '产品二部'
      const synced = await secondAccount.call({ action: 'profile-sync' })
      checkpoint.equal(synced.displayName, '李四'); checkpoint.equal(synced.department, '产品二部', 'the leaf department level is stored'); checkpoint.equal(synced.employeeNumber, '30010002')
      checkpoint.deepEqual(synced.changes, ['department']); checkpoint.equal(synced.confirmationRequired, true, 'syncing never confirms on the member behalf')
      const confirmed = await secondAccount.call({ action: 'profile-confirm', displayName: '李四', department: '产品二部' })
      checkpoint.equal(confirmed.confirmationRequired, false); checkpoint.equal(confirmed.nameSource, 'enterprise')
      checkpoint.equal((await secondAccount.call({ action: 'profile-update', displayName: '李四丰' })).nameSource, 'user')
      checkpoint.equal((await secondAccount.call({ action: 'profile-update', displayName: '李四丰', department: '临时部门' })).department, '临时部门')
      const resynced = await secondAccount.call({ action: 'profile-sync' })
      checkpoint.equal(resynced.displayName, '李四丰', 'a name the member edited by hand is kept'); checkpoint.equal(resynced.department, '产品二部', 'the department follows the directory'); checkpoint.equal(resynced.nameSource, 'user'); checkpoint.equal(resynced.confirmationRequired, false)
      const preConfirmationKeysOnly = (row: Record<string, unknown>) => Object.keys(row).every(key => ['displayName', 'department', 'updatedAt'].includes(key))
      const secondRow = (await sql.query('SELECT profile, profile_confirmed_at, profile_name_source FROM account_access.users WHERE id=$1', [secondLoggedIn.account.userId])).rows[0]
      checkpoint.equal(preConfirmationKeysOnly(secondRow.profile), true, JSON.stringify(secondRow.profile))
      checkpoint.equal(secondRow.profile_confirmed_at instanceof Date, true); checkpoint.equal(secondRow.profile_name_source, 'user')
      const audit = (await sql.query('SELECT source,changes FROM account_access.profile_changes WHERE user_id=$1 ORDER BY changed_at', [secondLoggedIn.account.userId])).rows
      checkpoint.deepEqual(audit.map(row => row.source), ['enterprise-sync', 'first-confirm', 'user-edit', 'user-edit', 'enterprise-sync'])
      checkpoint.ok(typeof audit[1].changes.confirmedAt?.to === 'string' && audit[1].changes.confirmedAt.to.length > 0)
      checkpoint.deepEqual(audit[2].changes, { displayName: { from: '李四', to: '李四丰' } })
      checkpoint.deepEqual(audit[4].changes, { department: { from: '临时部门', to: '产品二部' } })
      const hisPerson = mock.fixture.users.find(person => person.uid === 'x30010001')!, originalName = hisPerson.cn_name, originalDepartment = hisPerson.depart1_name, originalEmployeeNumber = hisPerson.employee_number
      hisPerson.cn_name = `张\t三`; hisPerson.depart1_name = `平台\n研发部`
      const sanitizedC0 = await account.call({ action: 'profile-sync' })
      checkpoint.equal(sanitizedC0.displayName, '张三', 'embedded C0 control chars in HIS displayName are stripped before employee_profiles & users.profile writes')
      checkpoint.equal(sanitizedC0.department, '平台研发部', 'embedded C0 control chars in HIS department are stripped without triggering 502')
      hisPerson.employee_number = '30019999'
      const rotatedNumber = await account.call({ action: 'profile-sync' })
      checkpoint.equal(rotatedNumber.employeeNumber, '30019999', 'profile-sync updates employeeNumber from authoritative HIS directory for the same verified subject')
      hisPerson.employee_number = '30010002'
      await checkpoint.rejects(account.call({ action: 'profile-sync' }), /企业人员身份已关联其他账号/)
      hisPerson.employee_number = originalEmployeeNumber
      checkpoint.equal((await account.call({ action: 'profile-sync' })).employeeNumber, originalEmployeeNumber)
      await sql.query("UPDATE account_access.users SET profile = $2::jsonb, profile_confirmed_at = NULL, profile_name_source = NULL WHERE id = $1", [user.id, JSON.stringify({ displayName: '三哥', updatedAt: new Date().toISOString() })])
      const upgraded = await account.call({ action: 'profile-sync' })
      checkpoint.equal(upgraded.displayName, '三哥', 'pre-4.0.15 user-edited displayName with NULL profile_name_source is preserved on profile-sync')
      checkpoint.equal(upgraded.nameSource, 'user')
      await sql.query("UPDATE account_access.users SET profile = NULL, profile_confirmed_at = NULL, profile_name_source = NULL WHERE id = $1", [user.id])
      hisPerson.cn_name = `\u200b${'名'.repeat(127)}`; hisPerson.depart1_name = '部'.repeat(200)
      const normalized = await account.call({ action: 'profile-sync' })
      checkpoint.equal(normalized.displayName, '名'.repeat(64)); checkpoint.equal(normalized.department, '部'.repeat(128)); checkpoint.equal(normalized.nameSource, 'enterprise')
      checkpoint.equal((await account.call({ action: 'profile-get' })).displayName, '名'.repeat(64))
      hisPerson.cn_name = '\u200b\u200e'
      await checkpoint.rejects(account.call({ action: 'profile-sync' }), /无法作为展示名，未写入资料/)
      checkpoint.equal((await account.call({ action: 'profile-get' })).displayName, '名'.repeat(64))
      hisPerson.cn_name = originalName; hisPerson.depart1_name = originalDepartment
      checkpoint.equal((await account.call({ action: 'profile-sync' })).displayName, '张三')
      const syncedRow = (await sql.query('SELECT profile, profile_confirmed_at, profile_name_source FROM account_access.users WHERE id=$1', [user.id])).rows[0]
      checkpoint.equal(preConfirmationKeysOnly(syncedRow.profile), true); checkpoint.equal(syncedRow.profile_confirmed_at, null); checkpoint.equal(syncedRow.profile_name_source, 'enterprise')
      mock.faults.oauthNumericSubject = true
      const mismatched = await secondAccount.call({ action: 'oauth-login' })
      await (await fetch(mismatched.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
      await checkpoint.rejects(secondAccount.call({ action: 'oauth-complete' }), /企业人员身份已关联其他账号/)
      mock.faults.oauthNumericSubject = false
      checkpoint.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='30010001'")).rows.length, 0, 'different identity fields cannot silently create a numeric alias account')

      const sessionCount = Number((await sql.query('SELECT count(*) AS total FROM account_access.sessions')).rows[0].total)
      mock.faults.oauthDelayMs = 5000
      const slowLogin = await secondAccount.call({ action: 'oauth-login' })
      await (await fetch(slowLogin.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
      const slowStarted = Date.now()
      await checkpoint.rejects(secondAccount.call({ action: 'oauth-complete' }), /timeout|abort|超时/i)
      checkpoint.ok(Date.now() - slowStarted < 9800, 'the shared upstream deadline returns before the native client budget')
      mock.faults.oauthDelayMs = 0
      checkpoint.equal(Number((await sql.query('SELECT count(*) AS total FROM account_access.sessions')).rows[0].total), sessionCount, 'an expired login cannot issue a session')

      mock.faults.duplicate = true; checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 409); mock.faults.duplicate = false
      mock.faults.returnedEmployeeNumber = '99999999'; checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 503); mock.faults.returnedEmployeeNumber = ''
      mock.faults.personStatus = 503; checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 503); mock.faults.personStatus = 200
      mock.faults.malformed = true; checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 503); mock.faults.malformed = false
      mock.faults.delayMs = 1300; checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 503); mock.faults.delayMs = 0
      const next = await call({ action: 'enterprise', input: { action: 'save', config: { ...config, name: '更新后的企业' }, expectedRevision: 1, operationId: randomUUID() } }, owner.accessToken)
      checkpoint.equal(next.body.revision, 2)
      mock.fixture.person.secret = 'rotated-mock-secret'
      checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 503, 'a rejected application credential never falls back to cached person data')
      mock.fixture.person.secret = process.env.ICODE_ACCOUNT_DIRECTORY_SECRET!
      mock.faults.tokenExpiryAsString = true
      checkpoint.equal((await groupCall(lookup, owner.accessToken)).status, 200, 'HIS numeric-string token lifetimes follow the upstream contract')
      checkpoint.equal((await groupCall(add, owner.accessToken)).status, 409, 'stale directory revisions cannot enroll a cached identity')
      checkpoint.equal((await call({ action: 'enterprise', input: { action: 'save', config: { ...config, enterpriseId: 'other-enterprise' }, expectedRevision: 2, operationId: randomUUID() } }, owner.accessToken)).status, 409)
      await ctx.fiber.dispose(); clients.splice(clients.indexOf(ctx), 1)
      await host.close(); hosts.splice(hosts.indexOf(host), 1)
      host = await createBusinessHost(options); hosts.push(host)
      const secondSession = JSON.parse(await readFile(join(root, 'second-client', 'session.json'), 'utf8')).session as { accessToken: string }
      const persistedProfile = (await call({ action: 'profile-get', confirmation: true }, secondSession.accessToken)).body
      checkpoint.equal(persistedProfile.confirmationRequired, false, 'profile_confirmed_at survives host restart')
      checkpoint.equal(persistedProfile.nameSource, 'user', 'profile_name_source survives host restart')
      checkpoint.equal((await call({ action: 'enterprise', input: { action: 'get' } }, owner.accessToken)).body.revision, 2)
      checkpoint.equal((await groupCall({ action: 'members', groupId: group.id }, owner.accessToken)).body[0].id, user.id)
      checkpoint.equal(JSON.stringify(receiver.records).includes(mock.fixture.person.secret), false)
      checkpoint.equal(JSON.stringify(receiver.records).includes(mock.fixture.oauth.clientSecret), false)
      const beforeLegacy = (await call({ action: 'enterprise', input: { action: 'get' } }, owner.accessToken)).body
      const { departmentClaims: _list, ...directoryFields } = config.directory!
      const legacyDirectory = { ...directoryFields, departmentClaim: 'depart1_name' }
      checkpoint.equal((await call({ action: 'enterprise', input: { action: 'save', config: { ...config, directory: legacyDirectory }, expectedRevision: beforeLegacy.revision, operationId: randomUUID() } }, owner.accessToken)).status, 200)
      const legacyPerson: EmployeeCandidate = (await groupCall({ action: 'employee', groupId: group.id, employeeNumber: '30010001' }, owner.accessToken)).body
      checkpoint.equal(legacyPerson.department, '平台研发部')
      const storedDir = (await sql.query("SELECT config->'directory' AS directory FROM account_access.enterprise_identity")).rows[0].directory
      checkpoint.equal(storedDir.departmentClaim, 'depart1_name'); checkpoint.equal(storedDir.departmentClaims, undefined)
      const afterLegacy = (await call({ action: 'enterprise', input: { action: 'get' } }, owner.accessToken)).body
      checkpoint.equal(afterLegacy.config.directory.departmentClaim, 'depart1_name')
      for (const badDirectory of [{ ...legacyDirectory, departmentClaims: ['depart1_name'] }, directoryFields]) {
        checkpoint.equal((await call({ action: 'enterprise', input: { action: 'save', config: { ...config, directory: badDirectory }, expectedRevision: afterLegacy.revision, operationId: randomUUID() } }, owner.accessToken)).status, 400)
      }
    } finally {
      for (const client of clients) await client.fiber.dispose()
      for (const host of hosts) await host.close()
      await mock.close(); await receiver.close(); await sql.end(); await rm(root, { recursive: true, force: true })
      for (const [key,value] of Object.entries({ ICODE_ACCOUNT_OAUTH_SECRET: secrets.oauth, ICODE_ACCOUNT_DIRECTORY_SECRET: secrets.directory, ICODE_ACCOUNT_OAUTH_BROWSER: secrets.browser })) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    }
  })

})

flowTest('domain accounts join before first login and retain their UUID and role without a personnel directory', { category: 'business', timeout: 90_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'domain-members-'))
  const receiver = await telemetryReceiver(), mock = await startEnterpriseMock()
  mock.fixture.users.push(
    { uid: 'z00000001', employee_number: '00000001', cn_name: '新员工', person_mail: 'new@example.test', depart1_name: '研发部' },
    { uid: 'z00000002', employee_number: '00000002', cn_name: '企业员工\u200e\u0085', person_mail: 'rtl@example.test', depart1_name: '平台研发部\u200b\u200f' },
  )
  const previous = { secret: process.env.ICODE_ACCOUNT_OAUTH_SECRET, browser: process.env.ICODE_ACCOUNT_OAUTH_BROWSER }
  process.env.ICODE_ACCOUNT_OAUTH_SECRET = mock.fixture.oauth.clientSecret
  process.env.ICODE_ACCOUNT_OAUTH_BROWSER = 'off'
  const sql = new Pool({ connectionString: testPgOptions().url, max: 2 })
  const options = { dataDir: join(root, 'service'), token: 'domain-management', callToken: 'domain-call', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: receiver.url }
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  const clients: Context[] = []
  const observed = bindObservedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { committed: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  await observed.checkpoint('committed', async (check: Assertions) => {
    const post = async (path: string, body: unknown, token?: string) => {
      const headers = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
      const response = await fetch(`${host!.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    const call = (input: unknown, token?: string, id = 'account-access-server') => post(`/business/${id}/call`, { input }, token)
    const groupCall = (input: unknown, token: string) => call(input, token, 'team-groups-server')
    try {
      await resetPluginStores()
      host = await createBusinessHost(options)
      for (const [id, version, pack] of [['account-access-server','3.1.4',packAccountService], ['team-groups-server','2.0.4',packTeamGroupsService]] as const) {
        const file = join(root, `${id}.json`), artifact = await pack(version, file), bytes = await readFile(file)
        check.equal((await post('/components/apply', { release: { componentId: id, version, dependencies: artifact.dependencies, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', hostApi: artifact.hostApi }, artifact: bytes.toString('base64') }, options.token)).status, 200)
      }
      const owner = (await call({ action: 'register', username: 'domain-owner', password: 'domain-owner-password' })).body
      const ordinary = (await call({ action: 'register', username: 'domain-ordinary', password: 'domain-ordinary-password' })).body
      const pendingLocal = (await call({ action: 'profile-get', confirmation: true }, owner.accessToken)).body
      check.equal(pendingLocal.confirmationRequired, true); check.equal(pendingLocal.directoryConfigured, false); check.equal(pendingLocal.enterpriseIdentity, false)
      check.equal((await call({ action: 'profile-sync' })).status, 401)
      const refusedSync = await call({ action: 'profile-sync' }, owner.accessToken)
      check.equal(refusedSync.status, 409); check.ok(JSON.stringify(refusedSync.body).includes('企业人员目录尚未配置'))
      check.equal((await call({ action: 'profile-confirm', displayName: '  ' }, owner.accessToken)).status, 400)
      const confirmedLocal = (await call({ action: 'profile-confirm', displayName: '团队负责人', department: '', confirmation: true }, owner.accessToken)).body
      check.equal(confirmedLocal.confirmationRequired, false); check.equal(confirmedLocal.nameSource, 'user'); check.equal(confirmedLocal.displayName, '团队负责人')
      const editedLocal = (await call({ action: 'profile-update', displayName: '团队负责人', department: '研发效能部', confirmation: true }, owner.accessToken)).body
      check.equal(editedLocal.confirmationRequired, false, 'editing never clears the confirmation mark'); check.equal(editedLocal.nameSource, 'user'); check.equal(editedLocal.department, '研发效能部')
      const legacy = (await call({ action: 'register', username: 'domain-legacy', password: 'domain-legacy-password' })).body
      const legacyShape = (row: Record<string, unknown>) => Object.keys(row).every(key => ['userId', 'username', 'displayName', 'department', 'employeeNumber', 'updatedAt'].includes(key))
      check.equal(legacyShape((await call({ action: 'profile-get' }, legacy.accessToken)).body), true)
      const legacySaved = (await call({ action: 'profile-update', displayName: '旧端保存的姓名', department: '旧端部门' }, legacy.accessToken)).body
      check.equal(legacyShape(legacySaved), true); check.equal(legacySaved.displayName, '旧端保存的姓名'); check.equal(legacySaved.department, '旧端部门')
      check.equal((await call({ action: 'profile-get', confirmation: true }, legacy.accessToken)).body.confirmationRequired, false)
      check.equal((await call({ action: 'profile-get', confirmation: false }, legacy.accessToken)).status, 400)
      const legacyAudit = (await sql.query('SELECT source,changes FROM account_access.profile_changes WHERE user_id=$1', [legacy.userId])).rows
      check.deepEqual(legacyAudit.map(row => row.source), ['user-edit']); check.equal(typeof legacyAudit[0].changes.confirmedAt?.to, 'string')
      const legacyRow = (await sql.query('SELECT profile, profile_confirmed_at, profile_name_source FROM account_access.users WHERE id=$1', [legacy.userId])).rows[0]
      check.equal(Object.keys(legacyRow.profile).every(key => ['displayName', 'department', 'updatedAt'].includes(key)), true)
      check.equal(legacyRow.profile_confirmed_at instanceof Date, true); check.equal(legacyRow.profile_name_source, 'user')
      const localAudit = (await sql.query('SELECT source,changes FROM account_access.profile_changes WHERE user_id=$1 ORDER BY changed_at', [owner.userId])).rows
      check.deepEqual(localAudit.map(row => row.source), ['first-confirm', 'user-edit'])
      check.equal(typeof localAudit[0].changes.confirmedAt?.to, 'string')
      check.deepEqual(localAudit[1].changes, { department: { from: '', to: '研发效能部' } })
      check.equal((await sql.query('SELECT count(*) AS total FROM account_access.profile_changes WHERE user_id=$1', [ordinary.userId])).rows[0].total, '0')
      const group = (await groupCall({ action: 'create', name: '域账号预登记团队' }, owner.accessToken)).body
      const add = { action: 'add-domain-member', groupId: group.id, domainAccount: 'z00000001', enterpriseRevision: 0, role: 'admin' }
      check.equal((await groupCall(add, owner.accessToken)).status, 409, 'enterprise login must be configured before registration')
      const config: EnterpriseIdentityConfig = { enterpriseId: 'domain-enterprise', sourceId: 'domain-oauth', name: '企业', login: {
        name: '企业', clientId: mock.fixture.oauth.clientId, authorizeUrl: `${mock.origin}/oauth/authorize`, exchangeUrl: `${mock.origin}/oauth/token`, userinfoUrl: `${mock.origin}/oauth/userinfo`, userinfoMethod: 'post', subjectClaims: ['uid'], displayNameClaims: [],
      } }
      const configure = (identity: EnterpriseIdentityConfig) => post('/components/account-access-server/configure', { values: { enterpriseIdentity: JSON.stringify(identity) } }, options.token)
      check.equal((await configure(config)).status, 200)
      add.enterpriseRevision = 1
      check.equal((await groupCall(add, ordinary.accessToken)).status, 403)
      check.equal((await groupCall({ ...add, principal: { subject: owner.userId } }, ordinary.accessToken)).status, 400)
      check.equal((await call({ action: 'enterprise-account.ensure', domainAccount: 'z00000001' }, owner.accessToken)).status, 403)
      check.equal((await groupCall({ ...add, role: 'owner' }, owner.accessToken)).status, 400)
      for (const domainAccount of ['', 'ab', 'z00000001 ', 'z00000001@example.test', 'x'.repeat(65)]) check.equal((await groupCall({ ...add, domainAccount }, owner.accessToken)).status, 400)
      check.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id IS NOT NULL")).rows.length, 0, 'rejected calls cannot create enterprise accounts')
      check.equal((await groupCall({ ...add, domainAccount: 'domain-ordinary' }, owner.accessToken)).status, 409, 'local accounts cannot be claimed as enterprise identities')
      check.equal((await groupCall({ ...add, domainAccount: 'DOMAIN-ORDINARY' }, owner.accessToken)).status, 409, 'case changes cannot bypass a local username collision')
      check.equal((await configure({ ...config, sourceId: 'another-login-source' })).status, 200)
      check.equal((await groupCall(add, owner.accessToken)).status, 409, 'a form opened for one identity source cannot register under another source')
      check.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='z00000001'")).rows.length, 0)
      check.equal((await configure(config)).status, 200)
      add.enterpriseRevision = 3
      check.equal((await observed.run(() => groupCall(add, owner.accessToken))).status, 200)
      const concurrentGroup = (await groupCall({ action: 'create', name: '并发添加团队' }, owner.accessToken)).body
      const concurrentAdd = { ...add, groupId: concurrentGroup.id, domainAccount: 'concurrent-user' }
      const additions = await Promise.all([groupCall(concurrentAdd, owner.accessToken), groupCall(concurrentAdd, owner.accessToken)])
      check.deepEqual(additions.map(result => result.status).sort(), [200, 409])
      check.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='concurrent-user'")).rows.length, 1)
      const registered = (await sql.query("SELECT u.id,u.password_salt,u.password_hash,p.employee_number,p.display_name,p.authenticated_at FROM account_access.users u JOIN account_access.employee_profiles p ON p.user_id=u.id WHERE u.external_id='z00000001'")).rows
      check.equal(registered.length, 1)
      const user = registered[0]
      for (const key of ['password_salt','password_hash','employee_number','display_name','authenticated_at']) check.equal(user[key], null, key)
      check.equal((await sql.query('SELECT user_id FROM account_access.sessions WHERE user_id=$1', [user.id])).rows.length, 0)
      check.equal((await sql.query("SELECT actor_id FROM account_access.account_commits WHERE action='provision' AND target_user_id=$1 LIMIT 1", [user.id])).rows[0].actor_id, owner.userId)
      check.deepEqual((await groupCall({ action: 'members', groupId: group.id }, owner.accessToken)).body.map((member: any) => [member.id,member.username,member.role,member.employeeNumber]), [[user.id,'z00000001','admin','']])
      check.equal(mock.requests.length, 0, 'pre-registration calls neither OAuth nor HIS')
      await host.close(); host = await createBusinessHost(options)
      const artifact = await packAccountAccess('1.2.0', join(root, 'client.json'))
      const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['business.js']).toString('base64')}`)
      const login = async (uid = 'z00000001') => {
        const ctx = new Context(); clients.push(ctx); setupTelemetry({ serviceName: 'domain-client' }).provide(ctx)
        await ctx.plugin(module.default, { dataDir: join(root, `client-${clients.length}`), businessUrl: host!.url })
        const account = ctx.get('account-access') as { call(input: unknown): Promise<any> }
        const started = await account.call({ action: 'oauth-login' }), url = new URL(started.authorizeUrl); url.searchParams.set('login_hint', uid)
        await (await fetch(url, { redirect: 'follow' })).arrayBuffer()
        return { account, result: await account.call({ action: 'oauth-complete' }) }
      }
      const first = await login()
      check.equal(first.result.account.userId, user.id); check.equal(first.result.registration, 'existing')
      check.deepEqual((await first.account.call({ action: 'invoke', componentId: 'team-groups-server', input: { action: 'list' } })).map((team: any) => [team.id,team.myRole]), [[group.id,'admin']])
      check.equal((await sql.query('SELECT authenticated_at FROM account_access.employee_profiles WHERE user_id=$1', [user.id])).rows[0].authenticated_at instanceof Date, true)
      check.deepEqual(await first.account.call({ action: 'directory', input: { action: 'lookup-employees', userIds: [user.id, 'external-member'] } }), [{ id: user.id, username: 'z00000001', employeeNumber: '' }], 'non-UUID IDs remain unmatched without failing the lookup batch')
      check.equal((await call({ action: 'lookup-employees', userIds: [''] }, owner.accessToken)).status, 400)
      const withDirectory = { ...config, login: { ...config.login!, displayNameClaims: ['name'], employeeNumberClaim: 'employee_number', departmentClaim: 'department' }, directory: { provider: 'his' as const, tokenUrl: `${mock.origin}/iam/auth/token`, personUrl: `${mock.origin}/hr/v2/projects/${mock.fixture.person.appId}/getBatchPersonInfo`, appId: mock.fixture.person.appId, tenantId: mock.fixture.person.tenantId, subjectClaim: 'uid', employeeNumberClaim: 'employee_number', displayNameClaim: 'cn_name', departmentClaims: ['depart1_name'], timeoutMs: 1000 } }
      check.equal((await configure(withDirectory)).status, 200)
      check.equal((await groupCall({ ...add, domainAccount: 'stale-source-user' }, owner.accessToken)).status, 409, 'an open member form cannot register against a changed enterprise revision')
      check.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='stale-source-user'")).rows.length, 0)
      add.enterpriseRevision = 4
      mock.faults.personStatus = 503
      const returning = await login()
      check.equal(returning.result.account.userId, user.id)
      const members = (await groupCall({ action: 'members', groupId: group.id }, owner.accessToken)).body
      check.equal(members.length, 1); check.equal(members[0].role, 'admin'); check.equal(members[0].displayName, '新员工'); check.equal(members[0].employeeNumber, '00000001'); check.equal(members[0].department, '研发部')
      const customProfile = await returning.account.call({ action: 'profile-update', displayName: '自定义昵称', department: '' })
      check.equal(customProfile.displayName, '自定义昵称'); check.equal(customProfile.department, undefined)
      const afterCustomMembers = (await groupCall({ action: 'members', groupId: group.id }, owner.accessToken)).body
      check.equal(afterCustomMembers[0].displayName, '自定义昵称'); check.equal(afterCustomMembers[0].department, undefined)
      await login()
      const afterReloginMembers = (await groupCall({ action: 'members', groupId: group.id }, owner.accessToken)).body
      check.equal(afterReloginMembers[0].displayName, '自定义昵称', 'subsequent enterprise OAuth login preserves the user-edited nickname')
      check.equal(afterReloginMembers[0].department, undefined, 'subsequent enterprise OAuth login preserves an explicitly cleared department')
      const rtlLogin = await login('z00000002')
      check.equal(rtlLogin.result.registration, 'created')
      const rtlProfile = await rtlLogin.account.call({ action: 'profile-get' })
      check.equal(rtlProfile.displayName, '企业员工\u200e\u0085', 'profile-get admits upstream enterprise names containing RTL/C1 characters')
      check.equal(rtlProfile.department, '平台研发部\u200b\u200f', 'profile-get admits upstream enterprise departments containing invisible characters')
      check.equal(rtlProfile.employeeNumber, '00000002')
      check.equal(rtlProfile.updatedAt, undefined)
      const rtlSaved = await rtlLogin.account.call({ action: 'profile-update', displayName: '企业员工', department: '平台研发部' })
      check.equal(rtlSaved.displayName, '企业员工')
      check.equal(rtlSaved.department, '平台研发部')
      check.equal(typeof rtlSaved.updatedAt, 'string')
      check.equal(mock.requests.some(request => request.path.startsWith('/hr/') || request.path.startsWith('/iam/')), false, 'even a configured unavailable directory is outside the login path')
      check.equal((await sql.query("SELECT id FROM account_access.users WHERE external_id='z00000001'")).rows.length, 1)
      check.equal((await configure({ ...withDirectory, sourceId: 'other-source' })).status, 409, 'registered identities freeze their enterprise source')
      check.equal((await groupCall(add, owner.accessToken)).status, 409)
    } finally {
      for (const client of clients) await client.fiber.dispose()
      await host?.close(); await mock.close(); await receiver.close(); await sql.end(); await rm(root, { recursive: true, force: true })
      for (const [key,value] of Object.entries({ ICODE_ACCOUNT_OAUTH_SECRET: previous.secret, ICODE_ACCOUNT_OAUTH_BROWSER: previous.browser })) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    }
  })
})
