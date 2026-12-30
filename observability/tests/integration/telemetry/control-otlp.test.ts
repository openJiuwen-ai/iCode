// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readObservationSnapshot } from '../../support/observation-snapshot.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { createTeamsServer } from '../../../../console/src/server.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { ProblemReport, TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { inSpan, setupTelemetry } from '../../../telemetry/src/telemetry.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'

const value = (input: string | number | boolean | Record<string, unknown>): unknown => {
  if (typeof input === 'string') return { stringValue: input }
  if (typeof input === 'number') return { intValue: String(input) }
  if (typeof input === 'boolean') return { boolValue: input }
  return { kvlistValue: { values: Object.entries(input).map(([key, item]) => ({ key, value: value(item as string | number | boolean | Record<string, unknown>) })) } }
}
const attrs = (input: Record<string, string | number | boolean>) => Object.entries(input).map(([key, item]) => ({ key, value: value(item) }))
const resource = { attributes: attrs({ 'service.name': 'client-core', 'service.version': '3.0.0', 'icode.node.id': 'untrusted-browser-node' }) }

caseTest('a fully received node OTLP batch survives sender disconnect while business authorization is queued', { category: 'trace-contract', reason: 'A slow business commit must not discard an already received activation batch when its optional sender deadline expires.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-otlp-admission-'))
  const dataFile = join(root, 'state.json')
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
  const fs = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const original = fs.writeFile
  let release!: () => void, entered!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const writing = new Promise<void>(resolve => { entered = resolve })
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  let business: Promise<unknown> | undefined
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'otlp-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'sender', platform: 'linux' }, session.accessToken)
    fs.writeFile = async (file, data, options) => {
      if (String(file) === `${dataFile}.tmp`) { entered(); await blocked }
      return original(file, data, options)
    }
    syncBuiltinESMExports()
    business = post('/api/nodes/register', { hostname: 'other-node', platform: 'linux' }, session.accessToken)
    await writing
    let received: IncomingMessage | undefined
    app.server.on('request', request => { if (request.url === '/api/node/otlp/v1/traces') received = request })
    const body = { resourceSpans: [{ resource, scopeSpans: [{ spans: [{ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16),
      name: 'daemon.supervision', startTimeUnixNano: '1789220000000000000', endTimeUnixNano: '1789220000100000000',
      attributes: attrs({ 'icode.schema.version': 1, 'url.path': '/api/recovery/core-candidate/activate' }), status: { code: 1 },
    }] }] }] }
    const sender = new AbortController()
    const disconnected = assert.rejects(fetch(`${app.url}/api/node/otlp/v1/traces`, { method: 'POST',
      headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: sender.signal }), { name: 'AbortError' })
    const receiptDeadline = Date.now() + 2_000
    while (!received?.complete) {
      assert.ok(Date.now() < receiptDeadline, 'server did not receive the complete batch')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    sender.abort()
    await disconnected
    release()
    await business
    const deadline = Date.now() + 5_000
    for (;;) {
      const saved: TelemetryRecord[] = await readObservationSnapshot(dataFile)
      if (saved.some(record => record.spanId === 'b'.repeat(16) && record.nodeId === node.nodeId)) break
      assert.ok(Date.now() < deadline, 'fully delivered activation evidence was lost behind the business queue')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await assert.rejects(post('/api/node/otlp/v1/traces', body, 'invalid-node-credential'), /unauthorized/)
    const saved: TelemetryRecord[] = await readObservationSnapshot(dataFile)
    const health = await requestJson<{ nodeOtlpIngress: unknown }>(`${app.url}/health`)
    assert.deepEqual(health.nodeOtlpIngress, { rejected: 1 })
    const diagnosticsUrl = `${app.url}/api/server-diagnostics`
    assert.equal((await fetch(diagnosticsUrl)).status, 401)
    const diagnostics = await requestJson<{ nodeOtlpIngress: unknown }>(diagnosticsUrl, {
      headers: { authorization: `Bearer ${session.accessToken}` },
    })
    assert.deepEqual(diagnostics.nodeOtlpIngress, { missing: 0, unknown: 1, revoked: 0, limited: 0, accepted: 1 })
    assert.equal(saved.length, 1, 'reading the body early cannot bypass node authorization')
  } finally {
    release(); await Promise.allSettled([business])
    fs.writeFile = original; syncBuiltinESMExports()
    await app.close(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control accepts versioned OTLP HTTP JSON and restores Teams span and event contracts', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-otlp-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json') })
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'otlp-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'otlp-node', platform: 'linux' }, session.accessToken)
    const traceId = 'a'.repeat(32), spanId = 'b'.repeat(16), operationId = 'operation-otlp-1'
    const traces = { resourceSpans: [{ resource, scopeSpans: [{ spans: [{
      traceId, spanId, name: 'client.update.activate', startTimeUnixNano: '1789220000000000000', endTimeUnixNano: '1789220000100000000',
      attributes: attrs({ 'icode.schema.version': 1, 'operation.id': operationId, componentId: 'client-core', 'result.committed': true }), status: { code: 1 },
    }] }] }] }
    assert.deepEqual(await post('/api/node/otlp/v1/traces', traces, node.credential), { partialSuccess: {} })
    const logs = { resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{
      traceId, spanId, timeUnixNano: '1789220000050000000', severityNumber: 9,
      attributes: attrs({ 'icode.schema.version': 1, 'icode.record.id': 'c'.repeat(16), 'icode.record.kind': 'event', 'operation.id': operationId, 'event.name': 'update.committed' }),
      body: value({ attributes: { revision: 3, committed: true } }),
    }] }] }] }
    assert.deepEqual(await post('/api/node/otlp/v1/logs', logs, node.credential), { partialSuccess: {} })
    const records = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?traceId=${traceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    assert.equal(records.length, 2)
    const span = records.find(record => record.kind === 'span')!
    const event = records.find(record => record.kind === 'event')!
    assert.equal(span.operationId, operationId)
    assert.equal(span.nodeId, node.nodeId, 'authenticated node identity overrides untrusted OTLP resource data')
    assert.equal(span.attributes?.['result.committed'], true)
    assert.equal(event.parentSpanId, spanId)
    assert.equal(event.spanId, 'c'.repeat(16), 'domain record identity is distinct from the OTLP execution span')
    assert.deepEqual(event.attributes, { revision: 3, committed: true })
    const unsupported = await fetch(`${app.url}/api/node/otlp/v1/logs`, { method: 'POST', headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{ ...logs.resourceLogs[0].scopeLogs[0].logRecords[0], attributes: attrs({ 'icode.schema.version': 2 }) }] }] }] }) })
    assert.equal(unsupported.status, 400)
    const invalidIdentity = await fetch(`${app.url}/api/node/otlp/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: [{ ...traces.resourceSpans[0].scopeSpans[0].spans[0], traceId: 'not-a-trace-id' }] }] }] }) })
    assert.equal(invalidIdentity.status, 400, 'OTLP decoding must retain domain record validation')
    const stack = 'frame\n'.repeat(500)
    const failure = { resourceSpans: [{ resource, scopeSpans: [{ spans: [{ ...traces.resourceSpans[0].scopeSpans[0].spans[0], spanId: 'd'.repeat(16),
      status: { code: 2, message: 'candidate rejected' }, events: [{ name: 'exception', timeUnixNano: '1789220000050000000', attributes: attrs({ 'exception.type': 'Error', 'exception.message': 'candidate rejected', 'exception.stacktrace': stack }) }],
    }] }] }] }
    assert.deepEqual(await post('/api/node/otlp/v1/traces', failure, node.credential), { partialSuccess: {} })
    const failed = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?traceId=${traceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    const failedSpan = failed.find(record => record.spanId === 'd'.repeat(16))!
    assert.equal(failedSpan.status, 'error')
    assert.equal(failedSpan.error?.stack, stack)
    assert.equal((failedSpan.events?.[0].attributes?.['exception.stacktrace'] as string).length, 1_024)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('shared SDK batches a real operation through OTLP into the Control query view', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-sdk-otlp-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json') })
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  let telemetry: ReturnType<typeof setupTelemetry> | undefined
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'sdk-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'sdk-node', platform: 'linux' }, session.accessToken)
    telemetry = setupTelemetry({ serviceName: 'sdk-component', version: '4.0.0', nodeId: node.nodeId, otlp: {
      tracesUrl: `${app.url}/api/node/otlp/v1/traces`, logsUrl: `${app.url}/api/node/otlp/v1/logs`, headers: { authorization: `Bearer ${node.credential}` },
    } })
    let traceId = ''
    assert.equal(await telemetry.observe.run('sdk.business.write', { target: 'fixture' }, async operation => {
      traceId = operation.traceId!
      operation.event('sdk.business.committed', { revision: 7 })
      operation.result({ revision: 7 })
      await inSpan(telemetry!.tracer, 'sdk.child.step', { target: 'fixture' }, async () => undefined)
      return 'preserved-result'
    }), 'preserved-result')
    await telemetry.flush()
    const records = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?traceId=${traceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    const span = assertTraceOperation(records, { name: 'sdk.business.write', componentId: 'sdk-component', traceId, status: 'ok' })
    assert.equal(span.attributes?.['result.revision'], 7)
    assert.equal(records.filter(record => record.name === 'sdk.business.committed' && record.parentSpanId === span.spanId)[0]?.attributes?.revision, 7)
    assert.equal(records.filter(record => record.name === 'sdk.child.step' && record.parentSpanId === span.spanId).length, 1)
    await telemetry.observe.run('sdk.before.empty-error', {}, async () => undefined)
    const emptyError = new Error()
    await assert.rejects(telemetry.observe.run('sdk.empty-error', {}, async () => { throw emptyError }), error => error === emptyError)
    await telemetry.observe.run('sdk.after.empty-error', {}, async () => undefined)
    await telemetry.flush()
    const afterFailure = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    for (const name of ['sdk.before.empty-error', 'sdk.empty-error', 'sdk.after.empty-error']) assert.ok(afterFailure.some(record => record.name === name), `${name} must survive the shared batch`)
    assert.equal(afterFailure.find(record => record.name === 'sdk.empty-error')?.error?.message, 'exception did not provide a message')
    await telemetry.observe.run('sdk.next.batch', {}, async () => undefined)
    await telemetry.flush()
    const nextBatch = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    assert.ok(nextBatch.some(record => record.name === 'sdk.next.batch'))

    const operationId = '0f10d685-006d-49fb-8ddd-2430c38104de'
    const requestId = 'ad9cf2b8-aebf-4bd0-baa3-39edab55e8bc'
    let failedTrace = ''
    await assert.rejects(telemetry.observe.run('sdk.bootstrap', { 'operation.id': operationId, action: 'work.bootstrap.create' }, async operation => {
      failedTrace = operation.traceId!
      throw new Error('initialize did not respond')
    }), /initialize did not respond/)
    await telemetry.observe.run('sdk.bootstrap', { 'operation.id': operationId, action: 'work.bootstrap.abort' }, async () => undefined)
    await telemetry.observe.run('sdk.receipt', { 'operation.id': operationId, 'request.id': requestId }, async () => undefined)
    await telemetry.flush()
    for (const diagnosisId of [operationId, requestId, failedTrace]) {
      const url = `${app.url}/api/evidence/problem-report?diagnosisId=${diagnosisId}`
      assert.equal((await fetch(url)).status, 401)
      const report = await requestJson<ProblemReport>(url, { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.deepEqual(report.scope, { fleet: true, diagnosisId })
      const failure = report.items.find(item => item.stage === 'sdk.bootstrap')
      assert.equal(failure?.status, 'open')
      assert.equal(failure.error, 'initialize did not respond')
      assert.equal(failure.sample.operationId, operationId)
      assert.equal(failure.sample.nodeId, node.nodeId)
      assert.equal(failure.sample.traceId, failedTrace)
      if (diagnosisId !== failedTrace) {
        assert.equal(report.executions?.length, 1)
        const execution = report.executions![0]!
        assert.equal(execution.operationId, operationId)
        assert.equal(execution.nodeId, node.nodeId)
        assert.equal(new Set(execution.steps.map(step => step.traceId)).size, 3)
        assert.ok(execution.steps.some(step => step.traceId === failedTrace && step.error === failure.error))
        assert.ok(execution.steps.some(step => step.action === 'work.bootstrap.abort'))
        assert.ok(execution.steps.some(step => step.name === 'sdk.receipt'))
      } else {
        assert.equal(report.executions, undefined)
      }
    }
  } finally { await telemetry?.shutdown(); await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('independent SDK log events retain a valid Trace identity through Control OTLP', { category: 'trace-contract', reason: 'Background events without a parent span must remain valid standalone OTLP Logs, not be rejected as zero Trace IDs.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-standalone-otlp-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json'), businessToken: 'standalone-token' })
  let telemetry: ReturnType<typeof setupTelemetry> | undefined
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'standalone-owner', password: 'correct-horse-password' }) })
    telemetry = setupTelemetry({ serviceName: 'background-producer', nodeId: 'server', otlp: {
      tracesUrl: `${app.url}/api/internal/business/otlp/v1/traces`, logsUrl: `${app.url}/api/internal/business/otlp/v1/logs`, headers: { authorization: 'Bearer standalone-token' },
    } })
    telemetry.observe.event('background.ready', { 'operation.id': 'standalone-1', generation: 7 })
    await telemetry.flush()
    const records = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?operationId=standalone-1`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    assert.equal(records.length, 1)
    assert.equal(records[0].name, 'background.ready')
    assert.match(records[0].traceId, /^[0-9a-f]{32}$/)
    assert.notEqual(records[0].traceId, '0'.repeat(32))
    assert.equal(telemetry.state().delivered, 1)
  } finally { await telemetry?.shutdown(); await app.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('server OTLP ingestion redacts secrets in attributes, errors, events, and breadcrumbs and enforces per-node rate limits', {
  category: 'trace-contract',
  reason: 'Verifies server-side ingestion redaction parity with producer safeText and per-node OTLP rate limiting returning 429.',
}, async () => {
  const { telemetryRecords } = await import('../../../telemetry/src/record-contract.js')
  const [sanitized] = telemetryRecords([{
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'secret.check',
    startedAt: '2026-10-10T00:00:00.000Z',
    endedAt: '2026-10-10T00:00:01.000Z',
    status: 'error',
    nodeId: 'node-1',
    componentId: 'comp',
    version: '1.0.0',
    attributes: {
      api_key: 'should-drop',
      private_key: 'should-drop',
      url: 'postgres://user:dbsecret@host:5432/db',
      note: 'Bearer tok-abc ghp_1234567890abcdefghij123456',
    },
    error: {
      type: 'Error',
      message: 'failed with jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      stack: 'at postgres://u:stacksecret@host/db',
    },
    events: [{
      name: 'step',
      at: '2026-10-10T00:00:00.500Z',
      attributes: { apiKey: 'drop', detail: 'sk-proj-1234567890abcdefghij123456' },
    }],
    breadcrumbs: ['redis://:crumbpass@cache:6379'],
  }], 'node-1')
  assert.equal(sanitized.attributes?.api_key, undefined)
  assert.equal(sanitized.attributes?.private_key, undefined)
  assert.equal((sanitized.attributes?.url as string).includes('dbsecret'), false)
  assert.equal((sanitized.attributes?.note as string).includes('tok-abc'), false)
  assert.equal((sanitized.attributes?.note as string).includes('ghp_1234'), false)
  assert.equal(sanitized.error?.message.includes('eyJhbGci'), false)
  assert.equal(sanitized.error?.stack?.includes('stacksecret'), false)
  assert.equal(sanitized.events?.[0]?.attributes?.apiKey, undefined)
  assert.equal((sanitized.events?.[0]?.attributes?.detail as string).includes('sk-proj-'), false)
  assert.equal(sanitized.breadcrumbs?.[0]?.includes('crumbpass'), false)

  const { createTelemetryRoutes } = await import('../../../telemetry/src/routes/telemetry.js')
  const { createServer } = await import('node:http')
  const routes = createTelemetryRoutes({
    nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: 0 },
    requestTelemetry: { observe: { event() {} } as never },
    observationStorage: { startedAt: '2026-10-10T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, restoreFailures: 0, saveFailures: 0, evidenceGap: false, queued: 0, dropped: 0, duplicates: 0 },
    observation: { count: 0 },
    logs: { state: () => ({ queued: 0, dropped: 0, invalid: 0, recentEvicted: 0, failed: false, inFlight: false, closed: false, shutdownIncomplete: false, flushTimeouts: 0, error: undefined }), recent: () => [], redact: s => s, flush: async () => {}, close: async () => {}, retry: async () => {} },
    telemetry: { state: () => ({ enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 0, closed: false }) },
    authorizeBusiness() {},
    authorizeControlBrowser: async () => 'admin',
    appendObservations: async () => {},
    readStore: work => work(),
    recordIdentity: () => 'node-rate-test',
    nodeOtlpRateLimit: { limit: 2, windowMs: 60_000 },
  })
  const server = createServer(async (req, res) => {
    try {
      await routes(req, res, new URL(req.url!, 'http://127.0.0.1'))
    } catch (error: unknown) {
      const status = (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status ?? 500
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (error as Error).message }))
    }
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  try {
    const port = (server.address() as { port: number }).port
    const send = () => fetch(`http://127.0.0.1:${port}/api/node/otlp/v1/traces`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resourceSpans: [] }),
    })
    assert.equal((await send()).status, 400)
    assert.equal((await send()).status, 400)
    const limited = await send()
    assert.equal(limited.status, 429)
    assert.ok(Number(limited.headers.get('retry-after')) >= 1)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

caseTest('Control OTLP endpoints decompress gzip batches and reject unsupported encodings, corrupt gzip, and oversized payloads', {
  category: 'trace-contract',
  reason: 'Verifies Control OTLP ingestion handles Content-Encoding: gzip safely with bounded decompression and explicit error statuses.',
}, async () => {
  const { gzipSync } = await import('node:zlib')
  const root = await mkdtemp(join(tmpdir(), 'icode-control-otlp-gzip-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'state.json'), businessToken: 'gzip-biz-token' })
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'gzip-owner', password: 'correct-horse-password' }),
    })
    const node = await requestJson<NodeRegistration>(`${app.url}/api/nodes/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` }, body: JSON.stringify({ hostname: 'gzip-node', platform: 'linux' }),
    })
    const traceId = 'f'.repeat(32)
    const tracesPayload = { resourceSpans: [{ resource, scopeSpans: [{ spans: [{
      traceId, spanId: '1'.repeat(16), name: 'gzip.node.span', startTimeUnixNano: '1789220000000000000', endTimeUnixNano: '1789220000100000000',
      attributes: attrs({ 'icode.schema.version': 1, 'operation.id': 'op-gzip-1', componentId: 'client-core' }), status: { code: 1 },
    }] }] }] }
    const compressedTraces = gzipSync(Buffer.from(JSON.stringify(tracesPayload), 'utf8'))
    const okNode = await fetch(`${app.url}/api/node/otlp/v1/traces`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: new Uint8Array(compressedTraces),
    })
    assert.equal(okNode.status, 200)
    assert.deepEqual(await okNode.json(), { partialSuccess: {} })

    const logsPayload = { resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{
      traceId, spanId: '1'.repeat(16), timeUnixNano: '1789220000050000000', severityNumber: 9,
      attributes: attrs({ 'icode.schema.version': 1, 'icode.record.id': '2'.repeat(16), 'icode.record.kind': 'event', 'operation.id': 'op-gzip-1', 'event.name': 'gzip.biz.event' }),
      body: value({ attributes: { compressed: true } }),
    }] }] }] }
    const okBiz = await fetch(`${app.url}/api/internal/business/otlp/v1/logs`, {
      method: 'POST',
      headers: { authorization: 'Bearer gzip-biz-token', 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: new Uint8Array(gzipSync(Buffer.from(JSON.stringify(logsPayload), 'utf8'))),
    })
    assert.equal(okBiz.status, 200)

    const stored = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?traceId=${traceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    assert.ok(stored.some(r => r.name === 'gzip.node.span'))
    assert.ok(stored.some(r => r.name === 'gzip.biz.event'))

    const unsupportedEncoding = await fetch(`${app.url}/api/node/otlp/v1/traces`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json', 'content-encoding': 'deflate' },
      body: JSON.stringify(tracesPayload),
    })
    assert.equal(unsupportedEncoding.status, 415)

    const corruptGzip = await fetch(`${app.url}/api/node/otlp/v1/traces`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: Buffer.from('not-valid-gzip-bytes'),
    })
    assert.equal(corruptGzip.status, 400)

    const zipBomb = gzipSync(Buffer.alloc(1_048_576 + 1024, 0x61))
    assert.ok(zipBomb.length < 1_048_576, 'compressed bomb is small on wire')
    const bombResp = await fetch(`${app.url}/api/node/otlp/v1/traces`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: new Uint8Array(zipBomb),
    })
    assert.equal(bombResp.status, 413)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
