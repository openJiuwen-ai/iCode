// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, createHash } from 'node:crypto'
import { publishedOperation } from '../../support/applications/deployment/published-operation.js'
import { controlFlow } from '../../support/applications/deployment/control-flow.js'
import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTeamsServer } from '../../../../console/src/server.js'
import { readBusinessAccounts } from '../../../../business/foundation/account-access/src/management/management-projection.js'
import { readBusinessGroups } from '../../../../business/foundation/team-groups/src/management/management-projection.js'
import { verifiedDeviceClaim } from '../../../../business/foundation/account-access/src/management/device-claim-access.js'
import { createAccountDeviceCommands } from '../../../devices/src/account-device-commands.js'
import { createControlState } from '../../../../console/src/state.js'
import type { Store } from '../../../../console/src/types.js'
import type { ServiceDeploymentRecord } from '../../../applications/deployment/contracts/service-deployment.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'
import type { BusinessRuntime } from '../../../../console/src/service-client.js'
import type { DeploymentInstruction, HostPlanReceipt } from '../../../applications/deployment/contracts/deployment-plan.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../applications/deployment/contracts/deployment-records.js'
import type { HeartbeatResponse, NodeRegistration, NodeState } from '../../../devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import { requestJson } from '../../../../framework/shared/http/http.js'

caseTest('account registration save failure restores the original device and credential index before retry', {
  category: 'unit', reason: 'Injects a failing committer into the existing queue to check the device command and Store rollback contract.',
}, async () => {
  const initial: Store = {
    users: [], sessions: [], automationTokens: [], operationBatches: [], rollouts: [], featureRollouts: [],
    serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [],
    nodes: [{ id: 'node-1', userId: 'admin-1', hostname: 'before', platform: 'linux', credentialHash: 'old-hash',
      accountUserId: 'old-account', accountUsername: 'old', lifecycle: 'revoked', health: 'offline', lastSeenAt: new Date(0).toISOString(), components: [] }],
  }
  let fail = true
  let restores = 0
  const state = createControlState(initial, {
    initialSnapshot: { committed: JSON.stringify({ ...initial, operations: undefined }), committedOperations: JSON.stringify(initial.operations), committedNodes: JSON.stringify(initial.nodes) },
    reference: undefined,
    commit: async ({ store }) => {
      if (fail) throw new Error('commit failed')
      return { committed: JSON.stringify({ ...store, operations: undefined }), committedOperations: JSON.stringify(store.operations), committedNodes: JSON.stringify(store.nodes) }
    },
    restored: () => { restores++ }, close: async () => {},
  }, () => {})
  const devices = createAccountDeviceCommands({ state, owner: () => ({ id: 'admin-1' }), save: state.save })
  const registration = { nodeId: 'node-1', hostname: 'after', platform: 'linux' as const, credentialHash: 'new-hash' }
  const account = { id: 'new-account', username: 'new' }
  await checkpoint.rejects(state.withStore(() => devices.registerAccount(registration, account)), /commit failed/)
  checkpoint.equal(restores, 1)
  checkpoint.equal(state.current.nodes[0].lifecycle, 'revoked')
  checkpoint.equal(state.current.nodes[0].hostname, 'before')
  checkpoint.equal(state.nodesByCredential.get('old-hash'), state.current.nodes[0])
  checkpoint.equal(state.nodesByCredential.has('new-hash'), false)
  fail = false
  await state.withStore(() => devices.registerAccount(registration, account))
  checkpoint.equal(state.current.nodes[0].accountUserId, 'new-account')
  checkpoint.equal(state.current.nodes[0].lifecycle, 'active')
  checkpoint.equal(state.nodesByCredential.get('new-hash'), state.current.nodes[0])
  checkpoint.equal(state.nodesByCredential.has('old-hash'), false)
})

caseTest('an account reinstalling on the same device reclaims only revoked records', {
  category: 'unit', reason: 'Device registration keeps one record per account and device, but the reinstall path reuses a slot only with evidence that the device identity is dead: a non-Purge uninstall retains the identity and must survive for reuse.',
}, async () => {
  const initial: Store = {
    users: [], sessions: [], automationTokens: [], operationBatches: [], rollouts: [], featureRollouts: [],
    serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [],
    nodes: [
      { id: 'node-old', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'old-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'revoked', health: 'offline', lastSeenAt: '2026-12-10T00:00:00.000Z', components: [] },
      { id: 'node-retired', userId: 'admin-1', hostname: 'spare', platform: 'linux', credentialHash: 'spare-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'uninstalled', health: 'offline', lastSeenAt: new Date(0).toISOString(), components: [] },
      { id: 'node-peer', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'peer-hash',
        accountUserId: 'user-2', accountUsername: 'peer', lifecycle: 'active', health: 'healthy', lastSeenAt: '2026-12-10T00:00:00.000Z', components: [] },
    ],
  }
  const state = createControlState(initial, {
    initialSnapshot: { committed: JSON.stringify({ ...initial, operations: undefined }), committedOperations: JSON.stringify(initial.operations), committedNodes: JSON.stringify(initial.nodes) },
    reference: undefined,
    commit: async ({ store }) => ({ committed: JSON.stringify({ ...store, operations: undefined }), committedOperations: JSON.stringify(store.operations), committedNodes: JSON.stringify(store.nodes) }),
    restored: () => {}, close: async () => {},
  }, () => {})
  const devices = createAccountDeviceCommands({ state, owner: () => ({ id: 'admin-1' }), save: state.save })
  const account = { id: 'user-1', username: 'owner' }
  const reinstalled = await state.withStore(() => devices.registerAccount({ nodeId: 'node-new', hostname: 'device', platform: 'linux', credentialHash: 'new-hash' }, account))
  checkpoint.equal(reinstalled.status, 201)
  checkpoint.equal(state.current.nodes.length, 3, 'the previous revoked record is reclaimed instead of appending a duplicate')
  checkpoint.equal(state.current.nodes.some(node => node.id === 'node-old'), false)
  checkpoint.equal(state.current.nodes.some(node => node.id === 'node-peer'), true, 'another account on the same hostname keeps its own record')
  const reused = state.current.nodes.find(node => node.id === 'node-new')
  checkpoint.equal(reused?.accountUserId, 'user-1')
  checkpoint.equal(reused?.accountUsername, 'owner')
  checkpoint.equal(reused?.hostname, 'device')
  checkpoint.equal(reused?.lifecycle, 'active')
  checkpoint.equal(reused?.health, 'offline')
  checkpoint.equal(reused?.lastSeenAt, new Date(0).toISOString())
  checkpoint.equal(reused?.components.length, 0)
  checkpoint.equal(state.nodesByCredential.get('new-hash'), reused)
  checkpoint.equal(state.nodesByCredential.has('old-hash'), false)
  const spare = await state.withStore(() => devices.registerAccount({ nodeId: 'node-spare', hostname: 'spare', platform: 'linux', credentialHash: 'spare-hash-2' }, account))
  checkpoint.equal(spare.status, 201)
  checkpoint.equal(state.current.nodes.length, 4, 'an uninstalled record on the same device is retained: the identity stays locally for reuse')
  checkpoint.equal(state.current.nodes.find(node => node.id === 'node-spare')?.lifecycle, 'active')
  checkpoint.equal(state.current.nodes.some(node => node.id === 'node-retired'), true, 'a non-Purge uninstall keeps its record reclaimable by no one but the retained identity itself')
  const stranger = await state.withStore(() => devices.registerAccount({ nodeId: 'node-stranger', hostname: 'fresh', platform: 'linux', credentialHash: 'fresh-hash' }, { id: 'user-3', username: 'stranger' }))
  checkpoint.equal(stranger.status, 201)
  checkpoint.equal(state.current.nodes.length, 5, 'an unknown account or device still registers a new record')
})

caseTest('a non-Purge uninstall keeps the device identity reusable after another registration', {
  category: 'unit', reason: 'The default uninstall retains state/client.env on purpose: the reinstalled client reuses the old node id and credential, so the uninstalled record must never be reclaimed and must reactivate on reuse.',
}, async () => {
  const initial: Store = {
    users: [], sessions: [], automationTokens: [], operationBatches: [], rollouts: [], featureRollouts: [],
    serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [],
    nodes: [
      { id: 'node-x', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'x-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'uninstalled', health: 'offline', lastSeenAt: '2026-12-10T00:00:00.000Z', components: [] },
    ],
  }
  const state = createControlState(initial, {
    initialSnapshot: { committed: JSON.stringify({ ...initial, operations: undefined }), committedOperations: JSON.stringify(initial.operations), committedNodes: JSON.stringify(initial.nodes) },
    reference: undefined,
    commit: async ({ store }) => ({ committed: JSON.stringify({ ...store, operations: undefined }), committedOperations: JSON.stringify(store.operations), committedNodes: JSON.stringify(store.nodes) }),
    restored: () => {}, close: async () => {},
  }, () => {})
  state.nodesByCredential.set('x-hash', state.current.nodes[0]!)
  const devices = createAccountDeviceCommands({ state, owner: () => ({ id: 'admin-1' }), save: state.save })
  const account = { id: 'user-1', username: 'owner' }
  const other = await state.withStore(() => devices.registerAccount({ nodeId: 'node-y', hostname: 'device', platform: 'linux', credentialHash: 'y-hash' }, account))
  checkpoint.equal(other.status, 201)
  const retained = state.current.nodes.find(node => node.id === 'node-x')
  checkpoint.ok(retained, 'the uninstalled record of a non-Purge uninstall survives another same-device registration')
  checkpoint.equal(retained?.lifecycle, 'uninstalled')
  checkpoint.equal(state.nodesByCredential.get('x-hash'), retained, 'the retained credential stays indexed, so the reinstalled client keeps authenticating')
  const revived = await state.withStore(() => devices.registerAccount({ nodeId: 'node-x', hostname: 'device', platform: 'linux', credentialHash: 'x-hash' }, account))
  checkpoint.equal(revived.status, 200, 'the reinstalled client reusing its retained identity reactivates the record instead of registering anew')
  checkpoint.equal(state.current.nodes.filter(node => node.accountUserId === 'user-1' && node.hostname === 'device').length, 2, 'both the retained identity and the other instance coexist')
  checkpoint.equal(state.nodesByCredential.get('x-hash')?.lifecycle, 'active')
})

caseTest('an active client record is never reclaimed by another registration, even when it is silent', {
  category: 'unit', reason: 'Silence is not evidence of uninstall: a sleeping or network-partitioned client keeps its record and credential, so a same-device registration appends instead of replacing.',
}, async () => {
  const initial: Store = {
    users: [], sessions: [], automationTokens: [], operationBatches: [], rollouts: [], featureRollouts: [],
    serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [],
    nodes: [
      { id: 'node-live', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'live-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'active', health: 'healthy', lastSeenAt: '2026-12-10T23:59:30.000Z', components: [] },
      { id: 'node-silent', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'silent-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'active', health: 'offline', lastSeenAt: new Date(0).toISOString(), components: [] },
      { id: 'node-peer', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'peer-hash',
        accountUserId: 'user-2', accountUsername: 'peer', lifecycle: 'active', health: 'healthy', lastSeenAt: '2026-12-10T23:59:30.000Z', components: [] },
    ],
  }
  const state = createControlState(initial, {
    initialSnapshot: { committed: JSON.stringify({ ...initial, operations: undefined }), committedOperations: JSON.stringify(initial.operations), committedNodes: JSON.stringify(initial.nodes) },
    reference: undefined,
    commit: async ({ store }) => ({ committed: JSON.stringify({ ...store, operations: undefined }), committedOperations: JSON.stringify(store.operations), committedNodes: JSON.stringify(store.nodes) }),
    restored: () => {}, close: async () => {},
  }, () => {})
  const devices = createAccountDeviceCommands({ state, owner: () => ({ id: 'admin-1' }), save: state.save })
  const account = { id: 'user-1', username: 'owner' }
  const concurrent = await state.withStore(() => devices.registerAccount({ nodeId: 'node-other', hostname: 'device', platform: 'linux', credentialHash: 'other-hash' }, account))
  checkpoint.equal(concurrent.status, 201)
  checkpoint.equal(state.current.nodes.length, 4, 'a heartbeating or merely silent active client coexists with a new registration on the same device')
  for (const id of ['node-live', 'node-silent']) {
    const active = state.current.nodes.find(node => node.id === id)
    checkpoint.equal(active?.lifecycle, 'active')
    checkpoint.equal(active?.accountUserId, 'user-1')
    checkpoint.equal(state.nodesByCredential.get(`${id === 'node-live' ? 'live' : 'silent'}-hash`), active, 'an active client keeps its credential indexed')
  }
  checkpoint.equal(state.nodesByCredential.get('other-hash'), state.current.nodes.find(node => node.id === 'node-other'))
})

caseTest('every revoked duplicate record for one account and device is reclaimed by a single reinstall', {
  category: 'unit', reason: 'Legacy states can already hold several duplicate records per account and device; one reinstall after identity-destroying uninstalls must collapse them all instead of replacing only the first match.',
}, async () => {
  const initial: Store = {
    users: [], sessions: [], automationTokens: [], operationBatches: [], rollouts: [], featureRollouts: [],
    serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [],
    nodes: [
      { id: 'node-a', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'a-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'revoked', health: 'offline', lastSeenAt: '2026-12-09T00:00:00.000Z', components: [] },
      { id: 'node-b', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'b-hash',
        accountUserId: 'user-1', accountUsername: 'owner', lifecycle: 'revoked', health: 'offline', lastSeenAt: '2026-12-10T00:00:00.000Z', components: [] },
      { id: 'node-peer', userId: 'admin-1', hostname: 'device', platform: 'linux', credentialHash: 'peer-hash',
        accountUserId: 'user-2', accountUsername: 'peer', lifecycle: 'active', health: 'healthy', lastSeenAt: '2026-12-10T23:59:30.000Z', components: [] },
    ],
  }
  const state = createControlState(initial, {
    initialSnapshot: { committed: JSON.stringify({ ...initial, operations: undefined }), committedOperations: JSON.stringify(initial.operations), committedNodes: JSON.stringify(initial.nodes) },
    reference: undefined,
    commit: async ({ store }) => ({ committed: JSON.stringify({ ...store, operations: undefined }), committedOperations: JSON.stringify(store.operations), committedNodes: JSON.stringify(store.nodes) }),
    restored: () => {}, close: async () => {},
  }, () => {})
  const devices = createAccountDeviceCommands({ state, owner: () => ({ id: 'admin-1' }), save: state.save })
  const account = { id: 'user-1', username: 'owner' }
  const collapsed = await state.withStore(() => devices.registerAccount({ nodeId: 'node-c', hostname: 'device', platform: 'linux', credentialHash: 'c-hash' }, account))
  checkpoint.equal(collapsed.status, 201)
  checkpoint.equal(state.current.nodes.length, 2, 'both revoked duplicates are reclaimed while the live peer keeps its record')
  checkpoint.equal(state.current.nodes.some(node => node.id === 'node-a' || node.id === 'node-b'), false)
  checkpoint.equal(state.nodesByCredential.has('a-hash'), false)
  checkpoint.equal(state.nodesByCredential.has('b-hash'), false)
  await state.withStore(async () => {
    const previous = state.current.nodes.find(node => node.id === 'node-c')!
    previous.lifecycle = 'revoked'
    previous.health = 'offline'
    await state.save()
  })
  const again = await state.withStore(() => devices.registerAccount({ nodeId: 'node-d', hostname: 'device', platform: 'linux', credentialHash: 'd-hash' }, account))
  checkpoint.equal(again.status, 201)
  checkpoint.equal(state.current.nodes.filter(node => node.accountUserId === 'user-1').length, 1, 'a consecutive reinstall after a Purge uninstall reclaims the previous entry and keeps one record per account and device')
  checkpoint.equal(state.nodesByCredential.has('c-hash'), false)
  checkpoint.equal(state.nodesByCredential.get('d-hash'), state.current.nodes.find(node => node.id === 'node-d'))
})

caseTest('business claim verification binds fresh proof to the requested device', {
  category: 'unit', reason: 'Owner adapters verify business projection rules before device state mutation.',
}, () => {
  const user = { id: 'user-1', username: 'owner' }
  const accounts = { users: [user], deviceClaims: [{ nodeId: 'node-1', userId: user.id, claimHash: 'proof', expiresAt: 100 }] }
  checkpoint.deepEqual(verifiedDeviceClaim(accounts, 'node-1', 'proof', 99), user)
  checkpoint.throws(() => verifiedDeviceClaim(accounts, 'node-1', 'proof', 100), /invalid or expired device claim/)
  checkpoint.throws(() => verifiedDeviceClaim(accounts, 'node-2', 'proof', 99), /invalid or expired device claim/)
  checkpoint.throws(() => verifiedDeviceClaim(accounts, 'node-1', 'wrong', 99), /invalid or expired device claim/)

})

flowTest('management bootstrap is single-use and administrator provisioning remains independent of business identity', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-'))
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json') }
  let app = await createTeamsServer(options)
  const http = controlFlow(flow, () => app)
  const post = (path: string, body: unknown, status: number, token?: string, event?: string, attributes?: Record<string, string | number | boolean>, verify?: (assert: Assertions, value: any) => Promise<void> | void) =>
    http.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }, { status, event, attributes }, async (assert: Assertions, response) => {
      assert.equal(response.status, status); const value = await response.json(); await verify?.(assert, value); return value
    })
  const initialized = (expected: boolean) => http.request('/api/admin/bootstrap', {}, { status: 200, event: 'control.identity.read', attributes: { initialized: expected } }, async (assert: Assertions, response) => {
    assert.deepEqual(await response.json(), { initialized: expected })
  })
  const owner = { username: 'owner', password: 'owner-password' }
  try {
    await initialized(false)
    await post('/api/admin/bootstrap', { username: 'x', password: 'short' }, 400)
    await post('/api/admin/users', owner, 401)
    await mkdir(`${options.dataFile}.tmp`)
    await post('/api/admin/bootstrap', owner, 500, undefined, 'control.store.restored', { reason: 'failed', users: 0 })
    await initialized(false)
    await rm(`${options.dataFile}.tmp`, { recursive: true })
    const attempt = async () => {
      const parent = { traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex') }
      const response = await fetch(`${app.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json', traceparent: `00-${parent.traceId}-${parent.spanId}-01` }, body: JSON.stringify(owner) })
      const body = await response.json()
      const records = await publishedOperation(join(root, 'logs/control-operations'), { traceId: parent.traceId, name: 'control.http.request', componentId: 'teams-server' })
      return { status: response.status, body, records, parent }
    }
    const attempts = await Promise.all([attempt(), attempt()])
    const [winner, loser] = [...attempts].sort((a, b) => a.status - b.status)
    for (const [result, status] of [[winner, 201], [loser, 409]] as const) {
      const operation = flow.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: status === 201 ? 'ok' : 'error', read: () => result.records, parent: () => result.parent,
        operationId: () => { const spans = result.records.filter(record => record.kind === 'span' && record.name === 'control.http.request'); if (spans.length !== 1) throw new Error('expected one concurrent bootstrap operation'); return spans[0].operationId },
        checkpoints: { result: status === 201 ? { event: 'control.identity.committed', attributes: { bootstrap: true, users: 1 } } : { event: 'http.request.result', attributes: { 'url.path': '/api/admin/bootstrap', 'http.request.method': 'POST', 'http.response.status_code': 409, outcome: 'rejected' } } },
      })
      await operation.checkpoint('result', (assert: Assertions) => {
        assert.equal(result.status, status)
        if (status === 201) { assert.deepEqual(attempts.map(result => result.status).sort(), [201, 409]); assert.ok(result.body.accessToken) }
      })
    }
    const session = winner.body
    await initialized(true)
    const other = { username: 'operator', password: 'operator-password' }
    await post('/api/admin/users', { ...other, role: 'user' }, 400, session.accessToken)
    await post('/api/admin/users', other, 401, 'invalid')
    const before = await readFile(options.dataFile)
    await mkdir(`${options.dataFile}.tmp`)
    await post('/api/admin/users', other, 500, session.accessToken, 'control.store.restored', { reason: 'failed', users: 1 }, async (assert: Assertions) => { assert.deepEqual(await readFile(options.dataFile), before) })
    await rm(`${options.dataFile}.tmp`, { recursive: true })
    const created = await post('/api/admin/users', other, 201, session.accessToken, 'control.identity.committed', { bootstrap: false, users: 2 }, (assert: Assertions, body) => {
      assert.deepEqual(body, { id: body.id, username: 'operator', role: 'admin' })
    })
    await post('/api/admin/users', { ...other, username: 'OPERATOR' }, 409, session.accessToken, 'control.identity.rejected', { reason: 'duplicate', users: 2 })
    await app.close()
    app = await createTeamsServer(options)
    await post('/api/admin/bootstrap', owner, 409)
    const operator = await post('/api/auth/login', other, 200, undefined, 'control.session.committed', { action: 'login' })
    const registration = await post('/api/nodes/register', { hostname: 'managed', platform: process.platform }, 201, operator.accessToken, 'control.node.registered', { nodes: 1, users: 2, platform: process.platform }, async (assert: Assertions) => {
      const state = JSON.parse(await readFile(options.dataFile, 'utf8'))
      assert.ok(state.users.every((user: { role: string }) => user.role === 'admin'))
      assert.equal(state.nodes[0].userId, created.id)
      assert.equal(state.nodes[0].accountUserId, undefined)
      assert.equal(state.groups, undefined, 'Control does not own a group store')
    })
    for (const [method, path] of [['GET', '/api/node/users'], ['GET', '/api/node/groups'], ['POST', `/api/nodes/${registration.nodeId}/claim`]]) {
      await http.request(path, { method, headers: { authorization: `Bearer ${operator.accessToken}`, 'x-node-credential': registration.credential }, ...(method === 'POST' ? { body: '{}' } : {}) }, { status: 404 }, async (assert: Assertions, response) => {
        assert.equal(response.status, 404, `${method} ${path} must not restore a business path in Control`)
      })
    }
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('an offline device can be revoked while a withdrawn upgrade is still switching', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-offline-revocation-'))
  const releaseDir = join(root, 'releases'), componentId = 'device-fixture'
  const artifact = Buffer.from('device-fixture@1.0.0')
  const sha256 = createHash('sha256').update(artifact).digest('hex')
  const release = join(releaseDir, componentId, '1.0.0')
  await mkdir(release, { recursive: true })
  await writeFile(join(release, 'artifact.json'), artifact)
  await writeFile(join(release, 'manifest.json'), JSON.stringify({
    componentId, version: '1.0.0', hostApi: '4', artifact: 'artifact.json', sha256, publisher: 'fixture',
  }))
  const archive = await createArtifactArchive(join(root, 'archive'))
  const options = { environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile: join(root, 'control.json'), releaseDir, baselineComponents: [], deploymentPrepareTimeoutMs: 0, offlineAfterMs: 0, ...archive.options }
  let app = await createTeamsServer(options)
  const http = controlFlow(flow, () => app)
  const request = (credential: string, body?: unknown) => ({
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  })
  const post = <T>(path: string, body: unknown, credential = '') => requestJson<T>(app.url + path, request(credential, body))
  try {
    const { accessToken } = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
    const target = await post<NodeRegistration>('/api/nodes/register', { hostname: 'interrupted', platform: 'linux' }, accessToken)
    const peer = await post<NodeRegistration>('/api/nodes/register', { hostname: 'peer', platform: 'linux' }, accessToken)
    const heartbeatBody = { nodeId: target.nodeId, hostname: 'interrupted', platform: 'linux', components: [] }
    const heartbeat = (receipts: HostPlanReceipt[] = []) =>
      post<HeartbeatResponse>('/api/node/heartbeat', { ...heartbeatBody, deploymentReceipts: receipts }, target.credential)
    const { id } = await post<StoredDeploymentPreview>('/api/deployments/preview', {
      targets: [{ componentId, version: '1.0.0' }], nodeIds: [target.nodeId, peer.nodeId],
    }, accessToken)
    await post(`/api/deployments/${id}/start`, { policy: 'independent' }, accessToken)
    const prepared = (await heartbeat()).deploymentInstructions?.find((item: DeploymentInstruction) => item.planId === id && item.action === 'prepare')
    if (!prepared) throw new Error('fixture never received its frozen preparation')
    const ready: HostPlanReceipt = { planId: id, nodeId: target.nodeId, preparationId: prepared.preparationId,
      phase: 'ready', confirmed: true, installations: { [componentId]: null } }
    const switching = await heartbeat([ready])
    const withdrawn = await post<StoredDeploymentExecution>(`/api/deployments/${id}/withdraw`, {}, accessToken)
    await app.close()
    app = await createTeamsServer(options)
    await http.request('/api/nodes', request(accessToken), { status: 200, event: 'control.nodes.read' }, async (assert: Assertions, response) => {
      const nodes = await response.json() as NodeState[]
      assert.equal(nodes.find(node => node.id === target.nodeId)?.health, 'offline')
      assert.equal(switching.deploymentInstructions?.find(item => item.planId === id)?.action, 'execute')
      assert.ok(withdrawn.withdrawnAt)
      assert.equal(withdrawn.hosts.find(host => host.nodeId === target.nodeId)?.phase, 'switching')
    })
    await http.request(`/api/nodes/${target.nodeId}/revoke`, request(accessToken, {}),
      { status: 200, event: 'control.node.lifecycle', attributes: { 'target.nodeId': target.nodeId, lifecycle: 'revoked' } },
      async (assert: Assertions, response) => assert.deepEqual(await response.json(), { ok: true }))

    await app.close()
    app = await createTeamsServer(options)
    await http.request('/api/nodes', request(accessToken), { status: 200, event: 'control.nodes.read' }, async (assert: Assertions, response) => {
      assert.deepEqual((await response.json() as NodeState[]).map(node => node.id), [peer.nodeId])
      const record = await requestJson<{ execution: StoredDeploymentExecution }>(`${app.url}/api/deployments/${id}/record`, request(accessToken))
      assert.deepEqual(record.execution.hosts, withdrawn.hosts)
      assert.equal(record.execution.withdrawnAt, withdrawn.withdrawnAt)
      await assert.rejects(heartbeat(), /unauthorized/)
      await assert.rejects(post('/api/node/repair-preview', { nodeId: target.nodeId, planId: id }, target.credential), /unauthorized/)
    })
  } finally {
    await app.close()
    await archive.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('failed server rollback is recorded without disabling the component', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-rollback-'))
  const calls: string[] = [], releaseDir = join(root, 'releases')
  const hashes: Record<string, string> = {}
  for (const version of ['1.0.0', '2.0.0']) {
    const directory = join(releaseDir, 'sample-server', version), bytes = Buffer.from(`service-${version}`)
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'artifact.json'), bytes)
    hashes[version] = createHash('sha256').update(bytes).digest('hex')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify({ componentId: 'sample-server', version, type: 'feature', hostApi: 'server-v2', artifact: 'artifact.json', sha256: hashes[version], size: bytes.length, dependencies: [], publisher: 'fixture' }))
  }
  const installed = { version: '2.0.0', digest: hashes['2.0.0']!, artifactSha256: hashes['2.0.0']!, enabled: true }
  let record: ServiceDeploymentRecord | undefined
  const businessRuntime: BusinessRuntime = {
    revision: async () => { throw new Error('unexpected revision query') },
    operation: async () => { throw new Error('unexpected legacy operation query') },
    executeOperation: async () => { throw new Error('legacy executor must not run') },
    components: () => [{ id: 'sample-server', featureId: 'sample', type: 'feature', version: '2.0.0', health: 'healthy', installation: installed }],
    prepareDeployment: async ({ artifacts, ...request }) => {
      if (!artifacts[hashes['1.0.0']!]) throw new Error('frozen rollback bytes are missing')
      return record = { request, phase: 'ready', installations: { 'sample-server': installed }, operations: [], admitted: false }
    },
    executeDeployment: async preparationId => {
      if (!record || record.request.preparationId !== preparationId) throw new Error('unknown frozen preparation')
      calls.push('rollback:sample-server'); record.phase = 'failed'; record.error = 'rollback unavailable'; return structuredClone(record)
    },
    deployment: async () => { if (!record) throw new Error('unknown deployment'); return structuredClone(record) },
    apply: async () => { throw new Error('unexpected apply') },
    rollback: async () => { throw new Error('legacy rollback must not run') },
    disable: async componentId => { calls.push(`disable:${componentId}`) },
    close: async () => {},
  }
  const archive = await createArtifactArchive(join(root, 'archive'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), releaseDir, businessRuntime, deploymentPrepareTimeoutMs: 0, ...archive.options })
  const http = controlFlow(flow, () => app)
  try {
    const session = await http.request('/api/admin/bootstrap', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'owner-password' }),
    }, { status: 201, event: 'control.identity.committed', attributes: { bootstrap: true, users: 1 } }, async (assert: Assertions, response) => {
      const value = await response.json(); assert.ok(value.accessToken); return value
    })
    const authorization = { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }
    const preview = await http.request('/api/deployments/preview', { method: 'POST', headers: authorization, body: JSON.stringify({ targets: [{ componentId: 'sample-server', version: '1.0.0' }], nodeIds: [] }) }, { status: 201 }, async (assert: Assertions, response) => {
      const value = await response.json(); assert.equal(value.plan.hosts[0].components[0].baseline.version, '2.0.0'); return value
    })
    await http.request(`/api/deployments/${preview.id}/start`, { method: 'POST', headers: authorization }, { status: 200 }, async (assert: Assertions, response) => assert.equal((await response.json()).id, preview.id))
    const rollbackDeadline = Date.now() + 5000
    for (;;) {
      const phase = await http.request(`/api/deployments/${preview.id}/record`, { headers: authorization }, { status: 200 }, async (assert: Assertions, response) => {
        const { execution } = await response.json()
        assert.equal(execution.requestId, preview.id)
        const phase = execution.hosts.find((item: { nodeId: string }) => item.nodeId === 'server').phase
        assert.ok(['preparing', 'switching', 'failed'].includes(phase))
        assert.ok(calls.length <= 1, 'the original rollback may only execute once')
        return phase
      })
      if (phase === 'failed') break
      if (Date.now() >= rollbackDeadline) throw new Error('Control did not record the failed server rollback')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await http.request(`/api/deployments/${preview.id}/record`, { headers: authorization }, { status: 200 }, async (assert: Assertions, response) => {
      const { execution } = await response.json()
      assert.equal(execution.hosts.find((item: { nodeId: string }) => item.nodeId === 'server').phase, 'failed')
      assert.equal(execution.hosts[0].error, 'rollback unavailable')
      assert.deepEqual(calls, ['rollback:sample-server'])
    })
    await http.request('/api/server-components', { headers: authorization }, { status: 200, event: 'control.components.read', attributes: { deployments: 0 } }, async (assert: Assertions, response) => {
      const component = (await response.json()).find((item: { id: string }) => item.id === 'sample-server')
      assert.equal(component.version, '2.0.0'); assert.equal(component.health, 'healthy'); assert.deepEqual(component.installation, installed)
      assert.deepEqual(calls, ['rollback:sample-server'], 'failed explicit downgrade must not disable the installed component')
    })

  } finally {
    await app.close()
    await archive.close()
    await rm(root, { recursive: true, force: true })
  }
})


caseTest('group commit projections reject corrupt or incomplete history windows', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const commit = { id: '11111111-1111-4111-8111-111111111111', actorId: '22222222-2222-4222-8222-222222222222', groupId: '33333333-3333-4333-8333-333333333333', operationId: 'operation-1', action: 'delete', revision: 1, version: '1.0.0', committedAt: '2026-09-07T00:00:00.000Z' }
  let commits: unknown = undefined
  let revision = 0
  const runtime = { managementSnapshot: async (componentId: string) => componentId === 'account-access-server' ? { users: [] } : { revision, groups: [], members: [], commits } }
  checkpoint.equal((await readBusinessGroups(runtime, await readBusinessAccounts(runtime))).commits, undefined, 'old state has no fabricated history')
  revision = 1
  commits = { records: [commit], total: 1 }
  checkpoint.deepEqual((await readBusinessGroups(runtime, await readBusinessAccounts(runtime))).commits, commits, 'deleted groups remain valid historical targets')
  for (const invalid of [null, { records: [], total: 1 }, { records: [commit], total: 101 }, { records: [commit, commit], total: 2 }, { records: [{ ...commit, action: 'invented' }], total: 1 }, { records: [{ ...commit, operationId: '' }], total: 1 }, { records: [{ ...commit, revision: 0 }], total: 1 }]) {
    commits = invalid
    await checkpoint.rejects(readBusinessGroups(runtime, await readBusinessAccounts(runtime)), /invalid group commit projection/)
  }
  for (const invalid of [-1, 1.5, Number.NaN]) {
    revision = invalid
    await checkpoint.rejects(readBusinessGroups(runtime, await readBusinessAccounts(runtime)), /invalid business group projection/)
  }
  const userId = '22222222-2222-4222-8222-222222222222'
  const groupId = '33333333-3333-4333-8333-333333333333'
  const group = { id: groupId, name: 'Projection', ownerUserId: userId, createdAt: '2026-09-07T00:00:00.000Z' }
  const member = { groupId, userId, role: 'admin', createdAt: '2026-09-07T00:00:00.000Z' }
  const populatedCommit = { ...commit, action: 'set-capability' as const }
  let state: Record<string, unknown> = { revision: 1, groups: [{ ...group, capabilities: ['peer-test:external-models'] }], members: [member], commits: { records: [populatedCommit, { ...commit, id: '44444444-4444-4444-8444-444444444444', action: 'set-member-role', revision: 2 }], total: 2 } }
  const populated = { managementSnapshot: async (componentId: string) => componentId === 'account-access-server' ? { users: [{ id: userId, username: 'owner' }] } : state }
  const projected = await readBusinessGroups(populated, await readBusinessAccounts(populated))
  checkpoint.equal(projected.groups[0].capabilities!.length, 1, 'capability keys and peer-write actions pass the projection')
  checkpoint.equal(projected.members[0].role, 'admin')
  for (const invalid of [
    { ...state, members: [{ ...member, role: 'owner' }] },
    { ...state, members: [{ ...member, role: undefined }] },
    { ...state, groups: [{ ...group, capabilities: ['peer-test'] }] },
    { ...state, groups: [{ ...group, capabilities: ['peer-test:x', 'peer-test:x'] }] },
    { ...state, groups: [{ ...group, capabilities: ['Peer-Test:x'] }] },
    { ...state, commits: { records: [{ ...populatedCommit, action: 'grant-capability' }], total: 1 } },
  ]) {
    state = invalid
    await checkpoint.rejects(readBusinessGroups(populated, await readBusinessAccounts(populated)), /invalid (business (group|member)|group commit) projection/)
  }
})


caseTest('account commit projection validates actors and device claim targets', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const actorId = '22222222-2222-4222-8222-222222222222'
  const commit = { id: '11111111-1111-4111-8111-111111111111', actorId, operationId: 'operation', action: 'logout', version: '1.0.0', committedAt: '2026-09-07T00:00:00Z' }
  let commits: unknown = { total: 1, records: [commit] }
  const runtime = { managementSnapshot: async () => ({ users: [{ id: actorId, username: 'owner' }], commits }) }
  checkpoint.deepEqual((await readBusinessAccounts(runtime)).commits, commits)
  commits = { total: 1, records: [{ ...commit, action: 'provision', targetUserId: actorId }] }
  checkpoint.deepEqual((await readBusinessAccounts(runtime)).commits, commits)
  for (const invalid of [null, { total: 1, records: [] }, { total: 2, records: [commit, commit] }, { total: 1, records: [{ ...commit, actorId: 'unknown' }] }, { total: 1, records: [{ ...commit, action: 'issue-device-claim' }] }, { total: 1, records: [{ ...commit, nodeId: actorId }] }, { total: 1, records: [{ ...commit, action: 'provision' }] }, { total: 1, records: [{ ...commit, action: 'provision', targetUserId: '33333333-3333-4333-8333-333333333333' }] }, { total: 1, records: [{ ...commit, targetUserId: actorId }] }]) {
    commits = invalid
    await checkpoint.rejects(readBusinessAccounts(runtime), /invalid account commit projection/)
  }
})
