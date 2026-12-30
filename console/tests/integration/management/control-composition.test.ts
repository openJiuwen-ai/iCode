// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context as otelContext, trace } from '@opentelemetry/api'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { agentExecutionPhaseTrace } from '../../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { createControlObservability } from '../../../src/assembly/observability.js'
import { createControlOverview } from '../../../src/assembly/overview.js'
import type { ControlContext } from '../../../src/assembly/context.js'
import { CONTROL_CLIENT_LOGS_STORAGE_BINDING } from '../../../src/client-log-storage.js'
import { createTeamsServer } from '../../../src/server.js'
import { createControlApplication } from '../../../src/assembly/application.js'
import { createControlAccess } from '../../../src/assembly/access.js'
import { createControlManagement } from '../../../src/assembly/management.js'
import { groupDeviceSnapshot, publicFleetGroups } from '../../../src/group-device-projection.js'
import { ServiceSnapshotUnavailableError } from '../../../src/service-client.js'
import { businessRuntimeIdentity } from '../../../../engineering/tests/support/release/business-runtime-identity.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { registerControlCommands } from '../../../src/cli/commands.js'
import { controlBrowserObservationNodeId, type TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'
import { fixtureRelease } from '../../../../engineering/tests/support/release/main-candidate.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import { controlAssetDigest } from '../../../../engineering/release/src/ui-assets.js'
import { createControlAssets } from '../../../src/ui-assets.js'

caseTest('static browser assets bypass the Store and operation journal', {
  category: 'unit', reason: 'B9: a page load must not acquire the Control state lock or create an empty management journal entry.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-assets-'))
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    const app = Buffer.from('console.log("control")')
    const style = Buffer.from('body{}')
    const theme = Buffer.from('document.documentElement.dataset.theme="light"')
    const shell = Buffer.from('window.__controlClientsPage={}')
    const revision = controlAssetDigest(Buffer.concat([app, style, theme, shell]))
    const manifest = {
      schemaVersion: 1 as const,
      revision,
      assets: [
        { path: `/ui/${revision}/app.js`, file: 'app.js', sha256: controlAssetDigest(app), contentType: 'text/javascript; charset=utf-8' },
        { path: `/ui/${revision}/style.css`, file: 'style.css', sha256: controlAssetDigest(style), contentType: 'text/css; charset=utf-8' },
        { path: `/ui/${revision}/theme.js`, file: 'theme.js', sha256: controlAssetDigest(theme), contentType: 'text/javascript; charset=utf-8' },
        { path: `/ui/${revision}/shell.js`, file: 'shell.js', sha256: controlAssetDigest(shell), contentType: 'text/javascript; charset=utf-8' },
      ],
    }
    const controlAssets = createControlAssets(manifest, new Map([['app.js', app], ['style.css', style], ['theme.js', theme], ['shell.js', shell]]))
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), controlAssets })
    const directory = join(root, 'logs/control-operations')
    const before = await readdir(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    const response = await fetch(control.url + manifest.assets[0]!.path)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), app.toString())
    await control.flushTrace()
    const after = await readdir(directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    assert.deepEqual(after, before)
  } finally {
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control accepts browser observation only with an admin session and keeps the browser trace queryable', {
  category: 'trace-contract', reason: 'B5/B9: the Control browser intake must authenticate an administrator, own the source identity and preserve the browser-to-server Trace association.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-browser-observation-'))
  const records: TelemetryRecord[] = []
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  try {
    control = await createTeamsServer({
      environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile: join(root, 'control.json'),
      initialAdmin: { username: 'owner', password: 'owner-password' },
      recordTelemetry(record) { records.push(record) },
    })
    const post = (path: string, body: unknown, token = '') => fetch(control!.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    const login = await post('/api/auth/login', { username: 'owner', password: 'owner-password' })
    assert.equal(login.status, 200)
    const token = (await login.json()).accessToken as string
    const traceId = 'a'.repeat(32), browserSpanId = 'b'.repeat(16)
    const nodes = await fetch(control.url + '/api/nodes', {
      headers: { authorization: `Bearer ${token}`, traceparent: `00-${traceId}-${browserSpanId}-01` },
    })
    assert.equal(nodes.status, 200)
    await control.flushTrace()
    const server = records.find(record => record.name === 'control.http.request' && record.traceId === traceId)
    assert.ok(server, 'the API request must be recorded under the browser trace')
    assert.equal(server.parentSpanId, browserSpanId)

    const at = (BigInt(Date.now()) * 1_000_000n).toString()
    const span = {
      traceId, spanId: browserSpanId, parentSpanId: 'c'.repeat(16),
      name: 'control.api.request', startTimeUnixNano: at, endTimeUnixNano: at,
      attributes: [
        { key: 'icode.schema.version', value: { intValue: 1 } },
        { key: 'componentId', value: { stringValue: 'forged-component' } },
        { key: 'authorization', value: { stringValue: 'Bearer browser-secret' } },
      ],
      status: { code: 1 },
    }
    const payload = {
      resourceSpans: [{
        resource: { attributes: [
          { key: 'service.name', value: { stringValue: 'control-ui' } },
          { key: 'service.version', value: { stringValue: 'test' } },
        ] },
        scopeSpans: [{ spans: [span] }],
      }],
    }
    const unauthorized = await post('/api/otlp/v1/traces', payload)
    assert.equal(unauthorized.status, 401)
    const accepted = await post('/api/otlp/v1/traces', payload, token)
    assert.equal(accepted.status, 200)
    const query = await fetch(control.url + `/api/telemetry/query?traceId=${traceId}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(query.status, 200)
    const result = await query.json() as { records: TelemetryRecord[] }
    const browser = result.records.find(record => record.name === 'control.api.request')
    assert.ok(browser, 'the browser span must be queryable by the same trace id')
    assert.equal(browser.nodeId, 'control-ui')
    assert.equal(browser.componentId, 'control-ui')
    assert.equal(browser.attributes?.componentId, undefined, 'the server must not preserve a forged identity attribute')
    assert.equal(browser.attributes?.authorization, undefined, 'sensitive attributes must not be stored')
    assert.equal(browser.traceId, traceId)
    const oversized = await post('/api/otlp/v1/traces', {
      resourceSpans: [{ resource: payload.resourceSpans[0].resource, scopeSpans: [{ spans: Array.from({ length: 101 }, () => span) }] }],
    }, token)
    assert.equal(oversized.status, 400, 'a browser batch above the record limit must be rejected')
  } finally {
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

caseTest('group projection keeps device order and membership counts from a detached fleet snapshot', {
  category: 'unit', reason: 'Checks overlapping memberships, device eligibility and the exact offline boundary without a live Service.',
}, () => {
  const createdAt = '2026-01-01T00:00:00.000Z'
  const now = Date.parse(createdAt) + 105_000
  const device = (id: string, accountUserId?: string) => ({
    id, accountUserId, userId: 'owner', hostname: id, platform: 'linux' as const, credentialHash: 'private',
    components: [], health: 'healthy' as const, lastSeenAt: createdAt,
  })
  const first = device('one', 'a')
  const snapshot = groupDeviceSnapshot([
    first, device('two', 'b'), { ...device('three', 'a'), lastSeenAt: '2025-12-31T23:59:59.999Z' },
    { ...device('removed', 'c'), lifecycle: 'revoked' }, { ...device('remote', 'c'), runtimeMode: 'remote-headless' },
    { ...device('host', 'c'), clientUpdateOwner: 'host-desktop' }, device('unbound'), device('another', 'd'),
  ], now, 105_000)
  first.accountUserId = 'c'
  first.lastSeenAt = '2020-01-01T00:00:00.000Z'
  assert.deepEqual(snapshot.devices[0], { id: 'one', userId: 'a', lastSeenAt: createdAt })
  const groups = ['all', 'shared', 'empty'].map(id => ({ id, name: id, ownerUserId: 'a', createdAt }))
  const member = (groupId: string, userId: string) => ({ groupId, userId, role: 'member' as const, createdAt })
  const members = [member('all', 'b'), member('shared', 'a'), member('all', 'a'), member('all', 'c')]
  assert.deepEqual(publicFleetGroups({ revision: 1, groups, members }, snapshot), [
    { ...groups[0], memberCount: 3, clientCount: 3, onlineClientCount: 2, offlineClientCount: 1, unboundMemberCount: 1, nodeIds: ['one', 'two', 'three'] },
    { ...groups[1], memberCount: 1, clientCount: 2, onlineClientCount: 1, offlineClientCount: 1, unboundMemberCount: 0, nodeIds: ['one', 'three'] },
    { ...groups[2], memberCount: 0, clientCount: 0, onlineClientCount: 0, offlineClientCount: 0, unboundMemberCount: 0, nodeIds: [] },
  ])
})

caseTest('Control matches method and path before acquiring the Store for access and management routes', {
  category: 'unit', reason: 'Counts real queue acquisitions for unmatched requests, static paths, dynamic paths and rejected writes in an isolated HTTP assembly.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-route-match-'))
  let totals!: () => number[]
  const app = await createControlApplication({
    environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'),
  }, runtime => {
    const access = createControlAccess(runtime), management = createControlManagement(runtime)
    totals = () => ['read', 'write'].map(operation => runtime.metrics.snapshot().histograms
      .find(point => point.name === 'icode_control_store_queue_wait_seconds' && point.labels.operation === operation)?.count ?? 0)
    return { modules: [access, management], routes: [...Object.values(access.routes), ...Object.values(management.routes)] }
  })
  const check = async (method: string, path: string, status: number, reads: number, writes: number) => {
    const before = totals()
    const response = await fetch(app.url + path, { method })
    await response.text()
    assert.equal(response.status, status, path)
    assert.deepEqual(totals().map((value, index) => value - before[index]!), [reads, writes], method + ' ' + path)
  }
  try {
    await check('GET', '/api/unmatched', 404, 0, 0)
    await check('POST', '/api/unmatched', 404, 0, 0)
    await check('GET', '/api/nodes/register', 404, 0, 0)
    await check('POST', '/api/nodes/invalid/revoke', 404, 0, 0)
    await check('DELETE', '/api/automation-tokens/invalid', 404, 0, 0)
    await check('GET', '/api/admin/bootstrap', 200, 1, 0)
    await check('GET', '/api/nodes?scope=fleet', 401, 1, 0)
    await check('GET', '/api/rollouts', 401, 1, 0)
    await check('GET', '/api/operations', 401, 1, 0)
    await check('POST', '/api/nodes/aaaa-bbbb/revoke', 401, 0, 1)
    await check('POST', '/api/nodes/register', 401, 0, 1)
    await check('PUT', '/api/config-desired/client/demo', 401, 0, 1)
    await check('DELETE', '/api/automation-tokens/aa-bb', 401, 0, 1)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Control group reads release the Store during directory calls and recheck authorization before returning', {
  category: 'trace-contract', reason: 'A gated Service fixture establishes request ordering while real Control heartbeats commit and the session changes.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-group-queue-'))
  const userId = '1f614164-5bd7-4169-888b-a75108a9990b'
  const group = { id: '51607486-989c-4476-8b02-8a418194be29', ownerUserId: userId, name: 'Test group', createdAt: '2026-01-01T00:00:00.000Z' }
  const records: TelemetryRecord[] = []
  const calls: string[] = []
  const metricsToken = 'control-group-queue-scrape-0123456789'
  let unavailable = false
  let gate = { component: 'account-access-server', entered: deferred(), release: deferred() }
  const control = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'),
    businessUrl: 'http://127.0.0.1:1', businessToken: 'group-directory-test', metricsToken,
    recordTelemetry: record => { records.push(record) },
    businessRuntime: {
      ...businessRuntimeIdentity('1.0.0', 'b'.repeat(64)),
      async managementSnapshot(component) {
        calls.push(component)
        if (unavailable) throw new ServiceSnapshotUnavailableError(component, 'directory offline')
        if (component === gate.component) { gate.entered.resolve(); await gate.release.promise }
        if (component === 'account-access-server') return { users: [{ id: userId, username: 'owner' }] }
        if (component === 'team-groups-server') return { revision: 1, groups: [group], members: [{ groupId: group.id, userId, role: 'admin', createdAt: group.createdAt }] }
        throw new Error('unexpected directory')
      },
    },
  })
  const post = (path: string, body: unknown, token?: string) => fetch(control.url + path, {
    method: 'POST', signal: AbortSignal.timeout(5_000), body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  })
  const groups = (token: string) => fetch(control.url + '/api/groups', { headers: { authorization: `Bearer ${token}` } })
  try {
    assert.equal((await fetch(control.url + '/api/groups')).status, 401)
    assert.deepEqual(calls, [])
    const session = await (await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })).json()
    const client = { hostname: 'group-client', platform: 'linux' }
    const node = await (await post('/api/nodes/register', client, session.accessToken)).json()
    const first = groups(session.accessToken)
    await Promise.race([gate.entered.promise, first.then(() => { throw new Error('account lookup never started') })])
    try {
      const scrape = await fetch(control.url + '/metrics', { headers: { authorization: `Bearer ${metricsToken}` }, signal: AbortSignal.timeout(5_000) })
      assert.equal(scrape.status, 200)
      const text = await scrape.text()
      assert.match(text, /^icode_control_store_queue_depth 0$/m)
      assert.match(text, /^icode_control_store_active 0$/m)
      assert.match(text, /^icode_control_store_queue_wait_seconds_count\{component="teams-server",operation="read"\} [1-9]\d*$/m)
      assert.match(text, /^icode_control_store_hold_seconds_count\{component="teams-server",operation="write",outcome="ok"\} [1-9]\d*$/m)
      assert.match(text, /^icode_control_store_hold_seconds_count\{component="teams-server",operation="read",outcome="error"\} 1$/m)
      const heartbeat = await post('/api/node/heartbeat', { ...client, nodeId: node.nodeId, components: [] }, node.credential)
      assert.equal(heartbeat.status, 200)
      assert.ok(records.some(record => record.name === 'control.heartbeat.persisted'))
    } finally { gate.release.resolve() }
    const response = await first
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), [{ ...group, memberCount: 1, clientCount: 0, onlineClientCount: 0, offlineClientCount: 0, unboundMemberCount: 1, nodeIds: [] }])
    gate = { component: 'team-groups-server', entered: deferred(), release: deferred() }
    const second = groups(session.accessToken)
    await Promise.race([gate.entered.promise, second.then(() => { throw new Error('group lookup never started') })])
    let renewed: string
    try {
      const refreshed = await post('/api/auth/refresh', { refreshToken: session.refreshToken })
      assert.equal(refreshed.status, 200)
      renewed = (await refreshed.json()).accessToken
    } finally { gate.release.resolve() }
    assert.equal((await second).status, 401)
    assert.deepEqual(calls, ['account-access-server', 'team-groups-server', 'account-access-server', 'team-groups-server'])
    unavailable = true
    assert.equal((await groups(renewed)).status, 503)
    unavailable = false
    assert.equal((await groups(renewed)).status, 200)
  } finally {
    gate.release.resolve()
    await control.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('deployment and heartbeat HTTP operations finish before slow background advancement with isolated client failure journals', {
  category: 'trace-contract', reason: 'Uses production Control assembly, authorization, heartbeat persistence and background journals; only catalog latency/failure and client installation facts are fixtures.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-background-'))
  const records: TelemetryRecord[] = []
  const before = fixtureRelease('selected-client', '1.0.0', [], { hostApi: '5' })
  const after = fixtureRelease('selected-client', '1.1.0', [], { hostApi: '5', sha256: 'b'.repeat(64) })
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: 'f'.repeat(64), releases: {
    [before.componentId]: { [before.version]: before, [after.version]: after },
  }, combinations: {}, bootstrap: {}, platform: {}, features: {} }
  let arm = '', block: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; used: boolean; traceId?: string } | undefined
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  const wait = async (predicate: () => boolean) => {
    const signal = AbortSignal.timeout(2000)
    while (!predicate()) { signal.throwIfAborted(); await delay(5, undefined, { signal }) }
  }
  const journals = async (directory: string) => (await Promise.all((await readdir(directory)).filter(name => name.endsWith('.ndjson'))
    .map(async name => (await readFile(join(directory, name), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} },
      dataFile: join(root, 'control.json'), initialAdmin: { username: 'owner', password: 'owner-password' },
      artifactArchiveDir: join(root, 'archive'), artifactArchiveOrigin: 'http://127.0.0.1:18089', artifactArchiveSigningKey: 'a'.repeat(43),
      businessRuntime: businessRuntimeIdentity('1.0.0', 'b'.repeat(64)), deploymentPrepareTimeoutMs: 0,
      recordTelemetry(record) {
        records.push(record)
        if (arm && record.name === arm) { arm = ''; block = { entered: deferred(), release: deferred(), used: false } }
      },
      localReleaseSource: {
        catalog: async () => {
          if (block && !block.used) { block.used = true; block.traceId = trace.getSpan(otelContext.active())?.spanContext().traceId; block.entered.resolve(); await block.release.promise }
          return catalog
        },
        artifact: async () => { throw new Error('background control scheduling must not install a client artifact') },
      },
    })
    const post = (path: string, body: unknown, token = '') => fetch(control!.url + path, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    const login = await post('/api/auth/login', { username: 'owner', password: 'owner-password' })
    assert.equal(login.status, 200)
    const token = (await login.json()).accessToken as string
    const registration = await post('/api/nodes/register', { hostname: 'background-client', platform: 'linux' }, token)
    assert.equal(registration.status, 201)
    const node = await registration.json() as { nodeId: string; credential: string }
    const heartbeat = { nodeId: node.nodeId, hostname: 'background-client', platform: 'linux', components: [{
      id: before.componentId, version: before.version, type: 'feature', health: 'healthy', dependencies: [],
      installation: { version: before.version, digest: before.sha256, artifactSha256: before.sha256, enabled: true },
    }] }
    assert.equal((await post('/api/node/heartbeat', heartbeat, node.credential)).status, 200)
    const previewResponse = await post('/api/deployments/preview', { nodeIds: [node.nodeId], scope: 'client', targets: [
      { componentId: after.componentId, version: after.version },
    ] }, token)
    assert.equal(previewResponse.status, 201, await previewResponse.clone().text())
    const preview = await previewResponse.json() as { id: string }
    const startPath = `/api/deployments/${preview.id}/start`
    for (const path of [startPath, '/api/node/heartbeat']) {
      const isStart = path === startPath
      const failed = !isStart
      const begin = records.length
      arm = isStart ? 'control.deployment.started' : 'control.heartbeat.selection'
      const response = await post(path, isStart ? {} : heartbeat, isStart ? token : node.credential)
      assert.equal(response.status, 200)
      const body = await response.json()
      const active = block!
      await active.entered.promise
      await wait(() => records.slice(begin).some(record => record.name === 'operation.completed'
        && record.attributes?.name === 'control.http.request' && record.attributes?.['url.path'] === path))
      const http = records.slice(begin).find(record => record.name === 'operation.completed'
        && record.attributes?.name === 'control.http.request' && record.attributes?.['url.path'] === path)!
      const background = records.find(record => record.name === 'operation.started' && record.attributes?.name === 'control.deployment.advance' && record.traceId === active.traceId)!
      assert.ok(background)
      assert.notEqual(background.operationId, http.operationId); assert.notEqual(background.traceId, http.traceId)
      assert.equal(records.some(record => ['operation.completed', 'operation.failed'].includes(record.name) && record.operationId === background.operationId), false)
      if (isStart) { assert.equal(body.id, preview.id); assert.ok(body.authorizedAt) }
      else assert.ok(body.deploymentInstructions?.length, 'heartbeat retains the instruction computed and persisted before responding')
      if (failed) active.release.reject(new Error('isolated background catalog outage'))
      else active.release.resolve()
      await wait(() => records.some(record => record.kind === 'span' && record.name === 'control.deployment.advance' && record.traceId === background.traceId))
      const span = records.find(record => record.kind === 'span' && record.name === 'control.deployment.advance' && record.traceId === background.traceId)!
      assert.equal(span.status, 'ok', 'a client eligibility failure does not fail the whole background scan')
      await wait(() => records.some(record => record.name === 'operation.completed' && record.operationId === background.operationId))
      let stored: TelemetryRecord[] = []
      const signal = AbortSignal.timeout(2000)
      do {
        signal.throwIfAborted()
        stored = await journals(join(root, 'logs/control-deployment-operations'))
        if (stored.some(record => record.operationId === background.operationId && record.name === (failed ? 'control.deployment.client-eligibility.failed' : 'operation.completed'))) break
        await delay(5, undefined, { signal })
      } while (true)
      if (failed) {
        const failure = stored.find(record => record.name === 'control.deployment.client-eligibility.failed' && record.operationId === background.operationId)!
        assert.equal(failure.traceId, background.traceId); assert.equal(failure.status, 'error')
        assert.match(String(failure.attributes?.error), /isolated background catalog outage/)
        assert.equal(stored.some(record => record.name === 'control.deployment.advance.failed' && record.operationId === background.operationId), false, 'the client failure remains separate from an unhandled background failure')
      }
      assert.equal((await journals(join(root, 'logs/control-operations'))).some(record => record.operationId === background.operationId), false)
      block = undefined
    }
  } finally { block?.release.resolve(); await control?.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('full Control composition preserves authenticated overview-to-deployment CLI validation across restart', {
  category: 'trace-contract', reason: 'Exercises the full production composition, persisted identity, cross-domain CLI capability and catalog reads, and real listener shutdown.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-composition-'))
  const records: TelemetryRecord[] = []
  let requests = 0
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  const options = {
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile: join(root, 'control.json'), initialAdmin: { username: 'owner', password: 'owner-password' },
    businessRuntime: businessRuntimeIdentity('1.0.0', 'b'.repeat(64)),
    recordTelemetry: (record: TelemetryRecord) => records.push(record),
    localReleaseSource: {
      catalog: async () => { requests++; throw new Error('catalog unavailable') },
      artifact: async () => { throw new Error('preview must not download artifacts') },
    },
  }
  try {
    control = await createTeamsServer(options)
    const login = await fetch(control.url + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options.initialAdmin) })
    assert.equal(login.status, 200)
    const token = (await login.json()).accessToken as string
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!control) throw new Error('Control must be running for this iteration')
      const headers = { authorization: `Bearer ${token}` }
      for (const path of ['/api/instance', '/api/server-overview?view=current', '/api/nodes', '/api/deployments', '/api/telemetry']) {
        assert.equal((await fetch(control.url + path, { headers })).status, 200, path)
      }
      const configFile = join(root, 'cli.json')
      await writeFile(configFile, JSON.stringify({ current: 'integration', contexts: { integration: {
        server: control.url, environment: 'test', accessToken: token,
      } } }), { mode: 0o600 })
      const registry = new CliRegistry()
      await registerControlCommands(registry, configFile)
      const before = requests
      const traceStart = records.length
      await assert.rejects(() => registry.run(['deployments', 'preview', '--scope', 'server', '--all-latest', '--components', 'control-host'], 'icode-teams-control'))
      assert.equal(requests, before + 1)
      await control.flushTrace()
      const failed = records.slice(traceStart).filter(record => record.kind === 'span' && record.name === 'control.http.request' && record.status === 'error')
      assert.equal(failed.length, 1)
      assertTraceOperation(records, { name: 'control.http.request', componentId: 'teams-server', traceId: failed[0]!.traceId, status: 'error' })
      const origin = control.url
      await control.close()
      control = undefined
      await assert.rejects(fetch(origin + '/api/instance', { signal: AbortSignal.timeout(2000) }))
      if (attempt === 0) control = await createTeamsServer(options)
    }
  } finally {
    await control?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('group-scoped diagnostic credentials restrict records, joins, counts and signed log downloads to trusted devices', {
  category: 'unit', reason: 'Runs an isolated Control assembly against a mutable synthetic directory, device observations and local object storage.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-group-diagnostics-'))
  const createdAt = new Date(Date.now() - 30_000).toISOString()
  const window = 'since=' + encodeURIComponent(new Date(Date.now() - 60_000).toISOString()) + '&until=' + encodeURIComponent(new Date().toISOString())
  const users = ['alpha', 'beta', 'outside'].map(username => ({ id: randomUUID(), username }))
  const groups = users.map(user => ({ id: randomUUID(), name: user.username, ownerUserId: user.id, createdAt }))
  const members = groups.map(group => ({ groupId: group.id, userId: group.ownerUserId, role: 'member', createdAt }))
  const nodes = ['alpha', 'beta', 'outside', 'unassigned', 'revoked'].map((hostname, index) => ({
    id: randomUUID(), hostname, userId: users[0].id, platform: 'linux' as const, credentialHash: randomUUID(),
    accountUserId: index === 4 ? users[0].id : users[index]?.id, lastSeenAt: createdAt, health: 'healthy' as const,
    lifecycle: index === 4 ? 'revoked' as const : 'active' as const, components: [],
  }))
  const [alpha, beta, outside, unassigned] = nodes
  const traceId = 'a'.repeat(32)
  const operationId = randomUUID()
  let runtime!: ControlContext
  let gate: { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | undefined
  const app = await createControlApplication({
    environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'),
    businessUrl: 'http://127.0.0.1:1', businessToken: 'fixture-directory',
    businessRuntime: {
      ...businessRuntimeIdentity('1.0.0', 'b'.repeat(64)),
      async managementSnapshot(component) {
        if (component === 'account-access-server') return { users }
        if (component !== 'team-groups-server') throw new Error('unexpected component')
        if (gate) { gate.entered.resolve(); await gate.release.promise }
        return { revision: 1, groups, members }
      },
    },
    objectStorage: {
      schemaVersion: 1, stores: { logs: { provider: 'fs', root: join(root, 'storage'), basePrefix: 'test/' } },
      bindings: { [CONTROL_CLIENT_LOGS_STORAGE_BINDING]: { store: 'logs', permissions: ['upload', 'download'], maxUploadBytes: 1024, maxAccessTtlSeconds: 300 } },
    },
  }, context => {
    runtime = context
    const access = createControlAccess(context), management = createControlManagement(context)
    const diagnostics = createControlObservability(context), overview = createControlOverview(context)
    return { modules: [access, management, diagnostics, overview], routes: [
      ...Object.values(access.routes), ...Object.values(management.routes), overview.routes.overview, ...Object.values(diagnostics.routes),
    ] }
  })
  const call = (path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(app.url + path, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const ok = async (path: string, token: string, body?: unknown) => {
    const response = await call(path, token, body)
    assert.equal(response.status, 200, path)
    return response.json()
  }
  try {
    const session = await (await call('/api/admin/bootstrap', '', { username: 'fixture-admin', password: randomUUID() })).json()
    const admin = session.accessToken
    const both = [groups[0].id, groups[1].id]
    const issue = async (permissions: string[], groupIds?: string[]) => {
      const response = await call('/api/automation-tokens', admin, { name: randomUUID(), scope: { permissions, groupIds } })
      assert.equal(response.status, 201)
      return response.json() as Promise<{ token: string; id: string }>
    }
    const reader = await issue(['diagnostics:read'], both)
    const exporter = await issue(['diagnostics:export'], both)
    const single = await issue(['admin:full'], [groups[0].id])
    const unrestricted = await issue(['diagnostics:read', 'diagnostics:export'])
    const archive = gzipSync(JSON.stringify({ message: randomUUID() }) + '\n')
    const sha256 = createHash('sha256').update(archive).digest('hex')
    const operations = nodes.map((node, index) => {
      const id = randomUUID()
      return { id, createdBy: session.userId, nodeId: node.id, createdAt, status: 'succeeded' as const,
        kind: index === 1 ? 'collect-remote-logs' as const : 'collect-logs' as const,
        result: { objectKey: runtime.clientLogStorage.prefix + createdAt.slice(0, 10) + '/' + node.id + '/' + id + '.jsonl.gz', sizeBytes: archive.length, sha256 } }
    })
    await runtime.withStore(async () => {
      runtime.state.current.nodes.push(...nodes)
      runtime.state.current.operations.push(...operations)
    })
    const upload = await runtime.clientLogStorage.createUploadTicket({
      nodeId: alpha.id, operationId: operations[0].id, createdAt, sizeBytes: archive.length, sha256,
    }, AbortSignal.timeout(5_000))
    assert.equal(new URL(upload.url).origin, app.url)
    assert.equal((await fetch(upload.url, { method: upload.method, headers: upload.headers, body: new Uint8Array(archive) })).ok, true)
    const records: TelemetryRecord[] = [...nodes.map(node => node.id), 'server', controlBrowserObservationNodeId].map((nodeId, index) => ({
      kind: 'span', traceId, spanId: (index + 1).toString().repeat(16), operationId, nodeId, componentId: 'synthetic', name: 'fixture-' + index,
      version: '1.0.0', status: 'error', error: { type: 'Test', message: 'fixture-' + index }, startedAt: createdAt, endedAt: createdAt,
    }))
    const outsideTrace = 'b'.repeat(32)
    const outsideRequest = randomUUID()
    const lifecycleId = randomUUID()
    const phases: TelemetryRecord[] = records.map(record => ({
      ...record, name: agentExecutionPhaseTrace, status: 'ok', traceId: 'c'.repeat(32), componentId: 'agent-execution',
      operationId: lifecycleId, attributes: { 'execution.phase': 'send_task', 'execution.request.id': lifecycleId, 'result.outcome': 'completed' },
    }))
    await runtime.appendObservations([...records, ...phases, { ...records[2], traceId: outsideTrace, operationId: outsideRequest }])
    const query = '/api/telemetry/query?traceId=' + traceId
    const allowed = [alpha.id, beta.id].sort()
    const ids = (items: TelemetryRecord[]) => items.map(item => item.nodeId).sort()
    const download = (index: number) => '/api/operations/' + operations[index].id + '/log-download-url'
    const globalPaths = ['/api/server-logs/query', '/api/evidence/problem-triage', '/api/observability/alerts?view=confirmed',
      '/api/feature-analysis/history', '/api/diagnostics/observation-health', '/api/diagnostics/version-quality',
      '/api/diagnostics/version-comparison', '/api/release-change-sets', '/api/release-change-sets/' + randomUUID()]
    assert.deepEqual(ids((await ok(query, reader.token)).records), allowed)
    assert.deepEqual(ids(await ok('/api/telemetry?traceId=' + traceId + '&groupId=' + groups[2].id, reader.token)), allowed)
    assert.deepEqual(ids((await ok(query, single.token)).records), [alpha.id])
    assert.deepEqual(ids((await ok(query + '&nodeId=' + alpha.id, reader.token)).records), [alpha.id])
    for (const token of [admin, unrestricted.token]) {
      assert.ok(ids((await ok(query, token)).records).includes(outside.id))
      assert.ok(ids((await ok(query + '&nodeId=' + alpha.id, token)).records).includes('server'))
      await ok('/api/server-logs/query', token)
      await ok(download(2), token, {})
    }
    for (const path of [...globalPaths, query + '&nodeIds=' + alpha.id + ',' + outside.id, query + '&nodeId=server',
      query + '&nodeId=' + controlBrowserObservationNodeId, '/api/telemetry?nodeId=' + outside.id,
      '/api/evidence/operations?nodeId=' + unassigned.id, '/api/agent/problems?nodeId=' + outside.id,
      '/api/telemetry/aggregate?' + window + '&nodeId=server', '/api/telemetry/export?' + window]) {
      assert.equal((await call(path, reader.token)).status, 403, path)
    }
    assert.deepEqual((await ok('/api/telemetry/query?traceId=' + outsideTrace, reader.token)).records, [])
    assert.equal((await ok('/api/evidence/operations?operationId=' + outsideRequest, reader.token)).total, 0)
    for (const id of [outsideRequest, outsideTrace]) {
      const path = '/api/evidence/problem-report?diagnosisId=' + id
      const original = await ok(path, admin)
      assert.ok(original.items.length)
      assert.deepEqual((await ok(path, reader.token)).items, [])
      const pkgPath = '/api/evidence/diagnostic-package?diagnosisId=' + id + '&fingerprint=' + original.items[0].fingerprint
      assert.equal((await call(pkgPath, exporter.token)).status, 404)
    }
    const aggregate = await ok('/api/telemetry/aggregate?' + window + '&traceId=' + traceId, reader.token)
    assert.deepEqual([aggregate.total, aggregate.errors, aggregate.scannedRecords, aggregate.retainedRecords], [2, 2, 2, 2])
    assert.equal(aggregate.buckets.reduce((sum: number, bucket: { count: number }) => sum + bucket.count, 0), 2)
    assert.equal((await call(query, exporter.token)).status, 403)
    assert.equal((await call('/api/server-logs/export?format=json', exporter.token)).status, 403)
    assert.equal((await call('/api/telemetry/export?' + window + '&nodeId=' + outside.id, exporter.token)).status, 403)
    const exported = await ok('/api/telemetry/export?' + window + '&traceId=' + traceId + '&limit=1', exporter.token)
    assert.equal(exported.total, 2)
    assert.equal(exported.truncated, true)
    assert.ok(allowed.includes(exported.records[0].nodeId))
    const evidence = await ok('/api/evidence/operations?operationId=' + operationId, reader.token)
    assert.equal(evidence.total, 1)
    const report = await ok('/api/evidence/problem-report?diagnosisId=' + traceId, reader.token)
    assert.ok(report.items.length)
    const fingerprint = report.items[0].fingerprint
    runtime.serverLogs.append([{ at: createdAt, componentId: 'synthetic', message: 'global-log', pid: 1, process: 'control', level: 'warn', traceId }])
    await runtime.problemTriage.update({ fingerprint, status: 'acknowledged', note: 'global-note' }, session.userId)
    const pkgPath = '/api/evidence/diagnostic-package?diagnosisId=' + traceId + '&fingerprint=' + encodeURIComponent(fingerprint)
    const fullPackage = await ok(pkgPath, admin)
    assert.ok(fullPackage.logs.items.some((item: { summary: string }) => item.summary === 'global-log'))
    assert.equal(fullPackage.problem.triage.note, 'global-note')
    assert.equal((await call(pkgPath, reader.token)).status, 403)
    const pkg = await ok(pkgPath, exporter.token)
    assert.equal(pkg.logs.included, false)
    assert.equal(pkg.problem.triage, undefined)
    const tool = await ok('/api/observability/tools/trace.get', reader.token, { traceId })
    assert.deepEqual(ids((await ok('/api/observability/tools/diagnosis.lookup', reader.token, { diagnosisId: operationId })).data.steps), allowed)
    assert.ok(!JSON.stringify(await ok('/api/observability/tools/problems.list', reader.token, {})).includes('global-note'))
    for (const result of [evidence, report, pkg, tool]) {
      const text = JSON.stringify(result)
      assert.ok(text.includes(alpha.id) || text.includes(beta.id))
      for (const id of [outside.id, unassigned.id, 'fixture-5', 'fixture-6']) assert.ok(!text.includes(id))
    }
    for (const name of ['observation.health', 'release.compare']) {
      assert.equal((await call('/api/observability/tools/' + name, reader.token, {})).status, 403)
    }
    assert.equal((await call('/api/observability/tools/problems.list', reader.token, { nodeId: outside.id })).status, 403)
    assert.equal((await call('/api/server-diagnostics', single.token)).status, 403)
    assert.equal((await call('/api/agent/operations?source=committed&componentId=team-groups-server', reader.token)).status, 403)
    assert.equal((await call('/api/agent/clients', exporter.token)).status, 403)
    const lifecycle = await ok('/api/agents/lifecycles?crossNode=true', reader.token)
    const toolLifecycle = await ok('/api/observability/tools/agent.execution.get', reader.token, { executionId: lifecycleId })
    for (const result of [lifecycle, toolLifecycle.data]) {
      assert.equal(result.executions.length, 1)
      assert.deepEqual(result.executions[0].nodeIds, allowed)
    }
    assert.equal((await call('/api/agents/lifecycles?nodeId=' + outside.id, reader.token)).status, 404)
    assert.equal((await ok('/api/agents/inventory', reader.token)).activeNodes, 2)
    assert.deepEqual((await ok('/api/agent/clients', reader.token)).clients.map((item: { id: string }) => item.id).sort(), allowed)
    assert.equal((await ok('/api/agent/clients/' + alpha.id, reader.token)).client.id, alpha.id)
    assert.equal((await call('/api/agent/clients/' + outside.id, reader.token)).status, 404)
    assert.equal((await call(download(0), reader.token, {})).status, 403)
    const link = await ok(download(0), exporter.token, {})
    assert.equal(link.nodeId, alpha.id)
    assert.equal(new URL(link.downloadUrl).origin, app.url)
    assert.deepEqual(Buffer.from(await (await fetch(link.downloadUrl)).arrayBuffer()), archive)
    assert.equal((await ok(download(1), exporter.token, {})).nodeId, beta.id)
    for (const index of [2, 3, 4]) assert.equal((await call(download(index), exporter.token, { groupId: groups[0].id })).status, 403)
    await runtime.withStore(async () => { operations[0].result.objectKey = operations[2].result.objectKey })
    assert.equal((await call(download(0), exporter.token, {})).status, 403)
    members.splice(1, 1)
    assert.deepEqual(ids((await ok(query, reader.token)).records), [alpha.id])
    assert.equal((await call(download(1), exporter.token, {})).status, 403)
    members.splice(0, 1)
    assert.deepEqual((await ok(query, reader.token)).records, [])
    assert.equal((await ok('/api/telemetry/aggregate?' + window, reader.token)).total, 0)
    gate = { entered: deferred(), release: deferred() }
    const pending = call(query, reader.token)
    await Promise.race([gate.entered.promise, pending.then(() => { throw new Error('directory lookup was skipped') })])
    assert.equal((await call('/api/automation-tokens/' + reader.id, admin, undefined, 'DELETE')).status, 200)
    gate.release.resolve()
    assert.equal((await pending).status, 401)
    assert.equal((await call('/api/agent/problems', reader.token)).status, 401)
  } finally {
    gate?.release.resolve()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
