// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { Context } from '@deepseek-ai/cordis'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { packAuthManagement, packAuthManagementService } from '../../../foundation/auth-management/pack.js'
import { browserOpenCommand } from '../../../foundation/auth-management/src/client/oauth2/browser.js'
import { OAuth2Provider } from '../../../foundation/auth-management/src/client/oauth2/provider.js'
import type { OAuthChannel, OAuth2ProviderOptions } from '../../../foundation/auth-management/src/client/oauth2/provider.js'
import type { AuthSourceConfig } from '../../../foundation/auth-management/src/contract.js'

import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
const loadModule = (source: string) => importFixtureModule(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)

const readBody = async (request: import('node:http').IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

interface FakeIdp {
  server: Server
  origin: string
  exchangeAttempts: number
  refreshAttempts: number
  stop(): Promise<void>
}

async function fakeIdp(): Promise<FakeIdp> {
  const challenges = new Map<string, string>()
  let tokenExchanges = 0
  let tokenRefreshes = 0
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/authorize' && request.method === 'GET') {
      const redirect = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const challenge = url.searchParams.get('code_challenge') ?? ''
      const method = url.searchParams.get('code_challenge_method') ?? ''
      if (!redirect || !state || !challenge || method !== 'S256') { response.writeHead(400).end('authorize request is missing PKCE parameters'); return }
      challenges.set(state, challenge)
      response.writeHead(302, { location: `${redirect}?code=auth-code-1&state=${encodeURIComponent(state)}` }).end()
      return
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await readBody(request))
      const grant = form.get('grant_type') ?? ''
      if (grant === 'authorization_code') {
        tokenExchanges += 1
        const verifier = form.get('code_verifier') ?? ''
        const redirectUri = form.get('redirect_uri') ?? ''
        const matching = [...challenges.values()].find(challenge => challenge === createHash('sha256').update(verifier).digest('base64url'))
        if (!verifier || !matching) { response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant', reason: 'pkce' })); return }
        if (form.get('code') !== 'auth-code-1' || !redirectUri || form.get('client_id') !== 'client-1' || form.get('client_secret') !== 'secret-1') {
          response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_request' }))
          return
        }
        challenges.clear()
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'external-access-1', refresh_token: 'external-refresh-1', expires_in: 3600 }))
        return
      }
      if (grant === 'refresh_token') {
        if (form.get('refresh_token') !== 'external-refresh-1' || form.get('client_id') !== 'client-1' || form.get('client_secret') !== 'secret-1') {
          response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        tokenRefreshes += 1
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: `rotated-access-${tokenRefreshes}`, expires_in: 3600 }))
        return
      }
      response.writeHead(400).end('unknown grant')
      return
    }
    if (url.pathname === '/userinfo' && request.method === 'GET') {
      if (request.headers.authorization !== 'Bearer external-access-1') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_token' })); return }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ userId: 'u-100', profile: { userId: 'nested-100' }, name: '测试用户', email: 'u-100@example.com' }))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
  return {
    server, origin,
    get exchangeAttempts() { return tokenExchanges },
    get refreshAttempts() { return tokenRefreshes },
    stop: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

const oauthSource = (idp: FakeIdp, targetBaseUrl: string): AuthSourceConfig & { kind: 'oauth2' } => ({
  key: 'fake-idp', kind: 'oauth2', name: 'Fake IdP', targetBaseUrl,
  oauth2: {
    clientId: 'client-1', authorizeUrl: `${idp.origin}/authorize`, exchangeUrl: `${idp.origin}/token`, userinfoUrl: `${idp.origin}/userinfo`,
    userinfoMethod: 'get', scope: 'base.profile', subjectClaims: ['missing.claim', 'userId'], displayNameClaims: ['name'],
  },
})

async function exchangeComponent(dataDir: string, idp: FakeIdp, artifactDir: string) {
  const artifact = await packAuthManagementService('1.0.0', join(artifactDir, 'server-artifact.json'))
  const serverModule = await loadModule(artifact.files['server.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'auth-server-test', emit: () => {} })
  telemetry.provide(ctx)
  process.env.ICODE_AUTH_SECRET_FAKE_IDP = 'secret-1'
  await ctx.plugin(serverModule.default, { dataDir })
  const service = ctx.get('auth-management-server') as {
    call(input: unknown, principal?: unknown): Promise<any>
    configure(values: Record<string, string>): Promise<unknown>
  }
  const source = oauthSource(idp, idp.origin)
  await service.configure({
    key: source.key, kind: 'oauth2', name: source.name, targetBaseUrl: source.targetBaseUrl,
    clientId: source.oauth2.clientId, authorizeUrl: source.oauth2.authorizeUrl, exchangeUrl: source.oauth2.exchangeUrl, userinfoUrl: source.oauth2.userinfoUrl,
    userinfoMethod: 'get', scope: 'base.profile', subjectClaims: 'missing.claim, userId', displayNameClaims: 'name',
  })
  const channel: OAuthChannel = {
    config: async key => service.call({ action: 'oauth-config', key }, { subject: 'platform-user-1' }),
    exchange: async input => service.call({ action: 'oauth-exchange', ...input }, { subject: 'platform-user-1' }),
    refresh: async input => service.call({ action: 'oauth-refresh', ...input }, { subject: 'platform-user-1' }),
  }
  return { service, channel, close: async () => { await ctx.fiber.dispose(); await telemetry.shutdown(); delete process.env.ICODE_AUTH_SECRET_FAKE_IDP } }
}

const waitFor = async (probe: () => boolean, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('oauth2 source completes a full PKCE authorization-code flow through the real exchange component', { category: 'unit', reason: 'OAuth plugin behavior against in-process IdP fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-oauth-'))
  const idp = await fakeIdp()
  const exchange = await exchangeComponent(join(root, 'server-data'), idp, root)
  try {
    const provider = new OAuth2Provider(oauthSource(idp, idp.origin), { openBrowser: async url => { await (await fetch(url, { redirect: 'follow' })).arrayBuffer() } })
    const started = await provider.login(exchange.channel)
    assert.match(started.authorizeUrl, /code_challenge_method=S256/)
    assert.equal(started.browserError, undefined)
    await waitFor(() => provider.state(undefined).status === 'awaiting-completion', 5_000)
    const session = await provider.complete(exchange.channel)
    assert.equal(session.subject.userId, 'u-100')
    assert.equal(session.subject.displayName, '测试用户')
    assert.equal(session.accessToken, 'external-access-1')
    assert.equal(session.refreshToken, 'external-refresh-1')
    assert.ok(session.expiresAt !== undefined && session.expiresAt > Date.now())
    assert.equal(idp.exchangeAttempts, 1, 'exactly one code exchange')

    const renewed = await provider.refreshSession(exchange.channel, session)
    assert.equal(renewed.accessToken, 'rotated-access-1')
    assert.equal(renewed.refreshToken, 'external-refresh-1', 'a renewal without a new refresh token keeps the original')
    assert.equal(idp.refreshAttempts, 1)

    provider.dispose()
    await assert.rejects(() => provider.complete(exchange.channel), /no authorization flow is in progress/)
  } finally {
    await exchange.close()
    await idp.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('oauth2 source reads a nested subject claim from the IdP response', { category: 'unit', reason: 'The real exchange component must preserve dot-separated configured claim paths.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-nested-oauth-'))
  const idp = await fakeIdp()
  const exchange = await exchangeComponent(join(root, 'server-data'), idp, root)
  const source = oauthSource(idp, idp.origin)
  const provider = new OAuth2Provider({ ...source, oauth2: { ...source.oauth2, subjectClaims: ['profile.userId'] } }, {
    openBrowser: async url => { await (await fetch(url, { redirect: 'follow' })).arrayBuffer() },
  })
  try {
    await exchange.service.configure({
      key: source.key, kind: 'oauth2', name: source.name, targetBaseUrl: source.targetBaseUrl,
      clientId: source.oauth2.clientId, authorizeUrl: source.oauth2.authorizeUrl, exchangeUrl: source.oauth2.exchangeUrl, userinfoUrl: source.oauth2.userinfoUrl,
      userinfoMethod: 'get', scope: 'base.profile', subjectClaims: 'profile.userId', displayNameClaims: 'name',
    })
    await provider.login(exchange.channel)
    await waitFor(() => provider.state(undefined).status === 'awaiting-completion', 5_000)
    const session = await provider.complete(exchange.channel)
    assert.equal(session.subject.userId, 'nested-100')
  } finally {
    provider.dispose()
    await exchange.close()
    await idp.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('the loopback callback rejects a forged state and the flow surfaces the failure', { category: 'unit', reason: 'OAuth plugin behavior against in-process IdP fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-state-'))
  const idp = await fakeIdp()
  const exchange = await exchangeComponent(join(root, 'server-data'), idp, root)
  try {
    const provider = new OAuth2Provider(oauthSource(idp, idp.origin), {
      openBrowser: async url => {
        const redirectUri = new URL(url).searchParams.get('redirect_uri')!
        await (await fetch(`${redirectUri}?code=attacker-code&state=attacker-state`)).arrayBuffer()
      },
    })
    try {
      await provider.login(exchange.channel)
      await waitFor(() => provider.state(undefined).status === 'error', 5_000)
      assert.match(provider.state(undefined).lastError ?? '', /state mismatch/)
      await assert.rejects(() => provider.complete(exchange.channel), /authorization failed: .*state mismatch/)
      assert.equal(idp.exchangeAttempts, 0, 'a forged callback must never reach the token exchange')
    } finally {
      provider.dispose()
    }
  } finally {
    await exchange.close()
    await idp.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('a timed-out oauth2 flow releases its loopback listener', { category: 'unit', reason: 'OAuth plugin behavior against in-process IdP fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const source: AuthSourceConfig & { kind: 'oauth2' } = { key: 'silent-idp', kind: 'oauth2', name: 'Silent IdP', targetBaseUrl: 'http://127.0.0.1:1', oauth2: { clientId: 'client-1', authorizeUrl: 'http://127.0.0.1:1/authorize', exchangeUrl: 'http://127.0.0.1:1/token', userinfoUrl: 'http://127.0.0.1:1/userinfo', userinfoMethod: 'get', subjectClaims: ['userId'], displayNameClaims: [] } }
  const provider = new OAuth2Provider(source, { openBrowser: async () => {}, flowTimeoutMs: 150 })
  const channel: OAuthChannel = { config: async () => ({ authorizeUrl: 'http://127.0.0.1:1/authorize', clientId: 'client-1' }), exchange: async () => { throw new Error('unused') }, refresh: async () => { throw new Error('unused') } }
  try {
    const started = await provider.login(channel)
    const port = new URL(new URL(started.authorizeUrl).searchParams.get('redirect_uri')!).port
    await waitFor(() => provider.state(undefined).status === 'error', 5_000)
    assert.match(provider.state(undefined).lastError ?? '', /timed out/)
    const deadline = Date.now() + 3_000
    for (;;) {
      try { await fetch(`http://127.0.0.1:${port}/callback?code=x&state=y`) } catch { break }
      if (Date.now() > deadline) assert.fail('the loopback listener still answers after the flow failed')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  } finally {
    provider.dispose()
  }
})

test('a lazily expired oauth2 flow preserves its timeout reason after listener cleanup', { category: 'unit', reason: 'OAuth plugin behavior against in-process IdP fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const source: AuthSourceConfig & { kind: 'oauth2' } = { key: 'silent-idp', kind: 'oauth2', name: 'Silent IdP', targetBaseUrl: 'http://127.0.0.1:1', oauth2: { clientId: 'client-1', authorizeUrl: 'http://127.0.0.1:1/authorize', exchangeUrl: 'http://127.0.0.1:1/token', userinfoUrl: 'http://127.0.0.1:1/userinfo', userinfoMethod: 'get', subjectClaims: ['userId'], displayNameClaims: [] } }
  let now = 0
  const provider = new OAuth2Provider(source, { openBrowser: async () => {}, flowTimeoutMs: 150, now: () => now })
  const channel: OAuthChannel = { config: async () => ({ authorizeUrl: 'http://127.0.0.1:1/authorize', clientId: 'client-1' }), exchange: async () => { throw new Error('unused') }, refresh: async () => { throw new Error('unused') } }
  try {
    const started = await provider.login(channel)
    const port = new URL(new URL(started.authorizeUrl).searchParams.get('redirect_uri')!).port
    now = 151
    assert.equal(provider.state(undefined).status, 'error')
    await new Promise(resolve => setImmediate(resolve))
    assert.match(provider.state(undefined).lastError ?? '', /timed out/)
    const deadline = Date.now() + 3_000
    for (;;) {
      try { await fetch(`http://127.0.0.1:${port}/callback?code=x&state=y`) } catch { break }
      if (Date.now() > deadline) assert.fail('the loopback listener still answers after the flow failed')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  } finally {
    provider.dispose()
  }
})

test('auth-management-server requires identity, hides the secret and resolves claim candidates', { category: 'unit', reason: 'OAuth plugin behavior against in-process IdP fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-server-'))
  const idp = await fakeIdp()
  const exchange = await exchangeComponent(join(root, 'server-data'), idp, root)
  try {
    await assert.rejects(() => exchange.service.call({ action: 'sources' }), (error: Error & { status?: number }) => error.status === 401)
    await assert.rejects(() => exchange.service.call({ action: 'oauth-config', key: 'unknown' }, { subject: 'platform-user-1' }), (error: Error & { status?: number }) => error.status === 404)
    const sources = await exchange.service.call({ action: 'sources' }, { subject: 'platform-user-1' })
    assert.equal(sources.length, 1)
    assert.ok(!JSON.stringify(sources).includes('secret'), 'secrets never appear in the client-facing source list')
    const config = await exchange.service.call({ action: 'oauth-config', key: 'fake-idp' }, { subject: 'platform-user-1' })
    assert.deepEqual(config, { authorizeUrl: `${idp.origin}/authorize`, clientId: 'client-1', scope: 'base.profile' })
    await assert.rejects(() => exchange.service.call({ action: 'oauth-exchange', key: 'fake-idp', code: 'x', redirectUri: 'https://evil.example.com/callback', codeVerifier: 'a'.repeat(43) }, { subject: 'p' }), (error: Error & { status?: number }) => error.status === 400)
    assert.equal(idp.exchangeAttempts, 0)
    delete process.env.ICODE_AUTH_SECRET_FAKE_IDP
    await assert.rejects(() => exchange.service.call({ action: 'oauth-exchange', key: 'fake-idp', code: 'auth-code-1', redirectUri: 'http://127.0.0.1:1/callback', codeVerifier: 'b'.repeat(43) }, { subject: 'p' }), (error: Error & { status?: number }) => error.status === 500 && /ICODE_AUTH_SECRET_FAKE_IDP/.test(error.message))
    process.env.ICODE_AUTH_SECRET_FAKE_IDP = 'secret-1'
  } finally {
    await exchange.close()
    await idp.stop()
    await rm(root, { recursive: true, force: true })
  }
})

test('oauth2 invoke sends the bearer token and refreshes once through the server component', { category: 'unit', reason: 'OAuth plugin behavior against in-process IdP fixtures; no runtime business flow is exercised.', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-oauth-invoke-'))
  const idp = await fakeIdp()
  const exchange = await exchangeComponent(join(root, 'server-data'), idp, root)
  const seen: string[] = []
  const target: Server = createServer((request, response) => {
    seen.push(String(request.headers.authorization ?? ''))
    if (request.headers.authorization === 'Bearer external-access-1') { response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'expired' })); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, authorization: request.headers.authorization }))
  })
  await new Promise<void>(resolve => target.listen(0, '127.0.0.1', resolve))
  const targetOrigin = `http://127.0.0.1:${(target.address() as import('node:net').AddressInfo).port}`
  const clientData = join(root, 'client-data')
  const { writeFile, mkdir } = await import('node:fs/promises')
  await mkdir(clientData, { recursive: true })
  await writeFile(join(clientData, 'sessions.json'), JSON.stringify([
    { sourceKey: 'fake-idp', kind: 'oauth2', subject: { userId: 'u-100' }, accessToken: 'external-access-1', refreshToken: 'external-refresh-1', obtainedAt: Date.now(), expiresAt: Date.now() + 3600_000 },
  ]))
  await exchange.service.configure({
    key: 'fake-idp', kind: 'oauth2', name: 'Fake IdP', targetBaseUrl: targetOrigin,
    clientId: 'client-1', authorizeUrl: `${idp.origin}/authorize`, exchangeUrl: `${idp.origin}/token`, userinfoUrl: `${idp.origin}/userinfo`,
    userinfoMethod: 'get', scope: 'base.profile', subjectClaims: 'userId', displayNameClaims: 'name',
  })
  const clientArtifact = await packAuthManagement('1.0.0', join(root, 'client-artifact.json'))
  const businessModule = await loadModule(clientArtifact.files['business.js']!)
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'auth-oauth-invoke-test', emit: () => {} })
  telemetry.provide(ctx)
  const callPlugin = async (pluginId: string, input: any) => exchange.service.call(input.input, { subject: 'platform-user-1' })
  try {
    await ctx.plugin(businessModule.default, { dataDir: clientData })
    const service = ctx.get('auth-management') as { call(input: unknown, callPlugin?: unknown): Promise<any> }
    await assert.rejects(() => service.call({ action: 'login', sourceKey: 'fake-idp' }), /cross-plugin calls are not available/)
    await assert.rejects(() => service.call({ action: 'complete', sourceKey: 'fake-idp' }, callPlugin), /no authorization flow is in progress/)
    const listed = await service.call({ action: 'list' }, callPlugin)
    assert.equal(listed.providers.length, 1)
    assert.equal(listed.providers[0].status, 'authenticated')
    const invoked = await service.call({ action: 'invoke', sourceKey: 'fake-idp', request: { path: '/api/me' } }, callPlugin)
    assert.equal(invoked.status, 200)
    assert.equal(invoked.body.authorization, 'Bearer rotated-access-1')
    assert.deepEqual(seen, ['Bearer external-access-1', 'Bearer rotated-access-1'])
    assert.equal(idp.refreshAttempts, 1)
  } finally {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    await exchange.close()
    await idp.stop()
    await new Promise<void>(resolve => target.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test('auth browser launcher keeps the full authorize URL intact on Windows command lines', { category: 'unit', reason: 'Pure command-line construction; the cmd /c start ampersand truncation must stay pinned.', timeout: 10_000 }, async () => {
  const url = 'https://idp.example.com/authorize?client_id=client-1&redirect_uri=http://localhost:51234/callback&state=abc'
  const windows = browserOpenCommand(url, 'win32', 'C:/Windows')
  assert.equal(windows.command, join('C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'))
  assert.equal(windows.args.at(-1), `$ErrorActionPreference='Stop'; Start-Process '${url}'`)
  assert.deepEqual(browserOpenCommand(url, 'darwin'), { command: 'open', args: [url] })
  assert.deepEqual(browserOpenCommand(url, 'linux'), { command: 'xdg-open', args: [url] })
})

test('auth-management: the Windows browser launcher keeps the authorize URL intact as one quoted argument', { category: 'unit', reason: 'Pure per-platform browser command selection; no runtime business flow is exercised.' }, () => {
  const url = 'https://idp.example.com/authorize?client_id=a&redirect_uri=http%3A%2F%2Flocalhost%3A8788%2Fcallback&state=s&scope=base.profile'
  const windows = browserOpenCommand(url, 'win32', 'C:/Windows')
  assert.ok(!windows.command.includes('cmd'), 'cmd /c start splits the URL at & and drops redirect_uri')
  assert.ok(windows.command.endsWith(join('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')))
  assert.deepEqual(windows.args, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; Start-Process '${url}'`])
  assert.deepEqual(browserOpenCommand(url, 'darwin'), { command: 'open', args: [url] })
  assert.deepEqual(browserOpenCommand(url, 'linux'), { command: 'xdg-open', args: [url] })
  assert.throws(() => browserOpenCommand(url, 'win32', ''), /SystemRoot/)
})


test('auth-management: manual OAuth link preserves callback parameters after automatic launch failure', { category: 'unit', reason: 'Chromium mounts the shipped plugin UI and clicks the manual link against an IdP that checks the decoded callback and state.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-oauth-link-'))
  const artifact = await packAuthManagement('1.0.0', join(root, 'artifact.json'))
  let authorizing = false
  const callback = 'http://127.0.0.1:8788/callback'
  const state = "state&\"quoted'"
  let authorizeUrl = ''
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1')
    if (url.pathname === '/ui.js') { response.setHeader('content-type', 'text/javascript'); response.end(artifact.files['ui.js']); return }
    if (url.pathname === '/app.js') { response.setHeader('content-type', 'text/javascript'); response.end(`import { mount } from '/ui.js';
mount(document.querySelector('main'),{observation:{tracedFetch:(_name,url,init)=>fetch(url,init)},signal:new AbortController().signal,setDirty(){},reportError(){},contributionId:'fixture',preview:false});`); return }
    if (url.pathname.startsWith('/authorize')) {
      response.statusCode = url.searchParams.get('redirect_uri') === callback && url.searchParams.get('state') === state ? 200 : 400
      response.end(response.statusCode === 200 ? 'IdP accepted authorization parameters' : 'invalid callback or state')
      return
    }
    if (url.pathname === '/api/bundles/auth-management/call') {
      const command = JSON.parse(await readBody(request))
      let result: unknown
      const state = {id:'fake-idp',kind:'oauth2',name:'External',status:authorizing ? 'authorizing' : 'anonymous'}
      if (command.action === 'login') { authorizing = true; result = {state:{...state,status:'authorizing'},authorizeUrl,browserError:'fixture launch failed'} }
      else result = {providers:[state]}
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
    await page.locator('[data-action=login]').click()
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
