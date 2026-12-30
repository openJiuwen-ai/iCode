// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { context, propagation } from '@opentelemetry/api'
import { checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { publishedOperation } from '../../../../operations/tests/support/applications/deployment/published-operation.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomBytes } from 'node:crypto'
import { readControlSnapshot } from '../../support/control-snapshot.js'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { request } from 'node:http'

import { readObservationSnapshot } from '../../../../observability/tests/support/observation-snapshot.js'
import { createTeamsServer } from '../../../src/server.js'
import { createFileCommitter } from '../../../src/state.js'
import type { Store } from '../../../src/types.js'
import { createArtifactArchive } from '../../../../engineering/tests/support/release/artifact-archive.js'
import { componentsDigest } from '../../../../framework/shared/installation/components-digest.js'
import { otlpFixture } from '../../../../engineering/testing/otlp-fixture.js'

async function readObservations(index: string): Promise<string> {
  const dataFile = index.replace(/\.telemetry-index\.json$/, '')
  return JSON.stringify(await readObservationSnapshot(dataFile))
}

flowTest('Control liveness responds while a Service query is still waiting', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-control-liveness-'))
  let markEntered!: () => void
  let release!: () => void
  const entered = new Promise<void>(resolve => { markEntered = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(directory, 'server.json'), releaseDir: join(directory, 'releases'), businessRuntime: {
    async components() { markEntered(); await waiting; return [] },
    async revision() { throw new Error('unexpected revision query') },
    async operation() { throw new Error('unexpected operation query') },
    async executeOperation() { throw new Error('unexpected operation') },
    async apply() { throw new Error('unexpected apply') },
    async rollback() { throw new Error('unexpected rollback') },
    async disable() { throw new Error('unexpected disable') },
    async close() {},
  } })
  const records: TelemetryRecord[] = []
  const bind = (path: string, method = 'GET', status = 200) => bindObservedOperation(flow, () => records, {
    name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', checkpoints: {
      result: { event: 'http.request.result', attributes: { 'url.path': path, 'http.request.method': method, 'http.response.status_code': status, outcome: 'ok' } },
    },
  })
  const headers = (accessToken?: string) => { const value: Record<string, string> = { 'content-type': 'application/json', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) }; traceHeaders(value); return value }
  let query: Promise<Response> | undefined
  try {
    const bootstrapOperation = bind('/api/admin/bootstrap', 'POST', 201)
    const accessToken = await bootstrapOperation.checkpoint('result', async (assert: Assertions) => await bootstrapOperation.run(async () => {
      const response = await fetch(`${app.url}/api/admin/bootstrap`, { method: 'POST', headers: headers(), body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })
      assert.equal(response.status, 201); return (await response.json()).accessToken as string
    }))
    const queryOperation = bind('/api/server-components')
    query = queryOperation.run(() => fetch(`${app.url}/api/server-components`, { headers: headers(accessToken) }))
    await entered
    const healthOperation = bind('/health')
    await healthOperation.checkpoint('result', async (assert: Assertions) => await healthOperation.run(async () => {
      const response = await fetch(`${app.url}/health`, { signal: AbortSignal.timeout(500), headers: headers() })
      assert.equal(response.status, 200); assert.equal((await response.json()).ok, true)
    }))
    const nodesOperation = bind('/api/nodes')
    await nodesOperation.checkpoint('result', async (assert: Assertions) => await nodesOperation.run(async () => {
      const response = await fetch(`${app.url}/api/nodes`, { signal: AbortSignal.timeout(500), headers: headers(accessToken) })
      assert.equal(response.status, 200, 'unrelated reads cannot wait for the Service query'); await response.arrayBuffer()
    }))
    release()
    await queryOperation.checkpoint('result', async (assert: Assertions) => { const response = await query!; assert.equal(response.status, 200); await response.arrayBuffer() })
  } finally {
    release()
    if (query) await query
    await app.close()
    try {
      const journal = join(directory, 'logs/control-operations')
      for (const file of (await readdir(journal)).filter(file => file.endsWith('.ndjson'))) records.push(...(await readFile(join(journal, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
    } finally { await rm(directory, { recursive: true, force: true }) }
  }
})

flowTest('Control rejects an uncommitted registration and can retry after storage recovers', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-control-persistence-'))
  const dataFile = join(directory, 'server.json')
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
  const records: TelemetryRecord[] = []
  let administratorToken: string | undefined
  const register = async (username: string) => {
    const parent = { traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex') }
    const path = administratorToken ? '/api/admin/users' : '/api/admin/bootstrap'
    const response = await fetch(`${app.url}${path}`, {
      method: 'POST', headers: { traceparent: `00-${parent.traceId}-${parent.spanId}-01`, 'content-type': 'application/json', ...(administratorToken ? { authorization: `Bearer ${administratorToken}` } : {}) },
      body: JSON.stringify({ username, password: 'storage-test-password' }),
    })
    records.push(...await publishedOperation(join(directory, 'logs/control-operations'), { traceId: parent.traceId, name: 'control.http.request', componentId: 'teams-server' }))
    return { response, parent, path }
  }
  const bind = (call: Awaited<ReturnType<typeof register>>, status: number, event: string, attributes: Record<string, string | number | boolean>) => flow.operation({
    name: 'control.http.request', componentId: 'teams-server', terminal: status < 400 ? 'ok' : 'error', parent: () => call.parent,
    read: () => records.filter(record => record.traceId === call.parent.traceId),
    operationId: () => {
      const matches = records.filter(record => record.traceId === call.parent.traceId && record.kind === 'span' && record.name === 'control.http.request')
      if (matches.length !== 1) throw new Error('expected exactly one current Control request span')
      return matches[0].operationId
    },
    checkpoints: { result: { event, attributes }, response: { event: 'http.request.result', attributes: { 'url.path': call.path, 'http.request.method': 'POST', 'http.response.status_code': status, outcome: status < 400 ? 'ok' : 'rejected' } } },
  })
  const committedPoint = async (username: string, users: number, bootstrap = false) => {
    const call = await register(username)
    const operation = bind(call, 201, 'control.identity.committed', { users, bootstrap, role: 'admin' })
    await operation.checkpoint('response', (assert: Assertions) => { assert.equal(call.response.status, 201) })
    return { call, operation }
  }
  try {
    const bootstrap = await committedPoint('committed-owner', 1, true)
    await bootstrap.operation.checkpoint('result', async (assert: Assertions) => {
      administratorToken = (await bootstrap.call.response.json()).accessToken
      assert.ok(administratorToken); assert.equal(JSON.parse(await readFile(dataFile, 'utf8')).users.length, 1)
    })
    const committed = await readFile(dataFile, 'utf8')
    await mkdir(`${dataFile}.tmp`)
    const failure = await register('retry-user')
    const failed = bind(failure, 500, 'control.store.restored', { users: 1, reason: 'failed' })
    await failed.checkpoint('response', (assert: Assertions) => { assert.equal(failure.response.status, 500) })
    await failed.checkpoint('result', async (assert: Assertions) => { assert.equal(await readFile(dataFile, 'utf8'), committed) })
    await failure.response.arrayBuffer()
    await rm(`${dataFile}.tmp`, { recursive: true })
    for (const [username, users] of [['retry-user', 2], ['next-user', 3]] as const) {
      const value = await committedPoint(username, users)
      await value.operation.checkpoint('result', async (assert: Assertions) => { assert.equal(JSON.parse(await readFile(dataFile, 'utf8')).users.at(-1).username, username); await value.call.response.arrayBuffer() })
    }
    const concurrent = await Promise.all([register('concurrent-user'), register('concurrent-user')])
    const [winner, loser] = [...concurrent].sort((left, right) => left.response.status - right.response.status)
    const success = bind(winner, 201, 'control.identity.committed', { users: 4, bootstrap: false, role: 'admin' })
    await success.checkpoint('response', (assert: Assertions) => { assert.deepEqual(concurrent.map(call => call.response.status).sort(), [201, 409], 'validation and commit must share the same serialization boundary') })
    await success.checkpoint('result', async (assert: Assertions) => {
      const stored = JSON.parse(await readFile(dataFile, 'utf8'))
      assert.deepEqual(stored.users.map((user: { username: string }) => user.username), ['committed-owner', 'retry-user', 'next-user', 'concurrent-user'])
    })
    const rejected = bind(loser, 409, 'control.identity.rejected', { reason: 'duplicate', users: 4 })
    await rejected.checkpoint('response', (assert: Assertions) => { assert.equal(loser.response.status, 409) })
    await rejected.checkpoint('result', async (assert: Assertions) => { assert.equal((await loser.response.json()).error, 'username already exists') })
    await winner.response.arrayBuffer()
  } finally {
    try { await app.close() } finally { await rm(directory, { recursive: true, force: true }) }
  }
})

const observation = (nodeId: string, name: string): TelemetryRecord => ({ kind: 'event', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), nodeId, componentId: 'test', version: '1.0.0', name, status: 'ok', startedAt: '2026-09-04T00:00:00.000Z', endedAt: '2026-09-04T00:00:00.000Z' })
const observationOtlp = (nodeId: string, name: string) => otlpFixture(observation(nodeId, name)).payload
const businessOtlpPath = '/api/internal/business/otlp/v1/logs'
const nodeOtlpPath = '/api/node/otlp/v1/logs'
const collectedControlRequest = async (directory: string, captured: TelemetryRecord[], headers: Record<string, string>, path: string) => {
  const traceId = headers.traceparent.split('-')[1]
  return /^\/api\/(?:node|internal\/business)\/otlp\/v1\/(?:traces|logs)$/.test(path)
    ? captured.filter(record => record.traceId === traceId)
    : publishedOperation(join(directory, 'logs/control-operations'), { traceId, name: 'control.http.request', componentId: 'teams-server' })
}

flowTest('Control observation writes are independent of control snapshots and publish only committed records', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-observation-store-'))
  const dataFile = join(directory, 'server.json')
  const observationFile = `${dataFile}.telemetry-index.json`
  const records: TelemetryRecord[] = []
  const captured: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'business-telemetry', recordTelemetry: record => { captured.push(record) } })
  const bind = (status: number, event: string, attributes: Record<string, string | number | boolean>) => bindObservedOperation(flow, () => records, {
    name: 'control.http.request', componentId: 'teams-server', terminal: status < 400 ? 'ok' : 'error', checkpoints: { result: { event, attributes } },
  })
  const collect = async (headers: Record<string, string>, path: string) => { records.push(...await collectedControlRequest(directory, captured, headers, path)) }
  const call = async (path: string, init: RequestInit, status: number, event: string, attributes: Record<string, string | number | boolean>, verify?: (assert: Assertions, value: any) => void | Promise<void>) => {
    const operation = bind(status, event, attributes)
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = { ...init.headers as Record<string, string> }; traceHeaders(headers)
      const response = await fetch(`${app.url}${path}`, { ...init, headers })
      const value = await response.json(); await collect(headers, path)
      assert.equal(response.status, status); await verify?.(assert, value)
      return { status: response.status, value }
    }))
  }
  const post = (path: string, body: unknown, token: string | undefined, status: number, event: string, attributes: Record<string, string | number | boolean>, verify?: (assert: Assertions, value: any) => void | Promise<void>, signal?: AbortSignal) =>
    call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body), signal }, status, event, attributes, verify)
  const health = (attributes: Record<string, string | number | boolean>, verify: (assert: Assertions, value: any) => void | Promise<void>) => call('/health', {}, 200, 'control.health.read', attributes, verify)
  try {
    const admin = (await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, undefined, 201, 'control.identity.committed', { bootstrap: true, users: 1 })).value
    const node = (await post('/api/nodes/register', { hostname: 'test-node', platform: 'linux' }, admin.accessToken, 201, 'http.request.result', { 'url.path': '/api/nodes/register', 'http.request.method': 'POST', 'http.response.status_code': 201, outcome: 'ok' }, async (assert: Assertions) => {
      assert.equal(Object.hasOwn(JSON.parse(await readFile(dataFile, 'utf8')), 'telemetry'), false)
    })).value
    const committed = await readFile(dataFile, 'utf8')
    const send = (name: string, status: number, verify?: (assert: Assertions) => Promise<void>) => post(businessOtlpPath, observationOtlp(node.nodeId, name), 'business-telemetry', status,
      status === 200 ? 'control.observation.accepted' : 'control.observation.failed', status === 200 ? { records: 1 } : { records: 1, reason: 'storage', evidenceGap: true }, verify)
    await mkdir(`${dataFile}.tmp`)
    await post('/api/admin/users', { username: 'retry', password: 'user-password' }, admin.accessToken, 500, 'control.store.restored', { reason: 'failed', users: 1, nodes: 1 })
    await send('first', 200, async (assert: Assertions) => { assert.equal(await readFile(dataFile, 'utf8'), committed, 'observation ingest must not rewrite control state') })
    await app.flushTrace()
    await rm(`${dataFile}.tmp`, { recursive: true })
    const observationsBeforeFailure = await readObservations(observationFile)
    await mkdir(`${observationFile}.tmp`)
    await send('rejected', 200)
    await app.flushTrace()
    await health({ saveFailures: 1, dropped: 1, queued: 0, evidenceGap: true }, async (assert: Assertions, body) => {
      const storage = body.observationStorage
      assert.equal(storage.saveFailures, 1); assert.equal(storage.dropped, 1); assert.equal(storage.queued, 0); assert.equal(storage.evidenceGap, true)
      assert.equal(await readObservations(observationFile), observationsBeforeFailure)
    })
    const query = (count: number, verify: (assert: Assertions, value: any) => void) => call('/api/telemetry', { headers: { authorization: `Bearer ${admin.accessToken}` } }, 200, 'control.observation.read', { records: count }, verify)
    await query(2, (assert: Assertions, visible) => { assert.deepEqual(visible.map((record: { name: string }) => record.name).sort(), ['control.http.request', 'first']) })
    await post('/api/admin/users', { username: 'retry', password: 'user-password' }, admin.accessToken, 201, 'control.identity.committed', { bootstrap: false, users: 2 })
    await rm(`${observationFile}.tmp`, { recursive: true })
    const results = await Promise.all(['second-观测😀', 'third'].map(name => send(name, 200)))
    await health({ stored: 4 }, (assert: Assertions) => { assert.deepEqual(results.map(response => response.status), [200, 200]) })
    const arrived = new Promise<void>(resolve => app.server.once('request', () => resolve()))
    const slowOperation = bind(400, 'http.request.result', { 'url.path': nodeOtlpPath, 'http.request.method': 'POST', 'http.response.status_code': 400, outcome: 'rejected' })
    const slowHeaders: Record<string, string> = { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json' }
    const slow = slowOperation.run(() => { traceHeaders(slowHeaders); return request(`${app.url}${nodeOtlpPath}`, { method: 'POST', headers: slowHeaders }) })
    const slowResponse = new Promise<number | undefined>((resolve, reject) => {
      slow.once('error', reject)
      slow.once('response', response => { response.resume(); resolve(response.statusCode) })
    })
    slow.flushHeaders()
    await arrived
    try {
      await post('/api/admin/users', { username: 'while-telemetry-pending', password: 'user-password' }, admin.accessToken, 201, 'control.identity.committed', { bootstrap: false, users: 3 }, undefined, AbortSignal.timeout(1_000))
    } finally {
      slow.end('{')
      await slowOperation.checkpoint('result', async (assert: Assertions) => { assert.equal(await slowResponse, 400); await collect(slowHeaders, nodeOtlpPath) })
    }
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'business-telemetry', recordTelemetry: record => { captured.push(record) } })
    await query(4, (assert: Assertions, restored) => { assert.deepEqual(restored.map((record: { name: string }) => record.name).sort(), ['control.http.request', 'first', 'second-观测😀', 'third']) })
    const beforeReplay = await readObservations(observationFile)
    const replayed = await Promise.all(Array.from({ length: 3 }, () => send('first', 200)))
    await app.flushTrace()
    await health({ duplicates: 3, stored: 4 }, async (assert: Assertions, body) => {
      assert.ok(replayed.every(response => response.status === 200))
      assert.equal(await readObservations(observationFile), beforeReplay, 'a retained observation identity is not counted twice after restart')
      assert.equal(body.observationStorage.duplicates, 3)
    })
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

flowTest('legacy observations migrate once and interruption or corruption never replays a stale source', { category: 'business' }, async flow => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const directory = await mkdtemp(join(tmpdir(), 'icode-observation-migrate-'))
  const dataFile = join(directory, 'server.json')
  const observationFile = `${dataFile}.telemetry-index.json`
  const legacy = { users: [], sessions: [], nodes: [], telemetry: [observation('server', 'legacy')] }
  const original = JSON.stringify(legacy)
  const records: TelemetryRecord[] = []
  const check = async <T>(name: 'control.start' | 'control.http.request' | 'control.operation.result', terminal: 'ok' | 'error', event: string,
    attributes: Record<string, string | number | boolean>, body: (assert: Assertions, headers: Record<string, string>) => Promise<T>) => {
    const operation = bindObservedOperation(flow, () => records, { name, componentId: 'teams-server', terminal,
      checkpoints: { result: { event, attributes } },
    })
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = { 'content-type': 'application/json' }; traceHeaders(headers)
      try { return await body(assert, headers) }
      finally { records.push(...await publishedOperation(join(directory, name === 'control.start' ? 'logs/control-startup' : 'logs/control-operations'), {
        traceId: headers.traceparent.split('-')[1], name, componentId: 'teams-server',
      })) }
    }))
  }
  try {
    await writeFile(dataFile, original)
    await mkdir(`${dataFile}.tmp`)
    await check('control.start', 'error', 'control.observation.restored', { source: 'legacy', records: 1 }, async (assert: Assertions) => {
      await assert.rejects(createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile }), /EISDIR/)
      assert.equal(await readFile(dataFile, 'utf8'), original)
      assert.deepEqual(JSON.parse(await readObservations(observationFile)).map((item: { name: string }) => item.name), ['legacy'])
    })
    await rm(`${dataFile}.tmp`, { recursive: true })
    await writeFile(dataFile, JSON.stringify({ ...legacy, telemetry: 'invalid obsolete copy' }))
    await check('control.start', 'ok', 'control.observation.migrated', { records: 1, observationStoreVersion: 2 }, async (assert: Assertions) => {
      const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
      try {
        const migrated = await readFile(dataFile, 'utf8')
        assert.equal(Object.hasOwn(JSON.parse(migrated), 'telemetry'), false)
        assert.equal(JSON.parse(migrated).observationStoreVersion, 2)
        assert.deepEqual(JSON.parse(await readObservations(observationFile)).map((item: { name: string }) => item.name), ['legacy'])
      } finally { await app.close() }
    })
    await writeFile(observationFile, '{corrupt')
    const corruptApp = await check('control.start', 'ok', 'control.observation.restore_failed', { records: 0, evidenceGap: true }, async (assert: Assertions) => {
      const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
      try { assert.equal(await readFile(observationFile, 'utf8'), '{corrupt'); return app }
      catch (error) { await app.close(); throw error }
    })
    try {
      await check('control.http.request', 'ok', 'control.health.read', { ok: true, restoreFailures: 1, evidenceGap: true, stored: 0 }, async (assert: Assertions, headers) => {
        const response = await fetch(`${corruptApp.url}/health`, { headers })
        assert.equal(response.status, 200)
        const health = await response.json()
        assert.equal(health.ok, true)
        assert.ok(Number.isFinite(Date.parse(health.observationStorage.startedAt)))
        const { evidenceGapSince, ...storage } = health.observationStorage
        assert.ok(typeof evidenceGapSince === 'string' && Date.parse(evidenceGapSince) >= Date.parse(storage.startedAt))
        assert.deepEqual(storage, { startedAt: health.observationStorage.startedAt, lastReceivedAt: null, lastSavedAt: null, restoreFailures: 1, readFailures: 0, saveFailures: 0, evidenceGap: true, queued: 0, queuedBytes: 0, cleanupFailures: 0, dropped: 0, evicted: 0, evictedImportant: 0, duplicates: 0, stored: 0 })
      })
      await check('control.http.request', 'ok', 'control.identity.committed', { bootstrap: true, users: 1, role: 'admin' }, async (assert: Assertions, headers) => {
        const bootstrap = await fetch(`${corruptApp.url}/api/admin/bootstrap`, { method: 'POST', headers, body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })
        assert.equal(bootstrap.status, 201, 'business commits remain available with corrupt optional evidence')
        await bootstrap.arrayBuffer()
        assert.equal(await readFile(observationFile, 'utf8'), '{corrupt')
        assert.equal(JSON.parse(await readFile(dataFile, 'utf8')).users.length, 1)
      })
    } finally { await corruptApp.close() }
    await rm(observationFile)
    const missingApp = await check('control.start', 'ok', 'control.observation.restore_failed', { records: 0, evidenceGap: true }, async (assert: Assertions) => {
      const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
      try { await assert.rejects(readFile(observationFile), { code: 'ENOENT' }); return app }
      catch (error) { await app.close(); throw error }
    })
    try {
      await check('control.http.request', 'ok', 'control.health.read', { restoreFailures: 1, evidenceGap: true, stored: 0 }, async (assert: Assertions, headers) => {
        const response = await fetch(`${missingApp.url}/health`, { headers })
        assert.equal(response.status, 200)
        const health = await response.json()
        assert.equal(health.observationStorage.restoreFailures, 1)
        assert.equal(health.observationStorage.evidenceGap, true)
        assert.equal(health.observationStorage.stored, 0)
      })
    } finally { await missingApp.close() }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})


flowTest('Control isolates oversized and unreadable optional observation files without rewriting them', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-observation-limits-'))
  const dataFile = join(directory, 'server.json')
  const observationFile = `${dataFile}.telemetry-index.json`
  const records: TelemetryRecord[] = []
  try {
    for (const scenario of ['oversized', 'directory']) {
      if (scenario === 'oversized') {
        await writeFile(observationFile, '')
        await truncate(observationFile, 4 * 1024 * 1024 + 1)
      } else await mkdir(observationFile)
      const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
      try {
        const operation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', checkpoints: {
          result: { event: 'control.health.read', attributes: { ok: true, restoreFailures: 1, evidenceGap: true, stored: 0 } },
        } })
        await operation.checkpoint('result', async (assert: Assertions) => await operation.run(async () => {
          const headers: Record<string, string> = {}; traceHeaders(headers)
          const health = await (await fetch(`${app.url}/health`, { headers })).json()
          assert.equal(health.ok, true)
          assert.equal(health.observationStorage.restoreFailures, 1)
          assert.equal(health.observationStorage.evidenceGap, true)
          assert.equal(health.observationStorage.stored, 0)
          records.push(...await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' }))
        }))
      } finally { await app.close() }
      await rm(observationFile, { recursive: true })
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})


flowTest('Control reuses only committed operation history across unrelated commits and failed results', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-history-commit-'))
  const dataFile = join(directory, 'server.json')
  const records: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } })
  const post = (path: string, body: unknown, credential?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }; traceHeaders(headers)
    return fetch(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  const check = async <T>(status: number, event: string, attributes: Record<string, string | number | boolean>, body: (assert: Assertions) => Promise<T>, result = false) => {
    const operation = bindObservedOperation(flow, () => records, { name: result ? 'control.operation.result' : 'control.http.request', componentId: 'teams-server', terminal: status < 400 ? 'ok' : 'error',
      ...(result ? { parentOperations: [{ name: 'control.http.request', componentId: 'teams-server' }] } : {}), checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', async (assert: Assertions) => await operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      try { return await body(assert) }
      finally { await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' }) }
    }))
  }
  try {
    const session = await check(201, 'control.identity.committed', { bootstrap: true, users: 1 }, async (assert: Assertions) => { const response = await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }); assert.equal(response.status, 201); return await response.json() })
    const node = await check(201, 'http.request.result', { 'url.path': '/api/nodes/register', 'http.response.status_code': 201 }, async (assert: Assertions) => { const response = await post('/api/nodes/register', { hostname: 'history-node', platform: 'linux' }, session.accessToken); assert.equal(response.status, 201); return await response.json() })
    const operation = await check(201, 'control.operation.committed', { kind: 'diagnose', status: 'pending', history: 1 }, async (assert: Assertions) => { const response = await post('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken); assert.equal(response.status, 201); return await response.json() })
    const originalHash = JSON.parse(await readFile(dataFile, 'utf8')).operationSnapshot.sha256
    const outcome = { status: 'succeeded', result: { marker: 'committed-result' } }
    await mkdir(`${dataFile}.tmp`)
    await check(500, 'operation.failed', { name: 'control.operation.result' }, async (assert: Assertions) => { assert.equal((await post(`/api/node/operations/${operation.id}/result`, outcome, node.credential)).status, 500) }, true)
    await rm(`${dataFile}.tmp`, { recursive: true })
    const heartbeat = () => post('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'history-node', platform: 'linux', components: [] }, node.credential)
    await check(200, 'control.operations.selected', { lane: 'core', history: 1, historySha256: originalHash }, async (assert: Assertions) => {
      assert.equal((await heartbeat()).status, 200)
      const persisted = await readControlSnapshot(dataFile, assert)
      assert.equal(persisted.operations[0].status, 'pending', 'failed result must not leak through the serialized history cache')
      assert.equal(persisted.operations[0].result, undefined)
    })
    await check(200, 'control.operation.result.committed', { status: 'succeeded' }, async (assert: Assertions) => { assert.equal((await post(`/api/node/operations/${operation.id}/result`, outcome, node.credential)).status, 200) }, true)
    const committedHash = JSON.parse(await readFile(dataFile, 'utf8')).operationSnapshot.sha256
    await mkdir(`${dataFile}.operations.0.json.tmp`)
    await mkdir(`${dataFile}.operations.1.json.tmp`)
    const persisted = await check(200, 'control.operations.selected', { lane: 'core', history: 1, historySha256: committedHash }, async (assert: Assertions) => {
      assert.equal((await heartbeat()).status, 200, 'unchanged history must not require either history file to be writable')
      const stored = await readControlSnapshot(dataFile, assert)
      assert.equal(stored.operations[0].status, 'succeeded'); assert.deepEqual(stored.operations[0].result, outcome.result); return stored
    })
    await rm(`${dataFile}.operations.0.json.tmp`, { recursive: true })
    await rm(`${dataFile}.operations.1.json.tmp`, { recursive: true })
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } })
    await check(200, 'control.operations.selected', { lane: 'core', history: 1, historySha256: committedHash }, async (assert: Assertions) => {
      assert.equal((await heartbeat()).status, 200)
      assert.deepEqual((await readControlSnapshot(dataFile, assert)).operations, persisted.operations, 'restart and another heartbeat preserve committed history')
    })
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})


flowTest('Control operation snapshot reference survives interrupted commits and rejects missing or corrupt history', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-history-slots-'))
  const dataFile = join(directory, 'server.json')
  const records: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } })
  let closed = false
  const check = async <T>(name: 'control.start' | 'control.http.request' | 'control.operation.result', terminal: 'ok' | 'error', event: string,
    attributes: Record<string, string | number | boolean>, body: (assert: Assertions) => Promise<T>) => {
    const operation = bindObservedOperation(flow, () => records, { name, componentId: 'teams-server', terminal,
      ...(name === 'control.operation.result' ? { parentOperations: [{ name: 'control.http.request', componentId: 'teams-server' }] } : {}), checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      try { return await body(assert) }
      finally { await publishedOperation(join(directory, name === 'control.start' ? 'logs/control-startup' : 'logs/control-operations'), {
        traceId: headers.traceparent.split('-')[1], name, componentId: 'teams-server',
      }) }
    }))
  }
  const post = (path: string, body: unknown, credential?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }; traceHeaders(headers)
    return fetch(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  const restart = async (source: string, verify?: (assert: Assertions) => Promise<void>) => check('control.start', 'ok', 'control.history.restored', { source, history: 1 }, async (assert: Assertions) => {
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } }); closed = false
    assert.ok(app.url); await verify?.(assert)
  })
  try {
    const session = await check('control.http.request', 'ok', 'control.identity.committed', { bootstrap: true, users: 1 }, async (assert: Assertions) => {
      const response = await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
      assert.equal(response.status, 201); return await response.json()
    })
    const node = await check('control.http.request', 'ok', 'http.request.result', { 'url.path': '/api/nodes/register', 'http.request.method': 'POST', 'http.response.status_code': 201, outcome: 'ok' }, async (assert: Assertions) => {
      const response = await post('/api/nodes/register', { hostname: 'history-node', platform: 'linux' }, session.accessToken)
      assert.equal(response.status, 201); return await response.json()
    })
    const created = await check('control.http.request', 'ok', 'control.operation.committed', { kind: 'diagnose', status: 'pending', history: 1 }, async (assert: Assertions) => {
      const response = await post('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)
      assert.equal(response.status, 201)
      return { operation: await response.json(), legacy: await readControlSnapshot(dataFile, assert) }
    })
    const { operation, legacy } = created
    await app.close(); closed = true
    await writeFile(dataFile, JSON.stringify(legacy))
    await restart('inline')
    const migratedRoot = await readFile(dataFile, 'utf8')
    const path = `/api/node/operations/${operation.id}/result`
    const outcome = { status: 'succeeded', result: { marker: 'candidate' } }
    await mkdir(`${dataFile}.tmp`)
    await check('control.operation.result', 'error', 'operation.failed', { name: 'control.operation.result' }, async (assert: Assertions) => {
      assert.equal((await post(path, outcome, node.credential)).status, 500)
      assert.equal(await readFile(dataFile, 'utf8'), migratedRoot, 'candidate history cannot commit itself')
    })
    await app.close(); closed = true
    await rm(`${dataFile}.tmp`, { recursive: true })
    await restart('snapshot')
    await check('control.http.request', 'ok', 'control.operations.read', { count: 1, history: 1, idsSha256: createHash('sha256').update(JSON.stringify([operation.id])).digest('hex') }, async (assert: Assertions) => {
      const headers: Record<string, string> = { authorization: `Bearer ${session.accessToken}` }; traceHeaders(headers)
      const response = await fetch(`${app.url}/api/operations`, { headers })
      assert.equal(response.status, 200); assert.equal((await response.json())[0].status, 'pending')
    })
    const committed = await check('control.operation.result', 'ok', 'control.operation.result.committed', { status: 'succeeded' }, async (assert: Assertions) => {
      assert.equal((await post(path, outcome, node.credential)).status, 200)
      const value = await readFile(dataFile, 'utf8')
      assert.equal(JSON.parse(value).operations, undefined); return value
    })
    const root = JSON.parse(committed)
    const historyFile = `${dataFile}.operations.${root.operationSnapshot.slot}.json`
    const history = await readFile(historyFile, 'utf8')
    const failedSlot = root.operationSnapshot.slot === 0 ? 1 : 0
    await mkdir(`${dataFile}.operations.${failedSlot}.json.tmp`)
    await check('control.http.request', 'error', 'control.store.restored', { reason: 'failed', users: 1, nodes: 1 }, async (assert: Assertions) => {
      assert.equal((await post('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)).status, 500)
      assert.equal(await readFile(dataFile, 'utf8'), committed)
      assert.equal(await readFile(historyFile, 'utf8'), history)
    })
    await rm(`${dataFile}.operations.${failedSlot}.json.tmp`, { recursive: true })
    await app.close(); closed = true
    await rm(historyFile)
    await check('control.start', 'error', 'control.history.rejected', { reason: 'unavailable', slot: root.operationSnapshot.slot }, async (assert: Assertions) => {
      await assert.rejects(createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } }), /committed operation snapshot is unavailable/)
      assert.equal(await readFile(dataFile, 'utf8'), committed)
    })
    await writeFile(historyFile, '[]')
    await check('control.start', 'error', 'control.history.rejected', { reason: 'integrity', slot: root.operationSnapshot.slot }, async (assert: Assertions) => {
      await assert.rejects(createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } }), /operation snapshot integrity check failed/)
    })
    await writeFile(historyFile, 'null')
    await writeFile(dataFile, JSON.stringify({ ...root, operationSnapshot: { ...root.operationSnapshot, sha256: createHash('sha256').update('null').digest('hex') } }))
    await check('control.start', 'error', 'control.history.rejected', { reason: 'content', slot: root.operationSnapshot.slot }, async (assert: Assertions) => {
      await assert.rejects(createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } }), /invalid operation snapshot content/)
    })
    await writeFile(dataFile, committed)
    await writeFile(historyFile, history)
    await restart('snapshot', async (assert: Assertions) => {
      assert.deepEqual((await readControlSnapshot(dataFile, assert)).operations[0].result, outcome.result)
    })
  } finally { if (!closed) await app.close(); await rm(directory, { recursive: true, force: true }) }
})


flowTest('Control reports observation arrival separately from successful storage and restored history', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-observation-times-'))
  const dataFile = join(directory, 'server.json')
  const captured: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'business-telemetry', recordTelemetry: record => { captured.push(record) } })
  const call = async (path: string, init: RequestInit = {}) => {
    const parent = { traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex') }
    const response = await fetch(`${app.url}${path}`, { ...init, headers: { ...init.headers, traceparent: `00-${parent.traceId}-${parent.spanId}-01` } })
    const body = await response.json()
    const records = await collectedControlRequest(directory, captured, { traceparent: `00-${parent.traceId}-${parent.spanId}-01` }, path)
    return { response, body, records, parent }
  }
  const bind = (value: Awaited<ReturnType<typeof call>>, terminal: 'ok' | 'error', event: string, attributes: Record<string, string | number | boolean>) => flow.operation({
    name: 'control.http.request', componentId: 'teams-server', terminal, parent: () => value.parent, read: () => value.records,
    operationId: () => value.records.find(record => record.kind === 'span' && record.name === 'control.http.request')?.operationId,
    checkpoints: { result: { event, attributes } },
  })
  const health = async (body: (assert: Assertions, value: any) => void) => {
    const value = await call('/health'), storage = value.body.observationStorage
    const operation = bind(value, 'ok', 'control.health.read', { stored: storage.stored, saveFailures: storage.saveFailures, startedAt: storage.startedAt, lastReceivedAt: storage.lastReceivedAt ?? '', lastSavedAt: storage.lastSavedAt ?? '' })
    return await operation.checkpoint('result', (assert: Assertions) => { assert.equal(value.response.status, 200); body(assert, storage); return storage })
  }
  const send = async (name: string, status: number, token = 'business-telemetry') => {
    const value = await call(businessOtlpPath, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(observationOtlp('server', name)) })
    const operation = bind(value, status < 400 ? 'ok' : 'error', status === 200 ? 'control.observation.accepted' : status === 500 ? 'control.observation.failed' : 'http.request.result', status === 200 ? { records: 1 } : status === 500 ? { records: 1, reason: 'storage', evidenceGap: true } : { 'url.path': businessOtlpPath, 'http.request.method': 'POST', 'http.response.status_code': 401, outcome: 'rejected' })
    await operation.checkpoint('result', (assert: Assertions) => { assert.equal(value.response.status, status) })
  }
  try {
    await health((assert: Assertions, value) => { assert.equal(value.lastReceivedAt, null); assert.equal(value.lastSavedAt, null) })
    await send('unauthorized', 401, 'wrong')
    await health((assert: Assertions, value) => { assert.equal(value.lastReceivedAt, null) })
    await send('stored', 200)
    await app.flushTrace()
    const saved = await health((assert: Assertions, value) => {
      assert.ok(Date.parse(value.lastReceivedAt) >= Date.parse(value.startedAt))
      assert.ok(Date.parse(value.lastSavedAt) >= Date.parse(value.lastReceivedAt))
      assert.notEqual(value.lastReceivedAt, '2026-09-04T00:00:00.000Z', 'arrival time is owned by Control, not the sender clock')
    })
    await send('stored', 200)
    await app.flushTrace()
    await health((assert: Assertions, value) => { assert.equal(value.lastSavedAt, saved.lastSavedAt, 'duplicate delivery does not claim another storage commit') })
    await mkdir(`${dataFile}.telemetry-index.json.tmp`)
    await send('write-failed', 200)
    await app.flushTrace()
    await health((assert: Assertions, value) => {
      assert.ok(Date.parse(value.lastReceivedAt) >= Date.parse(saved.lastReceivedAt))
      assert.equal(value.lastSavedAt, saved.lastSavedAt); assert.equal(value.saveFailures, 1)
    })
    await rm(`${dataFile}.telemetry-index.json.tmp`, { recursive: true })
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'business-telemetry', recordTelemetry: record => { captured.push(record) } })
    await health((assert: Assertions, value) => { assert.equal(value.stored, 1); assert.equal(value.lastReceivedAt, null); assert.equal(value.lastSavedAt, null) })
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})


flowTest('pending operation lookup follows durable commits, failed writes and restart', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-pending-operation-index-'))
  const dataFile = join(directory, 'server.json')
  const records: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } })
  let token = ''
  const post = async (path: string, body: unknown, status: number, event: string, attributes: Record<string, string | number | boolean>, verify: (assert: Assertions, value: any) => void | Promise<void>, credential = token) => {
    const result = path.includes('/result')
    const operation = bindObservedOperation(flow, () => records, { name: result ? 'control.operation.result' : 'control.http.request', componentId: 'teams-server', terminal: status < 400 ? 'ok' : 'error',
      ...(result ? { parentOperations: [{ name: 'control.http.request', componentId: 'teams-server' }] } : {}), checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', async (assert: Assertions) => await operation.run(async () => {
      const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${credential}` }; traceHeaders(headers)
      const response = await fetch(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
      const value = await response.json()
      await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' })
      assert.equal(response.status, status); await verify(assert, value); return value
    }))
  }
  try {
    token = (await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, 201, 'control.identity.committed', { bootstrap: true, users: 1 }, (assert: Assertions, value) => { assert.ok(value.accessToken) })).accessToken
    const node = await post('/api/nodes/register', { hostname: 'index-node', platform: 'linux' }, 201, 'http.request.result', { 'url.path': '/api/nodes/register', 'http.request.method': 'POST', 'http.response.status_code': 201, outcome: 'ok' }, (assert: Assertions, value) => { assert.ok(value.nodeId) })
    const create = async (kind: string, history: number) => await post('/api/operations', { nodeId: node.nodeId, kind }, 201, 'control.operation.committed', { kind, status: 'pending', history }, (assert: Assertions, value) => { assert.equal(value.kind, kind); assert.equal(value.status, 'pending') })
    const core = await create('refresh-state', 1)
    const recovery = await create('restart-core', 2)
    const pending = async (ids: string[], lane: 'core' | 'recovery' = 'core') => await post(lane === 'core' ? '/api/node/heartbeat' : '/api/node/recovery-heartbeat', lane === 'core' ? { nodeId: node.nodeId, hostname: 'index-node', platform: 'linux', components: [] } : { nodeId: node.nodeId }, 200, 'control.operations.selected', { lane, count: ids.length, idsSha256: createHash('sha256').update(JSON.stringify(ids)).digest('hex'), history: 2 }, async (assert: Assertions, value) => {
      assert.deepEqual(value.operations.map((item: { id: string }) => item.id), ids, 'lookup returns exactly the committed pending operations')
      assert.equal((await readControlSnapshot(dataFile, assert)).operations.length, 2, 'the derived pending lookup never removes history')
    }, node.credential)
    await pending([core.id])
    await mkdir(`${dataFile}.tmp`)
    await post('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, 500, 'control.store.restored', { reason: 'failed' }, (assert: Assertions, value) => { assert.equal(value.error, 'internal server error') })
    const resultPath = `/api/node/operations/${core.id}/result`, outcome = { status: 'succeeded', result: { ok: true } }
    await post(resultPath, outcome, 500, 'operation.failed', { name: 'control.operation.result' }, (assert: Assertions, value) => { assert.equal(value.error, 'internal server error') }, node.credential)
    await rm(`${dataFile}.tmp`, { recursive: true })
    await pending([core.id])
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, recordTelemetry: record => { records.push(record) } })
    await pending([core.id])
    await pending([recovery.id], 'recovery')
    await post(resultPath, outcome, 200, 'control.operation.result.committed', { status: 'succeeded' }, (assert: Assertions, value) => { assert.equal(value.ok, true) }, node.credential)
    await pending([])
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

flowTest('coalesced observation failures reject uncommitted duplicates and preserve committed replay', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-observation-batch-'))
  const dataFile = join(directory, 'control.json'), file = `${dataFile}.telemetry-index.json`
  const records: TelemetryRecord[] = []
  const captured: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'batch-token', observationEnabled: false, recordTelemetry: record => { captured.push(record) } })
  const check = async <T>(path: string, terminal: 'ok' | 'error', event: string, attributes: Record<string, string | number | boolean>, body: (assert: Assertions, headers: Record<string, string>) => Promise<T>) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal, checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', async (assert: Assertions) => await operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      try { return await body(assert, headers) }
      finally { records.push(...await collectedControlRequest(directory, captured, headers, path)) }
    }))
  }
  const send = async (name: string, status: number) => await check(businessOtlpPath, status === 200 ? 'ok' : 'error', status === 200 ? 'control.observation.accepted' : 'control.observation.failed', status === 200 ? { records: 1 } : { records: 1, reason: 'storage', evidenceGap: true }, async (assert: Assertions, headers) => {
    const response = await fetch(`${app.url}${businessOtlpPath}`, { method: 'POST', headers: { ...headers, authorization: 'Bearer batch-token', 'content-type': 'application/json' }, body: JSON.stringify(observationOtlp('server', name)) })
    await response.arrayBuffer(); assert.equal(response.status, status); return response.status
  })
  const health = async (attributes: Record<string, string | number | boolean>, body: (assert: Assertions, storage: any) => Promise<void>) => await check('/health', 'ok', 'control.health.read', attributes, async (assert: Assertions, headers) => {
    const response = await fetch(`${app.url}/health`, { headers }); assert.equal(response.status, 200)
    await body(assert, (await response.json()).observationStorage)
  })
  const other = 'other], "中文\n🧪'
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const originalOpen = fs.open
  let refuseWriteProgress = false
  fs.open = async (path, flags, mode) => {
    const handle = await originalOpen(path, flags, mode)
    if (String(path) === `${file}.tmp` && refuseWriteProgress) {
      handle.writev = async buffers => ({ bytesWritten: 0, buffers: [...buffers] })
    }
    return handle
  }
  syncBuiltinESMExports()
  try {
    await send('committed', 200)
    await app.flushTrace()
    await mkdir(`${file}.tmp`)
    const accepted = await Promise.all(['new', 'new', other, 'committed'].map(name => send(name, 200)))
    await app.flushTrace()
    await health({ saveFailures: 3, dropped: 3, queued: 0, stored: 1 }, async (assert: Assertions, failed) => {
      assert.deepEqual(accepted, [200, 200, 200, 200])
      assert.deepEqual(JSON.parse(await readObservations(file)).map((record: { name: string }) => record.name), ['committed'])
      assert.equal(failed.saveFailures, 3, 'count failed requests even when a physical write is shared')
      assert.equal(failed.dropped, 3); assert.equal(failed.queued, 0)
    })
    await rm(`${file}.tmp`, { recursive: true })
    const successes = await Promise.all(['new', 'new', other].map(name => send(name, 200)))
    await app.flushTrace()
    await health({ stored: 3 }, async (assert: Assertions) => {
      assert.deepEqual(successes, [200, 200, 200])
      assert.deepEqual(JSON.parse(await readObservations(file)).map((record: { name: string }) => record.name).sort(), ['committed', 'new', other].sort())
    })
    refuseWriteProgress = true
    await send('zero-progress', 200)
    await app.flushTrace()
    await health({ stored: 3, saveFailures: 4, dropped: 4, queued: 0 }, async (assert: Assertions, storage) => {
      assert.equal(storage.stored, 3)
      assert.equal(storage.saveFailures, 4)
      assert.deepEqual(JSON.parse(await readObservations(file)).map((record: { name: string }) => record.name).sort(), ['committed', 'new', other].sort(),
        'a zero-byte write cannot replace the committed snapshot or publish the candidate in memory')
    })
    refuseWriteProgress = false
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'batch-token', observationEnabled: false, recordTelemetry: record => { captured.push(record) } })
    await health({ stored: 3 }, async (assert: Assertions, storage) => { assert.equal(storage.stored, 3) })
    await send('new', 200)
    await app.flushTrace()
    await health({ stored: 3 }, async (assert: Assertions, storage) => { assert.equal(storage.stored, 3) })
  } finally { fs.open = originalOpen; syncBuiltinESMExports(); await app.close(); await rm(directory, { recursive: true, force: true }) }
})

flowTest('management heartbeats do not select upgrades while explicit catalog and frozen previews surface corruption', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-baseline-query-'))
  const archive = await createArtifactArchive(join(directory, 'archive'))
  const releaseDir = join(directory, 'releases')
  for (const version of ['1.0.0', '2.0.0']) {
    const target = join(releaseDir, 'needed', version)
    await mkdir(target, { recursive: true })
    const artifact = `needed-${version}`
    await writeFile(join(target, 'artifact.json'), artifact)
    await writeFile(join(target, 'manifest.json'), JSON.stringify({ componentId: 'needed', version, hostApi: '^2', artifact: 'artifact.json', sha256: createHash('sha256').update(artifact).digest('hex'), publisher: 'test' }))
  }
  await mkdir(join(releaseDir, 'unrelated', '1.0.0'), { recursive: true })
  await writeFile(join(releaseDir, 'unrelated', '1.0.0', 'manifest.json'), '{broken')
  const dataFile = join(directory, 'control.json')
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, releaseDir, baselineComponents: ['needed'], observationEnabled: false, ...archive.options })
  const records: TelemetryRecord[] = []
  const post = (path: string, body: unknown, token?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
    return fetch(`${app.url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  const check = async <T>(terminal: 'ok' | 'error', event: string, attributes: Record<string, string | number | boolean>, body: (assert: Assertions) => Promise<T>) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal, checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', async (assert: Assertions) => await operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      try { return await body(assert) }
      finally { records.push(...await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' })) }
    }))
  }
  try {
    const admin = await check('ok', 'control.identity.committed', { bootstrap: true, users: 1 }, async (assert: Assertions) => { const response = await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }); assert.equal(response.status, 201); return await response.json() })
    const node = await check('ok', 'http.request.result', { 'url.path': '/api/nodes/register', 'http.response.status_code': 201 }, async (assert: Assertions) => { const response = await post('/api/nodes/register', { hostname: 'baseline-node', platform: 'linux' }, admin.accessToken); assert.equal(response.status, 201); return await response.json() })
    const heartbeat = { nodeId: node.nodeId, hostname: 'baseline-node', platform: 'linux', components: [] }
    await check('ok', 'control.heartbeat.selection', { desired: 0 }, async (assert: Assertions) => {
      const response = await post('/api/node/heartbeat', heartbeat, node.credential)
      assert.equal(response.status, 200)
      const value = await response.json(); assert.deepEqual(value.desired, []); assert.equal(value.deploymentInstructions, undefined)
    })
    await check('error', 'http.request.result', { 'url.path': '/api/releases', 'http.response.status_code': 400 }, async (assert: Assertions) => {
      const headers: Record<string, string> = { authorization: `Bearer ${admin.accessToken}` }; traceHeaders(headers)
      const catalog = await fetch(`${app.url}/api/releases`, { headers })
      assert.equal(catalog.status, 400, 'full catalog queries still validate every component'); await catalog.arrayBuffer()
    })
    const committed = await readFile(dataFile, 'utf8')
    await writeFile(join(releaseDir, 'needed', '2.0.0', 'manifest.json'), '{broken')
    await check('error', 'http.request.result', { 'url.path': '/api/deployments/preview', 'http.response.status_code': 400 }, async (assert: Assertions) => {
      const failed = await post('/api/deployments/preview', { nodeIds: [node.nodeId], targets: [{ componentId: 'needed', version: '2.0.0' }] }, admin.accessToken)
      assert.equal(failed.status, 400, 'a requested corrupt release cannot fall back to an older version'); await failed.arrayBuffer()
      assert.equal(await readFile(dataFile, 'utf8'), committed)
    })
  } finally { await app.close(); await archive.close(); await rm(directory, { recursive: true, force: true }) }
})

flowTest('optional observation writes yield to an already queued business commit without blocking health', { category: 'business' }, async flow => {
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const directory = await mkdtemp(join(tmpdir(), 'icode-observation-priority-'))
  const dataFile = join(directory, 'control.json')
  const records: TelemetryRecord[] = []
  const captured: TelemetryRecord[] = []
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'priority-token', observationEnabled: false, recordTelemetry: record => { captured.push(record) } })
  let release!: () => void, entered!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const writing = new Promise<void>(resolve => { entered = resolve })
  let observationWrites = 0, observed = false
  const originalOpen = fs.open
  let shortWrites = 0
  fs.open = async (file, flags, mode) => {
    const handle = await originalOpen(file, flags, mode)
    if (dirname(String(file)) === `${dataFile}.telemetry-segments` && String(file).endsWith('.json.tmp')) {
      observationWrites++
      const writev = handle.writev.bind(handle)
      handle.writev = async buffers => {
        shortWrites++
        const first = buffers[0]!
        const prefix = Buffer.from(first.buffer, first.byteOffset, Math.min(first.byteLength, 7))
        const result = await writev([prefix])
        return { bytesWritten: result.bytesWritten, buffers: [...buffers] }
      }
    }
    return handle
  }
  const original = fs.writeFile
  fs.writeFile = async (file, data, options) => {
    if (String(file) === `${dataFile}.tmp`) { entered(); await blocked }
    return original(file, data, options)
  }
  syncBuiltinESMExports()
  const bind = (event: string, attributes: Record<string, string | number | boolean>) => bindObservedOperation(flow, () => records, {
    name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', checkpoints: { result: { event, attributes } },
  })
  const call = async (path: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = { ...init.headers as Record<string, string> }; traceHeaders(headers)
    const response = await fetch(`${app.url}${path}`, { ...init, headers })
    if (path === businessOtlpPath) observed = true
    await response.arrayBuffer()
    records.push(...await collectedControlRequest(directory, captured, headers, path))
    return response
  }
  const post = (path: string, body: unknown, token?: string) => call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
  const health = async (attributes: Record<string, string | number | boolean>, verify: (assert: Assertions, queued: number) => void | Promise<void>) => {
    const operation = bind('control.health.read', attributes)
    return await operation.checkpoint('result', async (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      const response = await fetch(`${app.url}/health`, { signal: AbortSignal.timeout(500), headers })
      const body = await response.json()
      records.push(...await publishedOperation(join(directory, 'logs/control-operations'), {
        traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server',
      }))
      assert.equal(response.status, 200); await verify(assert, body.observationStorage.queued)
      return body.observationStorage.queued as number
    }))
  }
  const businessOperation = bind('control.identity.committed', { bootstrap: true, users: 1 })
  const observationOperation = bind('control.observation.accepted', { records: 1, queued: 1 })
  let business: Promise<Response> | undefined, observationRequest: Promise<Response> | undefined, flushing: Promise<void> | undefined
  let flushed = false
  try {
    business = businessOperation.run(() => post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }))
    await writing
    observationRequest = observationOperation.run(() => post(businessOtlpPath, observationOtlp('server', 'after-business'), 'priority-token'))
    await observationOperation.checkpoint('result', async (assert: Assertions) => {
      const accepted = await observationRequest!
      assert.equal(accepted.status, 200)
    })
    flushing = app.flushTrace().then(() => { flushed = true })
    const deadline = Date.now() + 1000
    while (await health({}, (assert: Assertions, queued) => {
      assert.ok(queued === 0 || queued === 1)
      if (queued !== 1) assert.ok(Date.now() < deadline, 'observation request did not reach the queue')
    }) !== 1) await new Promise(resolve => setTimeout(resolve, 5))
    await new Promise(resolve => setTimeout(resolve, 100))
    await health({ queued: 1 }, (assert: Assertions, queued) => {
      assert.equal(queued, 1)
      assert.equal(observationWrites, 0, 'optional disk work must yield while the existing business commit is blocked')
      assert.equal(observed, true)
      assert.equal(flushed, false)
    })
    release()
    await businessOperation.checkpoint('result', async (assert: Assertions) => {
      const committed = await business!
      assert.equal(committed.status, 201)
    })
    await flushing
    await health({ queued: 0, stored: 1 }, async (assert: Assertions, queued) => {
      assert.equal(queued, 0)
      assert.equal(flushed, true)
      assert.equal(observationWrites, 1)
      assert.ok(shortWrites > 3, 'partial vector writes are completed before committing the snapshot')
      assert.equal(JSON.parse(await readObservations(`${dataFile}.telemetry-index.json`)).length, 1)
    })
  } finally {
    release()
    await Promise.allSettled([business, observationRequest, flushing])
    fs.writeFile = original; fs.open = originalOpen; syncBuiltinESMExports()
    await app.close(); await rm(directory, { recursive: true, force: true })
  }
})

flowTest('cached heartbeat serialization preserves independent nodes, other writes and rollback after a failed commit', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-snapshot-rows-'))
  const dataFile = join(directory, 'control.json')
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, baselineComponents: [] })
  const records: TelemetryRecord[] = []
  const post = async (path: string, body: unknown, token: string | undefined, status: number, event: string,
    attributes: Record<string, string | number | boolean>, verify?: (assert: Assertions) => Promise<void>) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: status < 400 ? 'ok' : 'error', checkpoints: { result: { event, attributes } } })
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }; traceHeaders(headers)
      const response = await fetch(app.url + path, { method: 'POST', headers, body: JSON.stringify(body) })
      const value = await response.json()
      records.push(...await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' }))
      assert.equal(response.status, status); await verify?.(assert); return value
    }))
  }
  const components = [{ id: 'plugin', type: 'feature', version: '1.0.0', health: 'healthy' }]
  const heartbeat = (node: { nodeId: string; credential: string }, hostname: string, nodes: number, users: number, verify?: (assert: Assertions) => Promise<void>) =>
    post('/api/node/heartbeat', { nodeId: node.nodeId, hostname, platform: 'linux', components, deploymentReceipts: [] }, node.credential, 200, 'control.heartbeat.persisted', {
      'target.nodeId': node.nodeId, nodes, users, components: 1, componentsSha256: createHash('sha256').update(JSON.stringify(components)).digest('hex'),
    }, verify)
  try {
    const admin = await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, undefined, 201, 'control.identity.committed', { bootstrap: true, users: 1 })
    const register = (hostname: string) => post('/api/nodes/register', { hostname, platform: 'linux' }, admin.accessToken, 201, 'http.request.result', { 'url.path': '/api/nodes/register', 'http.request.method': 'POST', 'http.response.status_code': 201, outcome: 'ok' })
    const first = await register('first')
    await heartbeat(first, 'first-active', 1, 1)
    const second = await register('second')
    await heartbeat(second, 'second-active', 2, 1)
    const before = await readFile(dataFile, 'utf8')
    await mkdir(dataFile + '.nodes.json.tmp')
    await post('/api/node/heartbeat', { nodeId: first.nodeId, hostname: 'must-not-commit', platform: 'linux', components }, first.credential, 500, 'control.store.restored', { reason: 'failed', nodes: 2, users: 1 }, async (assert: Assertions) => {
      assert.equal(await readFile(dataFile, 'utf8'), before)
    })
    await rm(dataFile + '.nodes.json.tmp', { recursive: true })
    await heartbeat(second, 'second-after-failure', 2, 1, async (assert: Assertions) => {
      const recovered = await readControlSnapshot(dataFile, assert)
      assert.deepEqual(recovered.nodes.map((n: { hostname: string }) => n.hostname), ['first-active', 'second-after-failure'])
    })
    await post('/api/admin/users', { username: 'another-owner', password: 'owner-password' }, admin.accessToken, 201, 'control.identity.committed', { bootstrap: false, users: 2 })
    await heartbeat(first, 'first-final', 2, 2)
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, baselineComponents: [] })
    await heartbeat(second, 'second-final', 2, 2, async (assert: Assertions) => {
      const final = await readControlSnapshot(dataFile, assert)
      assert.deepEqual(final.nodes.map((n: { hostname: string }) => n.hostname), ['first-final', 'second-final'])
      assert.ok(final.nodes.every((n: { components: Array<{ version: string }> }) => n.components[0].version === '1.0.0'))
      assert.deepEqual(final.users.map((u: { username: string }) => u.username), ['owner', 'another-owner'])
    })
    const restores = records.filter(record => record.name === 'control.store.restored').length
    for (const path of ['/api/node/heartbeat', '/api/node/recovery-heartbeat']) {
      await post(path, { nodeId: first.nodeId }, 'invalid', 401, 'http.request.result', { 'url.path': path, 'http.response.status_code': 401, outcome: 'rejected' }, async (assert: Assertions) => {
        assert.equal(records.filter(record => record.name === 'control.store.restored').length, restores, 'read-only credential rejection must not restore the full business snapshot')
      })
    }
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('dirty-row commits isolate heartbeat persistence from unchanged large state', { category: 'unit', reason: 'Directly verifies the file committer heartbeat snapshot without HTTP or runtime orchestration.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-snapshot-cache-'))
  const dataFile = join(directory, 'control.json')
  let previewSerializations = 0
  const preview = { id: 'large-preview', authorizedAt: new Date().toISOString(), toJSON() { previewSerializations++; return { id: this.id, releases: [{ artifact: 'x'.repeat(1_000_000) }] } } }
  const node = { id: 'node', credentialHash: 'hash', hostname: 'first' }
  const store = {
    deploymentPreviews: [preview], deployments: [], users: [], sessions: [], automationTokens: [], operationBatches: [], nodes: [node], rollouts: [], featureRollouts: [],
    serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [],
  } as unknown as Store
  const committer = createFileCommitter(dataFile, undefined, store)
  try {
    await committer.commit({ store, operationsChanged: false, changed: { nodes: [node as never], releases: [] } })
    const afterInitialCommit = previewSerializations
    node.hostname = 'second'
    await committer.commit({ store, operationsChanged: false, changed: { nodes: [node as never], releases: [] } })
    assert.equal(previewSerializations, afterInitialCommit, 'node-only commits must not walk unchanged deployment previews again')
    assert.equal(JSON.parse(await readFile(`${dataFile}.nodes.json`, 'utf8'))[0].hostname, 'second')
    assert.equal(JSON.parse(await readFile(dataFile, 'utf8')).nodes[0].hostname, 'first', 'heartbeat commits must not rewrite the large main snapshot')
    await committer.commit({ store, operationsChanged: false })
    assert.equal(previewSerializations, afterInitialCommit + 1, 'an unscoped write must invalidate all serialized state')
  } finally { await committer.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('full snapshot commits cannot leak uncommitted nodes or replay a stale heartbeat overlay', { category: 'unit', reason: 'Exercises the file commit point and overlay authority generation with a real failed main write.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-heartbeat-authority-'))
  const dataFile = join(directory, 'control.json')
  const node = { id: 'node', credentialHash: 'hash', hostname: 'initial', lifecycle: 'active' }
  const store = { nodes: [node], operations: [], featureRollouts: [], users: [], sessions: [], automationTokens: [], operationBatches: [], rollouts: [], serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], configDesired: [], serverConfigReports: [] } as unknown as Store
  const committer = createFileCommitter(dataFile, undefined, store)
  try {
    await committer.commit({ store, operationsChanged: false })
    node.hostname = 'durable-heartbeat'
    await committer.commit({ store, operationsChanged: false, changed: { nodes: store.nodes, releases: [] } })
    const heartbeat = await readFile(`${dataFile}.nodes.json`, 'utf8')
    await mkdir(`${dataFile}.tmp`)
    node.lifecycle = 'revoked'; node.hostname = 'uncommitted'
    await assert.rejects(committer.commit({ store, operationsChanged: false }))
    assert.equal(await readFile(`${dataFile}.nodes.json`, 'utf8'), heartbeat)
    const recovered = await readControlSnapshot(dataFile, assert)
    assert.equal(recovered.nodes[0].lifecycle, 'active')
    assert.equal(recovered.nodes[0].hostname, 'durable-heartbeat')
    await rm(`${dataFile}.tmp`, { recursive: true })
    await committer.commit({ store, operationsChanged: false })
    const revoked = await readControlSnapshot(dataFile, assert)
    assert.equal(revoked.nodes[0].lifecycle, 'revoked', 'the old active overlay cannot revive a committed revocation')
    assert.equal(revoked.nodes[0].hostname, 'uncommitted')
  } finally { await committer.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('diagnostic evidence remains readable during a Business Host outage without issuing Service reads', {
  category: 'trace-contract', reason: 'Authenticated evidence queries must remain independent of the business projection.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-independent-evidence-'))
  const dataFile = join(directory, 'server.json')
  let offline = false, attempts = 0
  const unavailable = async (): Promise<never> => { attempts++; throw new Error('Business Host unavailable') }
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile, businessToken: 'fixture-telemetry', businessUrl: 'http://service.invalid', businessRuntime: {
      async managementSnapshot() { return unavailable() },
      async components() { return offline ? unavailable() : [] },
      revision: unavailable, operation: unavailable, executeOperation: unavailable, apply: unavailable,
      rollback: unavailable, disable: unavailable, async close() {},
    },
  })
  try {
    const event = observation('server', 'retained-during-outage')
    const post = await fetch(app.url + businessOtlpPath, { method: 'POST',
      headers: { authorization: 'Bearer fixture-telemetry', 'content-type': 'application/json' },
      body: JSON.stringify(otlpFixture(event).payload) })
    assert.equal(post.status, 200)
    await post.arrayBuffer()
    await app.flushTrace()
    const bootstrap = await fetch(app.url + '/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'owner-password' }) })
    assert.equal(bootstrap.status, 201)
    const headers = { authorization: 'Bearer ' + (await bootstrap.json()).accessToken }
    offline = true
    const business = await fetch(app.url + '/api/agent/operations?source=committed&componentId=account-access-server', { headers })
    assert.equal(business.status, 500)
    await business.arrayBuffer()
    assert.ok(attempts > 0)
    const before = attempts
    const query = app.url + '/api/telemetry?traceId=' + event.traceId
    assert.equal((await fetch(query)).status, 401)
    const evidence = await fetch(query, { headers })
    assert.equal(evidence.status, 200)
    assert.ok((await evidence.json()).some((item: TelemetryRecord) => item.traceId === event.traceId && item.name === event.name))
    assert.equal(attempts, before)
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

flowTest('authoritative Service commits remain readable when optional observation segments fail', { category: 'business' }, async flow => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-committed-evidence-gap-'))
  const dataFile = join(directory, 'server.json')
  const actorId = '11111111-1111-4111-8111-111111111111'
  const commits = { total: 1, records: [{ id: '22222222-2222-4222-8222-222222222222', operationId: 'service-login-committed', actorId, action: 'login', version: '1.0.0', committedAt: '2026-10-01T00:00:00.000Z' }] }
  let invalidBusiness = false
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, businessToken: 'evidence-test-token', businessUrl: 'http://service.invalid', businessRuntime: {
    async managementSnapshot() { return invalidBusiness ? { users: 'invalid' } : { users: [{ id: actorId, username: 'owner' }], commits } },
    async components() { return [] }, async revision() { throw new Error('unexpected revision') }, async operation() { throw new Error('unexpected operation') },
    async executeOperation() { throw new Error('unexpected operation') }, async apply() { throw new Error('unexpected apply') },
    async rollback() { throw new Error('unexpected rollback') }, async disable() { throw new Error('unexpected disable') }, async close() {},
  } })
  const records: TelemetryRecord[] = []
  const path = '/api/agent/operations?source=committed&componentId=account-access-server'
  const run = async (status: number, verify?: (assert: Assertions, detail: any) => Promise<void>) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: status === 200 ? 'ok' : 'error', checkpoints: {
      result: { event: 'http.request.result', attributes: { 'url.path': '/api/agent/operations', 'http.request.method': 'GET', 'http.response.status_code': status, outcome: status === 200 ? 'ok' : 'rejected' } },
    } })
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const headers: Record<string, string> = {}; traceHeaders(headers)
      try {
        const response = await fetch(app.url + path, { headers })
        assert.equal(response.status, status)
        const detail = await response.json(); await verify?.(assert, detail); return detail
      } finally { records.push(...await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' })) }
    }))
  }
  try {
    const uploaded = await fetch(app.url + businessOtlpPath, { method: 'POST', headers: { authorization: 'Bearer evidence-test-token', 'content-type': 'application/json' }, body: JSON.stringify(observationOtlp('server', 'optional-evidence')) })
    if (uploaded.status !== 200) throw new Error(`fixture upload failed: ${uploaded.status}`); await uploaded.arrayBuffer()
    await app.flushTrace()
    const manifest = JSON.parse(await readFile(`${dataFile}.telemetry-index.json`, 'utf8'))
    const segment = join(`${dataFile}.telemetry-segments`, `${manifest.segments[0].sha256}.json`)
    const fs = (await import('node:fs/promises')).default
    const { syncBuiltinESMExports } = await import('node:module')
    const originalRead = fs.readFile
    let releaseRead!: () => void, enteredRead!: () => void
    const heldRead = new Promise<void>(resolve => { releaseRead = resolve })
    const readingFile = new Promise<void>(resolve => { enteredRead = resolve })
    fs.readFile = (async (file, options) => {
      if (String(file) === segment) { enteredRead(); await heldRead }
      return originalRead(file, options)
    }) as typeof originalRead
    syncBuiltinESMExports()
    let reading: Promise<unknown> | undefined
    try {
      reading = run(200, async (assert: Assertions, detail: any) => { assert.deepEqual(detail.commits, commits); assert.equal(detail.evidence.available, true) })
      await Promise.race([readingFile, new Promise((_, reject) => setTimeout(() => reject(new Error('query did not read segment')), 1000))])
      const mutation = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', checkpoints: {
        result: { event: 'control.identity.committed', attributes: { bootstrap: true, users: 1 } },
      } })
      await mutation.checkpoint('result', (assert: Assertions) => mutation.run(async () => {
        const headers: Record<string, string> = { 'content-type': 'application/json' }; traceHeaders(headers)
        try {
          const response = await fetch(app.url + '/api/admin/bootstrap', { method: 'POST', headers, body: JSON.stringify({ username: 'owner', password: 'storage-test-password' }), signal: AbortSignal.timeout(500) })
          assert.equal(response.status, 201, 'a stalled optional evidence query cannot hold the business commit queue')
          await response.arrayBuffer()
          assert.equal(JSON.parse(await originalRead(dataFile, 'utf8')).users.length, 1)
        } finally { records.push(...await publishedOperation(join(directory, 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' })) }
      }))
    } finally { releaseRead(); fs.readFile = originalRead; syncBuiltinESMExports(); if (reading) await reading }
    await writeFile(segment, '{corrupt')
    await run(200, async (assert: Assertions, detail: any) => {
    assert.deepEqual(detail.commits, commits)
    assert.deepEqual(detail.evidence, { available: false, reason: 'storage-unavailable', records: [] })
    assert.equal(detail.observationStorage.readFailures, 1)
    assert.equal(detail.observationStorage.evidenceGap, true)
    assert.equal(await readFile(segment, 'utf8'), '{corrupt')
    })
    invalidBusiness = true
    await run(500)
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('Control defers lastSeenAt-only heartbeat writes, batch-flushes nodes.json, flushes on close, negotiates componentsDigest, and defaults offlineAfterMs to 105s', {
  category: 'unit',
  reason: 'Verifies Control heartbeat disk-write elimination, bounded batch persistence + clean shutdown flush, componentsDigest validation/resync, and 105s default offline threshold.',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-control-hb-flush-'))
  const dataFile = join(directory, 'server.json')
  const nodesFile = `${dataFile}.nodes.json`
  const app = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile,
    releaseDir: join(directory, 'releases'),
    heartbeatFlushMs: 180,
  })
  let appClosed = false
  try {
    const boot = await fetch(`${app.url}/api/admin/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'owner-password' }),
    })
    assert.equal(boot.status, 201)
    const { accessToken } = await boot.json() as { accessToken: string }

    const regResp = await fetch(`${app.url}/api/nodes/register`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ hostname: 'host-flush', platform: 'linux' }),
    })
    assert.equal(regResp.status, 201)
    const { nodeId, credential: nodeCredential } = await regResp.json() as { nodeId: string; credential: string }

    const initialComponents = [
      { id: 'client-daemon', type: 'platform' as const, version: '1.0.0', health: 'healthy' as const },
      { id: 'client-core', type: 'platform' as const, version: '1.0.0', health: 'healthy' as const },
    ]
    const initialDigest = componentsDigest(initialComponents)

    const mismatchResp = await fetch(`${app.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1, coreReady: true, nodeId, hostname: 'host-flush', platform: 'linux',
        components: initialComponents, componentsDigest: '0'.repeat(64),
      }),
    })
    assert.equal(mismatchResp.status, 400)

    const needFullResp = await fetch(`${app.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1, coreReady: true, nodeId, hostname: 'host-flush', platform: 'linux',
        componentsDigest: initialDigest,
      }),
    })
    assert.equal(needFullResp.status, 200)
    assert.equal((await needFullResp.json()).requireFullComponents, true)

    const serverStatBefore = await stat(dataFile)
    const firstFullResp = await fetch(`${app.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1, coreReady: true, nodeId, hostname: 'host-flush', platform: 'linux',
        components: initialComponents, componentsDigest: initialDigest,
      }),
    })
    assert.equal(firstFullResp.status, 200)
    const firstFullBody = await firstFullResp.json()
    assert.equal(firstFullBody.requireFullComponents, undefined)
    const nodesStatAfterFirst = await stat(nodesFile)
    const serverStatAfterFirst = await stat(dataFile)
    assert.equal(serverStatAfterFirst.mtimeMs, serverStatBefore.mtimeMs, 'node heartbeat must not rewrite server.json')

    await new Promise(resolve => setTimeout(resolve, 15))
    for (let i = 0; i < 4; i++) {
      const resp = await fetch(`${app.url}/api/node/heartbeat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${nodeCredential}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          unifiedHeartbeatProtocol: 1, coreReady: true, nodeId, hostname: 'host-flush', platform: 'linux',
          componentsDigest: initialDigest,
        }),
      })
      assert.equal(resp.status, 200)
      assert.equal((await resp.json()).requireFullComponents, undefined)
    }
    const nodesImmediately = JSON.parse(await readFile(nodesFile, 'utf8')) as Array<{ id: string; lastSeenAt: string }>
    const liveNodesResp = await fetch(`${app.url}/api/nodes`, { headers: { authorization: `Bearer ${accessToken}` } })
    const liveNodes = await liveNodesResp.json() as Array<{ id: string; lastSeenAt: string; health: string }>
    const liveLastSeen = liveNodes.find(n => n.id === nodeId)!.lastSeenAt
    assert.notEqual(liveLastSeen, nodesImmediately[0].lastSeenAt, 'in-memory lastSeenAt updates immediately while disk write is deferred')
    assert.equal((await stat(nodesFile)).mtimeMs, nodesStatAfterFirst.mtimeMs, 'nodes.json is not synchronously rewritten on lastSeenAt-only heartbeats')
    assert.equal((await stat(dataFile)).mtimeMs, serverStatBefore.mtimeMs, 'server.json stays untouched')

    const flushDeadline = Date.now() + 2_000
    while (Date.now() < flushDeadline) {
      const flushed = JSON.parse(await readFile(nodesFile, 'utf8')) as Array<{ id: string; lastSeenAt: string }>
      if (flushed[0].lastSeenAt === liveLastSeen) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal((JSON.parse(await readFile(nodesFile, 'utf8')) as Array<{ id: string; lastSeenAt: string }>)[0].lastSeenAt, liveLastSeen)
    assert.equal((await stat(dataFile)).mtimeMs, serverStatBefore.mtimeMs)

    await new Promise(resolve => setTimeout(resolve, 15))
    const finalResp = await fetch(`${app.url}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${nodeCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1, coreReady: true, nodeId, hostname: 'host-flush', platform: 'linux',
        componentsDigest: initialDigest,
      }),
    })
    assert.equal(finalResp.status, 200)
    const liveFinal = (await (await fetch(`${app.url}/api/nodes`, { headers: { authorization: `Bearer ${accessToken}` } })).json() as Array<{ id: string; lastSeenAt: string }>).find(n => n.id === nodeId)!.lastSeenAt
    assert.notEqual(liveFinal, liveLastSeen)
    await app.close()
    appClosed = true
    const recovered = await readControlSnapshot(dataFile, assert)
    assert.equal(recovered.nodes.find((n: { id: string; lastSeenAt?: string }) => n.id === nodeId)!.lastSeenAt, liveFinal, 'Control close() must flush deferred lastSeenAt before shutdown')

    const freshNodes = JSON.parse(await readFile(nodesFile, 'utf8')) as Array<{ id: string; lastSeenAt: string }>
    freshNodes[0].lastSeenAt = new Date(Date.now() - 50_000).toISOString()
    await writeFile(nodesFile, JSON.stringify(freshNodes, null, 2))
    const restarted = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, releaseDir: join(directory, 'releases') })
    try {
      const n50 = (await (await fetch(`${restarted.url}/api/nodes`, { headers: { authorization: `Bearer ${accessToken}` } })).json() as Array<{ id: string; health: string }>).find(n => n.id === nodeId)!
      assert.equal(n50.health, 'healthy', 'node seen 50s ago must stay healthy under 105s default offlineAfterMs')
    } finally { await restarted.close() }

    freshNodes[0].lastSeenAt = new Date(Date.now() - 110_000).toISOString()
    await writeFile(nodesFile, JSON.stringify(freshNodes, null, 2))
    const restartedOld = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, releaseDir: join(directory, 'releases') })
    try {
      const n110 = (await (await fetch(`${restartedOld.url}/api/nodes`, { headers: { authorization: `Bearer ${accessToken}` } })).json() as Array<{ id: string; health: string }>).find(n => n.id === nodeId)!
      assert.equal(n110.health, 'offline', 'node seen 110s ago must be marked offline under 105s default offlineAfterMs')
    } finally { await restartedOld.close() }
  } finally {
    if (!appClosed) await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})
