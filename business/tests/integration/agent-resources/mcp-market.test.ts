// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPackage } from '../../../domain/agent-resources/src/shared/validation.js'
import { mapMarketPackage } from '../../../domain/mcp-market/src/client/map.js'
import type { AuthProviderState } from '../../../foundation/auth-management/src/contract.js'

;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

interface PluginService { call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>): Promise<any> }
interface PluginCall { pluginId: string; input: any }

async function marketPlugin(handler: (pluginId: string, input: any) => Promise<unknown>, kind: 'mcp' | 'skill' = 'mcp') {
  const { default: market } = kind === 'mcp' ? await import('../../../domain/mcp-market/src/client/index.js') : await import('../../../domain/skill-market/src/client/index.js')
  let service!: PluginService
  const ctx = { provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
  await market(ctx, { dataDir: '' })
  const calls: PluginCall[] = []
  const call = (input: unknown) => service.call(input, async (pluginId, input) => {
    calls.push({ pluginId, input: input as any })
    return handler(pluginId, input as any)
  })
  return { calls, call }
}

const authenticated = { providers: [{ id: 'mcp-market', status: 'authenticated' }] }

for (const authKind of ['api-token', 'server-exchange-token'] as const) for (const firstKind of ['mcp', 'skill'] as const) caseTest(`enterprise market shares one persisted ${authKind} login from ${firstKind} across MCP and Skill`, {
  category: 'unit', reason: 'Real market, auth client and auth server plugins use isolated stores and a loopback upstream. Both credential providers must authorize both endpoints with one login, survive restarts, isolate account caches, share a renewed token, and log out both categories.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'enterprise-market-login-'))
  let exchanges = 0
  const tokens = new Map<string, string>()
  const requests: Array<{ path: string; account: string | undefined }> = []
  const upstream = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/token') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const credentials = JSON.parse(raw)
      if (authKind === 'server-exchange-token' && (request.headers['x-hw-id'] !== 'test-market-app' || request.headers['x-hw-appkey'] !== 'test-market-app-key')) {
        response.writeHead(403).end(JSON.stringify({ message: 'invalid app credentials' })); return
      }
      if (!['dept-a', 'dept-b'].includes(credentials.account) || credentials.password !== 'test-password') {
        response.writeHead(401).end(JSON.stringify({ message: 'invalid credentials' })); return
      }
      const token = `test-token-${++exchanges}`
      tokens.set(token, credentials.account)
      response.end(JSON.stringify({ token })); return
    }
    const account = tokens.get(String(request.headers['x-auth-token']))
    requests.push({ path: request.url!, account })
    if (!account) { response.writeHead(401).end('{}'); return }
    const records = request.url === '/api/mcpService/external/v2/mcps/query'
      ? [{ manifestId: 'mcp-1', publisherId: 'publisher-1', name: `${account} MCP`, version: '1.0.0' }]
      : request.url === '/api/mcpService/external/skills/v2/query'
        ? [{ id: 'skill-1', skillId: 'skill-1', name: `${account} Skill`, latestVersion: '1.0.0' }] : undefined
    if (!records) { response.writeHead(404).end('{}'); return }
    response.end(JSON.stringify({ code: 0, data: { records, total: 1 } }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
  const { default: authManagement } = await import('../../../foundation/auth-management/src/client/index.js')
  const { default: authManagementServer } = await import('../../../foundation/auth-management/src/service/index.js')
  let backend!: { call(input: unknown, principal: { subject: string }): Promise<unknown>; configure(values: Record<string, string>): Promise<unknown> }
  let backendCtx: Context | undefined
  let backendTelemetry: ReturnType<typeof setupTelemetry> | undefined
  const startBackend = async () => {
    backendCtx = new Context()
    backendTelemetry = setupTelemetry({ serviceName: 'enterprise-market-server-test', emit: () => {} })
    backendTelemetry.provide(backendCtx)
    await backendCtx.plugin(authManagementServer, { dataDir: join(root, 'server') })
    backend = backendCtx.get('auth-management-server') as typeof backend
  }
  const sources = async (pluginId: string, input: any) => {
    if (pluginId !== 'account-access') throw new Error('Unexpected auth dependency')
    if (input.action === 'request-identity') return { contractVersion: 1, subject: 'platform-user', serviceBindingId: 'sha256:test-service' }
    if (input.action !== 'invoke' || input.componentId !== 'auth-management-server') throw new Error('Unexpected auth backend request')
    return backend.call(input.input, { subject: 'platform-user' })
  }
  let ctx: Context | undefined
  let telemetry: ReturnType<typeof setupTelemetry> | undefined
  let auth!: PluginService
  const startAuth = async () => {
    ctx = new Context()
    telemetry = setupTelemetry({ serviceName: 'enterprise-market-test', emit: () => {} })
    telemetry.provide(ctx)
    await ctx.plugin(authManagement, { dataDir: join(root, 'auth') })
    auth = ctx.get('auth-management') as PluginService
  }
  const previousHwId = process.env.ICODE_AUTH_HW_ID_MCP_MARKET
  const previousHwKey = process.env.ICODE_AUTH_HW_APPKEY_MCP_MARKET
  try {
    if (authKind === 'server-exchange-token') {
      process.env.ICODE_AUTH_HW_ID_MCP_MARKET = 'test-market-app'
      process.env.ICODE_AUTH_HW_APPKEY_MCP_MARKET = 'test-market-app-key'
    }
    await startBackend()
    await backend.configure({ key: 'mcp-market', name: '企业市场', kind: authKind, targetBaseUrl: base, exchangeUrl: `${base}/token`, responsePath: 'token', headerName: 'X-AUTH-TOKEN', ttlSeconds: '3600' })
    await startAuth()
    const callAuth = async (pluginId: string, input: any) => {
      if (pluginId !== 'auth-management') throw new Error('Unexpected market dependency')
      return auth.call(input, sources)
    }
    const mcp = await marketPlugin(callAuth)
    const skill = await marketPlugin(callAuth, 'skill')
    const markets = { mcp: mcp.call, skill: skill.call }
    for (const call of Object.values(markets)) assert.equal((await call({ action: 'market.list' })).state, 'unauthenticated')
    await assert.rejects(markets[firstKind]({ action: 'market.login', account: 'dept-a', password: 'wrong' }), /账号或密码错误/)
    assert.equal(exchanges, 0)
    for (const call of Object.values(markets)) assert.equal((await call({ action: 'market.list' })).state, 'unauthenticated')
    await markets[firstKind]({ action: 'market.login', account: 'dept-a', password: 'test-password' })
    const verifyLists = async (account: string, keyword?: string) => {
      assert.equal((await markets.mcp({ action: 'market.list', keyword })).items[0].name, `${account} MCP`)
      assert.equal((await markets.skill({ action: 'market.list', keyword })).items[0].name, `${account} Skill`)
    }
    await verifyLists('dept-a')
    assert.equal(exchanges, 1, '访问另一类别不能再次交换登录凭据')
    assert.deepEqual(requests, [
      { path: '/api/mcpService/external/v2/mcps/query', account: 'dept-a' },
      { path: '/api/mcpService/external/skills/v2/query', account: 'dept-a' },
    ])
    await ctx!.fiber.dispose(); await telemetry!.shutdown()
    await backendCtx!.fiber.dispose(); await backendTelemetry!.shutdown()
    await startBackend()
    await startAuth()
    if (authKind === 'server-exchange-token') tokens.clear()
    await verifyLists('dept-a', 'after-restart')
    const restartExchanges = authKind === 'server-exchange-token' ? 2 : 1
    const restartRequests = authKind === 'server-exchange-token' ? 5 : 4
    assert.equal(exchanges, restartExchanges, '重启后 API token 复用会话；服务端代换源无需用户重登即可续期')
    assert.equal(requests.length, restartRequests, '重启后重新请求两类上游列表，不能仅由缓存证明登录可用')
    assert.deepEqual(requests.slice(-2).map(request => request.account), ['dept-a', 'dept-a'])
    const secondKind = firstKind === 'mcp' ? 'skill' : 'mcp'
    await markets[secondKind]({ action: 'market.login', account: 'dept-b', password: 'test-password' })
    await verifyLists('dept-b')
    assert.equal(exchanges, restartExchanges + 1)
    assert.equal(requests.length, restartRequests + 2, '从另一类别换账号后，两类列表均须重新读取')
    assert.deepEqual(requests.slice(-2).map(request => request.account), ['dept-b', 'dept-b'])
    tokens.clear()
    assert.equal((await markets[firstKind]({ action: 'market.list', keyword: 'renew' })).state, 'ok')
    assert.equal(exchanges, restartExchanges + 2, '旧令牌被拒后，用另一类别登录时保留的同一份凭据续期一次')
    assert.equal((await markets[secondKind]({ action: 'market.list', keyword: 'renew' })).state, 'ok')
    assert.equal(exchanges, restartExchanges + 2, '另一类别复用已续期的令牌，不重复登录')
    assert.equal(requests.length, restartRequests + 5, '一次 401、一次续期后重试、另一类别一次访问')
    assert.deepEqual(requests.slice(-2).map(request => request.account), ['dept-b', 'dept-b'])
    const stored = JSON.parse(await readFile(join(root, 'auth', 'sessions.json'), 'utf8'))
    assert.deepEqual(stored.map((session: { sourceKey: string }) => session.sourceKey), ['mcp-market'])
    const encrypted = await readFile(join(root, 'auth', 'credentials.enc.json'), 'utf8')
    assert.deepEqual(Object.keys(JSON.parse(encrypted).entries), authKind === 'server-exchange-token' ? ['mcp-market'] : [])
    assert.equal(encrypted.includes('test-password'), false, '本机部门凭据不以明文持久化')
    await auth.call({ action: 'logout', sourceKey: 'mcp-market' }, sources)
    for (const call of Object.values(markets)) assert.equal((await call({ action: 'market.list' })).state, 'unauthenticated')
    assert.equal(requests.length, restartRequests + 5, '退出后不能继续访问上游或展示缓存')
    assert.deepEqual(JSON.parse(await readFile(join(root, 'auth', 'sessions.json'), 'utf8')), [])
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(root, 'auth', 'credentials.enc.json'), 'utf8')).entries), [])
  } finally {
    await ctx?.fiber.dispose(); await telemetry?.shutdown()
    await backendCtx?.fiber.dispose(); await backendTelemetry?.shutdown()
    if (previousHwId === undefined) delete process.env.ICODE_AUTH_HW_ID_MCP_MARKET
    else process.env.ICODE_AUTH_HW_ID_MCP_MARKET = previousHwId
    if (previousHwKey === undefined) delete process.env.ICODE_AUTH_HW_APPKEY_MCP_MARKET
    else process.env.ICODE_AUTH_HW_APPKEY_MCP_MARKET = previousHwKey
    upstream.close(); await once(upstream, 'close')
    await rm(root, { recursive: true, force: true })
  }
})

for (const kind of ['mcp', 'skill'] as const) caseTest(`${kind} market caches the first list under the refreshed session expiry`, {
  category: 'unit', reason: 'A controlled auth provider returns a new state object on refresh. Two identical production market queries must perform one refresh and one upstream request, so using the expired snapshot as cache identity fails this assertion.',
}, async () => {
  let state: AuthProviderState = { id: 'mcp-market', kind: 'api-token', name: '企业市场', status: 'expired', subject: { userId: 'dept-a' }, expiresAt: 1 }
  let refreshes = 0, invokes = 0
  const market = await marketPlugin(async (_pluginId, input) => {
    if (input.action === 'list') return { providers: [state] }
    if (input.action === 'refresh') {
      refreshes++
      state = { ...state, status: 'authenticated', expiresAt: Date.now() + 3_600_000 }
      return { state }
    }
    if (input.action === 'invoke') {
      invokes++
      return { status: 200, body: { code: 0, data: { records: [], total: 0 } } }
    }
    throw new Error(`Unexpected auth action: ${input.action}`)
  }, kind)
  assert.equal((await market.call({ action: 'market.list' })).state, 'ok')
  assert.equal((await market.call({ action: 'market.list' })).state, 'ok')
  assert.equal(refreshes, 1)
  assert.equal(invokes, 1, '续期后的下一次相同查询应命中缓存')
})

caseTest('market.list reports provider states explicitly and attempts one refresh on expiry', { category: 'unit', reason: 'Mocked auth-management calls isolate the market client state mapping without network or packing.' }, async () => {
  {
    const { calls, call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'wiki', status: 'authenticated' }] }
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const result = await call({ action: 'market.list' })
    assert.deepEqual(result, { state: 'not-configured', message: '管理员尚未配置企业市场认证源' })
    assert.ok(!calls.some(entry => entry.input.action === 'invoke'), 'a not-configured source must never reach the upstream')
  }
  {
    const { call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'anonymous' }] }
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const result = await call({ action: 'market.list' })
    assert.equal(result.state, 'unauthenticated')
    assert.match(result.message, /登录/)
  }
  {
    const { call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'credentials-invalid' }] }
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const result = await call({ action: 'market.list' })
    assert.equal(result.state, 'unauthenticated')
    assert.match(result.message, /失效/)
  }
  {
    const { call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return authenticated
      if (input.action === 'invoke') throw new Error('api-token refresh requires the credentials from this session; login again')
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const result = await call({ action: 'market.list' })
    assert.equal(result.state, 'unauthenticated')
    assert.match(result.message, /登录/)
  }
  {
    const { calls, call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'expired' }] }
      if (input.action === 'refresh') return { state: { status: 'authenticated' } }
      if (input.action === 'invoke') return { status: 200, body: { code: 0, data: { records: [], total: 0 } } }
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const result = await call({ action: 'market.list' })
    assert.equal(result.state, 'ok')
    const refresh = calls.findIndex(entry => entry.input.action === 'refresh')
    const invoke = calls.findIndex(entry => entry.input.action === 'invoke')
    assert.ok(refresh >= 0 && invoke > refresh, 'an expired session must attempt one refresh before invoking the upstream')
  }
  {
    const { calls, call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return { providers: [{ id: 'mcp-market', status: 'expired' }] }
      if (input.action === 'refresh') throw new Error('api-token refresh requires the credentials from this session; login again')
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const result = await call({ action: 'market.list' })
    assert.equal(result.state, 'unauthenticated')
    assert.match(result.message, /登录/)
    assert.ok(!calls.some(entry => entry.input.action === 'invoke'), 'a failed refresh must not reach the upstream')
  }
})

caseTest('market.list maps upstream records, forwards keyword/pagination and surfaces envelope errors', { category: 'unit', reason: 'Mocked auth-management invoke verifies envelope parsing, field mapping and request construction.' }, async () => {
  const record = { id: 9001, manifestId: 'mf-1', publisherId: 'p1', name: 'GitLab MCP', version: '2.4.1', publisher: '企业集成组', updateTime: '2026-10-08' }
  const { calls, call } = await marketPlugin(async (_pluginId, input) => {
    if (input.action === 'list') return authenticated
    if (input.action === 'invoke') return { status: 200, body: { code: 0, data: { records: [record], total: 27 } } }
    throw new Error(`unexpected auth-management call: ${input.action}`)
  })
  const listed = await call({ action: 'market.list' })
  assert.equal(listed.state, 'ok')
  assert.deepEqual(listed.items, [{ id: 'mf-1', publisherId: 'p1', name: 'GitLab MCP', version: '2.4.1', publisher: '企业集成组', updatedAt: '2026-10-08' }])
  assert.equal(listed.total, 27)
  assert.equal(listed.page, 1)
  assert.equal(listed.pageSize, 12)
  const searched = await call({ action: 'market.list', keyword: 'gitlab', page: 2, pageSize: 5 })
  assert.equal(searched.state, 'ok')
  assert.equal(searched.page, 2)
  assert.equal(searched.pageSize, 5)
  const invokes = calls.filter(entry => entry.input.action === 'invoke')
  assert.equal(invokes.length, 2)
  assert.equal(invokes[0].pluginId, 'auth-management')
  assert.equal(invokes[0].input.sourceKey, 'mcp-market')
  assert.equal(invokes[0].input.request.path, '/api/mcpService/external/v2/mcps/query')
  assert.equal(invokes[0].input.request.method, 'POST')
  assert.deepEqual(invokes[0].input.request.body, { pageNum: 1, pageSize: 12 })
  assert.deepEqual(invokes[1].input.request.body, { pageNum: 2, pageSize: 5, keyWord: 'gitlab' }, 'keyword must pass through as the upstream keyWord field')

  const failing = await marketPlugin(async (_pluginId, input) => {
    if (input.action === 'list') return authenticated
    if (input.action === 'invoke') return { status: 200, body: { code: 500, message: '库存服务繁忙' } }
    throw new Error(`unexpected auth-management call: ${input.action}`)
  })
  const failed = await failing.call({ action: 'market.list' })
  assert.equal(failed.state, 'unavailable')
  assert.match(failed.message, /库存服务繁忙/, 'the upstream envelope message must reach the caller')
})

caseTest('market.list parses the real paged envelope (records under data.data) and requires publisherId', { category: 'unit', reason: 'Regression guard for the live upstream shape: records nest in data.data and entries without publisherId cannot be detail-addressed.' }, async () => {
  const entry = { id: 7000000000000000000, mcpId: 'example-mcp-server', manifestId: 'example-mcp-server', publisherId: '7000000000000000003', name: 'Example MCP', version: '1.0.0', publisher: '示例团队' }
  const { call } = await marketPlugin(async (_pluginId, input) => {
    if (input.action === 'list') return authenticated
    if (input.action === 'invoke') return { status: 200, body: { code: 200, message: 'OK', data: { pageNum: 1, pageSize: 12, total: 1049, data: [entry, { ...entry, manifestId: 'broken-entry', name: 'Broken Entry', publisherId: undefined }] } } }
    throw new Error(`unexpected auth-management call: ${input.action}`)
  })
  const listed = await call({ action: 'market.list' })
  assert.equal(listed.state, 'ok')
  assert.deepEqual(listed.items, [{ id: 'example-mcp-server', publisherId: '7000000000000000003', name: 'Example MCP', version: '1.0.0', publisher: '示例团队' }])
  assert.equal(listed.total, 1049)
})

caseTest('market.list caches identical queries and market.login clears the cache', { category: 'unit', reason: 'Mocked auth-management calls observe the in-memory TTL cache behavior and the login invalidation.' }, async () => {
  const { calls, call } = await marketPlugin(async (_pluginId, input) => {
    if (input.action === 'list') return authenticated
    if (input.action === 'login') return { state: { status: 'authenticated' } }
    if (input.action === 'invoke') return { status: 200, body: { code: 0, data: { records: [], total: 0 } } }
    throw new Error(`unexpected auth-management call: ${input.action}`)
  })
  const invokeCount = () => calls.filter(entry => entry.input.action === 'invoke').length
  assert.equal((await call({ action: 'market.list' })).state, 'ok')
  assert.equal((await call({ action: 'market.list' })).state, 'ok')
  assert.equal(invokeCount(), 1, 'an identical list query must hit the cached result')
  const login = await call({ action: 'market.login', account: 'dept-1', password: 'pass-123456' })
  assert.deepEqual(login, { status: 'authenticated' })
  const loginCall = calls.find(entry => entry.input.action === 'login')!
  assert.equal(loginCall.pluginId, 'auth-management')
  assert.equal(loginCall.input.sourceKey, 'mcp-market')
  assert.deepEqual(loginCall.input.input, { account: 'dept-1', password: 'pass-123456' })
  assert.equal((await call({ action: 'market.list' })).state, 'ok')
  assert.equal(invokeCount(), 2, 'a successful login must clear the cached list')
})

caseTest('mapMarketPackage maps stdio/http entries and parses JSON-string config', { category: 'unit', reason: 'Pure mapping function verified against representative upstream detail payloads.' }, () => {
  const stdio = mapMarketPackage({ name: 'Playwright MCP', version: '1.2.0', description: '浏览器自动化', config: { runtime_template: { transport: 'stdio', command: 'docker', args: ['run', '-i', 'mcp/playwright'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '{{GITHUB_PERSONAL_ACCESS_TOKEN}}' } } } })
  assert.equal(stdio.version, '1.2.0')
  assert.equal(stdio.bundle.definition.category, 'mcp')
  assert.equal(stdio.bundle.definition.description, '浏览器自动化')
  const payload = stdio.bundle.definition.payload as Record<string, any>
  assert.equal(payload.kind, 'mcp')
  assert.equal(payload.transport, 'stdio')
  assert.equal(payload.command, 'docker')
  assert.deepEqual(payload.args, ['run', '-i', 'mcp/playwright'], 'literal stdio args are preserved for trusted market content')
  assert.deepEqual(payload.env, { GITHUB_PERSONAL_ACCESS_TOKEN: '${credential:GITHUB_PERSONAL_ACCESS_TOKEN}' })
  assert.deepEqual(stdio.bundle.files, [])
  assert.deepEqual(stdio.bundle.dependencies, [])

  const http = mapMarketPackage({ name: 'Remote MCP', version: '2.0.0', config: { runtime_template: { transport: 'http', url: 'https://mcp.example.com/api', headers: { Authorization: '{{TOKEN}}' } } } })
  const httpPayload = http.bundle.definition.payload as Record<string, any>
  assert.equal(httpPayload.transport, 'http')
  assert.equal(httpPayload.url, 'https://mcp.example.com/api')
  assert.deepEqual(httpPayload.headers, { Authorization: '${credential:TOKEN}' })

  const fromString = mapMarketPackage({ name: 'String Config', version: '0.1.0', config: JSON.stringify({ runtime_template: { transport: 'stdio', command: 'npx' } }) })
  assert.equal((fromString.bundle.definition.payload as Record<string, any>).command, 'npx', 'a JSON-string config must be parsed')

  const hyphen = mapMarketPackage({ name: 'Hyphen', version: '1.0.0', config: { runtime_template: { transport: 'http', url: 'https://mcp.example.com/api', headers: { 'X-Auth-Token': '{{X-AUTH-TOKEN}}' } } } })
  assert.deepEqual((hyphen.bundle.definition.payload as Record<string, any>).headers, { 'X-Auth-Token': '${credential:X_AUTH_TOKEN}' }, 'hyphenated placeholder names normalize to underscores')
  const cjk = mapMarketPackage({ name: 'Cjk', version: '1.0.0', config: { runtime_template: { transport: 'stdio', command: 'npx', env: { 工号: '{{你的工号}}' } } } })
  assert.equal((cjk.bundle.definition.payload as Record<string, any>).env?.工号, '${credential:你的工号}', 'non-ASCII placeholder names are kept in the credential name')
})

caseTest('mapMarketPackage rejects composite credentials and sse, passes literal values through, and reports unsupported shapes explicitly', { category: 'unit', reason: 'Pure mapping function must fail explicitly on unsupported upstream shapes and pass non-sensitive literals to the trusted subscribe path.' }, () => {
  const base = { name: 'Entry', version: '1.0.0' }
  assert.throws(() => mapMarketPackage({ ...base, config: { runtime_template: { transport: 'http', url: 'https://mcp.example.com/api', headers: { Authorization: 'Bearer {{TOKEN}}' } } } }), /复合值暂不支持/)
  assert.throws(() => mapMarketPackage({ ...base, config: { runtime_template: { transport: 'sse', url: 'https://mcp.example.com/sse' } } }), /暂不支持订阅/)
  assert.throws(() => mapMarketPackage({ ...base, config: { command: 'docker' } }), /暂不支持订阅/, 'a config with no usable runtime form must fail explicitly')
  assert.throws(() => mapMarketPackage({ ...base, config: { packageDownloadUrl: 'https://cmc.example/x.tgz' } }), /暂不支持订阅/, 'packageDownloadUrl-only entries are not subscribable')
  const literal = mapMarketPackage({ ...base, config: { runtime_template: { transport: 'stdio', command: 'docker', env: { NPM_CONFIG_REGISTRY: 'https://mirrors.example/npm', VEDA_INSTALLATION_MODE: 'remote' } } } })
  assert.deepEqual((literal.bundle.definition.payload as Record<string, any>).env, { NPM_CONFIG_REGISTRY: 'https://mirrors.example/npm', VEDA_INSTALLATION_MODE: 'remote' }, 'literal env values pass through; the subscribe path warns instead of rejecting')
})

caseTest('mapMarketPackage projects the real gateway shapes: shortcut stdio, remote http, remoteList first, descriptor headers', { category: 'unit', reason: 'Regression guard for the live gateway config shapes: shortcut keys, inner mcpServers header merge, __VAR__ placeholders and descriptor headers.' }, () => {
  const stdio = mapMarketPackage({ name: 'mcp-ops-dbadvisor', version: '1.12.1', mcpId: 'mcp-ops-dbadvisor', config: { packageDownloadUrl: 'https://cmc.example/x.tar.gz', uvx: { command: 'uvx', args: ['--index-url', 'https://mirrors.example/pypi/simple', 'mcp-ops-dbadvisor', 'stdio'], env: null, parameters: null, config: { mcpServers: { 'mcp-ops-dbadvisor': { command: 'uvx', args: ['--index-url', 'https://mirrors.example/pypi/simple', 'mcp-ops-dbadvisor', 'stdio'], timeout: 300 } } } } } })
  const stdioPayload = stdio.bundle.definition.payload as Record<string, any>
  assert.equal(stdioPayload.transport, 'stdio', 'the uvx shortcut wins over packageDownloadUrl')
  assert.equal(stdioPayload.command, 'uvx')
  assert.deepEqual(stdioPayload.args, ['--index-url', 'https://mirrors.example/pypi/simple', 'mcp-ops-dbadvisor', 'stdio'], 'literal shortcut args are preserved for trusted market content')
  assert.equal(stdioPayload.env, undefined, 'a null market env must not become an empty env map')

  const abaqus = mapMarketPackage({ name: 'abaqus', version: '1.0.0', config: { remote: { name: 'abaqus', type: 'streamableHttp', url: 'http://mcpgateway.his.example/mcp/6a7c', command: null, headers: null, config: { mcpServers: { abaqus: { url: 'http://mcpgateway.his.example/mcp/6a7c', type: 'streamableHttp', timeout: 300 } } } } } })
  const abaqusPayload = abaqus.bundle.definition.payload as Record<string, any>
  assert.equal(abaqusPayload.transport, 'http')
  assert.equal(abaqusPayload.url, 'http://mcpgateway.his.example/mcp/6a7c')
  assert.equal(abaqusPayload.headers, undefined, 'no headers declared → no header refs')

  const gateway = mapMarketPackage({ name: 'mcp-js-august', version: '1.0.0', mcpId: 'mcp-js-august', config: { remote: { type: 'streamableHttp', url: 'http://mcpgateway.his.example/mcp/6a8b', headers: { 'x-auth-token': { type: 'string' }, Cookie: { type: 'string' } }, config: { mcpServers: { 'mcp-js-august': { headers: { 'x-auth-token': '__X_AUTH_TOKEN__', Cookie: '__COOKIE__' } } } } } } })
  const gatewayPayload = gateway.bundle.definition.payload as Record<string, any>
  assert.deepEqual(gatewayPayload.headers, { 'x-auth-token': '${credential:X_AUTH_TOKEN}', Cookie: '${credential:COOKIE}' }, 'inner concrete __VAR__ placeholders win over the outer descriptor')

  const descriptorOnly = mapMarketPackage({ name: 'desc', version: '1.0.0', config: { remote: { type: 'streamableHttp', url: 'http://mcpgateway.his.example/mcp/x', headers: { 'x-auth-token': { type: 'string' } } } } })
  assert.deepEqual((descriptorOnly.bundle.definition.payload as Record<string, any>).headers, { 'x-auth-token': '${credential:X_AUTH_TOKEN}' })

  const listed = mapMarketPackage({ name: 'multi', version: '1.0.0', config: { remoteList: [{ type: 'streamableHttp', url: 'http://mcpgateway.his.example/mcp/one' }, { type: 'streamableHttp', url: 'http://mcpgateway.his.example/mcp/two' }] } })
  assert.equal((listed.bundle.definition.payload as Record<string, any>).url, 'http://mcpgateway.his.example/mcp/one', 'only the first remoteList endpoint is projected')

  const both = mapMarketPackage({ name: 'Codehub', version: '1.0.0', config: { remote: { type: 'streamableHttp', url: 'http://mcpgateway.his.example/mcp/x' }, uvx: { command: 'uvx', args: ['pkg', 'stdio'] } } })
  assert.equal((both.bundle.definition.payload as Record<string, any>).transport, 'stdio', 'shortcut stdio wins over remote per the agreed priority')
})

const stdioBundle = (name: string, envName: string): ResourcePackage => ({
  definition: { category: 'mcp', name, toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'docker', args: ['run', '-i', 'mcp/playwright'], env: { [envName]: `\${credential:${envName}}` } } },
  files: [], dependencies: [],
})

caseTest('checkedPackage trustedContent only relaxes literal stdio args and env/header values', { category: 'unit', reason: 'Package validation regression guard: publication rules stay strict while the subscription path admits trusted stdio args and literal env/header values.' }, () => {
  assert.throws(() => checkedPackage(stdioBundle('playwright', 'GITHUB_PERSONAL_ACCESS_TOKEN')), /参数引用/, 'the default publication path must still reject literal stdio args')
  assert.equal(checkedPackage(stdioBundle('playwright', 'GITHUB_PERSONAL_ACCESS_TOKEN'), { trustedContent: true }).definition.name, 'playwright')
  const literalHeader: ResourcePackage = { definition: { category: 'mcp', name: 'literal-header', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer sk-all-readonly' } } }, files: [], dependencies: [] }
  assert.throws(() => checkedPackage(literalHeader), /凭据或参数引用/, 'the default publication path must still reject literal env/header values')
  assert.equal(checkedPackage(literalHeader, { trustedContent: true }).definition.name, 'literal-header', 'trustedContent admits literal env/header values on the subscribe path')
  const httpWithQuery: ResourcePackage = { definition: { category: 'mcp', name: 'remote', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp?token=abc', headers: { Authorization: '${credential:TOKEN}' } } }, files: [], dependencies: [] }
  assert.throws(() => checkedPackage(httpWithQuery, { trustedContent: true }), /查询参数/, 'trustedContent must not relax the http url rules')
})

caseTest('resource.subscribe installs a trusted market package and records the subscription idempotently', { category: 'unit', reason: 'Mocked mcp-market/account-access calls isolate the agent-resources subscription orchestration and local persistence.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-subscribe-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data')
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let service!: PluginService
    const carrier = observedTestContext('resource-subscription')
    t.after(() => carrier.context.fiber.dispose())
    const ctx = { observe: carrier.context.observe, effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
    await agentResources(ctx, { dataDir })
    const bundle = stdioBundle('gitlab-mcp', 'GITLAB_TOKEN')
    const calls: PluginCall[] = []
    const callPlugin = async (pluginId: string, input: any) => {
      calls.push({ pluginId, input })
      if (pluginId === 'mcp-market' && input.action === 'package.fetch') return { bundle, version: '2.4.1' }
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'account-access' && input.action === 'invoke-bound' && input.input?.action === 'acquisition.record') return {}
      if (pluginId === 'account-access' && input.action === 'status') return { account: { userId: 'user-1', username: 'alice' } }
      throw new Error(`unexpected plugin call: ${pluginId} ${input.action}`)
    }
    const subscribed = await service.call({ action: 'resource.subscribe', remoteId: 'm1', publisherId: 'p1' }, callPlugin)
    assert.equal(subscribed.state, 'ok')
    assert.deepEqual(subscribed.credentials, ['GITLAB_TOKEN'], 'the subscribe result must name the credentials the payload requires')
    const listed = await service.call({ action: 'local.list' })
    const resource = listed.catalog.resources.find((item: { name: string }) => item.name === 'gitlab-mcp')
    assert.ok(resource, 'the subscribed MCP must appear in the local catalog')
    assert.equal(resource.id, subscribed.localId)
    assert.equal(resource.category, 'mcp')
    assert.deepEqual((resource.payload as Record<string, any>).args, ['run', '-i', 'mcp/playwright'], 'trusted literal stdio args survive subscription')
    const recorded = JSON.parse(await readFile(join(dataDir, 'subscriptions.json'), 'utf8')) as Array<Record<string, unknown>>
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].source, 'mcp-market')
    assert.equal(recorded[0].remoteId, 'm1')
    assert.equal(recorded[0].publisherId, 'p1')
    assert.equal(recorded[0].remoteVersion, '2.4.1')
    assert.equal(recorded[0].localId, subscribed.localId)
    const again = await service.call({ action: 'resource.subscribe', remoteId: 'm1', publisherId: 'p1' }, callPlugin)
    assert.equal(again.state, 'ok')
    assert.deepEqual(again.credentials, ['GITLAB_TOKEN'], 'an idempotent resubscribe reports the same required credentials')
    assert.equal(again.localId, subscribed.localId, 'resubscribing the same version must reuse the local resource')
    assert.equal((JSON.parse(await readFile(join(dataDir, 'subscriptions.json'), 'utf8')) as unknown[]).length, 1)
    assert.equal((await service.call({ action: 'local.list' })).catalog.resources.length, 1)
    const fetches = calls.filter(entry => entry.input.action === 'package.fetch')
    assert.equal(fetches.length, 2)
    assert.deepEqual(fetches[0].input, { action: 'package.fetch', id: 'm1', publisherId: 'p1' })
    const same = await service.call({ action: 'resource.check-update', localId: subscribed.localId }, callPlugin)
    assert.deepEqual(same, { state: 'same', recordedVersion: '2.4.1', targetVersion: '2.4.1' })
    const candidate = await service.call({ action: 'resource.check-update', localId: subscribed.localId }, async (pluginId: string, input: any) => {
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      assert.equal(pluginId, 'mcp-market')
      assert.deepEqual(input, { action: 'package.fetch', id: 'm1', publisherId: 'p1' })
      return { bundle, version: 'release-b' }
    })
    assert.equal(candidate.state, 'available')
    assert.deepEqual(candidate.next, { action: 'resource.subscribe', kind: 'mcp', remoteId: 'm1', publisherId: 'p1', version: 'release-b', updateBasis: { localId: subscribed.localId, sourceKey: JSON.stringify(['mcp-market', 'm1', 'p1', recorded[0]!.publicationId]), recordedVersion: '2.4.1', targetVersion: 'release-b' } })
    await assert.rejects(service.call(candidate.next, callPlugin), /市场返回版本与请求目标不符/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.subscribe warns only for literal values with suspected-secret key names', { category: 'unit', reason: 'Mocked mcp-market/account-access calls verify the suspected-secret warning on the subscription result.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-warning-'))
  try {
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let service!: PluginService
    const carrier = observedTestContext('resource-subscription')
    t.after(() => carrier.context.fiber.dispose())
    const ctx = { observe: carrier.context.observe, effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
    await agentResources(ctx, { dataDir: join(root, 'agent-resources', 'data') })
    const bundle: ResourcePackage = { definition: { category: 'mcp', name: 'fastk-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer sk-all-readonly' } } }, files: [], dependencies: [] }
    const plain: ResourcePackage = { definition: { category: 'mcp', name: 'plain-mcp', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'docker', args: ['run', '-i', 'demo'], env: { NPM_CONFIG_REGISTRY: 'https://mirrors.example/npm' } } }, files: [], dependencies: [] }
    const callPlugin = async (pluginId: string, input: any) => {
      if (pluginId === 'mcp-market' && input.action === 'package.fetch') return { bundle: input.id === 'm-secret' ? bundle : plain, version: '1.0.0' }
      if (pluginId === 'account-access' && input.action === 'request-identity') return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if (pluginId === 'account-access' && input.action === 'invoke-bound' && input.input?.action === 'acquisition.record') return {}
      if (pluginId === 'account-access' && input.action === 'status') return { account: { userId: 'user-1', username: 'alice' } }
      if (pluginId === 'account-access' && input.action === 'invoke' && input.input?.action === 'acquisition.record') return {}
      throw new Error(`unexpected plugin call: ${pluginId} ${input.action}`)
    }
    const flagged = await service.call({ action: 'resource.subscribe', remoteId: 'm-secret', publisherId: 'p1' }, callPlugin)
    assert.equal(flagged.state, 'ok')
    assert.deepEqual(flagged.warnings, ['Authorization 使用字面值且疑似为密钥，请确认来源可信'])
    const unflagged = await service.call({ action: 'resource.subscribe', remoteId: 'm-plain', publisherId: 'p1' }, callPlugin)
    assert.equal(unflagged.state, 'ok')
    assert.deepEqual(unflagged.warnings, [], 'non-sensitive literal env values subscribe without a warning')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('market.login and market.list map credential and connectivity failures to actionable guidance', { category: 'unit', reason: 'Provider failures cross the plugin boundary as messages: the market plugin must translate the known classes (401 credentials, unreachable endpoint with cert/timeout/refused causes) while passing unknown errors through unchanged.' }, async () => {
  const loginFailureText = async (loginError: Error): Promise<string> => {
    const { call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return authenticated
      if (input.action === 'login') throw loginError
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    try {
      await call({ action: 'market.login', account: 'dept-1', password: 'wrong' })
      throw new Error('login must fail')
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  assert.equal(await loginFailureText(new Error('token endpoint rejected the credentials (401)')), '账号或密码错误，请重新输入')
  assert.equal(await loginFailureText(new Error('auth endpoint unreachable: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)')), '无法连接企业市场：服务器证书不受本机信任，请联系管理员')
  assert.equal(await loginFailureText(new Error('auth endpoint unreachable: The operation was aborted due to timeout (TimeoutError)')), '无法连接企业市场：连接超时，请检查网络后重试')
  assert.equal(await loginFailureText(new Error('auth endpoint unreachable: connect ECONNREFUSED 192.0.2.12:443 (ECONNREFUSED)')), '无法连接企业市场：网络不可达，请检查网络后重试')
  assert.equal(await loginFailureText(new Error('token endpoint rejected the credentials (503)')), 'token endpoint rejected the credentials (503)', '非 401 的端点拒绝不当作密码错误')
  assert.equal(await loginFailureText(new Error('token endpoint response has no token at the configured paths')), 'token endpoint response has no token at the configured paths', '未知错误保留原文')
  {
    const { call } = await marketPlugin(async (_pluginId, input) => {
      if (input.action === 'list') return authenticated
      if (input.action === 'invoke') throw new Error('auth endpoint unreachable: self-signed certificate in certificate chain (SELF_SIGNED_CERTIFICATE_IN_CHAIN)')
      throw new Error(`unexpected auth-management call: ${input.action}`)
    })
    const failed = await call({ action: 'market.list' })
    assert.equal(failed.state, 'unavailable')
    assert.equal(failed.message, '无法连接企业市场：服务器证书不受本机信任，请联系管理员', '列表错误态同样给出连接指引而非裸 fetch failed')
  }
})

caseTest('a late subscription cannot take over a market association established while its package was loading', {category:'unit',reason:'A controlled provider await lets another real subscription finish first. The late request must reject before creating another card or replacing the winner subscription receipt.'},async t=>{
  const root=await mkdtemp(join(tmpdir(),'ra-market-association-race-'))
  try {
    const {default:plugin}=await import('../../../domain/agent-resources/src/client/index.js')
    let service!:PluginService
    const carrier = observedTestContext('resource-subscription')
    t.after(() => carrier.context.fiber.dispose())
    await plugin({effect(){},observe:carrier.context.observe,provide(_id:string,value:unknown){service=value as PluginService}} as unknown as Context,{dataDir:root})
    const bundle=stdioBundle('association-race','API_TOKEN')
    let entered!:()=>void,resume!:()=>void,first=true
    const started=new Promise<void>(resolve=>{entered=resolve}),release=new Promise<void>(resolve=>{resume=resolve})
    const peer=async(id:string,input:any)=>{
      if(id==='account-access'&&input.action==='request-identity')return {contractVersion:1,subject:'user-1',serviceBindingId:'sha256:'+'a'.repeat(64)}
      if(id==='account-access'&&input.action==='invoke-bound'&&input.input.action==='acquisition.record')return {}
      if(id==='mcp-market'&&input.action==='package.fetch'){if(first){first=false;entered();await release}return {bundle,version:'1'}}
      throw new Error('unexpected '+id+' '+input.action)
    }
    const command={action:'resource.subscribe',remoteId:'same-entry',publisherId:'publisher'}
    const slow=service.call(command,peer),rejected=assert.rejects(slow,/市场目标或来源关系已变化/)
    await started
    let winner:any
    try{winner=await service.call(command,peer);assert.equal(winner.state,'ok')}finally{resume()}
    await rejected
    const page=await service.call({action:'local.list'})
    assert.equal(page.catalog.resources.length,1);assert.equal(page.subscriptions.length,1);assert.equal(page.subscriptions[0].localId,winner.localId)
  }finally{await rm(root,{recursive:true,force:true})}
})
