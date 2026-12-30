// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { createPluginMarketRoutes } from '../../../../applications/src/routes/plugin-market.js'
import { checkedPluginMarketEntries } from '../../../../applications/src/plugin-market-state.js'
import type { PluginMarketEntry } from '../../../../applications/contracts/management-state.js'
import type { GroupManagementSnapshot } from '../../../../../business/foundation/team-groups/src/contract.js'

const author = '11111111-1111-4111-8111-111111111111'
const member = '22222222-2222-4222-8222-222222222222'
const outsider = '44444444-4444-4444-8444-444444444444'
const groupId = '33333333-3333-4333-8333-333333333333'
const name = `@teams-user-${author}/example`
const groups: GroupManagementSnapshot = {
  revision: 1,
  groups: [{ id: groupId, ownerUserId: author, name: 'Example', createdAt: new Date(0).toISOString() }],
  members: [{ groupId, userId: member, role: 'member' as const, createdAt: new Date(0).toISOString() }],
}

caseTest('market registration is explicit, group downloads are server-gated, and withdrawal leaves npm bytes intact', {
  category: 'unit', reason: 'A route contract fixture injects verified identity, groups and a standard registry packument without running a business host.',
}, async test => {
  const tokens = new Map([[randomBytes(32).toString('base64url'), author], [randomBytes(32).toString('base64url'), member], [randomBytes(32).toString('base64url'), outsider]])
  const [authorToken, memberToken, outsiderToken] = [...tokens.keys()]
  const registry = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, versions: { '1.0.0': { name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } } } })))
  registry.listen(0, '127.0.0.1')
  await once(registry, 'listening')
  test.after(async () => { registry.closeAllConnections(); await new Promise<void>(done => registry.close(() => done())) })
  const registryAddress = registry.address()
  assert.ok(registryAddress && typeof registryAddress === 'object')
  const state = { current: { pluginMarketEntries: [] as PluginMarketEntry[], pluginSubscriptions: [] as Array<{ name: string; userId: string; createdAt: string }> } }
  const route = createPluginMarketRoutes({
    state, withStore: work => work(), readStore: work => work(), save: async () => {}, managementGroups: async () => groups,
    authenticate: async token => { const userId = tokens.get(token); if (!userId) throw Object.assign(new Error('unauthorized'), { status: 401 }); return { userId } },
    nodeForCredential: request => { if (request.headers.authorization !== 'Bearer device') throw Object.assign(new Error('invalid device'), { status: 401 }); return { id: 'node-1', accountUserId: member, lifecycle: 'active' } as never },
    marketRegistry: `http://127.0.0.1:${registryAddress.port}/`,
  })
  const api = createServer((request, response) => {
    void route(request, response, new URL(request.url!, 'http://localhost')).then(() => {
      if (!response.writableEnded) response.writeHead(404).end()
    }).catch(error => response.writeHead(error.status ?? 500).end(JSON.stringify({ error: error.message })))
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  test.after(async () => { api.closeAllConnections(); await new Promise<void>(done => api.close(() => done())) })
  const apiAddress = api.address()
  assert.ok(apiAddress && typeof apiAddress === 'object')
  const request = (token: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${apiAddress.port}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const authorization = (token: string, action: 'read' | 'publish', packageBytes?: number) => request(token, '/api/plugin-market/registry-authorize', { name, action, ...(packageBytes === undefined ? {} : { packageBytes }) })
  assert.equal((await authorization(authorToken, 'publish', 209_715_200)).status, 200)
  assert.equal((await authorization(authorToken, 'publish', 209_715_201)).status, 403)
  assert.equal((await authorization(memberToken, 'publish', 1)).status, 403)
  assert.equal((await authorization(memberToken, 'read')).status, 403, 'unregistered package must not be downloaded by others')
  assert.equal((await authorization(authorToken, 'read')).status, 200)
  assert.equal((await request(authorToken, '/api/plugin-market/register', { name, version: '1.0.1', audience: 'all', description: 'demo' })).status, 404)
  assert.equal((await request(memberToken, '/api/plugin-market/register', { name, version: '1.0.0', audience: 'all', description: 'demo' })).status, 403)
  assert.equal((await request(authorToken, '/api/plugin-market/register', { name, version: '1.0.0', audience: 'group', groupId, description: 'demo' })).status, 200)
  assert.equal((await authorization(memberToken, 'read')).status, 200)
  assert.equal((await authorization(outsiderToken, 'read')).status, 403)
  assert.equal((await request('device', '/api/node/plugin-market/subscribe', { name })).status, 200)
  const managed = await (await request('device', '/api/node/plugin-market/publisher-groups')).json() as { groups: unknown[] }
  assert.deepEqual(managed.groups, [], 'a group member cannot select another publisher’s managed audience')
  assert.equal(state.current.pluginSubscriptions.length, 1)
  const projection = await (await request('device', '/api/node/plugin-market')).json() as { entries: Array<{ subscribed: boolean }> }
  assert.equal(projection.entries[0].subscribed, true)
  assert.equal((await request('device', '/api/node/plugin-market/unsubscribe', { name })).status, 200)
  assert.equal(state.current.pluginSubscriptions.length, 0)
  assert.equal(state.current.pluginMarketEntries.length, 1, 'subscription changes cannot remove a market publication')
  assert.equal((await (await request(memberToken, '/api/plugin-market')).json() as { entries: unknown[] }).entries.length, 1)
  assert.equal((await (await request(outsiderToken, '/api/plugin-market')).json() as { entries: unknown[] }).entries.length, 0)
  assert.equal((await request(authorToken, '/api/plugin-market/withdraw', { name })).status, 200)
  assert.equal((await authorization(memberToken, 'read')).status, 403)
  assert.equal((await authorization(authorToken, 'read')).status, 200)
  assert.equal(state.current.pluginMarketEntries.length, 1, 'withdrawal preserves the registered package record')
})

caseTest('market routes target the dedicated market registry identity, not the managed npm registry', {
  category: 'unit', reason: 'Route fixtures verify that market listing and registration validation only reach the dedicated market registry endpoint.',
}, async test => {
  const packument = { name, versions: { '1.0.0': { name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } } } }
  const market = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(packument)))
  let managedRequests = 0
  const managed = createServer((_request, response) => { managedRequests++; response.writeHead(500).end() })
  market.listen(0, '127.0.0.1')
  await once(market, 'listening')
  managed.listen(0, '127.0.0.1')
  await once(managed, 'listening')
  test.after(async () => {
    market.closeAllConnections()
    managed.closeAllConnections()
    await Promise.all([
      new Promise<void>(done => market.close(() => done())),
      new Promise<void>(done => managed.close(() => done())),
    ])
  })
  const marketAddress = market.address(), managedAddress = managed.address()
  assert.ok(marketAddress && typeof marketAddress === 'object' && managedAddress && typeof managedAddress === 'object')
  const authorToken = randomBytes(32).toString('base64url')
  const state = { current: { pluginMarketEntries: [] as PluginMarketEntry[], pluginSubscriptions: [] as Array<{ name: string; userId: string; createdAt: string }> } }
  const capabilities = {
    state, withStore: <T,>(work: () => Promise<T>) => work(), readStore: <T,>(work: () => Promise<T>) => work(), save: async () => {}, managementGroups: async () => groups,
    authenticate: async (token: string) => { if (token !== authorToken) throw Object.assign(new Error('unauthorized'), { status: 401 }); return { userId: author } },
    nodeForCredential: (request: IncomingMessage) => { if (request.headers.authorization !== 'Bearer device') throw Object.assign(new Error('invalid device'), { status: 401 }); return { id: 'node-1', accountUserId: author, lifecycle: 'active' } as never },
  }
  const route = createPluginMarketRoutes({ ...capabilities, marketRegistry: `http://127.0.0.1:${marketAddress.port}/` })
  const withoutMarket = createPluginMarketRoutes({ ...capabilities, marketRegistry: undefined })
  assert.throws(() => createPluginMarketRoutes({ ...capabilities, marketRegistry: 'http://market.example.com/' }), /HTTPS/)
  const serve = (handler: typeof route) => new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
    const api = createServer((request, response) => {
      void handler(request, response, new URL(request.url!, 'http://localhost')).then(() => {
        if (!response.writableEnded) response.writeHead(404).end()
      }).catch(error => response.writeHead(error.status ?? 500).end(JSON.stringify({ error: error.message })))
    })
    api.listen(0, '127.0.0.1')
    once(api, 'listening').then(() => {
      const address = api.address()
      assert.ok(address && typeof address === 'object')
      resolve({ url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>(done => { api.closeAllConnections(); api.close(() => done()) }) })
    })
  })
  const marketApi = await serve(route)
  const fallbackApi = await serve(withoutMarket)
  test.after(async () => { await Promise.all([marketApi.close(), fallbackApi.close()]) })
  const request = (base: string, token: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const marketUrl = `http://127.0.0.1:${marketAddress.port}/`
  assert.equal((await (await request(marketApi.url, authorToken, '/api/plugin-market')).json() as { registry?: string }).registry, marketUrl)
  assert.equal((await (await request(marketApi.url, 'device', '/api/node/plugin-market')).json() as { registry?: string }).registry, marketUrl)
  assert.equal((await request(marketApi.url, authorToken, '/api/plugin-market/register', { name, version: '1.0.0', audience: 'all', description: 'demo' })).status, 200, 'registration validates against the market registry')
  assert.equal(managedRequests, 0, 'the managed registry instance must not receive market metadata requests')
  assert.equal((await request(fallbackApi.url, authorToken, '/api/plugin-market/register', { name, version: '1.0.0', audience: 'all', description: 'demo' })).status, 503)
})

caseTest('market registration persists latestVersion and market listings project subscriber counts', {
  category: 'unit', reason: 'Route and state-validator fixtures verify latestVersion persistence, validation, and subscriberCount projection across market and publication endpoints.',
}, async test => {
  const tokens = new Map([[randomBytes(32).toString('base64url'), author], [randomBytes(32).toString('base64url'), member]])
  const [authorToken] = [...tokens.keys()]
  const registry = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    name,
    versions: {
      '1.0.0': { name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } },
      '1.2.0-rc.1': { name, version: '1.2.0-rc.1', icodeTeams: { manifest: 'dist/manifest.json' } },
    },
  })))
  registry.listen(0, '127.0.0.1')
  await once(registry, 'listening')
  test.after(async () => { registry.closeAllConnections(); await new Promise<void>(done => registry.close(() => done())) })
  const registryAddress = registry.address()
  assert.ok(registryAddress && typeof registryAddress === 'object')
  const state = { current: { pluginMarketEntries: [] as PluginMarketEntry[], pluginSubscriptions: [] as Array<{ name: string; userId: string; createdAt: string }> } }
  const route = createPluginMarketRoutes({
    state, withStore: work => work(), readStore: work => work(), save: async () => {}, managementGroups: async () => groups,
    authenticate: async token => { const userId = tokens.get(token); if (!userId) throw Object.assign(new Error('unauthorized'), { status: 401 }); return { userId } },
    nodeForCredential: request => {
      if (request.headers.authorization === 'Bearer author-device') return { id: 'node-author', accountUserId: author, lifecycle: 'active' } as never
      if (request.headers.authorization === 'Bearer member-device') return { id: 'node-member', accountUserId: member, lifecycle: 'active' } as never
      throw Object.assign(new Error('invalid device'), { status: 401 })
    },
    marketRegistry: `http://127.0.0.1:${registryAddress.port}/`,
  })
  const api = createServer((request, response) => {
    void route(request, response, new URL(request.url!, 'http://localhost')).then(() => {
      if (!response.writableEnded) response.writeHead(404).end()
    }).catch(error => response.writeHead(error.status ?? 500).end(JSON.stringify({ error: error.message })))
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  test.after(async () => { api.closeAllConnections(); await new Promise<void>(done => api.close(() => done())) })
  const apiAddress = api.address()
  assert.ok(apiAddress && typeof apiAddress === 'object')
  const request = (token: string, path: string, body?: unknown) => fetch(`http://127.0.0.1:${apiAddress.port}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const registered = await (await request(authorToken, '/api/plugin-market/register', { name, version: '1.0.0', audience: 'group', groupId, description: 'demo' })).json() as PluginMarketEntry
  assert.equal(registered.latestVersion, '1.0.0')
  assert.equal(state.current.pluginMarketEntries[0]?.latestVersion, '1.0.0')
  assert.doesNotThrow(() => checkedPluginMarketEntries([{ ...registered, latestVersion: undefined }]))
  assert.throws(() => checkedPluginMarketEntries([{ ...registered, latestVersion: 'not-semver' }]), /invalid plugin market entry/)
  const initialMarket = await (await request('member-device', '/api/node/plugin-market')).json() as { entries: Array<{ latestVersion?: string; subscriberCount: number; subscribed: boolean }> }
  assert.equal(initialMarket.entries[0]?.latestVersion, '1.0.0')
  assert.equal(initialMarket.entries[0]?.subscriberCount, 0)
  assert.equal(initialMarket.entries[0]?.subscribed, false)
  const initialPubs = await (await request('author-device', '/api/node/plugin-market/publications')).json() as { entries: Array<{ latestVersion?: string; subscriberCount: number }> }
  assert.equal(initialPubs.entries[0]?.latestVersion, '1.0.0')
  assert.equal(initialPubs.entries[0]?.subscriberCount, 0)
  assert.equal((await request('member-device', '/api/node/plugin-market/subscribe', { name })).status, 200)
  assert.equal((await request('author-device', '/api/node/plugin-market/subscribe', { name })).status, 200)
  const updated = await (await request(authorToken, '/api/plugin-market/register', { name, version: '1.2.0-rc.1', audience: 'group', groupId, description: 'demo v2' })).json() as PluginMarketEntry
  assert.equal(updated.latestVersion, '1.2.0-rc.1')
  const subscribedMarket = await (await request('member-device', '/api/node/plugin-market')).json() as { entries: Array<{ latestVersion?: string; subscriberCount: number; subscribed: boolean }> }
  assert.equal(subscribedMarket.entries[0]?.latestVersion, '1.2.0-rc.1')
  assert.equal(subscribedMarket.entries[0]?.subscriberCount, 2)
  assert.equal(subscribedMarket.entries[0]?.subscribed, true)
  const subscribedPubs = await (await request('author-device', '/api/node/plugin-market/publications')).json() as { entries: Array<{ latestVersion?: string; subscriberCount: number }> }
  assert.equal(subscribedPubs.entries[0]?.latestVersion, '1.2.0-rc.1')
  assert.equal(subscribedPubs.entries[0]?.subscriberCount, 2)
  const apiMarket = await (await request(authorToken, '/api/plugin-market')).json() as { entries: Array<{ latestVersion?: string; subscriberCount: number }> }
  assert.equal(apiMarket.entries[0]?.latestVersion, '1.2.0-rc.1')
  assert.equal(apiMarket.entries[0]?.subscriberCount, 2)
  assert.equal((await request('member-device', '/api/node/plugin-market/unsubscribe', { name })).status, 200)
  const afterUnsubscribe = await (await request('author-device', '/api/node/plugin-market/publications')).json() as { entries: Array<{ subscriberCount: number }> }
  assert.equal(afterUnsubscribe.entries[0]?.subscriberCount, 1)
})
