// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { checkedPluginUsageScopes, allowedPluginIds } from '../../../../../operations/applications/src/plugin-usage-policy.js'
import { createPluginUsageRoutes } from '../../../../../operations/applications/src/routes/plugin-usage.js'
import { PluginUsageState } from '../../../../client/plugins/src/plugin-usage.js'
import { createHostIdentityAccess } from '../../../../client/core/src/host-identity.js'
import type { FeatureBundleManifest } from '../../../../shared/plugin-contracts/declarations.js'
import type { GroupManagementSnapshot } from '../../../../../business/foundation/team-groups/src/contract.js'
import type { PluginUsageScope } from '../../../../../operations/applications/contracts/management-state.js'
import type { BundleManifest } from '../../../../shared/plugin-contracts/bundle-manifest.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

const userId = '11111111-1111-4111-8111-111111111111'
const otherId = '22222222-2222-4222-8222-222222222222'
const groupId = '33333333-3333-4333-8333-333333333333'
const thirdParty = { id: 'sample-terminal', sourceKind: 'third-party' } as BundleManifest
const teams = { id: 'account-access', sourceKind: 'teams' } as BundleManifest

caseTest('declarative host identity reserves host-only credentials and invalidates identity only after successful mutations', {
  category: 'unit', reason: 'HostIdentityAccess discovers identity rules from validated plugin manifests without hardcoding plugin IDs.',
}, async () => {
  let notifications = 0
  const calls: Array<[string, unknown, unknown]> = []
  const providerManifest: FeatureBundleManifest = {
    id: 'custom-identity-provider',
    version: '1.0.0',
    hostApi: '5',
    sourceKind: 'teams',
    pluginScope: { layer: 'platform', id: 'custom-identity-provider' },
    business: 'business.js',
    contract: 'contract.js',
    hostOnlyActions: ['market-token', 'content-token', 'plan-upload'],
    remoteDelegatedActions: ['plan-upload'],
    hostIdentity: {
      contractVersion: 1,
      statusAction: 'identity-status',
      contentCredentialAction: 'content-token',
      marketCredentialAction: 'market-token',
      boundInvokeAction: { from: 'invoke', to: 'invoke-bound' },
      identityMutationActions: ['register', 'login', 'oauth-complete', 'refresh', 'logout', 'claim-device'],
      identityMutationCliPrefix: 'id-cli.',
      identityChangeBroadcast: { register: 'login', login: 'login', 'oauth-complete': 'login', logout: 'logout' },
    },
    remoteDelegation: {
      contractVersion: 1,
      channel: 'account',
      delegatedHostOperation: 'remote-content-plan',
      excludeFromStandaloneMigration: true,
    },
  }
  const authManifest: FeatureBundleManifest = {
    id: 'custom-auth-provider',
    version: '1.0.0',
    hostApi: '5',
    sourceKind: 'teams',
    pluginScope: { layer: 'platform', id: 'custom-auth-provider' },
    business: 'business.js',
    contract: 'contract.js',
    remoteDelegation: {
      contractVersion: 1,
      channel: 'auth',
      excludeFromStandaloneMigration: true,
    },
  }
  const allManifests = [providerManifest, authManifest]
  const access = createHostIdentityAccess({
    manifests: () => allManifests,
    manifest: id => allManifests.find(item => item.id === id),
    call: async (id, input, context) => { calls.push([id, input, context]); return { account: { userId } } },
    identityChanged: () => { notifications++ },
  })
  assert.deepEqual(await access.status(), { account: { userId } })
  assert.deepEqual(calls, [['custom-identity-provider', { action: 'identity-status' }, undefined]])
  await access.marketCredential()
  assert.deepEqual(calls[1], ['custom-identity-provider', { action: 'market-token' }, { requestContext: { hostOperation: 'market-credential' } }])
  const identity = { contractVersion: 1 as const, subject: userId, serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const context = access.requestContext(JSON.stringify(identity))
  assert.deepEqual(context, { expectedIdentity: identity })
  assert.throws(() => access.requestContext(JSON.stringify({ ...identity, actor: 'admin' })), /invalid client request identity/)
  const invoke = { action: 'invoke', componentId: 'owner-server', input: { operationId: 'original' } }
  assert.deepEqual(access.requestInput('custom-identity-provider', invoke, context), { ...invoke, action: 'invoke-bound' })
  assert.equal(access.requestInput('custom-identity-provider', invoke), invoke)
  assert.equal(access.requestInput('owner', invoke, context), invoke)
  assert.equal(access.browserCallError('custom-identity-provider', { action: 'market-token' }), 'credentials are reserved for Core operations')
  assert.equal(access.browserCallError('custom-identity-provider', { action: 'plan-upload' }), 'credentials are reserved for Core operations')
  assert.equal(access.browserCallError('other-plugin', { action: 'market-token' }), undefined)
  assert.equal(access.remoteDelegationCallError('custom-identity-provider', { action: 'login' }), 'identity mutation actions are not allowed via remote delegation')
  assert.equal(access.remoteDelegationCallError('custom-identity-provider', { action: 'id-cli.logout' }), 'identity mutation actions are not allowed via remote delegation')
  assert.deepEqual(access.allowsRemoteDelegatedCall('custom-identity-provider', { action: 'plan-upload' }), { hostOperation: 'remote-content-plan' })
  assert.equal(access.allowsRemoteDelegatedCall('custom-identity-provider', { action: 'market-token' }), undefined)
  assert.deepEqual(access.excludedStandaloneMigrationPlugins(), ['custom-auth-provider', 'custom-identity-provider'])
  const partialAccess = createHostIdentityAccess({
    manifests: () => [providerManifest],
    manifest: id => (id === providerManifest.id ? providerManifest : undefined),
    call: async () => ({}),
    identityChanged: () => {},
  })
  assert.throws(
    () => partialAccess.excludedStandaloneMigrationPlugins(),
    (error: unknown) => (error as { code?: string; status?: number }).code === 'remote-delegation-policy-unavailable'
      && (error as { status?: number }).status === 503,
  )
  assert.equal(access.didCall('custom-identity-provider', { action: 'login' }), 'login')
  assert.equal(access.didCall('custom-identity-provider', { action: 'logout' }), 'logout')
  for (const action of ['register', 'oauth-complete', 'refresh', 'claim-device']) access.didCall('custom-identity-provider', { action })
  assert.equal(notifications, 6)
  access.didCall('custom-identity-provider', { action: 'identity-status' })
  access.didCall('other-plugin', { action: 'logout' })
  access.didCall('custom-identity-provider', undefined)
  assert.equal(notifications, 6)
})

caseTest('HostIdentityAccess fails closed when hostIdentity is missing, duplicated, or declared by a non-platform/third-party plugin', {
  category: 'unit', reason: 'Host identity lookup must never silently fall back when no valid unique official platform provider is declared.',
}, async () => {
  const identity = { contractVersion: 1 as const, subject: userId, serviceBindingId: 'sha256:' + 'b'.repeat(64) }
  const makeProvider = (id: string, overrides: Partial<FeatureBundleManifest> = {}): FeatureBundleManifest => ({
    id,
    version: '1.0.0',
    hostApi: '5',
    sourceKind: 'teams',
    pluginScope: { layer: 'platform', id },
    business: 'business.js',
    contract: 'contract.js',
    hostOnlyActions: ['market-credential', 'content-credential'],
    hostIdentity: {
      contractVersion: 1,
      statusAction: 'status',
      contentCredentialAction: 'content-credential',
      marketCredentialAction: 'market-credential',
      identityMutationActions: ['login', 'logout'],
    },
    ...overrides,
  })

  let called = 0
  const emptyAccess = createHostIdentityAccess({
    manifests: () => [],
    manifest: () => undefined,
    call: async () => { called++; return {} },
    identityChanged: () => {},
  })
  await assert.rejects(() => emptyAccess.status(), /host identity provider is unavailable/)
  await assert.rejects(() => emptyAccess.marketCredential(), /host identity provider is unavailable/)
  await assert.rejects(() => emptyAccess.contentCredential(identity, new AbortController().signal), /content authorization unavailable/)
  assert.equal(called, 0)

  const dupManifests = [makeProvider('identity-a'), makeProvider('identity-b')]
  const dupAccess = createHostIdentityAccess({
    manifests: () => dupManifests,
    manifest: id => dupManifests.find(item => item.id === id),
    call: async () => { called++; return {} },
    identityChanged: () => {},
  })
  await assert.rejects(() => dupAccess.status(), /hostIdentity already declared/)
  await assert.rejects(() => dupAccess.marketCredential(), /hostIdentity already declared/)
  await assert.rejects(() => dupAccess.contentCredential(identity, new AbortController().signal), /hostIdentity already declared/)
  assert.equal(called, 0)

  for (const invalid of [
    makeProvider('evil-third-party', { sourceKind: 'third-party' }),
    makeProvider('evil-business', { pluginScope: { layer: 'business', id: 'evil-business' } }),
    makeProvider('evil-unsigned', { sourceKind: undefined }),
  ]) {
    const invalidAccess = createHostIdentityAccess({
      manifests: () => [invalid],
      manifest: id => (id === invalid.id ? invalid : undefined),
      call: async () => { called++; return {} },
      identityChanged: () => {},
    })
    await assert.rejects(() => invalidAccess.status(), /official platform plugin/)
    await assert.rejects(() => invalidAccess.contentCredential(identity, new AbortController().signal), /official platform plugin/)
  }
  assert.equal(called, 0)
})
const scope = (audience: 'all' | 'group'): PluginUsageScope => ({ pluginId: 'sample-terminal', audience,
  ...(audience === 'group' ? { groupId } : {}), revision: 1, updatedAt: new Date().toISOString(), updatedBy: otherId })
const groups = (members: string[], exists = true): GroupManagementSnapshot => ({
  revision: 1,
  groups: exists ? [{ id: groupId, ownerUserId: otherId, name: 'trial', createdAt: new Date().toISOString() }] : [],
  members: members.map(userId => ({ groupId, userId, role: 'member' as const, createdAt: new Date().toISOString() })),
})

caseTest('all and one-group plugin scopes follow committed membership and explicit configuration', { category: 'unit', reason: 'Scope projection is a pure function over a committed group snapshot.' }, () => {
  assert.deepEqual(allowedPluginIds([], { accountUserId: userId }, groups([])), [])
  assert.deepEqual(allowedPluginIds([scope('all')], { accountUserId: userId }, groups([])), ['sample-terminal'])
  assert.deepEqual(allowedPluginIds([scope('all')], { accountUserId: undefined }, groups([])), [])
  assert.deepEqual(allowedPluginIds([scope('group')], { accountUserId: userId }, groups([])), [])
  assert.deepEqual(allowedPluginIds([scope('group')], { accountUserId: userId }, groups([userId])), ['sample-terminal'])
  assert.deepEqual(allowedPluginIds([scope('group')], { accountUserId: userId }, groups([userId], false)), [])
  assert.throws(() => checkedPluginUsageScopes([{ ...scope('all'), groupId }]), /invalid plugin usage scope/)
  assert.throws(() => checkedPluginUsageScopes([scope('all'), scope('group')]), /invalid plugin usage scope/)
})

caseTest('local account switch and verified device binding both gate third-party use', { category: 'unit', reason: 'Local use gate state is isolated from transport and plugin execution.' }, async () => {
  let account: string | null = userId
  const usage = new PluginUsageState('node-1', async () => ({ account: account ? { userId: account } : null }))
  await assert.rejects(usage.require(thirdParty), /outside the current account usage scope/)
  usage.setSnapshot({ nodeId: 'node-1', accountUserId: userId, allowedPluginIds: ['sample-terminal'] })
  await usage.require(thirdParty)
  assert.equal(usage.visible(thirdParty), true)
  account = null
  await assert.rejects(usage.require(thirdParty), /outside the current account usage scope/)
  assert.equal(usage.visible(thirdParty), false)
  account = otherId
  await assert.rejects(usage.require(thirdParty), /outside the current account usage scope/)
  usage.setSnapshot({ nodeId: 'node-1', accountUserId: otherId, allowedPluginIds: [] })
  await assert.rejects(usage.require(thirdParty), /outside the current account usage scope/)
  assert.equal(usage.visible(teams), true)
  assert.throws(() => usage.setSnapshot({ nodeId: 'another-node', accountUserId: otherId, allowedPluginIds: ['sample-terminal'] }), /invalid plugin usage projection/)
  assert.equal(usage.visible(thirdParty), false)
  usage.setSnapshot({ nodeId: 'node-1', accountUserId: otherId, allowedPluginIds: ['sample-terminal'] })
  usage.clear()
  await assert.rejects(usage.require(thirdParty), /outside the current account usage scope/)
})

caseTest('administrator scope changes project into the device catalog and installation request', {
  category: 'unit', reason: 'The actual Control HTTP route should bind the catalog and install request to its verified node credential.',
}, async test => {
  const state = { current: { pluginUsageScopes: [] as PluginUsageScope[] } }
  const node = { id: 'node-1', accountUserId: userId, lifecycle: 'active', platform: process.platform }
  const release = { componentId: 'sample-terminal', version: '0.1.0', sourceKind: 'third-party', runtimePlatform: `${process.platform}-${process.arch}` }
  const deployments: Array<{ stage: string; actor: string }> = []
  const route = createPluginUsageRoutes({
    state, readStore: work => work(), withStore: work => work(), save: async () => {},
    sessionForAdmin: () => ({ userId: otherId, type: 'session' }), nodeForCredential: () => node as never,
    managementGroups: async () => groups([userId]), listReleases: async () => [release as never],
    deployments: { preview: async (_selection: unknown, actor: string) => {
      deployments.push({ stage: 'preview', actor }); return { id: 'preview-1' }
    }, start: async (_id: string, actor: string) => {
      deployments.push({ stage: 'start', actor }); return { id: 'deployment-1' }
    }, wake: async () => {} } as never,
  })
  const server = createServer((request, response) => {
    void route(request, response, new URL(request.url!, 'http://localhost')).then(() => {
      if (!response.writableEnded) response.writeHead(404).end()
    }).catch(error => response.writeHead(error.status ?? 500).end(JSON.stringify({ error: error.message })))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => closeTestServer(server))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const request = (path: string, method = 'GET', body?: unknown) => fetch(base + path, { method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  assert.deepEqual((await (await request('/api/node/plugin-catalog')).json() as { releases: unknown[] }).releases, [])
  assert.equal((await request('/api/plugin-usage-scopes/sample-terminal', 'PUT', { audience: 'group', groupId })).status, 200)
  const catalog = await (await request('/api/node/plugin-catalog')).json() as { allowedPluginIds: string[]; releases: unknown[] }
  assert.deepEqual(catalog.allowedPluginIds, ['sample-terminal'])
  assert.deepEqual(catalog.releases, [release])
  assert.equal((await request('/api/node/plugin-install', 'POST', { pluginId: 'sample-terminal', version: '0.1.0' })).status, 202)
  assert.deepEqual(deployments, [{ stage: 'preview', actor: userId }, { stage: 'start', actor: userId }])
  node.accountUserId = otherId
  assert.deepEqual((await (await request('/api/node/plugin-catalog')).json() as { releases: unknown[] }).releases, [])
  assert.equal((await request('/api/node/plugin-install', 'POST', { pluginId: 'sample-terminal', version: '0.1.0' })).status, 403)
  node.accountUserId = userId
  assert.equal((await request('/api/plugin-usage-scopes/sample-terminal', 'DELETE')).status, 200)
  assert.deepEqual((await (await request('/api/node/plugin-catalog')).json() as { releases: unknown[] }).releases, [])
  assert.equal((await request('/api/node/plugin-install', 'POST', { pluginId: 'sample-terminal', version: '0.1.0' })).status, 403)
})
