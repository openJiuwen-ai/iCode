// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import { controlFlow, controlInvocation, controlStartup } from '../../../support/applications/deployment/control-flow.js'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before } from 'node:test'
import { createTeamsServer, type TeamsServer } from '../../../../../console/src/server.js'
import { createControlAssets } from '../../../../../console/src/ui-assets.js'
import { buildControlBrowserAssets } from '../../../../../engineering/release/build/browser.js'
import { requestJson } from '../../../../../framework/shared/http/http.js'
import type { HeartbeatResponse, NodeRegistration, NodeState } from '../../../../devices/contracts/device.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'

let app: TeamsServer
let appDataDir: string

before(async () => {
  const built = await buildControlBrowserAssets()
  appDataDir = await mkdtemp(join(tmpdir(), 'icode-server-test-'))
  app = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile: join(appDataDir, 'state.json'),
    controlAssets: createControlAssets(built.manifest, built.files),
  })
})
after(async () => {
  await app.close()
  if (appDataDir) await rm(appDataDir, { recursive: true, force: true })
})

flowTest('auth, multiple nodes, heartbeat, refresh and revocation persist safely', { category: 'business' }, async flow => {
  const http = controlFlow(flow, () => app)
  const check = <T>(path: string, status: number, event: string | undefined, attributes: Record<string, string | number | boolean>, body: (assert: Assertions) => Promise<T>) =>
    controlInvocation(flow, app, path, 'POST', { status, event, attributes }, body)
  const post = <T>(path: string, body: unknown, bearer?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }; traceHeaders(headers)
    return requestJson<T>(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  await http.request('/', {}, { status: 200 }, async (assert: Assertions, consolePage) => {
  assert.equal(consolePage.status, 200)
  const consoleHtml = await consolePage.text()
  assert.match(consoleHtml, /iCode Teams Client Workspace/)
  assert.match(consoleHtml, /id="control-clients-root"/)
  assert.match(consoleHtml, /<button\b[^>]*\bdata-page="clients"[^>]*>/)
  assert.match(consoleHtml, /<button\b[^>]*\bdata-page="server"[^>]*>/)
  assert.match(consoleHtml, /<button\b[^>]*\bdata-page="business"[^>]*>/)
  assert.match(consoleHtml, /<button\b[^>]*\bdata-page="dependencies"[^>]*>/)
  assert.match(consoleHtml, /id="control-dependencies-root"/)
  assert.doesNotMatch(consoleHtml, /<th>业务插件<\/th>/)
  assert.match(consoleHtml, /<section\b[^>]*\bid="page-business"[^>]*>[\s\S]*?<div\b[^>]*\bid="control-business-root"[^>]*>/)
  assert.doesNotMatch(consoleHtml, /name="(?:username|password)" value=/)
  assert.doesNotMatch(consoleHtml, /icode-teams-demo-password/)
  assert.match(consoleHtml, /id="control-server-root"/)
  assert.doesNotMatch(consoleHtml, /本次跳过/)
  assert.match(consoleHtml, /<script src="\/ui\/[a-f0-9]{64}\/theme\.js"><\/script>/)
  assert.match(consoleHtml, /<script src="\/ui\/[a-f0-9]{64}\/shell\.js"><\/script>/)
  assert.doesNotMatch(consoleHtml, /<script(?![^>]*\bsrc=)/, 'the page ships no inline script')
  assert.match(consolePage.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
  })
  await http.request('/health', {}, { status: 200, event: 'control.health.read', attributes: { ok: true } }, async (assert: Assertions, response) => {
  const health = await response.json()
  assert.equal(health.ok, true)

  })
  const session = await check('/api/admin/bootstrap', 201, 'control.identity.committed', { bootstrap: true, users: 1 }, async (assert: Assertions) => {
    const value = await post<Session>('/api/admin/bootstrap', { username: 'alice', password: 'correct-horse' }); assert.ok(value.accessToken); return value
  })
  await check('/api/admin/bootstrap', 409, undefined, {}, async (assert: Assertions) => {
    await assert.rejects(post('/api/admin/bootstrap', { username: 'ALICE', password: 'correct-horse' }), /management identity is already initialized/)
  })
  await check('/api/auth/login', 401, undefined, {}, async (assert: Assertions) => {
    await assert.rejects(post('/api/auth/login', { username: 'alice', password: 'wrong-password' }), /invalid credentials/)
  })
  const login = await check('/api/auth/login', 200, 'control.session.committed', { action: 'login' }, async (assert: Assertions) => {
    const login = await post<Session>('/api/auth/login', { username: 'alice', password: 'correct-horse' })
    assert.equal(login.userId, session.userId); return login
  })
  const mac = await check('/api/nodes/register', 201, 'control.node.registered', { platform: 'darwin', nodes: 1 }, async (assert: Assertions) => {
    const value = await post<NodeRegistration>('/api/nodes/register', { hostname: 'macbook', platform: 'darwin' }, login.accessToken); assert.ok(value.nodeId); return value
  })
  const linux = await check('/api/nodes/register', 201, 'control.node.registered', { platform: 'linux', nodes: 2 }, async (assert: Assertions) => {
    const value = await post<NodeRegistration>('/api/nodes/register', { hostname: 'runner', platform: 'linux' }, login.accessToken); assert.ok(value.nodeId); return value
  })
  await check('/api/node/heartbeat', 200, 'control.heartbeat.selection', { desired: 0, operations: 0, cancelled: 0 }, async (assert: Assertions) => {
  const heartbeat = await post<HeartbeatResponse>('/api/node/heartbeat', {
    nodeId: mac.nodeId, hostname: 'macbook', platform: 'darwin',
    components: [
      { id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' },
      { id: 'sample-h5', type: 'feature', version: '1.0.0', health: 'healthy', extensionType: 'h5', publisher: 'demo', source: 'https://extensions.example/manifest.json', permissions: ['client.state.read'], enabled: true },
    ],
  }, mac.credential)
  assert.deepEqual(heartbeat, { desired: [], cancelled: [], operations: [] })
  })
  await check('/api/node/heartbeat', 403, undefined, {}, async (assert: Assertions) => {
  await assert.rejects(post('/api/node/heartbeat', { nodeId: linux.nodeId, hostname: 'x', platform: 'linux', components: [] }, mac.credential), /credential does not match node/)

  })
  await http.request('/api/nodes', { headers: { authorization: `Bearer ${login.accessToken}` } }, { status: 200, event: 'control.nodes.read', attributes: { nodes: 2 } }, async (assert: Assertions, response) => {
  const nodes = await response.json() as NodeState[]
  assert.equal(nodes.length, 2)
  assert.equal(nodes.find((node) => node.id === mac.nodeId)?.components[0]?.id, 'client-core')
  assert.deepEqual(nodes.find((node) => node.id === mac.nodeId)?.components[1], {
    id: 'sample-h5', type: 'feature', version: '1.0.0', health: 'healthy', extensionType: 'h5', publisher: 'demo',
    source: 'https://extensions.example/manifest.json', permissions: ['client.state.read'], enabled: true,
  })
  assert.equal('credential' in nodes[0], false)

  })
  const refreshed = await check('/api/auth/refresh', 200, 'control.session.committed', { action: 'refresh' }, async (assert: Assertions) => {
    const refreshed = await post<Session>('/api/auth/refresh', { refreshToken: login.refreshToken })
    assert.notEqual(refreshed.accessToken, login.accessToken); return refreshed
  })
  await check('/api/auth/refresh', 401, undefined, {}, async (assert: Assertions) => { await assert.rejects(post('/api/auth/refresh', { refreshToken: login.refreshToken }), /invalid refresh token/) })
  await http.request('/api/node/uninstall', { method: 'POST', headers: { authorization: `Bearer ${mac.credential}`, 'content-type': 'application/json' }, body: '{}' }, { status: 200, event: 'control.node.lifecycle', attributes: { 'target.nodeId': mac.nodeId, lifecycle: 'uninstalled' } }, async (assert: Assertions, response) => { assert.equal(response.status, 200) })
  await http.request('/api/nodes', { headers: { authorization: `Bearer ${refreshed.accessToken}` } }, { status: 200, event: 'control.nodes.read', attributes: { nodes: 2 } }, async (assert: Assertions, response) => {
    const lifecycle = await response.json() as NodeState[]
    assert.equal(lifecycle.find(node => node.id === mac.nodeId)?.lifecycle, 'uninstalled')
  })
  await check('/api/node/heartbeat', 200, 'control.heartbeat.persisted', { 'target.nodeId': mac.nodeId, components: 0 }, async (assert: Assertions) => {
    const value = await post('/api/node/heartbeat', { nodeId: mac.nodeId, hostname: 'macbook', platform: 'darwin', components: [] }, mac.credential); assert.ok(value)
  })
  await http.request('/api/nodes', { headers: { authorization: `Bearer ${refreshed.accessToken}` } }, { status: 200, event: 'control.nodes.read', attributes: { nodes: 2 } }, async (assert: Assertions, response) => {
    const lifecycle = await response.json() as NodeState[]
    assert.equal(lifecycle.find(node => node.id === mac.nodeId)?.lifecycle, 'active')
  })
  await check(`/api/nodes/${mac.nodeId}/revoke`, 200, 'control.node.lifecycle', { 'target.nodeId': mac.nodeId, lifecycle: 'revoked' }, async (assert: Assertions) => {
    await post(`/api/nodes/${mac.nodeId}/revoke`, {}, refreshed.accessToken)
    const disk = JSON.parse(await readFile(app.dataFile, 'utf8')) as Record<string, unknown>
    assert.doesNotMatch(JSON.stringify(disk), new RegExp(mac.credential))
    assert.equal((disk.nodes as Array<{ lifecycle?: string }>).length, 2)
    assert.equal((disk.nodes as Array<{ id: string, lifecycle?: string }>).find(node => node.id === mac.nodeId)?.lifecycle, 'revoked')
  })
  await check('/api/node/heartbeat', 401, undefined, {}, async (assert: Assertions) => {
    await assert.rejects(post('/api/node/heartbeat', { nodeId: mac.nodeId, hostname: 'macbook', platform: 'darwin', components: [] }, mac.credential), /unauthorized/)
  })
})

flowTest('configured initial administrator is created once and never overwrites persisted identity', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-initial-admin-'))
  const dataFile = join(root, 'server.json')
  let server: TeamsServer | undefined
  const start = async (username: string, password: string, event: string) => controlStartup(flow, dataFile, { terminal: 'ok', event, attributes: { users: 1 } }, async (assert: Assertions) => {
    server = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, initialAdmin: { username, password } })
    assert.ok(server.url); return server
  })
  const login = (username: string, password: string, success: boolean) => controlInvocation(flow, server!, '/api/auth/login', 'POST', {
    status: success ? 200 : 401, ...(success ? { event: 'control.session.committed', attributes: { action: 'login' } } : {}),
  }, async (assert: Assertions, headers) => {
    const result = requestJson<Session>(`${server!.url}/api/auth/login`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) })
    if (success) assert.ok((await result).accessToken)
    else await assert.rejects(result, /invalid credentials/)
  })
  try {
    await start('admin', 'initial-password', 'control.identity.initialized')
    await controlFlow(flow, () => server!).request('/api/admin/bootstrap', {}, { status: 200, event: 'control.identity.read', attributes: { initialized: true, users: 1 } }, async (assert: Assertions, response) => {
      assert.deepEqual(await response.json(), { initialized: true })
      assert.doesNotMatch(await readFile(dataFile, 'utf8'), /initial-password/)
    })
    await login('admin', 'initial-password', true)
    await server!.close(); server = undefined
    await start('replacement', 'replacement-password', 'control.identity.retained')
    await login('admin', 'initial-password', true)
    await login('replacement', 'replacement-password', false)
    await server!.close(); server = undefined
    await controlStartup(flow, join(root, 'invalid.json'), { terminal: 'error', event: 'operation.failed', attributes: { name: 'control.start' } }, async (assert: Assertions) => {
      await assert.rejects(createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'invalid.json'), initialAdmin: { username: 'x', password: 'short' } }), /invalid initial administrator/)
    })
  } finally { await server?.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('rejects malformed bodies and unauthenticated access', { category: 'business' }, async flow => {
  await controlFlow(flow, () => app).request('/api/dependency-graph?view=sources', {}, { status: 401 }, async (assert: Assertions, response) => {
    assert.equal(response.status, 401)
  })
  await controlInvocation(flow, app, '/api/nodes/register', 'POST', { status: 401 }, async (assert: Assertions, headers) => {
    await assert.rejects(requestJson(`${app.url}/api/nodes/register`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ hostname: 'x', platform: 'linux' }) }), /unauthorized/)
  })
  await controlInvocation(flow, app, '/api/auth/register', 'POST', { status: 404 }, async (assert: Assertions, headers) => {
    await assert.rejects(requestJson(`${app.url}/api/auth/register`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'x', password: 'short' }) }), /not found/)
  })
  await controlFlow(flow, () => app).request('/api/auth/login', { method: 'POST', body: '{' }, { status: 400 }, async (assert: Assertions, response) => { assert.equal(response.status, 400) })
})

flowTest('reloads the JSON store after restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-restart-'))
  const dataFile = join(root, 'state.json')
  let restarted = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
  const http = controlFlow(flow, () => restarted)
  try {
    const registered = await http.request('/api/admin/bootstrap', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'persisted', password: 'long-enough' }),
    }, { status: 201, event: 'control.identity.committed', attributes: { bootstrap: true, users: 1 } }, async (assert: Assertions, response) => {
      const value = await response.json() as Session; assert.ok(value.accessToken); return value
    })
    await restarted.close()
    restarted = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
    await http.request('/api/nodes', { headers: { authorization: `Bearer ${registered.accessToken}` } }, { status: 200, event: 'control.nodes.read', attributes: { nodes: 0 } }, async (assert: Assertions, response) => {
      assert.deepEqual(await response.json(), [])
    })
  } finally { await restarted.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('marks a silent client offline without mutating its last reported components', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-offline-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), offlineAfterMs: 10 })
  const http = controlFlow(flow, () => app)
  const send = <T>(path: string, body: unknown, token: string | undefined, event: string, attributes: Record<string, string | number | boolean>, status = 201) => http.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  }, { status, event, attributes }, async (assert: Assertions, response) => { assert.equal(response.status, status); return await response.json() as T })
  try {
    const session = await send<Session>('/api/admin/bootstrap', { username: 'offline-user', password: 'offline-password' }, undefined, 'control.identity.committed', { bootstrap: true, users: 1 })
    const node = await send<NodeRegistration>('/api/nodes/register', { hostname: 'offline-node', platform: process.platform }, session.accessToken, 'control.node.registered', { nodes: 1 })
    await send('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'offline-node', platform: process.platform, components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }] }, node.credential, 'control.heartbeat.persisted', { 'target.nodeId': node.nodeId, components: 1 }, 200)
    await new Promise(resolve => setTimeout(resolve, 20))
    await http.request('/api/nodes', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200, event: 'control.nodes.read', attributes: { nodes: 1, offline: 1 } }, async (assert: Assertions, response) => {
      const nodes = await response.json() as NodeState[]
      assert.equal(nodes[0].health, 'offline'); assert.equal(nodes[0].components[0].health, 'healthy')
    })
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('does not read the release catalog when the client already has its baseline', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-heartbeat-'))
  const releaseDir = join(root, 'not-a-directory')
  await writeFile(releaseDir, 'catalog must stay unread')
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir, baselineComponents: ['client-core'] })
  try {
    const post = <T>(path: string, body: unknown, token?: string) => controlInvocation(flow, app, path, 'POST', {
      status: path === '/api/node/heartbeat' ? 200 : 201,
      event: path === '/api/node/heartbeat' ? 'control.heartbeat.selection' : path === '/api/admin/bootstrap' ? 'control.identity.committed' : 'control.node.registered',
      attributes: path === '/api/node/heartbeat' ? { desired: 0 } : path === '/api/admin/bootstrap' ? { bootstrap: true, users: 1 } : { platform: process.platform },
    }, async (assert: Assertions, headers) => {
      const result = await requestJson<T>(`${app.url}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
      if (path === '/api/node/heartbeat') assert.deepEqual((result as HeartbeatResponse).desired, [])
      else assert.ok(result)
      return result
    })
    const session = await post<Session>('/api/admin/bootstrap', { username: 'heartbeat-user', password: 'heartbeat-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'heartbeat-node', platform: process.platform }, session.accessToken)
    const heartbeat = await post<HeartbeatResponse>('/api/node/heartbeat', {
      nodeId: node.nodeId, hostname: 'heartbeat-node', platform: process.platform,
      components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }],
    }, node.credential)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('reconciles only feature rollouts affected by the reporting client', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-reconcile-'))
  const dataFile = join(root, 'server.json')
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, baselineComponents: [] })
  const post = <T>(path: string, body: unknown, token?: string) => controlInvocation(flow, app, path, 'POST', {
      status: path === '/api/node/heartbeat' ? 200 : 201,
      event: path === '/api/node/heartbeat' ? 'control.heartbeat.selection' : path === '/api/admin/bootstrap' ? 'control.identity.committed' : 'control.node.registered',
      attributes: path === '/api/node/heartbeat' ? { desired: 0 } : path === '/api/admin/bootstrap' ? { bootstrap: true, users: 1 } : { platform: process.platform },
    }, async (assert: Assertions, headers) => {
      const result = await requestJson<T>(`${app.url}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
      if (path === '/api/node/heartbeat') assert.deepEqual((result as HeartbeatResponse).desired, [])
      else assert.ok(result)
      return result
    })
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'reconcile-user', password: 'reconcile-password' })
    const unrelated = await post<NodeRegistration>('/api/nodes/register', { hostname: 'unrelated-node', platform: process.platform }, session.accessToken)
    const reporting = await post<NodeRegistration>('/api/nodes/register', { hostname: 'reporting-node', platform: process.platform }, session.accessToken)
    await post('/api/node/heartbeat', { nodeId: reporting.nodeId, hostname: 'reporting-node', platform: process.platform, components: [] }, reporting.credential)
    await app.close()

    const stored = await readControlSnapshot(dataFile)
    const createdAt = new Date().toISOString()
    const rolloutId = '00000000-0000-0000-0000-000000000010'
    stored.rollouts.push({ id: rolloutId, componentId: 'client-feature', version: '2.0.0', nodeIds: [unrelated.nodeId], status: 'active', createdAt, createdBy: session.userId })
    stored.featureRollouts.push({
      id: '00000000-0000-0000-0000-000000000011', scopeId: 'feature', scopeName: 'Feature', owner: 'Owner', releaseId: 'change-set:unrelated', phase: 'upgrade', status: 'paused', nodeIds: [unrelated.nodeId], createdAt, updatedAt: createdAt, createdBy: session.userId,
      components: [{ role: 'client', release: { componentId: 'client-feature', version: '2.0.0', sha256: 'a'.repeat(64), hostApi: '2', publisher: 'Owner', artifact: 'unused' } }],
      targets: [{ componentId: 'client-feature', role: 'client', nodeId: unrelated.nodeId, baseline: null, upgrade: { status: 'planned', operation: { id: 'unrelated.upgrade', componentId: 'client-feature', action: 'upgrade', version: '2.0.0', sha256: 'a'.repeat(64), guard: { changeSetId: 'unrelated', baseline: null } } } }],
      creationRequest: { scopeId: 'feature', components: [{ componentId: 'client-feature', version: '2.0.0' }], nodeIds: [unrelated.nodeId] }, catalogRevision: 'b'.repeat(64),
      traceGate: { required: 1, passed: 0, failed: 0 }, validationGate: { startedAt: createdAt, operations: 1, passed: 0, reviews: 0, failed: 1 },
    })
    await writeFile(dataFile, JSON.stringify(stored))
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, baselineComponents: [] })

    const heartbeat = await post<HeartbeatResponse>('/api/node/heartbeat', {
      nodeId: reporting.nodeId, hostname: 'reporting-node', platform: process.platform,
      components: [{ id: 'reporting-feature', type: 'feature', version: '1.0.0', health: 'healthy' }],
    }, reporting.credential)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
