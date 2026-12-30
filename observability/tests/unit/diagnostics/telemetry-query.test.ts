// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { createDiagnosticQueryRoutes } from '../../../diagnostics/src/routes/queries.js'
import type { DiagnosticPackage, ObservationRecordReader, ProblemReport, TelemetryAggregateResult, TelemetryExportResult, TelemetryQueryResult, TelemetryReadWindow, TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import type { FeatureCatalog } from '../../../diagnostics/src/feature-analysis.js'
import { featureCatalog, featurePathId } from '../../../diagnostics/src/feature-analysis.js'
import { createObservationStore } from '../../../telemetry/src/observation-store.js'

caseTest('node telemetry query derives related records from one snapshot', {
  category: 'unit', reason: 'Concurrent ingestion cannot change the related trace set halfway through a query.',
}, async test => {
  const record = (nodeId: string, traceId: string, name: string): TelemetryRecord => ({
    nodeId, traceId, name, spanId: 'a'.repeat(16), startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:01Z',
    status: 'ok', componentId: 'core', version: '1.0.0',
  })
  const stored = [record('node-1', 'first', 'client-first'), record('server', 'first', 'server-first')]
  let reads = 0
  const observation = {
    readWindow: async (_window: TelemetryReadWindow, predicate: (item: TelemetryRecord) => boolean = () => true, limit?: number) => {
      reads++
      const snapshot = stored.filter(predicate)
      if (reads === 1) stored.push(record('node-1', 'second', 'client-second'), record('server', 'second', 'server-second'))
      return limit === undefined ? snapshot : snapshot.slice(-limit)
    },
  }
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({}), visibleNodeIds: () => ['node-1'], observation,
    requestTelemetry: { observe: { event() {} } }, now: () => 0,
  } as unknown as Parameters<typeof createDiagnosticQueryRoutes>[0])
  const server = createServer((request, response) => { void routes(request, response, new URL(request.url!, 'http://localhost')) }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const result = await requestJson<TelemetryQueryResult>(`http://127.0.0.1:${address.port}/api/telemetry/query?nodeId=node-1`)
  assert.deepEqual(result.records.map(item => item.name), ['client-first', 'server-first'])
  assert.equal(result.truncated, false)
  assert.equal(reads, 1)
})

const telemetryRecord = (nodeId: string, traceId: string, name: string, startedAt: string,
  options: { event?: true; durationMs?: number; status?: 'ok' | 'error' } = {}): TelemetryRecord => ({
  kind: options.event ? 'event' : 'span',
  nodeId, traceId, name, spanId: name.replace(/[^a-z0-9]/gi, '').padEnd(16, '0').slice(0, 16),
  startedAt, endedAt: new Date(Date.parse(startedAt) + (options.durationMs ?? 0)).toISOString(),
  status: options.status ?? 'ok', componentId: 'core', version: '1.0.0',
})

const serveTelemetry = async (stored: readonly TelemetryRecord[], visible: readonly string[] = ['node-1'], observationHealth?: {
  evidenceGap: boolean; dropped: number; evictedImportant?: number; archivedImportant?: number; saveFailures: number; restoreFailures: number
}, reader?: ObservationRecordReader, catalog?: FeatureCatalog) => {
  const observation = reader ?? {
    get count() { return stored.length },
    readWindow: async (_window: TelemetryReadWindow, predicate: (item: TelemetryRecord) => boolean, limit?: number) =>
      observation.readRecords(predicate, limit),
    readRecords: async (predicate: (item: TelemetryRecord) => boolean = () => true, limit?: number) => {
      const snapshot = stored.filter(predicate)
      return limit === undefined ? snapshot : snapshot.slice(-limit)
    },
  }
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({}), visibleNodeIds: () => [...visible], observation,
    requestTelemetry: { observe: { event() {} } }, ...(observationHealth ? { observationHealth: () => observationHealth } : {}),
    ...(catalog ? { featureCatalog: catalog } : {}),
    now: () => Date.parse('2026-01-01T12:00:00Z'),
  } as unknown as Parameters<typeof createDiagnosticQueryRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'internal server error' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { base: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
}

const windowQuery = 'since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z'

caseTest('server metric minutes preserve exact results for windows not aligned to UTC minutes', {
  category: 'unit', reason: 'Compares the production indexed server read with the detailed record path, including late arrivals and exact span percentiles.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'server-metric-minutes-'))
  const observe = { event() {} } as never
  const store = await createObservationStore({
    dataFile: join(root, 'state.json'), legacy: { present: false, value: undefined }, startup: observe, observe: () => observe,
    waitForBusiness: async () => {}, now: () => Date.parse('2026-01-01T00:04:00Z'),
  })
  const { base, close } = await serveTelemetry([], [], undefined, store)
  const make = (id: number, second: string, durationMs: number, event?: true) => ({
    ...telemetryRecord('server', id.toString(16).padStart(32, '0'), `metric-${id}`, `2026-01-01T00:${second}Z`, { durationMs, event }),
    spanId: 'a'.repeat(16),
  })
  const query = `${base}/api/telemetry/aggregate?since=2026-01-01T00:00:35Z&until=2026-01-01T00:02:35Z&bucketMs=60000&nodeId=server`
  const summary = (result: TelemetryAggregateResult) => ({ cutoff: result.dataCutoff, total: result.total, scanned: result.scannedRecords, errors: result.errors, buckets: result.buckets })
  try {
    await store.append([make(1, '00:35', 150), make(2, '01:10', 400, true), make(3, '01:35', 50), make(4, '02:35', 90)])
    await store.flushArchive()
    await requestJson<TelemetryAggregateResult>(query)
    await store.append([{ ...make(5, '00:50', 300), status: 'error' }])
    const indexed = await requestJson<TelemetryAggregateResult>(query)
    const detailed = await requestJson<TelemetryAggregateResult>(`${query}&componentId=core`)
    assert.deepEqual(summary(indexed), summary(detailed))
    assert.equal(indexed.total, 4)
    assert.equal(indexed.errors, 1)
    assert.deepEqual(indexed.buckets[0]?.durationMs, { p50: 150, p95: 300, max: 300 })
  } finally { await close(); await store.close(); await rm(root, { recursive: true, force: true }) }
})

const windowedStore = (): TelemetryRecord[] => [
  telemetryRecord('node-1', 'trace-a', 'span-a', '2026-01-01T00:00:10.000Z', { durationMs: 120 }),
  telemetryRecord('node-1', 'trace-b', 'span-b', '2026-01-01T00:00:20.000Z', { durationMs: 350 }),
  telemetryRecord('node-1', 'trace-c', 'span-c', '2026-01-01T00:00:30.000Z', { durationMs: 250, status: 'error' }),
  telemetryRecord('server', 'trace-a', 'server-correlated', '2026-01-01T00:00:40.000Z', { event: true }),
  telemetryRecord('server', 'trace-other', 'server-unrelated', '2026-01-01T00:00:50.000Z', { event: true }),
  telemetryRecord('node-1', 'trace-d', 'event-d', '2026-01-01T00:02:10.000Z', { event: true }),
  telemetryRecord('control-ui', 'trace-ui', 'ui-event', '2026-01-01T00:01:20.000Z', { event: true }),
  telemetryRecord('node-hidden', 'trace-hidden', 'hidden-span', '2026-01-01T00:00:15.000Z', { durationMs: 5, status: 'error' }),
  telemetryRecord('node-1', 'trace-early', 'early-span', '2025-12-31T23:59:59.000Z'),
  telemetryRecord('node-1', 'trace-late', 'late-span', '2026-01-01T00:04:00.000Z'),
]

caseTest('telemetry aggregate keeps zero buckets and reports retained-record completeness', {
  category: 'unit', reason: 'E3: bucket counts, nearest-rank p50/p95 and zero buckets must be server-defined facts, not client guesses.',
}, async test => {
  const { base, close } = await serveTelemetry(windowedStore())
  test.after(close)
  const aggregate = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}&bucketMs=60000&nodeId=node-1`)
  assert.equal(aggregate.windowStart, '2026-01-01T00:00:00.000Z')
  assert.equal(aggregate.windowEnd, '2026-01-01T00:03:00.000Z')
  assert.equal(aggregate.bucketWidthMs, 60_000)
  assert.equal(aggregate.buckets.length, 3, 'buckets cover the whole window including the empty minute')
  assert.deepEqual(aggregate.buckets[0], {
    start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:01:00.000Z', count: 4, errors: 1,
    durationMs: { p50: 250, p95: 350, max: 350 },
  }, 'a node-scoped aggregate also counts server records from the same trace')
  assert.deepEqual(aggregate.buckets[1], { start: '2026-01-01T00:01:00.000Z', end: '2026-01-01T00:02:00.000Z', count: 0, errors: 0 },
    'an empty bucket stays visible with no duration claim')
  assert.deepEqual(aggregate.buckets[2], { start: '2026-01-01T00:02:00.000Z', end: '2026-01-01T00:03:00.000Z', count: 1, errors: 0 },
    'an event-only bucket omits duration statistics')
  assert.equal(aggregate.total, 5)
  assert.equal(aggregate.errors, 1)
  assert.equal(aggregate.errorRate, 0.2)
  assert.equal(aggregate.denominator, 'records')
  assert.equal(aggregate.retainedRecords, 10)
  assert.equal(aggregate.scannedRecords, 8, 'scanned records are the node-scoped store read before window and attribute filters')
  assert.equal(aggregate.dataCutoff, '2026-01-01T00:04:00.000Z', 'the cutoff reports how far retained evidence actually reaches')
  assert.equal(aggregate.generatedAt, '2026-01-01T12:00:00.000Z')
  assert.deepEqual(aggregate.scope, { nodeId: 'node-1' })
  assert.equal(aggregate.completeness.status, 'retained-records-only')
  assert.ok(aggregate.completeness.reason.length > 0)
})

caseTest('telemetry completeness exposes ingestion gaps and explicit control-ui scope', {
  category: 'unit', reason: 'E3: a retained-record window must state known ingestion gaps, and browser spans stay out of fleet rates unless explicitly named.',
}, async test => {
  const { base, close } = await serveTelemetry(windowedStore(), ['node-1'], {
    evidenceGap: true, dropped: 2, evictedImportant: 4, saveFailures: 3, restoreFailures: 1,
  })
  test.after(close)
  const fleet = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}`)
  assert.match(fleet.completeness.reason, /采集存在缺口/)
  assert.match(fleet.completeness.reason, /丢弃 2 条/)
  assert.match(fleet.completeness.reason, /重要证据淘汰 4 条/)
  assert.match(fleet.completeness.reason, /保存失败 3 条/)
  assert.match(fleet.completeness.reason, /恢复失败 1 次/)
  assert.equal(fleet.total, 6, 'the fleet read keeps server records but excludes control-ui')
  const explicit = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}&nodeId=control-ui`)
  assert.equal(explicit.total, 1, 'an explicit control-ui read remains available')
  assert.deepEqual(explicit.scope, { nodeId: 'control-ui' })
})

caseTest('telemetry coverage separates confirmed archive handoff from unrecovered important records', {
  category: 'unit', reason: 'The query and the alert engine must interpret an identical pair of retention counters consistently.',
}, async test => {
  for (const archivedImportant of [4, 3]) {
    const { base, close } = await serveTelemetry(windowedStore(), ['node-1'], {
      evidenceGap: archivedImportant !== 4, dropped: 0, evictedImportant: 4, archivedImportant, saveFailures: 0, restoreFailures: 0,
    })
    test.after(close)
    const result = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}`)
    if (archivedImportant === 4) assert.doesNotMatch(result.completeness.reason, /重要证据淘汰/)
    else assert.match(result.completeness.reason, /重要证据淘汰 1 条/)
  }
})

caseTest('telemetry aggregate and export never count records from nodes the caller cannot see', {
  category: 'unit', reason: 'E3: a fleet aggregate must not leak invisible nodes or invent a denominator from them.',
}, async test => {
  const { base, close } = await serveTelemetry(windowedStore())
  test.after(close)
  const aggregate = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}&bucketMs=60000`)
  assert.equal(aggregate.total, 6, 'a fleet aggregate keeps server records but never mixes the control-ui pseudo-node into fleet rates')
  assert.equal(aggregate.errors, 1, 'the hidden node error stays out of the error count')
  assert.equal(aggregate.scannedRecords, 8, 'the scan covers the visible store and server records only')
  assert.deepEqual(aggregate.scope, {})
  assert.equal(aggregate.buckets.flatMap(bucket => [bucket.count]).reduce((total, count) => total + count, 0), aggregate.total)

  const exported = await requestJson<TelemetryExportResult>(`${base}/api/telemetry/export?${windowQuery}&limit=2`)
  assert.deepEqual(exported.records.map(record => record.name), ['server-unrelated', 'event-d'], 'export returns the newest retained matches in admission order without browser spans')
  assert.equal(exported.total, 6, 'the total counts every match before the export limit')
  assert.equal(exported.truncated, true)
  assert.equal(exported.limit, 2)
  assert.equal(exported.timezone, 'UTC')
  assert.equal(exported.completeness.status, 'retained-records-only')
  assert.deepEqual(exported.scope, {})
  assert.equal(exported.records.some(record => record.nodeId === 'node-hidden'), false)
  const bounded = await requestJson<TelemetryExportResult>(`${base}/api/telemetry/export?${windowQuery}`)
  assert.equal(bounded.limit, 1_000, 'the default export limit is the documented ceiling')
  assert.equal(bounded.truncated, false)
  assert.equal(bounded.records.length, bounded.total)
})

caseTest('telemetry window parameters are validated instead of silently widened', {
  category: 'unit', reason: 'E3: unknown, duplicated and inverted window parameters must fail instead of approximating a range.',
}, async test => {
  const { base, close } = await serveTelemetry(windowedStore())
  test.after(close)
  const status = async (path: string) => (await fetch(`${base}${path}`)).status
  for (const query of [
    'until=2026-01-01T00:03:00Z',
    'since=2026-01-01T00:00:00Z',
    'since=2026-01-01T00:03:00Z&until=2026-01-01T00:03:00Z',
    'since=2026-01-01T00:03:00Z&until=2026-01-01T00:00:00Z',
    'since=2026-01-01&until=2026-01-01T00:03:00Z',
    `since=2026-01-01T00:00:00Z&since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z`,
    'since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z&window=1h',
    'since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z&bucketMs=9000',
    'since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z&bucketMs=86400001',
    'since=2026-01-01T00:00:00Z&until=2026-01-01T08:21:00Z&bucketMs=60000',
  ]) assert.equal(await status(`/api/telemetry/aggregate?${query}`), 400, query)
  assert.equal(await status('/api/telemetry/aggregate?since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z&nodeId=not-visible'), 403)
  assert.equal(await status('/api/telemetry/aggregate?since=2026-01-01T00:00:00Z&until=2026-01-01T00:03:00Z&nodeId=node-hidden'), 403)
  const capped = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?since=2030-01-01T00:00:00Z&until=2030-01-01T08:20:00Z&bucketMs=60000`)
  assert.equal(capped.buckets.length, 500, 'the bucket ceiling itself stays readable')
  assert.equal(capped.total, 0)
  assert.equal(capped.errorRate, null, 'an empty window has no denominator instead of a fake zero rate')

  for (const query of [
    `${windowQuery}&limit=0`,
    `${windowQuery}&limit=1001`,
    `${windowQuery}&bucketMs=60000`,
    'since=2026-01-01T00:00:00Z&limit=10',
  ]) assert.equal(await status(`/api/telemetry/export?${query}`), 400, query)
  assert.equal(await status(`/api/telemetry/export?${windowQuery}&nodeId=not-visible`), 403)

  const windowed = await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?${windowQuery}&nodeId=node-1`)
  assert.deepEqual(windowed.records.map(record => record.name), ['span-a', 'span-b', 'span-c', 'server-correlated', 'event-d'],
    'a structured query accepts the optional window without changing its response shape')
  assert.equal(windowed.completeness, 'unknown')
  const unfiltered = await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?nodeId=node-1`)
  assert.ok(unfiltered.records.length > windowed.records.length, 'omitting the window keeps the previous unbounded read')
  for (const query of ['since=2026-01-01T00:03:00Z&until=2026-01-01T00:00:00Z', 'since=not-a-time', 'since=x&since=y']) {
    assert.equal(await status(`/api/telemetry/query?${query}`), 400, query)
  }
  assert.equal(await status(`/api/telemetry/query?${windowQuery}&nodeId=not-visible`), 403)
})

caseTest('interactive exact diagnosis waits for archive indexes without reading partial evidence', {
  category: 'unit', reason: 'Cold UUID and Trace searches must avoid bulk decompression, respect scope and fail explicitly on storage outages.',
}, async test => {
  const operationId = 'cafebabe-03cd-4455-9999-0123456789ab'
  const traceId = 'b'.repeat(32)
  const entry = { ...telemetryRecord('node-1', traceId, 'failed', '2026-01-01T00:00:10.000Z', { status: 'error' }), operationId }
  let pendingChunks = 720
  let reads = 0
  let outage = false
  const { base, close } = await serveTelemetry([], ['node-1'], undefined, {
    count: 1,
    pendingLookupChunks: window => {
      assert.ok(window.requestId === operationId || window.traceId === traceId)
      return pendingChunks
    },
    readWindow: async (_window, predicate = () => true) => {
      reads++
      if (outage) throw new Error('storage is offline')
      return [entry].filter(predicate)
    },
    readRecords: async () => [entry],
    readEvidence: async () => ({ available: true, records: [entry] }),
  })
  test.after(close)
  const uuid = base + '/api/evidence/problem-report?diagnosisId=' + operationId
  const exact = base + '/api/telemetry/query?traceId=' + traceId
  const opts = { headers: { Prefer: 'respond-async' } }
  assert.equal((await fetch(exact + '&nodeId=hidden', opts)).status, 403)
  assert.equal((await fetch(uuid + 'x', opts)).status, 400)
  for (const url of [uuid, base + '/api/evidence/problem-report?diagnosisId=' + traceId, exact]) {
    const response = await fetch(url, opts)
    assert.equal(response.status, 202)
    assert.equal(response.headers.get('retry-after'), '3')
    assert.deepEqual(await response.json(), { status: 'indexing', pendingChunks })
    pendingChunks--
  }
  assert.equal(reads, 0, 'do not contend with the indexer for the archive lock')
  assert.equal((await fetch(uuid)).status, 200, 'synchronous callers retain the original protocol')
  assert.equal((await fetch(base + '/api/evidence/problem-report?' + windowQuery, opts)).status, 200)
  pendingChunks = 0
  const report = await fetch(uuid, opts)
  assert.equal(report.status, 200)
  assert.equal((await report.json() as ProblemReport).items[0]?.sample.operationId, operationId)
  const trace = await fetch(exact, opts)
  assert.equal(trace.status, 200)
  assert.deepEqual((await trace.json() as TelemetryQueryResult).records, [entry])
  outage = true
  assert.equal((await fetch(uuid, opts)).status, 503)
  assert.equal((await fetch(exact, opts)).status, 503)
})

caseTest('observation storage unavailability is a source outage rather than an empty result', {
  category: 'unit', reason: 'A failed observation read must be distinguishable from a window with no records.',
}, async test => {
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({}), visibleNodeIds: () => ['node-1'],
    observation: {
      get count() { return 0 },
      readRecords: async () => { throw new Error('storage is offline') },
      readWindow: async () => { throw new Error('storage is offline') },
    },
    requestTelemetry: { observe: { event() {} } }, now: () => Date.parse('2026-01-01T12:00:00Z'),
  } as unknown as Parameters<typeof createDiagnosticQueryRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'internal server error' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const response = await fetch(`http://127.0.0.1:${address.port}/api/telemetry/aggregate?${windowQuery}`)
  assert.equal(response.status, 503)
  assert.match(await response.text(), /observation storage unavailable/)
  const exact = await fetch(`http://127.0.0.1:${address.port}/api/telemetry/query?traceId=${'d'.repeat(32)}`)
  assert.equal(exact.status, 503)
  assert.equal((await fetch(`http://127.0.0.1:${address.port}/api/evidence/problem-report?${windowQuery}`)).status, 503)
  assert.match(await exact.text(), /observation storage unavailable/)
})

caseTest('telemetry query, aggregate, and export delegate windowed and status=error reads to readWindow', {
  category: 'unit', reason: 'Historical records evicted from hot storage must be queryable through /api/telemetry/query, /aggregate, and /export, and status filters must reject invalid values.',
}, async test => {
  const hot = [
    telemetryRecord('node-1', 'trace-hot', 'hot-ok', '2026-01-01T00:02:00.000Z'),
    telemetryRecord('node-1', 'trace-later', 'hot-after-window', '2026-01-01T00:04:00.000Z'),
  ]
  const traceId = 'a'.repeat(32)
  const archived = [
    telemetryRecord('node-1', traceId, 'archived-ok', '2026-01-01T00:00:10.000Z'),
    telemetryRecord('node-1', 'trace-old-err', 'archived-err', '2026-01-01T00:00:20.000Z', { status: 'error' }),
  ]
  const calls: TelemetryReadWindow[] = []
  let hotReads = 0
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({}), visibleNodeIds: () => ['node-1'],
    observation: {
      get count() { return hot.length },
      readRecords: async (predicate = () => true, limit?: number) => {
        hotReads++
        const list = hot.filter(predicate)
        return limit === undefined ? list : list.slice(-limit)
      },
      readWindow: async (window: TelemetryReadWindow, predicate: (item: TelemetryRecord) => boolean = () => true, limit?: number,
        visitHotRecord?: (record: TelemetryRecord) => void) => {
        calls.push(window)
        if (visitHotRecord) hot.forEach(visitHotRecord)
        const list = [...archived, ...hot].filter(record => {
          if (window.status && record.status !== window.status) return false
          if (window.since && Date.parse(record.startedAt) < Date.parse(window.since)) return false
          if (window.until && Date.parse(record.startedAt) >= Date.parse(window.until)) return false
          return predicate(record)
        })
        return limit === undefined ? list : list.slice(-limit)
      },
    },
    requestTelemetry: { observe: { event() {} } },
    now: () => Date.parse('2026-01-01T12:00:00Z'),
  } as unknown as Parameters<typeof createDiagnosticQueryRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'internal server error' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`

  const errQuery = await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?${windowQuery}&status=error`)
  assert.deepEqual(errQuery.records.map(record => record.name), ['archived-err'])
  assert.equal((await fetch(`${base}/api/telemetry/query?${windowQuery}&status=warning`)).status, 400)

  const agg = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}&bucketMs=60000`)
  assert.equal(agg.total, 3)
  assert.equal(agg.errors, 1)
  assert.equal(agg.dataCutoff, '2026-01-01T00:04:00.000Z')
  assert.equal(hotReads, 0, 'the aggregate derives its cutoff without reopening the hot records')

  const exp = await requestJson<TelemetryExportResult>(`${base}/api/telemetry/export?${windowQuery}`)
  assert.deepEqual(exp.records.map(record => record.name), ['archived-ok', 'archived-err', 'hot-ok'])
  assert.ok(calls.some(call => call.status === 'error'))
  assert.equal(calls.length, 3)
  const exact = await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?traceId=${traceId.toUpperCase()}`)
  assert.equal(calls.at(-1)?.traceId, traceId)
  assert.deepEqual(exact.records.map(record => record.name), ['archived-ok'])
  assert.equal(exact.traceCoverage?.status, 'retained-records-only')
  assert.deepEqual(exact.traceCoverage?.sources, ['hot', 'all', 'errors'])
  const restricted = await fetch(`${base}/api/telemetry/query?traceId=${traceId}&nodeId=hidden`)
  assert.equal(restricted.status, 403)
  assert.equal(calls.length, 4, 'reject invisible nodes before querying archives')
  for (const path of ['query', 'aggregate', 'export']) {
    assert.equal((await fetch(`${base}/api/telemetry/${path}?${windowQuery}&traceId=bad`)).status, 400)
    assert.equal((await fetch(`${base}/api/telemetry/${path}?${windowQuery}&traceId=${traceId}`)).status, 200)
    assert.equal(calls.at(-1)?.traceId, traceId)
  }
})

caseTest('problem reports count affected executions separately from errors and require scoped recovery evidence', {
  category: 'unit', reason: 'A shared code groups variable messages while node, action, stage and explicit terminal evidence bound the impact.',
}, async test => {
  const failure = {
    ...telemetryRecord('node-1', 't1', 'operation.failed', '2026-01-01T00:00:10.000Z', { event: true, status: 'error' }),
    operationId: 'same', error: { type: 'Error', message: 'read path A', stack: 'private-stack' },
    attributes: { name: 'config.load', 'error.code': 'ENOENT', 'error.stage': 'read', internal: 'private-attribute' },
  }
  const success = { ...telemetryRecord('node-1', 't1', 'operation.completed', '2026-01-01T00:00:30.000Z', { event: true }),
    operationId: 'same', attributes: { name: 'config.load' } }
  const records: TelemetryRecord[] = [
    success, failure, { ...failure, kind: 'span', name: 'config.load' },
    { ...failure, nodeId: 'server', traceId: 't2', version: '2.0.0', error: { type: 'Error', message: 'read path B' },
      endedAt: '2026-01-01T00:00:20.000Z' },
    { ...failure, traceId: 'same', operationId: undefined, kind: 'span', name: 'config.load' },
    { ...failure, attributes: { ...failure.attributes, name: 'config.save' } },
    { ...failure, attributes: { ...failure.attributes, 'error.stage': 'parse' } },
    { ...failure, kind: 'snapshot' }, { ...failure, nodeId: 'hidden' }, { ...failure, nodeId: 'control-ui' },
    { ...failure, startedAt: '2026-01-01T00:03:00Z' },
  ]
  const { base, close } = await serveTelemetry(records, ['node-1', 'control-ui'], { dropped: 2, evidenceGap: true, saveFailures: 0, restoreFailures: 0 })
  test.after(close)
  const url = `${base}/api/evidence/problem-report`
  const report = await requestJson<ProblemReport>(`${url}?${windowQuery}`)
  assert.equal(report.total, 3)
  assert.equal(report.truncated, false)
  assert.match(report.completeness.reason, /丢弃 2 条/)
  const issue = report.items[0]
  assert.equal(issue.cause, 'ENOENT')
  assert.equal(issue.stage, 'read')
  assert.equal(issue.count, 4)
  assert.equal(issue.status, 'open')
  assert.deepEqual(issue.outcomes, { failed: 1, recovered: 1, unconfirmed: 1 })
  assert.deepEqual(issue.nodeIds.sort(), ['node-1', 'server'])
  assert.deepEqual(issue.versions.sort(), ['1.0.0', '2.0.0'])
  assert.equal(issue.sample.nodeId, 'server')
  assert.equal(issue.sample.outcome, 'failed')
  assert.equal(issue.error, 'read path B')
  assert.equal(issue.sample.steps.length, 1)
  assert.doesNotMatch(JSON.stringify(report), /private-/)
  for (const query of ['', windowQuery + '&status=error', windowQuery + '&since=invalid', 'since=2026-01-01T00:00:00Z&until=2026-01-03T00:00:00Z']) {
    assert.equal((await fetch(`${url}?${query}`)).status, 400)
  }
})

caseTest('problem center finds one client operation across traces without a time window or false cleanup recovery', {
  category: 'unit', reason: 'A pasted client ID must preserve node visibility, exact identity and action-specific recovery.',
}, async test => {
  const operationId = 'cafebabe-03cd-4455-9999-0123456789ab'
  const requestId = '12345678-03cd-4455-9999-0123456789ab'
  const traceId = 'a'.repeat(32)
  const failure = {
    ...telemetryRecord('node-1', traceId, 'operation.failed', '2025-12-30T00:00:10Z', { event: true, status: 'error' }),
    operationId, attributes: { name: 'agent.chrys.bootstrap', action: 'work.bootstrap.create' },
    error: { type: 'Error', message: 'initialize timed out' },
  }
  const cleanup = {
    ...telemetryRecord('node-1', traceId, 'operation.completed', '2025-12-30T00:00:20Z', { event: true }),
    operationId, attributes: { ...failure.attributes, action: 'work.bootstrap.abort' },
  }
  const attention = { ...failure, traceId: 'b'.repeat(32), name: 'collab.icode.attention', attributes: { 'request.id': requestId } }
  const dependency = { name: 'plugin.dependency.call', 'dependency.target': 'adapter' }
  const records: TelemetryRecord[] = [
    failure, cleanup, attention, { ...failure, attributes: dependency }, { ...cleanup, attributes: dependency },
    { ...failure, nodeId: 'hidden' }, { ...failure, nodeId: 'control-ui' },
    { ...failure, operationId: 'other', name: 'unrelated' },
  ]
  const { base, close } = await serveTelemetry(records, ['node-1', 'control-ui'])
  test.after(close)
  const url = base + '/api/evidence/problem-report?diagnosisId='
  const lookup = (id: string) => requestJson<ProblemReport>(url + id)
  const report = await lookup(operationId.toUpperCase())
  assert.deepEqual(report.scope, { fleet: true, diagnosisId: operationId })
  assert.equal(report.total, 3)
  assert.ok(report.items.every(item => item.status === 'open' && item.count === 1 && item.sample.totalSteps === 5))
  assert.deepEqual(report.items[0]!.sample.steps.flatMap(step => step.action ? [step.action] : []), ['work.bootstrap.create', 'work.bootstrap.abort'])
  const byRequest = await lookup(requestId)
  assert.deepEqual(byRequest.items, report.items, 'the job request ID also resolves underlying adapter errors')
  assert.deepEqual(byRequest.executions, report.executions)
  assert.equal(report.evidence?.status, 'errors')
  assert.deepEqual(byRequest.evidence, report.evidence)
  assert.deepEqual(report.evidence.firstFailure, {
    name: 'operation.failed', componentId: 'core', version: '1.0.0', status: 'error',
    endedAt: '2025-12-30T00:00:10.000Z', traceId, action: 'work.bootstrap.create',
  })
  assert.doesNotMatch(JSON.stringify(report.evidence), /request\.id|dependency\.target|hidden|control-ui/)
  assert.deepEqual(report.executions?.map(({ nodeId, operationId, steps }) => [nodeId, operationId, steps.length]), [['node-1', operationId, 5]])
  assert.equal(report.executions![0]!.steps[0]!.error, 'initialize timed out')
  assert.doesNotMatch(JSON.stringify(report.executions), /request\.id|dependency\.target/)
  assert.deepEqual(byRequest.scope, { fleet: true, diagnosisId: requestId })
  const trace = await lookup(traceId.toUpperCase())
  assert.ok(trace.items.some(item => item.name === 'unrelated'))
  assert.ok(trace.items.every(item => item.latestTraceId === traceId && item.nodeIds.join() === 'node-1'))
  const absent = await lookup('0'.repeat(32))
  assert.equal(absent.total, 0)
  assert.deepEqual(absent.evidence, { status: 'not-found' })
  records.push({ ...cleanup, attributes: failure.attributes })
  const retry = await lookup(operationId)
  assert.deepEqual(retry.evidence, report.evidence, 'a later retry must preserve the first failure')
  assert.equal(retry.items.find(item => item.stage === 'agent.chrys.bootstrap')?.status, 'recovered')
  assert.equal(retry.items.find(item => item.stage === 'plugin.dependency.call')?.status, 'open')
  records.push(...Array.from({ length: 15 }, (_, index) => ({ ...cleanup, traceId: index.toString(16).padStart(32, 'a') })))
  records.push({ ...failure, nodeId: 'server' })
  const multiple = await lookup(operationId)
  assert.equal(multiple.executions?.length, 2)
  assert.equal(multiple.executions?.find(entry => entry.nodeId === 'server')?.steps.length, 1)
  assert.equal(multiple.executions?.find(entry => entry.nodeId === 'node-1')?.steps.length, 21)
  assert.ok(multiple.items.every(item => item.sample.steps.length <= 7))
  assert.equal((await lookup(requestId)).executions?.length, 1, 'request cannot follow an operation into a different node')
  for (const invalid of ['', 'partial', operationId.slice(1), operationId + '&diagnosisId=' + requestId, operationId + '&' + windowQuery, operationId + '&nodeId=server']) {
    assert.equal((await fetch(url + invalid)).status, 400)
  }
})

caseTest('problem reports preserve unknown message distinctions, HTTP routes, output ceilings and input overflow', {
  category: 'unit', reason: 'Truncating raw records before grouping could invent recovery or hide affected executions.',
}, async test => {
  const failure = telemetryRecord('server', 't1', 'request', '2026-01-01T00:01:00.000Z', { status: 'error' })
  const records: TelemetryRecord[] = Array.from({ length: 100 }, (_, i) => ({ ...failure, spanId: 'sample-' + i, error: { type: 'Error', message: 'failure ' + i } }))
  for (const [index, route] of ['/a', '/b', '/a'].entries()) records.push({ ...failure, spanId: 'http-' + index, endedAt: '2026-01-01T00:01:10.000Z',
    attributes: { 'http.response.status_code': 503, 'http.route': route } })
  records.push({ ...failure, kind: 'event', name: 'operation.failed', parentSpanId: 'http-0', spanId: 'event',
    attributes: { name: 'request', 'http.route': '/a' } })
  const { base, close } = await serveTelemetry(records)
  test.after(close)
  const url = `${base}/api/evidence/problem-report?${windowQuery}`
  const report = await requestJson<ProblemReport>(url)
  assert.equal(report.total, 102)
  assert.equal(report.items.length, 100)
  assert.equal(report.truncated, true)
  assert.equal(report.items[0].cause, 'HTTP 503')
  assert.deepEqual(report.items.slice(0, 2).map(item => item.count).sort(), [1, 3])
  assert.equal(report.items[0].sample.steps.length, 7)
  records.push(...Array(10_000).fill(failure))
  assert.equal((await fetch(url)).status, 422)
})

caseTest('aggregate supports denominator=spans with RED error rates and exemplarTraceId, and problem-report scopes before the 10k budget', {
  category: 'unit',
  reason: 'Verifies P1 RED span-only aggregation, exemplarTraceId selection, and nodeId/componentId pre-budget filtering on /api/evidence/problem-report.',
}, async test => {
  const errTrace = 'e'.repeat(32)
  const slowTrace = 'b'.repeat(32)
  const fastTrace = 'a'.repeat(32)
  const records: TelemetryRecord[] = [
    { ...telemetryRecord('server', fastTrace, 'http.fast', '2026-01-01T00:00:05.000Z', { durationMs: 20 }), kind: 'span', componentId: 'control-host' },
    { ...telemetryRecord('server', slowTrace, 'http.slow', '2026-01-01T00:00:10.000Z', { durationMs: 400 }), kind: 'span', componentId: 'control-host' },
    { ...telemetryRecord('server', errTrace, 'http.err', '2026-01-01T00:00:15.000Z', { durationMs: 50, status: 'error' }), kind: 'span', componentId: 'control-host' },
    { ...telemetryRecord('server', errTrace, 'operation.failed', '2026-01-01T00:00:16.000Z', { event: true, status: 'error' }), componentId: 'control-host' },
    { ...telemetryRecord('server', errTrace, 'http.request.result', '2026-01-01T00:00:17.000Z', { event: true, status: 'error' }), componentId: 'control-host' },
    { ...telemetryRecord('server', fastTrace, 'operation.completed', '2026-01-01T00:00:18.000Z', { event: true }), componentId: 'control-host' },
    { ...telemetryRecord('server', fastTrace, 'http.ok1', '2026-01-01T00:01:05.000Z', { durationMs: 10 }), kind: 'span', componentId: 'control-host' },
    { ...telemetryRecord('server', slowTrace, 'http.ok2', '2026-01-01T00:01:10.000Z', { durationMs: 250 }), kind: 'span', componentId: 'control-host' },
  ]
  const { base, close } = await serveTelemetry(records, ['node-1'])
  test.after(close)

  const spansAgg = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}&bucketMs=60000&nodeId=server&denominator=spans`)
  assert.equal(spansAgg.denominator, 'spans')
  assert.equal(spansAgg.total, 5, 'events must be excluded from span denominator')
  assert.equal(spansAgg.errors, 1, 'child error events must not inflate span error count')
  assert.equal(spansAgg.errorRate, 0.2)
  assert.equal(spansAgg.buckets[0]?.count, 3)
  assert.equal(spansAgg.buckets[0]?.errors, 1)
  assert.equal(spansAgg.buckets[0]?.exemplarTraceId, errTrace, 'error span trace takes priority as bucket exemplar')
  assert.equal(spansAgg.buckets[1]?.count, 2)
  assert.equal(spansAgg.buckets[1]?.exemplarTraceId, slowTrace, 'slowest ok span trace wins when bucket has no errors')
  assert.equal(spansAgg.buckets[2]?.exemplarTraceId, undefined)
  assert.equal((await fetch(`${base}/api/telemetry/aggregate?${windowQuery}&denominator=bogus`)).status, 400)

  const recAgg = await requestJson<TelemetryAggregateResult>(`${base}/api/telemetry/aggregate?${windowQuery}&bucketMs=60000&nodeId=server`)
  assert.equal(recAgg.denominator, 'records')
  assert.equal(recAgg.total, 8)
  assert.equal(recAgg.buckets[0]?.exemplarTraceId, undefined)

  const noise = telemetryRecord('node-1', '1'.repeat(32), 'noise.op', '2026-01-01T00:00:20.000Z')
  records.push(...Array.from({ length: 10_005 }, (_, i) => ({ ...noise, spanId: `noise-${i}`, componentId: 'noisy-plugin' })))
  const problemList = await requestJson<{ total: number }>(`${base}/api/evidence/problems?${windowQuery}`)
  assert.equal(problemList.total, 3)
  assert.equal((await fetch(`${base}/api/evidence/operations?${windowQuery}`)).status, 422)
  for (const filter of ['status=failed', 'componentId=control-host', 'componentId=control-host&status=failed']) {
    const result = await requestJson<{ total: number }>(`${base}/api/evidence/operations?${windowQuery}&${filter}`)
    assert.ok(result.total > 0, filter)
  }
  const fleet = await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}`)
  assert.equal(fleet.total, 3, 'unrelated successes do not crowd failures out of the report')
  records.push({ ...noise, componentId: 'noisy-plugin', status: 'error' })
  assert.equal((await fetch(`${base}/api/evidence/problem-report?${windowQuery}`)).status, 422, 'affected executions exceed 10k budget')
  assert.equal((await fetch(`${base}/api/evidence/problem-report?${windowQuery}&nodeId=hidden`)).status, 403)
  assert.equal((await fetch(`${base}/api/evidence/problems?${windowQuery}`)).status, 422)
  const filtered = await requestJson<{ total: number }>(`${base}/api/evidence/problems?${windowQuery}&componentId=control-host`)
  assert.ok(filtered.total > 0)
  const scoped = await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}&nodeId=server&componentId=control-host`)
  assert.ok('since' in scoped.scope)
  assert.equal(scoped.scope.fleet, false)
  assert.equal(scoped.scope.nodeId, 'server')
  assert.equal(scoped.scope.componentId, 'control-host')
  assert.equal(scoped.total, 3)
  assert.ok(scoped.items.every(item => item.componentId === 'control-host'))
})

caseTest('operation key overflow rejects outside the storage predicate', {
  category: 'unit', reason: 'A capacity refusal must not signal a failed observation read.',
}, async test => {
  const source = telemetryRecord('server', 'a'.repeat(32), 'read', '2026-01-01T00:00:05.000Z', { status: 'error' })
  let completed = 0
  const { base, close } = await serveTelemetry([], [], undefined, {
    count: 10_002,
    async readEvidence() { throw new Error('unexpected evidence query') },
    async readRecords() { throw new Error('unexpected hot-only query') },
    async readWindow(_window, predicate) {
      for (let i = 0; i < 10_002; i++) predicate?.({ ...source, operationId: String(i) })
      completed++
      return []
    },
  })
  test.after(close)
  assert.equal((await fetch(`${base}/api/evidence/operations?${windowQuery}&status=failed`)).status, 422)
  assert.equal(completed, 1)
})

caseTest('server-only query pushes limit and nodeIds into readWindow while client-node query prunes to node+server in one snapshot', {
  category: 'unit',
  reason: 'Regression test ensuring unwindowed nodeId=server&status=error&limit=N pushes both limit and nodeIds=[server] to storage, while client-node and control-ui queries keep single-snapshot server continuation joining with nodeIds pruning.',
}, async test => {
  const records: TelemetryRecord[] = [
    telemetryRecord('server', 'a'.repeat(32), 'srv.err.1', '2026-01-01T00:00:01.000Z', { status: 'error' }),
    telemetryRecord('server', 'b'.repeat(32), 'srv.err.2', '2026-01-01T00:00:02.000Z', { status: 'error' }),
    telemetryRecord('server', 'c'.repeat(32), 'srv.err.3', '2026-01-01T00:00:03.000Z', { status: 'error' }),
    telemetryRecord('server', 'd'.repeat(32), 'srv.err.4', '2026-01-01T00:00:04.000Z', { status: 'error' }),
    telemetryRecord('node-1', 'e'.repeat(32), 'client.op', '2026-01-01T00:00:05.000Z'),
    telemetryRecord('server', 'e'.repeat(32), 'server.continuation', '2026-01-01T00:00:06.000Z'),
    telemetryRecord('node-2', 'f'.repeat(32), 'other.node.op', '2026-01-01T00:00:07.000Z'),
  ]
  const calls: Array<{ window: TelemetryReadWindow; limit?: number }> = []
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({}),
    visibleNodeIds: () => ['node-1', 'node-2'],
    observation: {
      get count() { return records.length },
      readRecords: async () => records,
      readWindow: async (window: TelemetryReadWindow, predicate: (item: TelemetryRecord) => boolean = () => true, limit?: number) => {
        calls.push({ window, limit })
        const nodeSet = window.nodeIds?.length ? new Set(window.nodeIds) : undefined
        const list = records.filter(record => {
          if (window.status && record.status !== window.status) return false
          if (nodeSet && !nodeSet.has(record.nodeId)) return false
          return predicate(record)
        })
        return limit === undefined ? list : list.slice(-limit)
      },
    },
    requestTelemetry: { observe: { event() {} } },
    now: () => Date.parse('2026-01-01T12:00:00Z'),
  } as unknown as Parameters<typeof createDiagnosticQueryRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'internal server error' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  test.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`

  const srvErr = await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?nodeId=server&status=error&limit=3`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.limit, 4, 'server-only query must push limit+1 down to storage')
  assert.deepEqual(calls[0]?.window.nodeIds, ['server'])
  assert.equal(srvErr.truncated, true)
  assert.deepEqual(srvErr.records.map(record => record.name), ['srv.err.2', 'srv.err.3', 'srv.err.4'])

  const nodeQuery = await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?nodeId=node-1&limit=3`)
  assert.equal(calls.length, 2, 'client-node query must stay a single snapshot read')
  assert.equal(calls[1]?.limit, undefined)
  assert.deepEqual(calls[1]?.window.nodeIds, ['node-1', 'server'])
  assert.deepEqual(nodeQuery.records.map(record => record.name), ['client.op', 'server.continuation'])

  await requestJson<TelemetryQueryResult>(`${base}/api/telemetry/query?nodeId=control-ui&limit=3`)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2]?.window.nodeIds, ['control-ui', 'server'])
})

const demoCatalog = (): FeatureCatalog => {
  const operations = [{ name: 'demo.operation', componentId: 'demo-component', terminal: 'ok' as const, checkpoints: [{ name: 'ready', event: 'demo.ready' }] }]
  const normalized = { actor: 'user' as const, trigger: 'interactive' as const, outcome: 'completed' as const, operations }
  return featureCatalog([{ id: 'demo-feature', paths: [{
    id: featurePathId('demo-feature', normalized),
    sources: [{ file: 'observability/tests/unit/diagnostics/telemetry-query.test.ts', scenario: 'demo' }],
    ...normalized,
  }]}])
}

const demoRecord = (nodeId: string, businessId: string, operationId: string, version: string, startedAt: string, traceId: string,
  status: 'ok' | 'error' = 'ok', message = 'boom'): TelemetryRecord[] => {
  const spanId = (traceId.slice(0, 8) + operationId).replace(/[^a-f0-9]/gi, '').padEnd(16, '0').slice(0, 16)
  const base = { operationId, nodeId, componentId: 'demo-component', version, traceId,
    attributes: { 'business.instance.id': businessId, ...(status === 'error' ? { password: 'pw-secret' } : {}) } }
  return [
    { ...base, kind: 'span', spanId, name: 'demo.operation', status, startedAt,
      endedAt: new Date(Date.parse(startedAt) + 100).toISOString(),
      ...(status === 'error' ? { error: { type: 'Error', message }, attributes: { ...base.attributes, 'error.code': 'E_BOOM' } } : {}) },
    { ...base, kind: 'event', spanId: ((traceId.slice(8, 16) + operationId).replace(/[^a-f0-9]/gi, '').padEnd(16, '0').slice(0, 16)),
      parentSpanId: spanId, name: 'demo.ready', status: 'ok', startedAt, endedAt: startedAt },
  ]
}

caseTest('problem impact deduplicates business instances, computes feature and node ratios and exposes version samples', {
  category: 'unit', reason: 'Business impact is counted once per instance and node/feature ratios use the visible window participants.',
}, async test => {
  const catalog = demoCatalog()
  const records = [
    ...demoRecord('node-1', 'biz-1', 'op-1', '2.0.0', '2026-01-01T00:00:10.000Z', '1'.repeat(32)),
    ...demoRecord('node-2', 'biz-2', 'op-2', '2.0.0', '2026-01-01T00:00:11.000Z', '2'.repeat(32)),
    ...demoRecord('node-3', 'biz-3', 'op-3', '1.0.0', '2026-01-01T00:00:12.000Z', '3'.repeat(32)),
    ...demoRecord('node-1', 'biz-1', 'op-err-1', '1.0.0', '2026-01-01T00:00:20.000Z', '4'.repeat(32), 'error'),
    ...demoRecord('node-2', 'biz-2', 'op-err-2', '2.0.0', '2026-01-01T00:00:30.000Z', '5'.repeat(32), 'error'),
  ]
  const { base, close } = await serveTelemetry(records, ['node-1', 'node-2', 'node-3'], undefined, undefined, catalog)
  test.after(close)
  const report = await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}`)
  assert.equal(report.items.length, 1)
  const problem = report.items[0]!
  assert.equal(problem.count, 2)
  assert.equal(problem.lifecycle, 'ongoing')
  assert.equal(problem.status, 'open')
  assert.equal(problem.impact.affectedBusinessInstances, 2)
  assert.equal(problem.impact.affectedNodes, 2)
  assert.equal(problem.impact.participatingNodes, 3)
  assert.equal(problem.impact.nodeRatio, 2 / 3)
  assert.deepEqual(problem.impact.features, [{ featureId: 'demo-feature', affectedBusinessInstances: 2, observedBusinessInstances: 3, failureRatio: 2 / 3 }])
  assert.deepEqual(problem.impact.firstSeenVersion, { componentId: 'demo-component', version: '1.0.0' })
  assert.deepEqual(problem.impact.versions.map(entry => [entry.version, entry.affectedBusinessInstances, entry.latest.traceId]),
    [['1.0.0', 1, '4'.repeat(32)], ['2.0.0', 1, '5'.repeat(32)]])
  const list = await requestJson<{ items: Array<{ impact: { affectedBusinessInstances: number; nodeRatio: number | null } }> }>(
    `${base}/api/evidence/problems?${windowQuery}`,)
  assert.equal(list.items[0]?.impact.affectedBusinessInstances, 2)
  assert.equal(list.items[0]?.impact.nodeRatio, 2 / 3)
  const scopedReport = await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}&nodeId=node-1`)
  assert.equal(scopedReport.items.length, 1)
  assert.equal(scopedReport.items[0]?.impact.affectedNodes, 1)
  assert.equal(scopedReport.items[0]?.impact.participatingNodes, 3)
  assert.equal(scopedReport.items[0]?.impact.nodeRatio, 1 / 3)
  assert.deepEqual(scopedReport.items[0]?.impact.features, [{ featureId: 'demo-feature', affectedBusinessInstances: 1, observedBusinessInstances: 3, failureRatio: 1 / 3 }])
  const scopedList = await requestJson<{ items: Array<{ impact: { nodeRatio: number | null; participatingNodes: number | null } }> }>(
    `${base}/api/evidence/problems?${windowQuery}&nodeId=node-1`,)
  assert.equal(scopedList.items[0]?.impact.participatingNodes, 3)
  assert.equal(scopedList.items[0]?.impact.nodeRatio, 1 / 3)
})

caseTest('one business failure with ten error records still counts one affected business instance', {
  category: 'unit', reason: 'Business impact must deduplicate records and executions from one affected instance.',
}, async test => {
  const records: TelemetryRecord[] = Array.from({ length: 10 }, (_, index) => ({
    kind: 'span', nodeId: 'node-1', componentId: 'demo-component', version: '1.0.0', name: 'demo.operation',
    operationId: 'login-failed', traceId: (index + 1).toString(16).padStart(32, 'a'), spanId: index.toString(16).padStart(16, '0'),
    startedAt: '2026-01-01T00:00:10.000Z', endedAt: '2026-01-01T00:00:11.000Z', status: 'error',
    attributes: { 'business.instance.id': 'login-biz', 'error.code': 'E_LOGIN' }, error: { type: 'Error', message: 'login failed' },
  }))
  const { base, close } = await serveTelemetry(records)
  test.after(close)
  const list = await requestJson<{ items: Array<{ count: number; impact: { affectedBusinessInstances: number; affectedNodes: number } }> }>(
    `${base}/api/evidence/problems?${windowQuery}`)
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0]!.count, 10)
  assert.equal(list.items[0]!.impact.affectedBusinessInstances, 1)
  assert.equal(list.items[0]!.impact.affectedNodes, 1)
})

caseTest('problem lifecycle distinguishes new, ongoing, recovered and recurrence from explicit execution evidence', {
  category: 'unit', reason: 'Recovery and recurrence must come from matching execution evidence, not the absence of new errors.',
}, async test => {
  const failure = (operationId: string, traceId: string, startedAt: string): TelemetryRecord => ({
    kind: 'span', nodeId: 'node-1', componentId: 'demo-component', version: '1.0.0', name: 'demo.failure',
    operationId, traceId, spanId: operationId.padEnd(16, '0').slice(0, 16), startedAt,
    endedAt: new Date(Date.parse(startedAt) + 500).toISOString(), status: 'error', error: { type: 'Error', message: 'boom' },
  })
  const recovery = (operationId: string, traceId: string, startedAt: string): TelemetryRecord => ({
    kind: 'event', nodeId: 'node-1', componentId: 'demo-component', version: '1.0.0', name: 'operation.completed',
    operationId, traceId, spanId: 'b'.repeat(16), startedAt, endedAt: startedAt, status: 'ok',
    attributes: { name: 'demo.failure' },
  })
  const recovered = [failure('op-r', '1'.repeat(32), '2026-01-01T00:00:10.000Z'), recovery('op-r', '1'.repeat(32), '2026-01-01T00:00:12.000Z')]
  const query = async (records: TelemetryRecord[]) => {
    const { base, close } = await serveTelemetry(records)
    try { return (await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}`)).items[0]! }
    finally { await close() }
  }
  const newProblem = await query([failure('op-new', '2'.repeat(32), '2026-01-01T00:00:10.000Z')])
  assert.equal(newProblem.lifecycle, 'new')
  assert.equal(newProblem.status, 'open')
  assert.equal(newProblem.outcomes.unconfirmed, 1)
  const recoveredProblem = await query(recovered)
  assert.equal(recoveredProblem.lifecycle, 'recovered')
  assert.equal(recoveredProblem.status, 'recovered')
  assert.equal(recoveredProblem.impact.recoveredAt, '2026-01-01T00:00:12.000Z')
  assert.equal(recoveredProblem.impact.recurrenceCount, 0)
  const recurrent = await query([...recovered, failure('op-again', '3'.repeat(32), '2026-01-01T00:00:20.000Z')])
  assert.equal(recurrent.lifecycle, 'recurrence')
  assert.equal(recurrent.status, 'open')
  assert.equal(recurrent.impact.recurrenceCount, 1)
  assert.equal(recurrent.impact.recoveredAt, '2026-01-01T00:00:12.000Z')
  const ongoing = await query([failure('op-a', '4'.repeat(32), '2026-01-01T00:00:10.000Z'), failure('op-b', '5'.repeat(32), '2026-01-01T00:00:20.000Z')])
  assert.equal(ongoing.lifecycle, 'ongoing')
})

caseTest('diagnostic package exports redacted structured evidence and rejects missing or invisible problems', {
  category: 'unit', reason: 'The export bundle must connect problem, business instances, timeline, traces and snapshots without leaking secrets.',
}, async test => {
  const catalog = demoCatalog()
  const errorTrace = '4'.repeat(32)
  const records = [
    ...demoRecord('node-1', 'biz-1', 'op-1', '2.0.0', '2026-01-01T00:00:10.000Z', '1'.repeat(32)),
    ...demoRecord('node-1', 'biz-1', 'op-err-1', '1.0.0', '2026-01-01T00:00:20.000Z', errorTrace, 'error', 'token=top-secret private prompt body'),
    { kind: 'snapshot' as const, nodeId: 'node-1', componentId: 'demo-component', version: '1.0.0', name: 'diagnostic.snapshot',
      operationId: 'op-err-1', traceId: errorTrace, spanId: 'c'.repeat(16), startedAt: '2026-01-01T00:00:20.100Z',
      endedAt: '2026-01-01T00:00:20.200Z', status: 'ok' as const, attributes: { password: 'pw-secret' } },
  ]
  const { base, close } = await serveTelemetry(records, ['node-1'], undefined, undefined, catalog)
  test.after(close)
  const report = await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}`)
  const fingerprint = report.items[0]!.fingerprint
  const response = await fetch(`${base}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&${windowQuery}`)
  assert.equal(response.status, 200)
  const value = await response.json() as DiagnosticPackage
  assert.equal(value.schemaVersion, 1)
  assert.equal(value.problem.fingerprint, fingerprint)
  assert.equal(value.problem.lifecycle, 'new')
  assert.equal(value.problem.impact.features[0]?.featureId, 'demo-feature')
  assert.equal(value.businessInstances.length, 1)
  assert.equal(value.businessInstances[0]?.businessId, 'biz-1')
  assert.deepEqual(value.businessInstances[0]?.operationIds.sort(), ['op-1', 'op-err-1'])
  assert.equal(value.firstFailure?.traceId, errorTrace)
  assert.equal(value.timeline.length, 2)
  assert.deepEqual(value.timeline.map(step => [step.name, step.status]), [['demo.ready', 'ok'], ['demo.operation', 'error']])
  assert.deepEqual(value.traces, [errorTrace])
  assert.equal(value.snapshots.count, 1)
  assert.equal(value.snapshots.items.length, 1)
  assert.equal(value.logs.included, false)
  assert.ok(value.evidenceGaps.some(gap => gap.includes('未确认')))
  const text = JSON.stringify(value)
  assert.doesNotMatch(text, /pw-secret|top-secret|private prompt body/)
  assert.match(text, /\[REDACTED\]/)
  const exact = await fetch(`${base}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&diagnosisId=${errorTrace}`)
  assert.equal(exact.status, 200)
  assert.equal((await fetch(`${base}/api/evidence/diagnostic-package?fingerprint=${'0'.repeat(64)}&${windowQuery}`)).status, 404)
  assert.equal((await fetch(`${base}/api/evidence/diagnostic-package?fingerprint=bad&${windowQuery}`)).status, 400)
  assert.equal((await fetch(`${base}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&${windowQuery}&nodeId=hidden`)).status, 403)
  assert.equal((await fetch(`${base}/api/evidence/diagnostic-package?fingerprint=${fingerprint}`)).status, 400)
})

caseTest('diagnostic package reuses full-window records when unscoped and preserves scoped ratio context', {
  category: 'unit', reason: 'Unscoped package exports already read the full visible window and must not pay a redundant third full-window scan.',
}, async test => {
  const catalog = demoCatalog()
  const errorTrace = '5'.repeat(32)
  const records = [
    ...demoRecord('node-1', 'biz-1', 'op-1', '1.0.0', '2026-01-01T00:00:10.000Z', '1'.repeat(32)),
    ...demoRecord('node-2', 'biz-2', 'op-2', '1.0.0', '2026-01-01T00:00:20.000Z', errorTrace, 'error', 'boom'),
  ]
  const windows: TelemetryReadWindow[] = []
  const reader: ObservationRecordReader = {
    get count() { return records.length },
    readWindow: async (window, predicate = () => true, limit) => {
      windows.push(window)
      const matched = records.filter(predicate)
      return limit === undefined ? matched : matched.slice(-limit)
    },
    readRecords: async (predicate = () => true, limit) => {
      const matched = records.filter(predicate)
      return limit === undefined ? matched : matched.slice(-limit)
    },
    readEvidence: async (predicate = () => true) => ({ available: true, records: records.filter(predicate) }),
  }
  const { base, close } = await serveTelemetry(records, ['node-1', 'node-2'], undefined, reader, catalog)
  test.after(close)
  const report = await requestJson<ProblemReport>(`${base}/api/evidence/problem-report?${windowQuery}`)
  const fingerprint = report.items[0]!.fingerprint

  windows.length = 0
  const unscoped = await requestJson<DiagnosticPackage>(`${base}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&${windowQuery}`)
  assert.equal(windows.length, 2, 'unscoped diagnostic package should read only all + error streams without a third full-window scan')
  assert.equal(unscoped.problem.impact.features[0]?.featureId, 'demo-feature')
  assert.equal(unscoped.problem.impact.nodeRatio, 0.5)

  windows.length = 0
  const scoped = await requestJson<DiagnosticPackage>(`${base}/api/evidence/diagnostic-package?fingerprint=${fingerprint}&${windowQuery}&nodeId=node-2`)
  assert.equal(windows.length, 3, 'node-scoped diagnostic package still reads full window context for fleet-wide ratios')
  assert.deepEqual(windows[0]?.nodeIds, ['node-2'])
  assert.equal(scoped.problem.impact.nodeRatio, 0.5)
})
