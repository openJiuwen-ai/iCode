// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { generateKeyPairSync } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { packAuthManagement, packAuthManagementService } from '../../../foundation/auth-management/pack.js'
import type { AuthProviderState, AuthTokenResult, ResolveEnvResult } from '../../../foundation/auth-management/src/contract.js'
import { resolveTeamsAuthEnvironment } from '../../../domain/agent-adapter-icode/src/client/auth-env.js'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'

const loadModule = (source: string) => importFixtureModule(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

const readBody = async (request: import('node:http').IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function sourceBackend(dataDir: string) {
  const artifact = await packAuthManagementService('1.0.0', join(dataDir, '..', 'server-artifact.json'))
  const serverModule = await loadModule(artifact.files['server.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'auth-api-token-server-test', emit: () => {} })
  telemetry.provide(ctx)
  await ctx.plugin(serverModule.default, { dataDir })
  const service = ctx.get('auth-management-server') as {
    call(input: unknown, principal?: unknown): Promise<any>
    configure(values: Record<string, string>): Promise<unknown>
  }
  return { service, telemetry, close: async () => { await ctx.fiber.dispose(); await telemetry.shutdown() } }
}

async function harness(dataDir: string, backend: Awaited<ReturnType<typeof sourceBackend>>) {
  const artifact = await packAuthManagement('1.0.0', join(dataDir, '..', 'client-artifact.json'))
  const businessModule = await loadModule(artifact.files['business.js']!)
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'auth-api-token-test', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  await ctx.plugin(businessModule.default, { dataDir })
  const service = ctx.get('auth-management') as { call(input: unknown, callPlugin?: unknown, caller?: unknown): Promise<any> }
  const callPlugin = async (pluginId: string, input: any) => {
    if (pluginId === 'account-access' && input?.action === 'request-identity') {
      return { contractVersion: 1, subject: 'platform-user-1', serviceBindingId: 'sha256:test-service' }
    }
    return backend.service.call(input.input, { subject: 'platform-user-1' })
  }
  return {
    records,
    call: (input: unknown, caller?: { componentId: string }) => service.call(input, callPlugin, caller) as Promise<any>,
    close: async () => { await ctx.fiber.dispose(); await telemetry.shutdown() },
  }
}

test('api-token source exchanges credentials, injects headers and refreshes exactly once on a 401', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-api-'))
  let tokensIssued = 0
  let rejectCredentials = false
  const acceptedTokens = new Set<string>()
  const targetRequests: { token: string | undefined }[] = []
  const tokenServer: Server = createServer(async (request, response) => {
    if (request.method === 'GET') { response.writeHead(405).end(); return }
    const body = JSON.parse(await readBody(request)) as { account: string; password: string }
    if (rejectCredentials || body.account !== 'dept-1' || body.password !== 'pass-123456') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid credentials' })); return }
    tokensIssued += 1
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: `issued-token-${tokensIssued}` } }))
  })
  const targetServer: Server = createServer((request, response) => {
    const token = request.headers['x-auth-token'] as string | undefined
    targetRequests.push({ token })
    if (token === undefined || !acceptedTokens.has(token)) { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid token' })); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, token }))
  })
  await new Promise<void>(resolve => tokenServer.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', resolve))
  const exchangeUrl = `http://127.0.0.1:${(tokenServer.address() as import('node:net').AddressInfo).port}/tokens`
  const targetBaseUrl = `http://127.0.0.1:${(targetServer.address() as import('node:net').AddressInfo).port}`
  const backend = await sourceBackend(join(root, 'server-data'))
  const clientData = join(root, 'client-data')
  let closeApp: (() => Promise<void>) | undefined
  let records: TelemetryRecord[] = []
  try {
    await backend.service.configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl,
      exchangeUrl, responsePath: 'result.token, data.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    const app = await harness(clientData, backend)
    closeApp = () => app.close()
    records = app.records
    let listed = await app.call({ action: 'list' }) as { providers: AuthProviderState[] }
    assert.equal(listed.providers[0].status, 'anonymous')

    await assert.rejects(() => app.call({ action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'wrong' } }), /token endpoint rejected the credentials \(401\)/)
    acceptedTokens.add('issued-token-1')
    const login = await app.call({ action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'pass-123456' } }) as { state: AuthProviderState }
    assert.equal(login.state.status, 'authenticated')
    assert.equal(login.state.subject?.userId, 'dept-1')

    const invoked = await app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } })
    assert.equal(invoked.status, 200)
    assert.equal(invoked.body.ok, true)
    assert.equal(targetRequests[0].token, 'issued-token-1')

    acceptedTokens.clear()
    acceptedTokens.add('issued-token-2')
    targetRequests.length = 0
    const recovered = await app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } })
    assert.equal(recovered.status, 200)
    assert.equal(recovered.body.token, 'issued-token-2')
    assert.deepEqual(targetRequests.map(request => request.token), ['issued-token-1', 'issued-token-2'])

    rejectCredentials = true
    acceptedTokens.clear()
    targetRequests.length = 0
    await assert.rejects(() => app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } }), /token endpoint rejected the credentials/)
    assert.equal(targetRequests.length, 1, 'a rejected refresh must not retry the request')

    acceptedTokens.add(`issued-token-${tokensIssued}`)
    const diagnosed = await app.call({ action: 'diagnose', sourceKey: 'market' }) as { state: AuthProviderState }
    assert.equal(diagnosed.state.status, 'authenticated')
    const afterLogout = await app.call({ action: 'logout', sourceKey: 'market' }) as { state: AuthProviderState }
    assert.equal(afterLogout.state.status, 'anonymous')
    await assert.rejects(() => app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } }), /login is required/)
    listed = await app.call({ action: 'list' }) as { providers: AuthProviderState[] }
    assert.equal(listed.providers.length, 1)
  } finally {
    await closeApp?.()
    await backend.close()
    assert.ok(records.some(record => record.name === 'auth.provider.login'), 'golden path must be observable through auth.provider.login')
    assert.ok(!JSON.stringify(records).includes('pass-123456'), 'credentials must not appear in telemetry')
    await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

test('api-token source configuration passes the real management channel and its sensitive-key guard', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.' }, async () => {
  const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-management-route-'))
  const options = { dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() }
  const app = await createBusinessHost(options)
  const request = (path: string, input: unknown, credential?: string) => fetch(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(input),
  })
  const sourceFile = join(root, 'plugins/auth-management-server/data/auth-sources.json')
  try {
    const artifact = join(root, 'auth-management-server.json')
    await packAuthManagementService('1.0.0', artifact)
    const bytes = await readFile(artifact)
    const release = { componentId: 'auth-management-server', version: '1.0.0', type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: 'server-v2', sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'auth-management-server', '1.0.0', sha256(bytes)) }
    const applied = await request('/components/apply', { release, artifact: bytes.toString('base64') }, options.token)
    assert.equal(applied.status, 200, await applied.text())
    const configure = async (values: Record<string, unknown>) => {
      const response = await request('/components/auth-management-server/configure', { values }, options.token)
      return { status: response.status, body: await response.json() as { error?: string } }
    }
    const accepted = await configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: 'https://market.example.com',
      exchangeUrl: 'https://sso.example.com/api/tokens', responsePath: 'result.token, data.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
    const stored = JSON.parse(await readFile(sourceFile, 'utf8'))
    assert.equal(stored.length, 1)
    assert.equal(stored[0].apiToken.exchangeUrl, 'https://sso.example.com/api/tokens')
    assert.deepEqual(stored[0].apiToken.responsePath, ['result.token', 'data.token'])
    assert.equal(stored[0].apiToken.headerName, 'X-AUTH-TOKEN')
    assert.equal(stored[0].apiToken.ttlSeconds, 3600)
    const acceptedExchange = await configure({
      key: 'enterprise-x-auth-token', kind: 'server-exchange-token', name: '企业部门账号',
      exchangeUrl: 'https://sso.example.com/api/ssoproxysvr/v2/w3tokens', headerName: 'X-AUTH-TOKEN', ttlSeconds: '86400', envVar: 'ICODE_TEAMS_X_AUTH_TOKEN',
    })
    assert.equal(acceptedExchange.status, 200, JSON.stringify(acceptedExchange.body))
    assert.equal(JSON.parse(await readFile(sourceFile, 'utf8')).length, 2)
    const rejected = await configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: 'https://market.example.com',
      tokenUrl: 'https://sso.example.com/api/tokens', tokenPath: 'result.token', headerName: 'X-AUTH-TOKEN',
    })
    assert.equal(rejected.status, 500)
    assert.match(rejected.body.error ?? '', /invalid or sensitive/)
    assert.equal(JSON.parse(await readFile(sourceFile, 'utf8')).length, 2, 'a rejected configure cannot change the stored sources')
    const invalidTtl = await configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: 'https://market.example.com',
      exchangeUrl: 'https://sso.example.com/api/tokens', responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: 'not-a-number',
    })
    assert.equal(invalidTtl.status, 400)
    assert.match(invalidTtl.body.error ?? '', /ttlSeconds/)
    const invalidSessionTtl = await configure({
      key: 'hub', kind: 'oauth2', name: 'Hub', targetBaseUrl: 'https://hub.example.com',
      clientId: 'client-1', authorizeUrl: 'https://idp.example.com/authorize', exchangeUrl: 'https://idp.example.com/token', userinfoUrl: 'https://idp.example.com/userinfo',
      userinfoMethod: 'get', subjectClaims: 'userId', displayNameClaims: '', sessionTtlSeconds: 'soon',
    })
    assert.equal(invalidSessionTtl.status, 400)
    assert.match(invalidSessionTtl.body.error ?? '', /sessionTtlSeconds/)
    assert.equal(JSON.parse(await readFile(sourceFile, 'utf8')).length, 2, 'an unparseable numeric field is rejected instead of silently defaulting')
    const loginBody = { user: '$account', username: '$account', password: '$password' }
    const storedMarket = async () => (JSON.parse(await readFile(sourceFile, 'utf8')) as Array<{ key: string; apiToken: { loginBody?: unknown } }>).find(item => item.key === 'market')
    const templated = await configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: 'https://market.example.com',
      exchangeUrl: 'https://sso.example.com/api/tokens', responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', loginBody: JSON.stringify(loginBody),
    })
    assert.equal(templated.status, 200, JSON.stringify(templated.body))
    assert.deepEqual((await storedMarket())?.apiToken.loginBody, loginBody)
    const invalidLoginBody = await configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: 'https://market.example.com',
      exchangeUrl: 'https://sso.example.com/api/tokens', responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', loginBody: 'not-json',
    })
    assert.equal(invalidLoginBody.status, 400)
    assert.match(invalidLoginBody.body.error ?? '', /login body/)
    assert.deepEqual((await storedMarket())?.apiToken.loginBody, loginBody, 'a rejected configure cannot change the stored template')
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('invoke rejects paths that escape the configured target origin and never leaks the credential', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-escape-'))
  let attacks = 0
  const tokenServer: Server = createServer(async (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: 'issued-token-1' } }))
  })
  const targetServer: Server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, token: request.headers['x-auth-token'] }))
  })
  const attacker: Server = createServer((request, response) => { attacks++; response.writeHead(200).end('stolen') })
  await Promise.all([tokenServer, targetServer, attacker].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
  const port = (server: Server) => (server.address() as import('node:net').AddressInfo).port
  const backend = await sourceBackend(join(root, 'server-data'))
  const clientData = join(root, 'client-data')
  let closeApp: (() => Promise<void>) | undefined
  try {
    await backend.service.configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: `http://127.0.0.1:${port(targetServer)}`,
      exchangeUrl: `http://127.0.0.1:${port(tokenServer)}/tokens`, responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    const app = await harness(clientData, backend)
    closeApp = () => app.close()
    const login = await app.call({ action: 'login', sourceKey: 'market', input: { account: 'dept-1', password: 'pass-123456' } }) as { state: { status: string } }
    assert.equal(login.state.status, 'authenticated')
    for (const escape of [`//127.0.0.1:${port(attacker)}/steal`, `/\\127.0.0.1:${port(attacker)}/steal`]) {
      await assert.rejects(() => app.call({ action: 'invoke', sourceKey: 'market', request: { path: escape } }), /stay on the configured target origin/)
    }
    assert.equal(attacks, 0, 'a path that resolves off-origin must never carry the credential anywhere')
    const legit = await app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } })
    assert.equal(legit.status, 200)
    assert.equal(legit.body.token, 'issued-token-1')
  } finally {
    await closeApp?.()
    await backend.close()
    await Promise.all([tokenServer, targetServer, attacker].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

test('an expired session without in-memory credentials fails explicitly instead of sending a stale token', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-expired-'))
  let targetCalled = 0
  const targetServer: Server = createServer((_request, response) => {
    targetCalled += 1
    response.writeHead(401).end(JSON.stringify({ message: 'invalid' }))
  })
  await new Promise<void>(resolve => targetServer.listen(0, '127.0.0.1', resolve))
  const targetBaseUrl = `http://127.0.0.1:${(targetServer.address() as import('node:net').AddressInfo).port}`
  const { writeFile, mkdir } = await import('node:fs/promises')
  const clientData = join(root, 'client-data')
  await mkdir(clientData, { recursive: true })
  await writeFile(join(clientData, 'sessions.json'), JSON.stringify([
    { sourceKey: 'market', kind: 'api-token', subject: { userId: 'dept-1' }, accessToken: 'stale-token-1234', obtainedAt: Date.now() - 7200_000, expiresAt: Date.now() - 3600_000 },
  ]))
  const backend = await sourceBackend(join(root, 'server-data'))
  let closeApp: (() => Promise<void>) | undefined
  try {
    await backend.service.configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl,
      exchangeUrl: 'https://sso.example.com/tokens', responsePath: 'result.token', headerName: 'X-AUTH-TOKEN',
    })
    const app = await harness(clientData, backend)
    closeApp = () => app.close()
    await assert.rejects(() => app.call({ action: 'invoke', sourceKey: 'market', request: { path: '/api/list' } }), /api-token refresh requires the credentials from this session; login again/)
    assert.equal(targetCalled, 0, 'an expired credential must not be sent to the external system')
  } finally {
    await closeApp?.()
    await backend.close()
    await new Promise<void>(resolve => targetServer.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test('server-exchange-token performs stateless encrypted exchange, lets plugins acquire shared token on demand, refreshes across restarts, coalesces concurrency, trips lockout breaker on invalid password, and injects ICODE_TEAMS_X_AUTH_TOKEN', { category: 'unit', reason: 'End-to-end verification of server-exchange-token, LocalSecretStore, on-demand get-token, single-flight refresh, lockout guard, and ICODE_TEAMS_ env resolution against in-process fixtures.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-server-exchange-'))
  let ssoCalls = 0
  let ssoDelayMs = 0
  let activePassword = 'dept-password-1'
  const acceptedTokens = new Set<string>()
  const ssoHeaders: Array<{ hwId?: string; hwAppKey?: string; account?: string }> = []

  const ssoServer: Server = createServer(async (request, response) => {
    const body = JSON.parse(await readBody(request)) as { account: string; password: string }
    ssoCalls += 1
    ssoHeaders.push({
      hwId: request.headers['x-hw-id'] as string | undefined,
      hwAppKey: request.headers['x-hw-appkey'] as string | undefined,
      account: body.account,
    })
    if (ssoDelayMs > 0) await new Promise(resolve => setTimeout(resolve, ssoDelayMs))
    if (request.headers['x-hw-id'] !== 'hw-app-id-1' || request.headers['x-hw-appkey'] !== 'hw-app-key-secret') {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid app key' }))
      return
    }
    if (body.account !== 'w3-alice' || body.password !== activePassword) {
      response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'bad department password' }))
      return
    }
    const token = `x-auth-token-${ssoCalls}`
    acceptedTokens.add(token)
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { newToken: `  ${token}\n` } }))
  })

  await new Promise<void>(resolve => ssoServer.listen(0, '127.0.0.1', resolve))
  const portOf = (server: Server) => (server.address() as import('node:net').AddressInfo).port

  const prevHwId = process.env.ICODE_AUTH_HW_ID_ENTERPRISE_X_AUTH_TOKEN
  const prevHwKey = process.env.ICODE_AUTH_HW_APPKEY_ENTERPRISE_X_AUTH_TOKEN
  process.env.ICODE_AUTH_HW_ID_ENTERPRISE_X_AUTH_TOKEN = 'hw-app-id-1'
  process.env.ICODE_AUTH_HW_APPKEY_ENTERPRISE_X_AUTH_TOKEN = 'hw-app-key-secret'

  const serverData = join(root, 'server-data')
  const clientData = join(root, 'client-data')
  let backend = await sourceBackend(serverData)
  let app = await harness(clientData, backend)
  try {
    await backend.service.configure({
      key: 'enterprise-x-auth-token',
      kind: 'server-exchange-token',
      name: '企业部门账号',
      exchangeUrl: `http://127.0.0.1:${portOf(ssoServer)}/api/ssoproxysvr/v2/w3tokens`,
      headerName: 'X-AUTH-TOKEN',
      ttlSeconds: '3600',
      envVar: 'ICODE_TEAMS_X_AUTH_TOKEN',
    })

    await assert.rejects(() => app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token' }, { componentId: 'dts' }), /login is required/)
    const unconfiguredEnv = await app.call({ action: 'resolve-env' }, { componentId: 'agent-adapter-icode' }) as ResolveEnvResult
    assert.deepEqual(unconfiguredEnv.env, {})
    assert.equal(unconfiguredEnv.statuses['enterprise-x-auth-token'], 'unconfigured')

    await assert.rejects(() => app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token' }), /only available to client plugins/)
    await assert.rejects(() => app.call({ action: 'resolve-env' }), /only available to client plugins/)

    const login = await app.call({
      action: 'login',
      sourceKey: 'enterprise-x-auth-token',
      input: { account: '  w3-alice  ', password: 'dept-password-1' },
    }) as { state: AuthProviderState }
    assert.equal(login.state.status, 'authenticated')
    assert.equal(login.state.subject?.userId, 'w3-alice')
    assert.equal(login.state.envVar, 'ICODE_TEAMS_X_AUTH_TOKEN')
    assert.equal(ssoHeaders[0].hwId, 'hw-app-id-1')
    assert.equal(ssoHeaders[0].hwAppKey, 'hw-app-key-secret')
    assert.equal(ssoHeaders[0].account, 'w3-alice')

    const serverSourcesRaw = await readFile(join(serverData, 'auth-sources.json'), 'utf8')
    assert.ok(!serverSourcesRaw.includes('dept-password-1'))
    assert.ok(!serverSourcesRaw.includes('hw-app-key-secret'))
    assert.ok(!serverSourcesRaw.includes('x-auth-token-1'))

    const dtsToken = await app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token' }, { componentId: 'dts' }) as AuthTokenResult
    const marketToken = await app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token' }, { componentId: 'mcp-market' }) as AuthTokenResult
    assert.equal(dtsToken.token, 'x-auth-token-1')
    assert.equal(dtsToken.headerName, 'X-AUTH-TOKEN')
    assert.equal(dtsToken.subject.userId, 'w3-alice')
    assert.equal(marketToken.token, 'x-auth-token-1')

    const envResult = await resolveTeamsAuthEnvironment(async (pluginId, input) => {
      assert.equal(pluginId, 'auth-management')
      return app.call(input, { componentId: 'agent-adapter-icode' })
    })
    assert.deepEqual(envResult, { ICODE_TEAMS_X_AUTH_TOKEN: 'x-auth-token-1' })
    const otherAgentEnv = await app.call({ action: 'resolve-env' }, { componentId: 'agent-adapter-opencode' }) as ResolveEnvResult
    assert.deepEqual(otherAgentEnv.env, { ICODE_TEAMS_X_AUTH_TOKEN: 'x-auth-token-1' })

    const instructions = await startLocalTerminal(
      { kind: 'cli', command: '/usr/bin/env', args: [], environment: { ICODE_TEAMS_X_AUTH_TOKEN: 'x-auth-token-1', ICODE_TEAMS_CLI: '/usr/local/bin/teams' } },
      { dataDir: join(root, 'empty-terminal-data'), cwd: root },
      'linux',
    )
    if ('instructions' in instructions) {
      assert.ok(!instructions.instructions.includes('x-auth-token-1'), 'copyable instructions must not leak ICODE_TEAMS_X_AUTH_TOKEN')
      assert.ok(instructions.instructions.includes('ICODE_TEAMS_CLI'))
    }

    await app.close()
    await backend.close()
    backend = await sourceBackend(serverData)
    app = await harness(clientData, backend)

    const refreshedToken = await app.call(
      { action: 'get-token', sourceKey: 'enterprise-x-auth-token', forceRefresh: true },
      { componentId: 'dts' },
    ) as AuthTokenResult
    assert.equal(refreshedToken.token, 'x-auth-token-2')
    assert.equal(ssoCalls, 2)

    ssoDelayMs = 80
    const beforeConcurrent = ssoCalls
    const [r1, r2, r3] = await Promise.all([
      app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token', forceRefresh: true }, { componentId: 'dts' }),
      app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token', forceRefresh: true }, { componentId: 'mcp-market' }),
      app.call({ action: 'refresh', sourceKey: 'enterprise-x-auth-token' }),
    ])
    assert.equal(r1.token, 'x-auth-token-3')
    assert.equal(r2.token, 'x-auth-token-3')
    assert.equal(r3.state.status, 'authenticated')
    assert.equal(ssoCalls, beforeConcurrent + 1, 'concurrent refreshes for the same credential must coalesce into one upstream call')
    ssoDelayMs = 0

    activePassword = 'dept-password-2'
    const callsBeforeInvalid = ssoCalls
    await assert.rejects(() => app.call({ action: 'refresh', sourceKey: 'enterprise-x-auth-token' }), /invalid-credentials/)
    assert.equal(ssoCalls, callsBeforeInvalid + 1)

    const listedAfterInvalid = await app.call({ action: 'list' }) as { providers: AuthProviderState[] }
    assert.equal(listedAfterInvalid.providers.find(p => p.id === 'enterprise-x-auth-token')?.status, 'credentials-invalid')

    await assert.rejects(() => app.call({ action: 'get-token', sourceKey: 'enterprise-x-auth-token' }, { componentId: 'dts' }), /invalid-credentials/)
    const invalidEnv = await app.call({ action: 'resolve-env' }, { componentId: 'agent-adapter-icode' }) as ResolveEnvResult
    assert.deepEqual(invalidEnv.env, {})
    assert.equal(invalidEnv.statuses['enterprise-x-auth-token'], 'credentials-invalid')
    assert.equal(ssoCalls, callsBeforeInvalid + 1, 'lockout breaker must prevent repeated upstream calls once credentials are invalid')

    const relogin = await app.call({
      action: 'login',
      sourceKey: 'enterprise-x-auth-token',
      input: { account: 'w3-alice', password: 'dept-password-2' },
    }) as { state: AuthProviderState }
    assert.equal(relogin.state.status, 'authenticated')

    await app.call({ action: 'logout', sourceKey: 'enterprise-x-auth-token' })
    const afterLogoutEnv = await app.call({ action: 'resolve-env' }, { componentId: 'agent-adapter-icode' }) as ResolveEnvResult
    assert.deepEqual(afterLogoutEnv.env, {})
    assert.equal(afterLogoutEnv.statuses['enterprise-x-auth-token'], 'unconfigured')

    const serializedTelemetry = JSON.stringify(app.records)
    assert.ok(!serializedTelemetry.includes('dept-password-1'))
    assert.ok(!serializedTelemetry.includes('dept-password-2'))
    assert.ok(!serializedTelemetry.includes('hw-app-key-secret'))
    assert.ok(!serializedTelemetry.includes('x-auth-token-1'))
    assert.ok(!serializedTelemetry.includes('x-auth-token-2'))
    assert.ok(!serializedTelemetry.includes('x-auth-token-3'))
  } finally {
    if (prevHwId === undefined) delete process.env.ICODE_AUTH_HW_ID_ENTERPRISE_X_AUTH_TOKEN
    else process.env.ICODE_AUTH_HW_ID_ENTERPRISE_X_AUTH_TOKEN = prevHwId
    if (prevHwKey === undefined) delete process.env.ICODE_AUTH_HW_APPKEY_ENTERPRISE_X_AUTH_TOKEN
    else process.env.ICODE_AUTH_HW_APPKEY_ENTERPRISE_X_AUTH_TOKEN = prevHwKey
    await app.close()
    await backend.close()
    await new Promise<void>(resolve => ssoServer.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test('a login body template shapes the exchange request and whitelisted invoke headers reach the target only', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-template-'))
  const account = 'dept-1$password', password = 'pass-123456'
  const accept = 'application/json, text/event-stream'
  const loginBodies: unknown[] = []
  const tokenAccepts: (string | undefined)[] = []
  const tokenServer: Server = createServer(async (request, response) => {
    loginBodies.push(JSON.parse(await readBody(request)))
    tokenAccepts.push(request.headers.accept)
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: `issued-token-${loginBodies.length}` } }))
  })
  const targetRequests: { token: string | undefined; accept: string | undefined }[] = []
  let throttleNext = true
  const targetServer: Server = createServer((request, response) => {
    const token = request.headers['x-auth-token'] as string | undefined
    targetRequests.push({ token, accept: request.headers.accept })
    if (request.headers.accept !== accept) { response.writeHead(400).end(); return }
    if (throttleNext) { throttleNext = false; response.writeHead(429, { 'content-type': 'text/html' }).end('<html>Too Many Requests</html>'); return }
    if (token !== 'issued-token-2') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid token' })); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, token }))
  })
  await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
  const port = (server: Server) => (server.address() as import('node:net').AddressInfo).port
  const backend = await sourceBackend(join(root, 'server-data'))
  const clientData = join(root, 'client-data')
  let closeApp: (() => Promise<void>) | undefined
  let records: TelemetryRecord[] = []
  try {
    await backend.service.configure({
      key: 'dts', kind: 'api-token', name: 'DTS', targetBaseUrl: `http://127.0.0.1:${port(targetServer)}`,
      exchangeUrl: `http://127.0.0.1:${port(tokenServer)}/tokens`, responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
      loginBody: JSON.stringify({ user: '$account', username: '$account', password: '$password' }),
    })
    const app = await harness(clientData, backend)
    closeApp = () => app.close()
    records = app.records
    const login = await app.call({ action: 'login', sourceKey: 'dts', input: { account, password } }) as { state: AuthProviderState }
    assert.equal(login.state.status, 'authenticated')
    const rendered = { user: account, username: account, password }
    assert.deepEqual(loginBodies, [rendered], 'substituted credentials are not rescanned for placeholders')

    const refused = await app.call({ action: 'invoke', sourceKey: 'dts', request: { path: '/mcp/tools', method: 'POST', body: { tool: 'batchQueryTicket' } } })
    assert.equal(refused.status, 400)
    assert.equal(targetRequests.length, 1)
    assert.notEqual(targetRequests[0]!.accept, accept)

    await assert.rejects(() => app.call({ action: 'invoke', sourceKey: 'dts', request: { path: '/mcp/tools', method: 'POST', body: {}, headers: { accept, 'x-tenant': 'a' } } }), /invalid auth invoke headers/)
    assert.equal(targetRequests.length, 1, 'a refused header must not reach the external system')

    const toolCall = { path: '/mcp/tools', method: 'POST', body: { tool: 'batchQueryTicket' }, headers: { accept } }
    const throttled = await app.call({ action: 'invoke', sourceKey: 'dts', request: toolCall })
    assert.equal(throttled.status, 429)
    assert.equal(throttled.body, '<html>Too Many Requests</html>')
    assert.equal(targetRequests.length, 2)

    const recovered = await app.call({ action: 'invoke', sourceKey: 'dts', request: toolCall })
    assert.equal(recovered.status, 200)
    assert.deepEqual(loginBodies, [rendered, rendered])
    assert.deepEqual(targetRequests.slice(2).map(item => [item.token, item.accept]), [['issued-token-1', accept], ['issued-token-2', accept]])
    assert.ok(tokenAccepts.every(value => value !== accept), 'per-request headers never reach the login endpoint')

    await backend.service.configure({
      key: 'dts-accept', kind: 'api-token', name: 'DTS (Accept)', targetBaseUrl: `http://127.0.0.1:${port(targetServer)}`,
      exchangeUrl: `http://127.0.0.1:${port(tokenServer)}/tokens`, responsePath: 'result.token', headerName: 'Accept', ttlSeconds: '3600',
    })
    const second = await app.call({ action: 'login', sourceKey: 'dts-accept', input: { account, password } }) as { state: AuthProviderState }
    assert.equal(second.state.status, 'authenticated')
    await assert.rejects(() => app.call({ action: 'invoke', sourceKey: 'dts-accept', request: { path: '/mcp/tools', headers: { accept } } }), /collides with the credential header/)
    assert.equal(targetRequests.length, 4, 'a colliding request header must never alter the credential on the wire')
  } finally {
    await closeApp?.()
    await backend.close()
    assert.ok(!JSON.stringify(records).includes(password), 'credentials must not appear in telemetry')
    await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

test('a stored login body template survives a restart of auth-management-server', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-template-store-'))
  const dataDir = join(root, 'server-data')
  const loginBody = { user: '$account', username: '$account', password: '$password' }
  try {
    const first = await sourceBackend(dataDir)
    try {
      await first.service.configure({
        key: 'dts', kind: 'api-token', name: 'DTS', targetBaseUrl: 'https://dts.example.com',
        exchangeUrl: 'https://dts.example.com/tokens', responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', loginBody: JSON.stringify(loginBody),
      })
    } finally { await first.close() }
    const reopened = await sourceBackend(dataDir)
    try {
      const [stored] = await reopened.service.call({ action: 'sources' }, { subject: 'platform-user-1' }) as { apiToken: { loginBody?: unknown } }[]
      assert.deepEqual(stored.apiToken.loginBody, loginBody)
    } finally { await reopened.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('invoke merges header names case-insensitively so request headers replace static ones and the credential and trace headers are never replaced', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-merge-'))
  const tokenServer: Server = createServer(async (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: 'issued-token-1' } }))
  })
  type Echo = { status: number; body: { accept: string | null; token: string | null; traceparent: string | null } }
  const targetServer: Server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      accept: request.headers.accept ?? null, token: request.headers['x-auth-token'] ?? null, traceparent: request.headers.traceparent ?? null,
    }))
  })
  await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
  const port = (server: Server) => (server.address() as import('node:net').AddressInfo).port
  const backend = await sourceBackend(join(root, 'server-data'))
  const clientData = join(root, 'client-data')
  let closeApp: (() => Promise<void>) | undefined
  try {
    await backend.service.configure({
      key: 'hub', kind: 'api-token', name: 'Hub', targetBaseUrl: `http://127.0.0.1:${port(targetServer)}`,
      exchangeUrl: `http://127.0.0.1:${port(tokenServer)}/tokens`, responsePath: 'result.token', headerName: 'x-auth-token',
      extraHeaders: 'Accept=application/json, X-Auth-Token=static-value, traceparent=fixed-trace',
    })
    const app = await harness(clientData, backend)
    closeApp = () => app.close()
    const login = await app.call({ action: 'login', sourceKey: 'hub', input: { account: 'dept-1', password: 'pass-123456' } }) as { state: AuthProviderState }
    assert.equal(login.state.status, 'authenticated')

    const plain = await app.call({ action: 'invoke', sourceKey: 'hub', request: { path: '/api/list' } }) as Echo
    assert.equal(plain.status, 200)
    assert.equal(plain.body.accept, 'application/json')
    assert.equal(plain.body.token, 'issued-token-1', 'a static header spelling the credential name differently must not be appended to the token')
    assert.notEqual(plain.body.traceparent, 'fixed-trace', 'a static header must not replace the host trace context')

    const accept = 'application/json, text/event-stream'
    const replaced = await app.call({ action: 'invoke', sourceKey: 'hub', request: { path: '/api/list', headers: { accept } } }) as Echo
    assert.equal(replaced.status, 200)
    assert.equal(replaced.body.accept, accept)
    assert.equal(replaced.body.token, 'issued-token-1')
    assert.notEqual(replaced.body.traceparent, 'fixed-trace')
  } finally {
    await closeApp?.()
    await backend.close()
    await Promise.all([tokenServer, targetServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

test('a request accept header reaches a server-exchange-token target verbatim, survives the 401 retry, and never collides with the credential header', { category: 'unit', reason: 'Credential plugin behavior and management-channel contracts against in-process fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-exchange-accept-'))
  const accept = 'application/json, text/event-stream'
  const credentialKey = 'department-account'
  const suffix = credentialKey.toUpperCase().replaceAll('-', '_')
  const envNames = [`ICODE_AUTH_HW_ID_${suffix}`, `ICODE_AUTH_HW_APPKEY_${suffix}`]
  const previous = Object.fromEntries(envNames.map(name => [name, process.env[name]]))
  let issued = 0
  let acceptedToken = ''
  const ssoServer: Server = createServer((_request, response) => {
    issued += 1
    acceptedToken = `x-auth-token-${issued}`
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { newToken: acceptedToken } }))
  })
  const dtsHits: Array<{ token: string | undefined; accept: string | undefined }> = []
  let refuseFirstAccepted = true
  const dtsServer: Server = createServer((request, response) => {
    const hit = { token: request.headers['x-auth-token'] as string | undefined, accept: request.headers.accept }
    dtsHits.push(hit)
    if (hit.accept !== accept) { response.writeHead(400).end(); return }
    if (refuseFirstAccepted || hit.token !== acceptedToken) {
      refuseFirstAccepted = false
      response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ code: '002', message: 'invalid token' }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, token: hit.token }))
  })
  await Promise.all([ssoServer, dtsServer].map(server => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))))
  const portOf = (server: Server) => (server.address() as import('node:net').AddressInfo).port
  for (const name of envNames) process.env[name] = 'test-app-credential'
  const backend = await sourceBackend(join(root, 'server-data'))
  let closeApp: (() => Promise<void>) | undefined
  try {
    await backend.service.configure({
      key: credentialKey, kind: 'server-exchange-token', name: '企业部门账号',
      targetBaseUrl: `http://127.0.0.1:${portOf(dtsServer)}`,
      exchangeUrl: `http://127.0.0.1:${portOf(ssoServer)}/api/ssoproxysvr/v2/w3tokens`, headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    const app = await harness(join(root, 'client-data'), backend)
    closeApp = () => app.close()
    const login = await app.call({ action: 'login', sourceKey: credentialKey, input: { account: 'w3-alice', password: 'dept-password-1' } }) as { state: AuthProviderState }
    assert.equal(login.state.status, 'authenticated')

    const refused = await app.call({ action: 'invoke', sourceKey: credentialKey, request: { path: '/mcp/tools', method: 'POST', body: { tool: 'batchQueryTicket' } } })
    assert.equal(refused.status, 400)
    assert.equal(dtsHits.length, 1)
    assert.equal(dtsHits[0]!.token, 'x-auth-token-1')
    assert.notEqual(dtsHits[0]!.accept, accept)

    const called = await app.call({ action: 'invoke', sourceKey: credentialKey, request: { path: '/mcp/tools', method: 'POST', body: { tool: 'batchQueryTicket' }, headers: { accept } } })
    assert.equal(called.status, 200)
    assert.equal(issued, 2)
    assert.deepEqual(dtsHits.slice(1), [{ token: 'x-auth-token-1', accept }, { token: 'x-auth-token-2', accept }])
    assert.equal(called.body.token, 'x-auth-token-2')

    await backend.service.configure({
      key: credentialKey, kind: 'server-exchange-token', name: '企业部门账号',
      targetBaseUrl: `http://127.0.0.1:${portOf(dtsServer)}`,
      exchangeUrl: `http://127.0.0.1:${portOf(ssoServer)}/api/ssoproxysvr/v2/w3tokens`, headerName: 'Accept', ttlSeconds: '3600',
    })
    const before = dtsHits.length
    await assert.rejects(() => app.call({ action: 'invoke', sourceKey: credentialKey, request: { path: '/mcp/tools', headers: { accept } } }), /collides with the credential header/)
    assert.equal(dtsHits.length, before, 'a colliding request header must never alter the credential on the wire')
  } finally {
    for (const name of envNames) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name] }
    await closeApp?.()
    await backend.close()
    await Promise.all([ssoServer, dtsServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await rm(root, { recursive: true, force: true })
  }
})

test('packed auth-management plugin routes auth-cli commands end to end and blocks token extraction via CLI', { category: 'unit', reason: 'Verifies packed manifest cliCommands and live auth-cli.* dispatch against real auth-management-server.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-cli-e2e-'))
  let issued = 0
  const tokenServer: Server = createServer(async (request, response) => {
    if (request.method === 'GET') { response.writeHead(405).end(); return }
    const body = JSON.parse(await readBody(request)) as { account: string; password: string }
    if (body.account !== 'dept-1' || body.password !== 'pass-123456') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'invalid' })); return }
    issued += 1
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result: { token: `cli-token-${issued}` } }))
  })
  await new Promise<void>(resolve => tokenServer.listen(0, '127.0.0.1', resolve))
  const exchangeUrl = `http://127.0.0.1:${(tokenServer.address() as import('node:net').AddressInfo).port}/tokens`
  const backend = await sourceBackend(join(root, 'server-data'))
  let closeApp: (() => Promise<void>) | undefined
  try {
    const packed = await packAuthManagement('1.0.0', join(root, 'packed-cli.json'))
    assert.equal(packed.manifest.cliCommands?.length, 6)
    await backend.service.configure({
      key: 'market', kind: 'api-token', name: '企业市场', targetBaseUrl: 'https://market.example.com',
      exchangeUrl, responsePath: 'result.token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600',
    })
    const app = await harness(join(root, 'client-data'), backend)
    closeApp = () => app.close()

    const listed = await app.call({ action: 'auth-cli.list', values: {} })
    assert.equal(listed.status, 'ok')
    assert.equal(listed.value.providers[0].status, 'anonymous')

    const loggedIn = await app.call({ action: 'auth-cli.login', values: { source: 'market', account: 'dept-1', password: 'pass-123456', 'operation-id': 'cli-auth-1' } })
    assert.equal(loggedIn.status, 'ok')
    assert.equal(loggedIn.value.state.status, 'authenticated')

    const diagnosed = await app.call({ action: 'auth-cli.diagnose', values: { source: 'market' } })
    assert.equal(diagnosed.status, 'ok')
    assert.equal(diagnosed.value.state.status, 'authenticated')

    const refreshed = await app.call({ action: 'auth-cli.refresh', values: { source: 'market', 'operation-id': 'cli-auth-2' } })
    assert.equal(refreshed.status, 'ok')
    assert.equal(issued, 2)

    const blocked = await app.call({ action: 'auth-cli.get-token', values: { source: 'market' } })
    assert.equal(blocked.status, 'rejected')
    assert.equal(blocked.error.code, 'invalid-input')

    const loggedOut = await app.call({ action: 'auth-cli.logout', values: { source: 'market', 'operation-id': 'cli-auth-3' } })
    assert.equal(loggedOut.status, 'ok')
    assert.equal(loggedOut.value.state.status, 'anonymous')
  } finally {
    await closeApp?.()
    await backend.close()
    await new Promise<void>(resolve => tokenServer.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
