// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import assert from 'node:assert/strict'
import { testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createConnection } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { Pool } from 'pg'

const accountRows = async (query: string, params: unknown[] = []): Promise<any[]> => {
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  try { return (await admin.query(query, params)).rows } finally { await admin.end() }
}
const storedUsers = () => accountRows('SELECT id, username, external_id FROM account_access.users ORDER BY created_at, id')
import { Context } from '@deepseek-ai/cordis'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAccountAccess, packAccountService } from '../../../foundation/account-access/pack.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { browserOpenCommand, openBrowser, EnterpriseLoginFlow } from '../../../foundation/account-access/src/client/oauth.js'

import { browserOpenCommand as authBrowserCommand, openBrowser as openAuthBrowser } from '../../../foundation/auth-management/src/client/oauth2/browser.js'
import { build } from 'esbuild'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
const loadModule = (source: string) => importFixtureModule(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

const readBody = async (request: import('node:http').IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function fakeIdp(userinfo: Record<string, unknown> = { userId: 'c00000003', name: '测试用户' }) {
  const challenges = new Map<string, string>()
  let exchanges = 0
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/authorize') {
      challenges.set(url.searchParams.get('state') ?? '', url.searchParams.get('code_challenge') ?? '')
      response.writeHead(302, { location: `${url.searchParams.get('redirect_uri')}?code=auth-code-1&state=${encodeURIComponent(url.searchParams.get('state') ?? '')}` }).end()
      return
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      exchanges += 1
      const form = new URLSearchParams(await readBody(request))
      const verifier = form.get('code_verifier') ?? ''
      const matching = [...challenges.values()].includes(createHash('sha256').update(verifier).digest('base64url'))
      if (!matching || form.get('code') !== 'auth-code-1' || form.get('client_id') !== 'client-1' || form.get('client_secret') !== 'secret-1') {
        response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
        return
      }
      challenges.clear()
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'idp-access-1', expires_in: 3600 }))
      return
    }
    if (url.pathname === '/userinfo' && request.method === 'POST') {
      const body = JSON.parse(await readBody(request)) as { client_id?: string; access_token?: string }
      if (body.client_id !== 'client-1' || body.access_token !== 'idp-access-1') { response.writeHead(401).end(); return }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(userinfo))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    server, origin: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`,
    get exchanges() { return exchanges },
    stop: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

const waitFor = async (probe: () => Promise<boolean> | boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs
  while (!await probe()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('enterprise oauth login issues a platform session once and reuses the external identity on re-login', { category: 'unit', reason: 'Enterprise login behavior against in-process IdP and business-host fixtures; no runtime business flow is exercised.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-oauth-'))
  await resetPluginStores()
  const idp = await fakeIdp({ identity: { userId: 'c00000003' }, name: '测试用户' })
  const serviceData = join(root, 'service-data')
  const artifactFile = join(root, 'server-artifact.json')
  const artifact = await packAccountService(declaredVersions.components['account-access-server'], artifactFile)
  const bytes = await readFile(artifactFile)
  process.env.ICODE_ACCOUNT_OAUTH_SECRET = 'secret-1'
  process.env.ICODE_ACCOUNT_OAUTH_BROWSER = 'off'
  const host = await createBusinessHost({ dataDir: serviceData, token: 'management', callToken: 'call', authorizerComponentId: 'account-access-server', pg: testPgOptions() })
  const applied = await fetch(`${host.url}/components/apply`, {
    method: 'POST',
    headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
    body: JSON.stringify({
      release: { componentId: artifact.componentId, version: artifact.version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi },
      artifact: bytes.toString('base64'),
    }),
  })
  assert.equal(applied.status, 200, await applied.text())

  const clientArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'client-artifact.json'))
  const businessModule = await loadModule(clientArtifact.files['business.js']!)
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'account-oauth-test', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  await ctx.plugin(businessModule.default, { dataDir: join(root, 'client-data'), businessUrl: host.url })
  const account = ctx.get('account-access') as { call(input: unknown, callPlugin?: undefined, caller?: undefined, context?: import('../../../../framework/shared/plugin-contracts/calls.js').ClientPluginRequestContext): Promise<any> }
  const business = (input: unknown) => fetch(new URL('/business/account-access-server/call', host.url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
  })
  try {
    let methods = await account.call({ action: 'login-methods' }) as Array<{ id: string; kind: string }>
    assert.deepEqual(methods.map(method => method.id), ['local'])
    assert.equal((await business({ action: 'login-methods' })).status, 200)

    const serverConfigure = await fetch(new URL('/components/account-access-server/configure', host.url), {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ values: {
        name: 'UniPortal 企业登录', clientId: 'client-1',
        authorizeUrl: `${idp.origin}/authorize`, exchangeUrl: `${idp.origin}/token`, userinfoUrl: `${idp.origin}/userinfo`,
        userinfoMethod: 'post', callbackHost: 'localhost', scope: 'base.profile',
        subjectClaims: 'identity.userId, uid', displayNameClaims: 'name', employeeNumberClaim: 'identity.userId',
      } }),
    })
    assert.equal(serverConfigure.status, 200, await serverConfigure.text())
    methods = await account.call({ action: 'login-methods' }) as Array<{ id: string; kind: string }>
    assert.deepEqual(methods.map(method => method.id), ['local', 'oauth'])
    const remoteMethods = await account.call({ action: 'login-methods' }, undefined, undefined, { browserLocation: 'remote' })
    assert.equal(remoteMethods.find((method: { kind: string }) => method.kind === 'oauth2').browserMode, 'manual')
    const remote = await account.call({ action: 'oauth-login' }, undefined, undefined, { browserLocation: 'remote' })
    assert.equal(remote.browserMode, 'manual')
    assert.equal(remote.browserError, undefined, 'remote login must not invoke the local launcher, even when it is disabled')
    await account.call({ action: 'oauth-cancel' })

    const started = await account.call({ action: 'oauth-login' }) as { oauth: string; authorizeUrl: string; browserError?: string }
    assert.equal(started.oauth, 'authorizing')
    assert.match(started.authorizeUrl, /code_challenge_method=S256/)
    assert.match(started.authorizeUrl, /redirect_uri=http%3A%2F%2Flocalhost%3A\d+%2Fcallback/)
    assert.match(started.browserError ?? '', /ICODE_ACCOUNT_OAUTH_BROWSER=off/)
    await (await fetch(started.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
    await waitFor(async () => (await account.call({ action: 'status' }) as { oauth?: string }).oauth === 'awaiting-completion', 5_000)

    const cancelled = await account.call({ action: 'oauth-cancel' }) as { account: null }
    assert.equal(cancelled.account, null)
    assert.equal((await account.call({ action: 'status' }) as { oauth?: string }).oauth, undefined)
    await assert.rejects(account.call({ action: 'oauth-cancel' }), /no authorization flow is in progress/)
    const cancelledRestart = await account.call({ action: 'oauth-login' }) as { oauth: string; authorizeUrl: string }
    assert.equal(cancelledRestart.oauth, 'authorizing')
    assert.notEqual(cancelledRestart.authorizeUrl, started.authorizeUrl)
    await account.call({ action: 'oauth-cancel' })

    const relaunched = await account.call({ action: 'oauth-login' }) as { oauth: string; authorizeUrl: string }
    await (await fetch(relaunched.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
    await waitFor(async () => (await account.call({ action: 'status' }) as { oauth?: string }).oauth === 'awaiting-completion', 5_000)

    const completed = await account.call({ action: 'oauth-complete' }) as { account: { userId: string; username: string }; registration: 'created' | 'existing' }
    assert.equal(completed.account.username, 'c00000003')
    assert.equal(completed.registration, 'created')
    await waitFor(() => records.some(record => record.name === 'account.session.saved'), 5_000)
    const saved = records.filter(record => record.name === 'account.session.saved')
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0].attributes, { action: 'oauth-complete', authenticated: true })
    assert.ok(!JSON.stringify(records).includes('auth-code-1'), 'authorization codes must not appear in telemetry')
    assert.ok(!JSON.stringify(records).includes('secret-1'), 'the client secret must not appear in telemetry')
    const status = await account.call({ action: 'status' }) as { account: { userId: string; username: string } | null; oauth?: string }
    assert.equal(status.account?.username, 'c00000003')
    assert.equal(status.oauth, undefined)
    assert.equal(idp.exchanges, 1)
    assert.equal((await account.call({ action: 'invoke', componentId: 'account-access-server', input: { action: 'status' } })).username, 'c00000003')

    assert.deepEqual(await account.call({ action: 'directory', input: { action: 'employee', employeeNumber: 'c00000003' } }), [{ id: completed.account.userId, username: 'c00000003', employeeNumber: 'c00000003', displayName: '测试用户' }])
    assert.deepEqual(await account.call({ action: 'directory', input: { action: 'employee', employeeNumber: 'c008' } }), [], 'employee lookup never picks a partial account match')
    assert.deepEqual(await account.call({ action: 'directory', input: { action: 'employee', employeeNumber: 'C00000003' } }), [], 'employee identifiers preserve case')
    assert.deepEqual(await account.call({ action: 'directory', input: { action: 'lookup-employees', userIds: [completed.account.userId] } }), [{ id: completed.account.userId, username: 'c00000003', employeeNumber: 'c00000003', displayName: '测试用户' }])

    await accountRows("UPDATE account_access.users SET username='directory-alias' WHERE id=$1", [completed.account.userId])
    assert.deepEqual(await account.call({ action: 'directory', input: { action: 'employee', employeeNumber: 'c00000003' } }), [{ id: completed.account.userId, username: 'directory-alias', employeeNumber: 'c00000003', displayName: '测试用户' }], 'enterprise employee numbers come from the external identity, independently of display account names')
    assert.deepEqual(await account.call({ action: 'directory', input: { action: 'employee', employeeNumber: 'directory-alias' } }), [], 'an enterprise account name never substitutes for its employee number')
    await accountRows("UPDATE account_access.users SET username='c00000003' WHERE id=$1", [completed.account.userId])

    await account.call({ action: 'logout' })
    const restarted = await account.call({ action: 'oauth-login' }) as { authorizeUrl: string }
    await (await fetch(restarted.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
    await waitFor(async () => (await account.call({ action: 'status' }) as { oauth?: string }).oauth === 'awaiting-completion', 5_000)
    const again = await account.call({ action: 'oauth-complete' }) as { account: { userId: string }; registration: 'created' | 'existing' }
    assert.equal(again.account.userId, completed.account.userId)
    assert.equal(again.registration, 'existing')

    assert.equal((await business({ action: 'issue-device-claim', nodeId: '00000000-0000-0000-0000-000000000000' })).status, 401)
    assert.equal((await business({ action: 'users' })).status, 401)
    assert.equal((await business({ action: 'employee', employeeNumber: 'c00000003' })).status, 401)
    assert.equal((await business({ action: 'lookup-employees', userIds: [completed.account.userId] })).status, 401)

    const snapshot = await (await fetch(new URL('/components/account-access-server/snapshot', host.url), { headers: { authorization: 'Bearer management' } })).json() as { users: Array<{ id: string; username: string }> }
    assert.deepEqual(snapshot.users.map(user => user.username), ['c00000003'], 'one external identity, no duplicates')
  } finally {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    await host.close()
    await idp.stop()
    delete process.env.ICODE_ACCOUNT_OAUTH_SECRET
    delete process.env.ICODE_ACCOUNT_OAUTH_BROWSER
    await rm(root, { recursive: true, force: true })
  }
})

test('enterprise login refuses to link an identity whose username collides with a local account', { category: 'unit', reason: 'Enterprise login behavior against in-process IdP and business-host fixtures; no runtime business flow is exercised.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-collision-'))
  await resetPluginStores()
  const idp = await fakeIdp()
  const serviceData = join(root, 'service-data')
  const artifactFile = join(root, 'server-artifact.json')
  const artifact = await packAccountService(declaredVersions.components['account-access-server'], artifactFile)
  const bytes = await readFile(artifactFile)
  process.env.ICODE_ACCOUNT_OAUTH_SECRET = 'secret-1'
  process.env.ICODE_ACCOUNT_OAUTH_BROWSER = 'off'
  const storeFile = join(serviceData, 'plugins/account-access-server/data/accounts.json')
  const options = { dataDir: serviceData, token: 'management', callToken: 'call', authorizerComponentId: 'account-access-server', pg: testPgOptions() }
  let host = await createBusinessHost(options)
  const applied = await fetch(`${host.url}/components/apply`, {
    method: 'POST',
    headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
    body: JSON.stringify({
      release: { componentId: artifact.componentId, version: artifact.version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi },
      artifact: bytes.toString('base64'),
    }),
  })
  assert.equal(applied.status, 200, await applied.text())
  const clientArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'client-artifact.json'))
  const businessModule = await loadModule(clientArtifact.files['business.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'account-collision-test', emit: () => {} })
  telemetry.provide(ctx)
  await ctx.plugin(businessModule.default, { dataDir: join(root, 'client-data'), businessUrl: host.url })
  const account = ctx.get('account-access') as { call(input: unknown): Promise<any> }
  const business = (input: unknown) => fetch(new URL('/business/account-access-server/call', host.url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
  })
  try {
    assert.equal((await business({ action: 'register', username: 'c00000003', password: 'local-pass-123' })).status, 200)
    const serverConfigure = await fetch(new URL('/components/account-access-server/configure', host.url), {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ values: {
        name: 'UniPortal 企业登录', clientId: 'client-1',
        authorizeUrl: `${idp.origin}/authorize`, exchangeUrl: `${idp.origin}/token`, userinfoUrl: `${idp.origin}/userinfo`,
        userinfoMethod: 'post', callbackHost: 'localhost', scope: 'base.profile',
        subjectClaims: 'userId, uid', displayNameClaims: 'name',
      } }),
    })
    assert.equal(serverConfigure.status, 200, await serverConfigure.text())
    const started = await account.call({ action: 'oauth-login' }) as { authorizeUrl: string }
    await (await fetch(started.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
    await waitFor(async () => (await account.call({ action: 'status' }) as { oauth?: string }).oauth === 'awaiting-completion', 5_000)
    await assert.rejects(() => account.call({ action: 'oauth-complete' }), /business request failed \(409\)/)
    const stored = await storedUsers()
    assert.equal(stored.length, 1, 'a rejected link must not add an external identity')
    assert.equal(stored[0].username, 'c00000003')
    assert.equal(stored[0].external_id, null)
    await host.close()
    host = await createBusinessHost(options)
    assert.equal((await business({ action: 'login', username: 'c00000003', password: 'local-pass-123' })).status, 200, 'the local account keeps working after the rejected link')
  } finally {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    await host.close()
    await idp.stop()
    delete process.env.ICODE_ACCOUNT_OAUTH_SECRET
    delete process.env.ICODE_ACCOUNT_OAUTH_BROWSER
    await rm(root, { recursive: true, force: true })
  }
})

test('check-registration answers anonymous existence probes for the external identity around an enterprise login', { category: 'unit', reason: 'Existence-probe behavior against in-process IdP and business-host fixtures; no runtime business flow is exercised.', timeout: 30_000 }, async () => {
  const exampleUserinfo = { globalUserID: '100000000000003', tenantId: '11111111111111111111111111111111', uid: 'c00000003', uuid: 'uuid~YzAwMDAwMDAz' }
  const root = await mkdtemp(join(tmpdir(), 'icode-account-probe-'))
  await resetPluginStores()
  const idp = await fakeIdp(exampleUserinfo)
  const serviceData = join(root, 'service-data')
  const artifactFile = join(root, 'server-artifact.json')
  const artifact = await packAccountService(declaredVersions.components['account-access-server'], artifactFile)
  const bytes = await readFile(artifactFile)
  process.env.ICODE_ACCOUNT_OAUTH_SECRET = 'secret-1'
  process.env.ICODE_ACCOUNT_OAUTH_BROWSER = 'off'
  const host = await createBusinessHost({ dataDir: serviceData, token: 'management', callToken: 'call', authorizerComponentId: 'account-access-server', pg: testPgOptions() })
  const applied = await fetch(`${host.url}/components/apply`, {
    method: 'POST',
    headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
    body: JSON.stringify({
      release: { componentId: artifact.componentId, version: artifact.version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi },
      artifact: bytes.toString('base64'),
    }),
  })
  assert.equal(applied.status, 200, await applied.text())
  const business = (input: unknown) => fetch(new URL('/business/account-access-server/call', host.url), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }),
  })
  const probe = async (input: unknown) => {
    const response = await business(input)
    return { status: response.status, body: response.status === 200 ? await response.json() as Record<string, unknown> : undefined }
  }
  try {
    const serverConfigure = await fetch(new URL('/components/account-access-server/configure', host.url), {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ values: {
        name: 'UniPortal 企业登录', clientId: 'client-1',
        authorizeUrl: `${idp.origin}/authorize`, exchangeUrl: `${idp.origin}/token`, userinfoUrl: `${idp.origin}/userinfo`,
        userinfoMethod: 'post', subjectClaims: 'uid', displayNameClaims: 'name',
      } }),
    })
    assert.equal(serverConfigure.status, 200, await serverConfigure.text())
    const config = await (await business({ action: 'oauth-config' })).json() as { subjectClaims: string[] }
    assert.deepEqual(config.subjectClaims, ['uid'])

    const unknown = await probe({ action: 'check-registration', externalId: 'c00000003' })
    assert.equal(unknown.status, 200)
    assert.deepEqual(unknown.body, { registered: false })
    assert.equal((await probe({ action: 'check-registration', externalId: 'ab' })).status, 400)
    assert.equal((await probe({ action: 'check-registration', externalId: 'x'.repeat(129) })).status, 400)
    assert.equal((await probe({ action: 'check-registration' })).status, 400)
    assert.equal((await business({ action: 'register', username: 'local-user-1', password: 'local-pass-123' })).status, 200)
    assert.deepEqual((await probe({ action: 'check-registration', externalId: 'local-user-1' })).body, { registered: false })

    const clientArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'client-artifact.json'))
    const businessModule = await loadModule(clientArtifact.files['business.js']!)
    const ctx = new Context()
    const telemetry = setupTelemetry({ serviceName: 'account-probe-test', emit: () => {} })
    telemetry.provide(ctx)
    await ctx.plugin(businessModule.default, { dataDir: join(root, 'client-data'), businessUrl: host.url })
    const account = ctx.get('account-access') as { call(input: unknown): Promise<any> }
    try {
      assert.deepEqual(await account.call({ action: 'check-registration', externalId: 'c00000003' }), { registered: false })
      const started = await account.call({ action: 'oauth-login' }) as { authorizeUrl: string }
      await (await fetch(started.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
      await waitFor(async () => (await account.call({ action: 'status' }) as { oauth?: string }).oauth === 'awaiting-completion', 5_000)
      const completed = await account.call({ action: 'oauth-complete' }) as { account: { userId: string; username: string } }
      assert.equal(completed.account.username, 'c00000003')
      assert.deepEqual(await account.call({ action: 'check-registration', externalId: 'c00000003' }), { registered: true })
    } finally {
      await ctx.fiber.dispose()
      await telemetry.shutdown()
    }
    const linked = (await storedUsers()).find(user => user.external_id !== null)
    assert.equal(linked?.external_id, 'c00000003')

    assert.deepEqual((await probe({ action: 'check-registration', externalId: 'c00000003' })).body, { registered: true })
    assert.deepEqual((await probe({ action: 'check-registration', externalId: 'C00000003' })).body, { registered: false })
  } finally {
    await host.close()
    await idp.stop()
    delete process.env.ICODE_ACCOUNT_OAUTH_SECRET
    delete process.env.ICODE_ACCOUNT_OAUTH_BROWSER
    await rm(root, { recursive: true, force: true })
  }
})

test('an invalid oauth registration outcome from the service fails explicitly instead of folding into existing', { category: 'unit', reason: 'The exchange registration branch distinguishes a missing field (rolling-upgrade compatibility with older services) from an invalid value (protocol error): an unknown value must fail explicitly and never silently treat the identity as returning.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-registration-'))
  const idp = await fakeIdp()
  process.env.ICODE_ACCOUNT_OAUTH_SECRET = 'secret-1'
  process.env.ICODE_ACCOUNT_OAUTH_BROWSER = 'off'
  const service = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/business/account-access-server/call' && request.method === 'POST') {
      const { input } = JSON.parse(await readBody(request)) as { input: { action: string } }
      if (input.action === 'oauth-config') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          name: 'UniPortal 企业登录', clientId: 'client-1',
          authorizeUrl: `${idp.origin}/authorize`, exchangeUrl: `${idp.origin}/token`, userinfoUrl: `${idp.origin}/userinfo`,
          userinfoMethod: 'post', callbackHost: 'localhost', scope: 'base.profile',
          subjectClaims: ['uid'], displayNameClaims: 'name',
        }))
        return
      }
      if (input.action === 'oauth-exchange') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          userId: 'user-1', accessToken: 'a'.repeat(43), refreshToken: 'b'.repeat(43), registration: 'unknown',
        }))
        return
      }
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unexpected action' }))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve))
  const serviceUrl = `http://127.0.0.1:${(service.address() as import('node:net').AddressInfo).port}`
  const clientArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'client-artifact.json'))
  const businessModule = await loadModule(clientArtifact.files['business.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'account-registration-test', emit: () => {} })
  telemetry.provide(ctx)
  await ctx.plugin(businessModule.default, { dataDir: join(root, 'client-data'), businessUrl: serviceUrl })
  const account = ctx.get('account-access') as { call(input: unknown): Promise<any> }
  try {
    const started = await account.call({ action: 'oauth-login' }) as { authorizeUrl: string }
    await (await fetch(started.authorizeUrl, { redirect: 'follow' })).arrayBuffer()
    await waitFor(async () => (await account.call({ action: 'status' }) as { oauth?: string }).oauth === 'awaiting-completion', 5_000)
    await assert.rejects(account.call({ action: 'oauth-complete' }), /invalid oauth registration outcome/)
  } finally {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    await new Promise<void>(resolve => service.close(() => resolve()))
    await idp.stop()
    delete process.env.ICODE_ACCOUNT_OAUTH_SECRET
    delete process.env.ICODE_ACCOUNT_OAUTH_BROWSER
    await rm(root, { recursive: true, force: true })
  }
})

test('a timed-out enterprise login flow releases its loopback listener', { category: 'unit', reason: 'Enterprise login behavior against in-process IdP and business-host fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const flow = new EnterpriseLoginFlow({ openBrowser: async () => {}, timeoutMs: 150 })
  try {
    const started = await flow.start({ authorizeUrl: 'https://idp.example.com/authorize', clientId: 'client-1' })
    const port = new URL(new URL(started.authorizeUrl).searchParams.get('redirect_uri')!).port
    const deadline = Date.now() + 3_000
    for (;;) {
      try { await fetch(`http://127.0.0.1:${port}/probe`) } catch { break }
      if (Date.now() > deadline) assert.fail('the loopback listener still answers after the flow failed')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.throws(() => flow.consume(), /authorization failed: authorization timed out/)
  } finally {
    flow.abort()
  }
})

test('a settled enterprise login flow residue is cleared so the user can authorize again', { category: 'unit', reason: 'Enterprise login residue behavior against in-process loopback fixtures; no runtime business flow is exercised. Production deadlock: a failed or abandoned flow blocked every later start until restart.', timeout: 20_000 }, async () => {
  const flow = new EnterpriseLoginFlow({ openBrowser: async () => {}, timeoutMs: 150 })
  try {
    const config = { authorizeUrl: 'https://idp.example.com/authorize', clientId: 'client-1' }
    const first = await flow.start(config)
    await assert.rejects(() => flow.start(config), /login already in progress/)
    const firstPort = new URL(new URL(first.authorizeUrl).searchParams.get('redirect_uri')!).port
    const deadline = Date.now() + 3_000
    for (;;) {
      try { await fetch(`http://127.0.0.1:${firstPort}/probe`) } catch { break }
      if (Date.now() > deadline) assert.fail('the loopback listener still answers after the flow failed')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const second = await flow.start(config)
    assert.notEqual(new URL(second.authorizeUrl).searchParams.get('state'), new URL(first.authorizeUrl).searchParams.get('state'))
    const secondRedirect = new URL(new URL(second.authorizeUrl).searchParams.get('redirect_uri')!)
    const secondState = new URL(second.authorizeUrl).searchParams.get('state')!
    const callback = await fetch(`http://127.0.0.1:${secondRedirect.port}/callback?code=code-2&state=${secondState}`)
    assert.equal(callback.status, 200)
    await callback.text()
    const third = await flow.start(config)
    assert.notEqual(new URL(third.authorizeUrl).searchParams.get('state'), secondState)
  } finally {
    flow.abort()
  }
})

test('fixed OAuth callback closes preconnected browser sockets before the next login', {
  category: 'unit', reason: 'Reproduces Windows Edge connecting before sending HTTP and verifies that fixed-port reuse never reaches the previous callback listener.',
  timeout: 20_000,
}, async () => {
  const occupied = createServer().listen(0, '127.0.0.1')
  await once(occupied, 'listening')
  const port = (occupied.address() as { port: number }).port
  const flow = new EnterpriseLoginFlow({ callbackPort: port, openBrowser: async () => assert.fail('remote authorization must open in the visitor browser') })
  const config = { authorizeUrl: 'https://idp.example.com/authorize', clientId: 'client-1', callbackHost: 'localhost' as const }
  try {
    await assert.rejects(flow.start(config, 'manual'), error => error instanceof Error && /127.0.0.1:.*already in use/.test(error.message) && (error as NodeJS.ErrnoException).code === 'EADDRINUSE')
    await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()))
    for (let attempt = 1; attempt <= 2; attempt++) {
      const started = await flow.start(config, 'manual')
      const authorize = new URL(started.authorizeUrl)
      const callback = authorize.searchParams.get('redirect_uri')
      assert.equal(callback, `http://localhost:${port}/callback`)
      assert.equal(started.browserMode, 'manual')
      assert.equal(started.browserError, undefined)
      const idle = createConnection({ host: '127.0.0.1', port })
      try {
        await once(idle, 'connect')
        const requestUrl = `http://127.0.0.1:${port}/callback`
        const rejected = await fetch(`${requestUrl}?error=access_denied&state=wrong`)
        assert.equal(rejected.status, 400)
        await rejected.text()
        assert.equal(flow.phase(), 'authorizing')
        const accepted = await fetch(`${requestUrl}?code=code-${attempt}&state=${authorize.searchParams.get('state')!}`)
        assert.equal(accepted.status, 200)
        assert.equal(accepted.headers.get('connection'), 'close')
        await accepted.text()
        const idleClosed = once(idle, 'close', { signal: AbortSignal.timeout(2_000) })
        assert.equal(flow.consume().code, `code-${attempt}`)
        await idleClosed
      } finally { idle.destroy() }
    }
  } finally { flow.abort(); if (occupied.listening) occupied.close() }
})

test('a fixed callback port retains automatic local browser login', {
  category: 'unit', reason: 'Uses the real loopback listener and browser-launch seam; fixed port configuration alone must never select the remote browser path.',
}, async () => {
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = (reserve.address() as { port: number }).port
  await new Promise<void>(resolve => reserve.close(() => resolve()))
  const opened: string[] = []
  const flow = new EnterpriseLoginFlow({ callbackPort: port, openBrowser: async url => { opened.push(url) } })
  try {
    const result = await flow.start({ authorizeUrl: 'https://idp.example.com/authorize', clientId: 'local' })
    assert.equal(result.browserMode, undefined)
    assert.deepEqual(opened, [result.authorizeUrl])
    assert.equal(new URL(result.authorizeUrl).searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/callback`)
  } finally { flow.abort() }
})

test('oauth browser launcher keeps the full authorize URL intact on Windows command lines', { category: 'unit', reason: 'Pure command-line construction; the cmd /c start ampersand truncation (UniPortal E_10001) must stay pinned.', timeout: 10_000 }, async () => {
  const url = 'https://idp.example.com/authorize?client_id=com.huawei.eth&redirect_uri=http://localhost:51234/callback&state=abc'
  const windows = browserOpenCommand(url, 'win32', 'C:/Windows')
  assert.equal(windows.command, join('C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'))
  assert.equal(windows.args.at(-1), `$ErrorActionPreference='Stop'; Start-Process '${url}'`)
  assert.deepEqual(browserOpenCommand(url, 'darwin'), { command: 'open', args: [url] })
  assert.deepEqual(browserOpenCommand(url, 'linux'), { command: 'xdg-open', args: [url] })
  assert.equal(browserOpenCommand(`https://idp.example.com/?state='x'&a=1`, 'win32', 'C:/Windows').args.at(-1), `$ErrorActionPreference='Stop'; Start-Process 'https://idp.example.com/?state=''x''&a=1'`)
})

test('account-access: the Windows browser launcher keeps the authorize URL intact as one quoted argument', { category: 'unit', reason: 'Pure per-platform browser command selection; no runtime business flow is exercised.' }, () => {
  const url = 'https://idp.example.com/authorize?client_id=a&redirect_uri=http%3A%2F%2Flocalhost%3A8788%2Fcallback&state=s&scope=base.profile'
  const windows = browserOpenCommand(url, 'win32', 'C:/Windows')
  assert.ok(!windows.command.includes('cmd'), 'cmd /c start splits the URL at & and drops redirect_uri')
  assert.ok(windows.command.endsWith(join('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')))
  assert.deepEqual(windows.args, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Start-Process '${url}'`])
  assert.deepEqual(browserOpenCommand(url, 'darwin'), { command: 'open', args: [url] })
  assert.deepEqual(browserOpenCommand(url, 'linux'), { command: 'xdg-open', args: [url] })
  assert.throws(() => browserOpenCommand(url, 'win32', ''), /SystemRoot/)
})

test('OAuth browser launchers resolve the Windows environment inside plugin workers', { category: 'unit', reason: 'Bundled production command builders run in real Worker environment copies, including missing and conflicting system roots.' }, async () => {
  const bundle = await build({
    stdin: { contents: `import {parentPort} from 'node:worker_threads';
      import {browserOpenCommand as account} from './business/foundation/account-access/src/client/oauth.ts';
      import {browserOpenCommand as auth} from './business/foundation/auth-management/src/client/oauth2/browser.ts';
      parentPort.postMessage([account, auth].map(command => { try { return command('https://idp.example/authorize', 'win32') } catch(error) { return {error:error.message} } }));`, resolveDir: process.cwd() },
    bundle: true, write: false, format: 'esm', platform: 'node',
  })
  for (const environment of [{ SYSTEMROOT: 'D:/Windows Custom' }, {}, { SystemRoot: 'C:/Windows', SYSTEMROOT: 'D:/Windows' }]) {
    const worker = new Worker(new URL(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`), { env: environment, execArgv: [] })
    try {
      const [results] = await once(worker, 'message')
      assert.equal(results.length, 2)
      for (const result of results) {
        if ('SystemRoot' in environment) assert.match(result.error, /conflicting SystemRoot/)
        else if ('SYSTEMROOT' in environment) assert.equal(result.command, join(environment.SYSTEMROOT!, 'System32/WindowsPowerShell/v1.0/powershell.exe'))
        else assert.match(result.error, /SystemRoot is required/)
      }
    } finally { await worker.terminate() }
  }
})

test('OAuth browser launchers wait for execution and surface process failures', { category: 'unit', reason: 'Production launchers receive real child processes through the spawn seam; failures must reject instead of resolving on spawn.', timeout: 20_000 }, async () => {
  const url = "https://idp.example/a'b?redirect_uri=http%3A%2F%2Flocalhost%2Fcallback&state=s"
  for (const [launch, commandFor] of [[openBrowser, browserOpenCommand], [openAuthBrowser, authBrowserCommand]] as const) {
    let invoked = false
    await assert.rejects(launch(url, {
      platform: 'win32', systemRoot: 'D:/Windows Custom',
      spawn(command, args, options) {
        invoked = true
        assert.equal(command, join('D:/Windows Custom', 'System32/WindowsPowerShell/v1.0/powershell.exe'))
        assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Start-Process 'https://idp.example/a''b?redirect_uri=http%3A%2F%2Flocalhost%2Fcallback&state=s'`])
        assert.equal(options.windowsHide, true)
        return spawn(process.execPath, ['-e', "process.stderr.write('fixture browser launch rejected'); process.exitCode=23"], options)
      },
    }), /23.*fixture browser launch rejected/)
    assert.equal(invoked, true)
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      await launch(url, { platform, systemRoot: 'D:/Windows Custom', spawn(command, args, options) {
        assert.deepEqual({command, args}, commandFor(url, platform, 'D:/Windows Custom'))
        return spawn(process.execPath, ['-e', 'process.exitCode=0'], options)
      } })
    }
    await assert.rejects(launch(url, { platform: 'linux', spawn(_command, _args, options) {
      return spawn(join(tmpdir(), 'icode-missing-browser-pr257', 'missing'), [], options)
    } }), /ENOENT/)
    const rejected = launch(url, { platform: 'win32', systemRoot: '' })
    assert.ok(rejected instanceof Promise)
    await assert.rejects(rejected, /SystemRoot is required/)
    assert.deepEqual(commandFor(url, 'darwin'), { command: 'open', args: [url] })
  }
})


test('account-access: manual OAuth link preserves callback parameters after automatic launch failure', { category: 'unit', reason: 'Chromium mounts the shipped plugin UI and clicks the manual link against an IdP that checks the decoded callback and state.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-oauth-link-'))
  const artifact = await packAccountAccess('1.0.0', join(root, 'artifact.json'))
  const observation = await build({ stdin: { contents: "export { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.ts'", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' })
  let authorizing = false
  const callback = 'http://127.0.0.1:8788/callback'
  const state = "state&\"quoted'"
  let authorizeUrl = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1')
    if (url.pathname === '/observation.js') { response.setHeader('content-type', 'text/javascript'); response.end(observation.outputFiles[0]!.text); return }
    if (url.pathname === '/ui.js') { response.setHeader('content-type', 'text/javascript'); response.end(artifact.files['ui.js']); return }
    if (url.pathname === '/app.js') { response.setHeader('content-type', 'text/javascript'); response.end(`import { browserObservation as hostObservation } from '/observation.js';
import { mount } from '/ui.js';
mount(document.querySelector('main'),{observation:hostObservation,signal:new AbortController().signal,setDirty(){},reportError(){},contributionId:'fixture',preview:false});`); return }
    if (url.pathname.startsWith('/authorize')) {
      response.statusCode = url.searchParams.get('redirect_uri') === callback && url.searchParams.get('state') === state ? 200 : 400
      response.end(response.statusCode === 200 ? 'IdP accepted authorization parameters' : 'invalid callback or state')
      return
    }
    if (url.pathname === '/api/bundles/account-access/call') {
      const command = JSON.parse(await readBody(request))
      let result: unknown
      if (command.action === 'login-methods') result = [{id:'oauth',kind:'oauth2',name:'Enterprise'}]
      else if (command.action === 'oauth-login') { authorizing = true; result = {oauth:'authorizing',authorizeUrl,browserError:'fixture launch failed'} }
      else result = {account:null,...(authorizing ? {oauth:'authorizing'} : {})}
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({result})); return
    }
    response.setHeader('content-type', 'text/html'); response.end('<main></main><script type="module" src="/app.js"></script>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
  const authorization = new URL(`${origin}/authorize'path`)
  authorization.searchParams.set('redirect_uri', callback)
  authorization.searchParams.set('state', state)
  authorization.searchParams.set('code_challenge', 'fixture-challenge')
  authorizeUrl = authorization.href
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    browser = await launchTestBrowser()
    const page = await browser.newPage()
    await page.goto(origin)
    await page.locator('[data-method=oauth]').click()
    await page.locator('[data-oauth-login]').click()
    await page.getByText(/浏览器未能自动打开.*fixture launch failed/).waitFor()
    const link = page.getByRole('link', {name:'授权链接'})
    await link.waitFor()
    const href = new URL((await link.getAttribute('href'))!)
    assert.equal(href.searchParams.get('redirect_uri'), callback)
    assert.equal(href.searchParams.get('state'), state)
    assert.equal(href.searchParams.get('code_challenge'), 'fixture-challenge')
    const popupPromise = page.waitForEvent('popup')
    await link.click()
    const popup = await popupPromise
    await popup.waitForLoadState()
    await assertLocatorInnerText(popup.locator('body'), 'IdP accepted authorization parameters')
  } finally {
    await browser?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, {recursive:true,force:true})
  }
})

test('shared enterprise login opens one safe visitor tab and handles blocked tabs, failures and cancellation on both login surfaces', {
  category: 'unit', reason: 'Chromium clicks the production UI before a delayed authorize response, follows a real OAuth loopback callback, and exercises popup and request failures without contacting an enterprise IdP.', timeout: 90_000,
}, async () => {
  const source = await build({ stdin: { contents: `
    import {mount,uiExtensions} from './business/foundation/account-access/src/client/ui/index.ts';
    import {installAccountIdentity} from './business/foundation/account-access/src/client/ui/identity-provider.ts';
    import {UiStateRuntime} from './framework/client/ui/src/ui-state-runtime.ts';
    import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
    const runtime=new UiStateRuntime(),lease=runtime.prepare('account-access',uiExtensions);
    const config={register(){return()=>{}},state:lease.access,provide:lease.provide.bind(lease),onRefresh:lease.onRefresh.bind(lease),navigation:lease.navigation.bind(lease),navigate:{async go(){return true}},observation:browserObservation,signal:lease.controller.signal};
    installAccountIdentity(config);runtime.activate(lease);
    const dispose=mount(document.querySelector('main'),{...config,contributionId:new URLSearchParams(location.search).get('surface')==='startup'?'account-access-startup':'account-access-page',continue(){document.body.dataset.workbench='ready'},setDirty(){},reportError(){},preview:false});
    window.disposeLogin=()=>{lease.controller.abort();dispose();lease.dispose()};
  `, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  let failure = false, local = false, authenticated = false, launches = 0, defer = false
  let release: (() => void) | undefined, deferredFinished = false
  let referrer: string | undefined
  const flow = new EnterpriseLoginFlow({ openBrowser: async () => { launches++ } })
  let origin = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1')
    if (url.pathname === '/app.js') { response.setHeader('content-type', 'text/javascript'); response.end(source.outputFiles[0].text); return }
    if (url.pathname === '/authorize') {
      referrer = request.headers.referer
      const callback = new URL(url.searchParams.get('redirect_uri')!)
      callback.searchParams.set('code', 'visitor-code'); callback.searchParams.set('state', url.searchParams.get('state')!)
      response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(`<a href="${callback.href.replaceAll('&', '&amp;')}">完成验证</a>`); return
    }
    if (url.pathname === '/api/bundles/account-access/call' || url.pathname === '/api/bundles/account-access/call-bound') {
      const command = JSON.parse(await readBody(request))
      if (command.action === 'profile-get') {
        assert.equal(url.pathname, '/api/bundles/account-access/call-bound')
        assert.equal(JSON.parse(String(request.headers['x-icode-expected-identity'])).subject, 'enterprise-user')
      }
      let result: unknown
      if (command.action === 'login-methods') result = [{ id: 'oauth', kind: 'oauth2', name: 'UniPortal', ...(!local ? { browserMode: 'manual' } : {}) }]
      else if (command.action === 'oauth-login') {
        if (defer) await new Promise<void>(resolve => { release = resolve })
        else await new Promise(resolve => setTimeout(resolve, 80))
        if (response.destroyed) { deferredFinished = true; return }
        if (failure) { response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"authorization start rejected"}'); return }
        result = { oauth: 'authorizing', ...await flow.start({ authorizeUrl: `${origin}/authorize`, clientId: 'visitor' }, local ? undefined : 'manual') }
        deferredFinished = true
      } else if (command.action === 'oauth-cancel') { flow.abort(); result = { account: null } }
      else if (command.action === 'oauth-complete') { assert.equal(flow.consume().code, 'visitor-code'); authenticated = true; result = { account: { username: 'enterprise-user' }, registration: 'existing' } }
      else if (command.action === 'request-identity') result = { contractVersion: 1, subject: 'enterprise-user', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
      else if (command.action === 'profile-get') result = { userId: 'enterprise-user', username: 'enterprise-user', displayName: '企业用户', confirmationRequired: false, directoryConfigured: false, enterpriseIdentity: true }
      else result = { account: authenticated ? { userId: 'enterprise-user', username: 'enterprise-user' } : null, ...(flow.phase() ? { oauth: flow.phase() } : {}) }
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ result })); return
    }
    response.setHeader('content-type', 'text/html'); response.end('<main></main><script type="module" src="/app.js"></script>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const browser = await launchTestBrowser()
  try {
    for (const surface of ['startup', 'account']) {
      launches = 0
      const startSelector = surface === 'startup' ? '[data-start-oauth]' : '[data-oauth-login]'
      const cancelSelector = surface === 'startup' ? '[data-cancel-oauth]' : '[data-oauth-cancel]'
      const page = await browser.newPage()
      const load = async () => {
        flow.abort(); authenticated = false; referrer = undefined
        await page.goto(`${origin}/?surface=${surface}`)
        if (surface === 'account') await page.locator('[data-method=oauth]').click()
        await page.locator(startSelector).waitFor()
      }
      await load()
      const opened = page.waitForEvent('popup')
      await page.locator(startSelector).click()
      const tab = await opened
      await tab.waitForURL(`${origin}/authorize?**`)
      assert.equal(await tab.evaluate(() => window.opener), null)
      assert.equal(referrer, undefined)
      assert.equal(page.url(), `${origin}/?surface=${surface}`)
      assert.equal(launches, 0, 'shared access never opens the Linux host browser')
      const parameters = new URL(tab.url()).searchParams
      assert.equal(parameters.get('code_challenge_method'), 'S256')
      assert.ok(parameters.get('state')); assert.ok(parameters.get('code_challenge'))
      await tab.getByRole('link', { name: '完成验证' }).click()
      if (surface === 'startup') await page.locator('body[data-workbench=ready]').waitFor()
      else await page.locator('[data-account-card]').waitFor()
      assert.equal(authenticated, true)
      await tab.close()

      await load()
      const cancelled = page.waitForEvent('popup')
      await page.locator(startSelector).click()
      const cancelledTab = await cancelled
      await cancelledTab.waitForURL(`${origin}/authorize?**`)
      await page.locator(cancelSelector).click()
      await waitFor(() => cancelledTab.isClosed(), 2_000)
      assert.equal(flow.phase(), undefined)
      if (surface === 'account') await page.locator('[data-method=oauth]').click()

      failure = true
      const rejected = page.waitForEvent('popup')
      await page.locator(startSelector).click()
      const rejectedTab = await rejected
      await page.getByText(/authorization start rejected/).waitFor()
      await waitFor(() => rejectedTab.isClosed(), 2_000)
      failure = false
      const retry = page.waitForEvent('popup')
      await page.locator(startSelector).click()
      const retryTab = await retry
      await retryTab.waitForURL(`${origin}/authorize?**`)
      await page.locator(cancelSelector).click()
      await waitFor(() => retryTab.isClosed(), 2_000)
      if (surface === 'account') await page.locator('[data-method=oauth]').click()

      await page.evaluate(() => { window.open = () => null })
      await page.locator(startSelector).click()
      await page.getByText(/浏览器阻止或关闭了验证标签页/).waitFor()
      const link = page.getByRole('link', { name: '授权链接' })
      assert.equal(new URL((await link.getAttribute('href'))!).pathname, '/authorize')
      const manual = page.waitForEvent('popup')
      await link.click()
      const manualTab = await manual
      await manualTab.waitForURL(`${origin}/authorize?**`)
      assert.equal(await manualTab.evaluate(() => window.opener), null)
      await manualTab.close()
      await page.locator(cancelSelector).click()

      await load(); defer = true; deferredFinished = false
      const pending = page.waitForEvent('popup')
      await page.locator(startSelector).click()
      const pendingTab = await pending
      await waitFor(() => release !== undefined, 2_000)
      await page.evaluate(() => (window as unknown as { disposeLogin(): void }).disposeLogin())
      await waitFor(() => pendingTab.isClosed(), 2_000)
      release!(); release = undefined; defer = false
      await waitFor(() => deferredFinished, 2_000)
      await page.close()

      local = true
      const localPage = await browser.newPage()
      authenticated = false; flow.abort()
      await localPage.goto(`${origin}/?surface=${surface}`)
      if (surface === 'account') await localPage.locator('[data-method=oauth]').click()
      const pages = localPage.context().pages().length, before = launches
      await localPage.locator(startSelector).click()
      await localPage.locator(cancelSelector).waitFor()
      assert.equal(localPage.context().pages().length, pages, 'local browser login must not preopen a visitor tab')
      assert.equal(launches, before + 1)
      await localPage.locator(cancelSelector).click()
      await localPage.close(); local = false
    }
  } finally {
    release?.(); flow.abort(); await browser.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
