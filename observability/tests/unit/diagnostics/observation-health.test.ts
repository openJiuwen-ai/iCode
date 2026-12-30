// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { featureCatalog } from '../../../diagnostics/src/feature-analysis.js'
import { buildObservationHealth, summarizeBusinessConfirmation } from '../../../diagnostics/src/observation-health.js'
import { createDiagnosticQueryRoutes } from '../../../diagnostics/src/routes/queries.js'
import { createObservationHealthRoute } from '../../../diagnostics/src/routes/observation-health.js'
import type { FeatureHistoryResult } from '../../../diagnostics/contracts/history.js'
import type { ObservationHealthInputs } from '../../../diagnostics/src/observation-health.js'
import type { ObservationRecordReader, TelemetryRecord } from '../../../telemetry/contracts/evidence.js'

const instant = '2026-12-17T12:00:00.000Z'
const outcomes = { completed: 1, failed: 1, recovered: 0, pending: 0, unmatched: 0 }
const scores = { observed: 2, confirmed: 2, outcomes, completionRate: 0.5, confirmationRate: 1 }
const durationMs = { p50: 1_000, p95: 2_000, max: 2_500, average: 1_500, samples: 2 }
const evidence = { rawOldestAt: '2026-12-17T11:00:00.000Z', rawNewestAt: instant, historyOnlyBefore: '2026-12-17T11:00:00.000Z' }
const completeness = { status: 'projected-history' as const, reason: 'projected', gaps: [] }
const historyResult = (overrides: Partial<FeatureHistoryResult> = {}): FeatureHistoryResult => ({
  resolution: '5m', bucketWidthMs: 300_000, windowStart: instant, windowEnd: '2026-12-17T12:05:00.000Z', generatedAt: instant,
  scope: {}, rows: [{ start: instant, end: '2026-12-17T12:05:00.000Z', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
    ...scores, durationMs, evidence: 'retained' }], evidence, completeness, ...overrides,
})

caseTest('observation health aggregates business confirmation and reports explicit collection issues', {
  category: 'unit', reason: 'The health view must distinguish normal business results from broken collection and low-confirmation evidence.',
}, () => {
  const confirmation = summarizeBusinessConfirmation(historyResult())
  assert.equal(confirmation.available, true)
  if (!confirmation.available) return
  assert.equal(confirmation.observed, 2)
  assert.equal(confirmation.confirmed, 2)
  assert.equal(confirmation.confirmationRate, 1)
  assert.equal(confirmation.features[0]?.featureId, 'feature-x')
  assert.equal(confirmation.features[0]?.completionRate, 0.5)
  const low = summarizeBusinessConfirmation(historyResult({
    rows: [{
      start: instant, end: '2026-12-17T12:05:00.000Z', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
      observed: 100, confirmed: 10, outcomes: { completed: 10, failed: 0, recovered: 0, pending: 90, unmatched: 0 },
      completionRate: 1, confirmationRate: 0.1, durationMs, evidence: 'retained',
    }],
  }))
  assert.equal(low.available, true)
  if (low.available) assert.equal(low.completionRate, 1)
  const inputs = (): ObservationHealthInputs => ({
    nowMs: Date.parse(instant),
    telemetry: { enabled: true, queued: 3, inFlight: 1, dropped: 2, failed: 1, timedOut: 0, invalid: 0, delivered: 5, closed: false },
    observationStorage: { startedAt: instant, lastReceivedAt: instant, lastSavedAt: instant, queued: 2, queuedBytes: 512, dropped: 4, evicted: 1,
      evictedImportant: 1, duplicates: 0, saveFailures: 1, restoreFailures: 0, cleanupFailures: 0, readFailures: 0, evidenceGap: true, stored: 10 },
    archive: { enabled: true, maxBytes: 1024, retentionHours: 72, errorsRetentionHours: 168, compressedBytes: 512, chunkCount: 1, errorChunkCount: 0,
      bufferedRecords: 0, bufferedBytes: 0, archivedRecords: 10, droppedRecords: 1, prunedChunks: 1, prunedBytes: 128, flushFailures: 1, readFailures: 0,
      oldestAt: instant, allOldestAt: instant, newestAt: instant, lastFlushedAt: instant, lastError: null },
    nodeOtlpIngress: { accepted: 10, limited: 1, missing: 1, unknown: 0, revoked: 1 },
    queryLimits: { budgetRejected: 1, busy: 1, lastRejectedAt: instant, lastReason: 'capacity' },
    history: { available: false, refreshedAt: null, rawOldestAt: null, rawNewestAt: null, gaps: [], unavailableReason: 'corrupt history' },
    businessConfirmation: low,
    service: { configured: true, dropped: 1, writeFailures: 1, lastError: null },
  })
  const view = buildObservationHealth(inputs())
  assert.equal(view.archive?.usageRatio, 0.5)
  assert.equal(view.latestEvidenceAt, instant)
  assert.equal(view.nodeOtlpIngress.rejected, 2)
  assert.equal(view.issues.find(issue => issue.code === 'history-unavailable')?.severity, 'critical')
  const withDelivery = buildObservationHealth({
    ...inputs(),
    alertDelivery: { enabled: true, delivered: 2, failed: 1, dropped: 0, lastError: 'alert webhook responded 503', lastAttemptAt: instant, lastDeliveredAt: instant },
  })
  assert.equal(withDelivery.alertDelivery?.failed, 1)
  assert.equal(withDelivery.issues.find(issue => issue.code === 'alert-delivery-failed')?.severity, 'warning')
  for (const code of ['evidence-gap', 'storage-failures', 'observation-dropped', 'telemetry-drops', 'otlp-rejected', 'query-limit', 'low-confirmation', 'service-telemetry', 'archive-dropped', 'archive-flush-failed'] as const) {
    assert.ok(view.issues.some(issue => issue.code === code), `missing health issue: ${code}`)
  }
  const clean = buildObservationHealth({
    ...inputs(),
    telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 1, closed: false },
    observationStorage: { startedAt: instant, lastReceivedAt: null, lastSavedAt: null, queued: 0, queuedBytes: 0, dropped: 0, evicted: 0,
      evictedImportant: 0, duplicates: 0, saveFailures: 0, restoreFailures: 0, cleanupFailures: 0, readFailures: 0, evidenceGap: false, stored: 0 },
    archive: { enabled: true, maxBytes: 1024, retentionHours: 72, errorsRetentionHours: 168, compressedBytes: 0, chunkCount: 0, errorChunkCount: 0,
      bufferedRecords: 0, bufferedBytes: 0, archivedRecords: 0, droppedRecords: 0, prunedChunks: 0, prunedBytes: 0, flushFailures: 0, readFailures: 0,
      oldestAt: null, allOldestAt: null, newestAt: null, lastFlushedAt: null, lastError: null },
    nodeOtlpIngress: { accepted: 1, limited: 0, missing: 0, unknown: 0, revoked: 0 },
    queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
    history: { available: true, refreshedAt: instant, rawOldestAt: instant, rawNewestAt: instant, gaps: [] },
    businessConfirmation: { available: true, windowStart: instant, windowEnd: instant, resolution: '5m', ...scores, features: [], evidence, completeness },
    service: { configured: false },
  })
  assert.deepEqual(clean.issues, [])
  const assessHandoff = (archivedImportant: number, expiredImportant = 0) => buildObservationHealth({
    ...inputs(),
    observationStorage: { ...clean.observationStorage, evicted: 3, evictedImportant: 3, archivedImportant, expiredImportant },
  }).issues.some(issue => issue.code === 'observation-dropped')
  assert.equal(assessHandoff(3), false)
  assert.equal(assessHandoff(2), true)
  assert.equal(assessHandoff(4), true)
  assert.equal(assessHandoff(1, 2), false)
  assert.equal(assessHandoff(1, 1), true)
  assert.equal(assessHandoff(2, 2), true)
  assert.equal(assessHandoff(3, -1), true)
})

caseTest('diagnostic routes report query budget rejections through the health callback', {
  category: 'unit', reason: 'The observation health view must count capacity rejections without changing the HTTP error contract.',
}, async () => {
  const record = (index: number): TelemetryRecord => ({
    kind: 'span', traceId: (index + 1).toString(16).padStart(32, '0'), spanId: 'a'.repeat(16), name: `span-${index}`,
    startedAt: instant, endedAt: instant, status: 'ok', nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
  })
  const records = Array.from({ length: 10_001 }, (_, index) => record(index))
  const observation: ObservationRecordReader = {
    count: records.length,
    readRecords: async (predicate = () => true) => records.filter(predicate),
    readWindow: async (_window, predicate = () => true) => records.filter(predicate),
    readEvidence: async (predicate = () => true) => ({ available: true, records: records.filter(predicate) }),
  }
  const rejected: Array<{ status: number; reason: string }> = []
  const routes = createDiagnosticQueryRoutes({
    sessionForAdmin: async () => ({}), visibleNodeIds: () => ['node-1'], observation,
    requestTelemetry: { observe: { event() {} } }, featureCatalog: featureCatalog([]), now: () => Date.parse(instant),
    onQueryRejected: (event: { status: number; reason: string }) => rejected.push(event),
  } as unknown as Parameters<typeof createDiagnosticQueryRoutes>[0])
  const server = createServer((request, response) => {
    void routes(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'internal server error' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const response = await fetch(`http://127.0.0.1:${address.port}/api/evidence/operations?since=2026-12-17T11:00:00Z&until=2026-12-17T12:05:00Z`)
    assert.equal(response.status, 422)
    assert.deepEqual(rejected, [{ status: 422, reason: '相关观测记录超过 10000 条，请缩小查询范围' }])
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('observation health route acknowledges an active evidence gap without clearing storage failures silently', {
  category: 'unit', reason: 'Administrators need an explicit, audited acknowledgement path for durable evidence gaps; repeated acknowledgement must fail explicitly.',
}, async () => {
  let gapSince: string | null = instant
  const acknowledged: unknown[] = []
  const storage = () => ({
    startedAt: instant, lastReceivedAt: instant, lastSavedAt: instant, queued: 0, queuedBytes: 0, dropped: 0, evicted: 0,
    evictedImportant: 0, duplicates: 0, saveFailures: 0, restoreFailures: 0, cleanupFailures: 0, readFailures: 0,
    evidenceGap: gapSince !== null, evidenceGapSince: gapSince, stored: 0,
  })
  const route = createObservationHealthRoute({
    sessionForAdmin: async () => ({ userId: 'admin' } as never),
    authorizeWrite: async () => ({ userId: 'admin' } as never),
    now: () => Date.parse(instant),
    requestTelemetry: { observe: { event() {} } } as never,
    telemetry: () => ({ enabled: false, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 0, closed: false }),
    observationStorage: storage,
    archive: () => null,
    nodeOtlpIngress: () => ({ accepted: 0, limited: 0, missing: 0, unknown: 0, revoked: 0 }),
    queryLimits: () => ({ budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null }),
    acknowledgeEvidenceGap: async () => {
      if (gapSince === null) return null
      gapSince = null
      return instant
    },
    onGapAcknowledged: event => { acknowledged.push(event) },
  })
  const server = createServer((request, response) => {
    void route(request, response, new URL(request.url!, 'http://localhost')).catch(error => {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'internal server error' }))
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    const before = await (await fetch(`${base}/api/diagnostics/observation-health`)).json() as { issues: Array<{ code: string; summary: string }> }
    assert.ok(before.issues.some(issue => issue.code === 'evidence-gap' && issue.summary.includes(instant)))
    const first = await fetch(`${base}/api/diagnostics/observation-health/evidence-gap/acknowledge`, { method: 'POST' })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { acknowledgedAt: instant })
    assert.equal(acknowledged.length, 1)
    const repeat = await fetch(`${base}/api/diagnostics/observation-health/evidence-gap/acknowledge`, { method: 'POST' })
    assert.equal(repeat.status, 409)
    assert.deepEqual(await repeat.json(), { error: 'no active evidence gap' })
    const after = await (await fetch(`${base}/api/diagnostics/observation-health`)).json() as { issues: Array<{ code: string }>; observationStorage: { evidenceGap: boolean; evidenceGapSince: string | null } }
    assert.equal(after.issues.some(issue => issue.code === 'evidence-gap'), false)
    assert.equal(after.observationStorage.evidenceGap, false)
    assert.equal(after.observationStorage.evidenceGapSince, null)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
