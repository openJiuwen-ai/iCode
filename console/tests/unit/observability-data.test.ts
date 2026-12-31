// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../engineering/testing/flow-test.js'
import {
  readFeatureHistory, readObservationHealth, readVersionComparison, readVersionQuality,
} from '../../src/ui/data/observability.js'
import { observationHealthIssueCodes } from '../../../observability/diagnostics/contracts/observation-health.js'

const session = (payload: unknown) => ({ request: async <T>() => payload as T })
const signal = new AbortController().signal
const instant = '2026-12-17T12:00:00.000Z'
const outcomes = { completed: 1, failed: 1, recovered: 0, pending: 0, unmatched: 0 }
const scores = { observed: 2, confirmed: 2, outcomes, completionRate: 0.5, confirmationRate: 1 }
const durationMs = { p50: 1_000, p95: 2_000, max: 2_500, average: 1_500, samples: 2 }
const evidence = { rawOldestAt: '2026-12-17T11:00:00.000Z', rawNewestAt: instant, historyOnlyBefore: '2026-12-17T11:00:00.000Z' }
const completeness = {
  status: 'projected-history', reason: 'projected',
  gaps: [] as Array<{ resolution: string; start: string; end: string; reason: string }>,
}

const historyResult = () => ({
  resolution: '5m', bucketWidthMs: 300_000, windowStart: instant, windowEnd: '2026-12-17T12:05:00.000Z', generatedAt: instant,
  scope: { featureId: 'feature-x' }, rows: [{ start: instant, end: '2026-12-17T12:05:00.000Z', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
    ...scores, durationMs, evidence: 'retained' }], evidence, completeness,
})

const comparisonResult = () => ({
  windowStart: instant, windowEnd: '2026-12-17T12:05:00.000Z', generatedAt: instant,
  baselineVersion: '1.0.0', candidateVersion: '1.1.0', scope: {}, thresholds: { minSample: 50, confirmationRate: 0.95 },
  rows: [{
    featureId: 'feature-x', componentId: 'client-core',
    baseline: { version: '1.0.0', ...scores, durationMs },
    candidate: { version: '1.1.0', ...scores, durationMs },
    completionRateDelta: 0, confirmationRateDelta: 0, durationP95DeltaMs: 0, durationP95Ratio: 1,
    comparable: false, warnings: ['baseline-sample-insufficient', 'candidate-sample-insufficient'], newInCandidate: false, evidence: 'retained',
  }],
  evidence, completeness,
})

const healthResult = () => ({
  observedAt: instant, startedAt: instant,
  telemetry: { enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 2, closed: false },
  observationStorage: { startedAt: instant, lastReceivedAt: instant, lastSavedAt: instant, queued: 0, queuedBytes: 0, dropped: 0, evicted: 0,
    evictedImportant: 0, duplicates: 0, saveFailures: 0, restoreFailures: 0, cleanupFailures: 0, readFailures: 0, evidenceGap: false, stored: 2 },
  archive: { enabled: true, maxBytes: 1024, retentionHours: 72, errorsRetentionHours: 168, compressedBytes: 0, chunkCount: 0,
    errorChunkCount: 0, bufferedRecords: 0, bufferedBytes: 0, archivedRecords: 0, droppedRecords: 0, prunedChunks: 0, prunedBytes: 0,
    flushFailures: 0, readFailures: 0, oldestAt: null, allOldestAt: null, newestAt: null, lastFlushedAt: null, lastError: null, usageRatio: 0 },
  nodeOtlpIngress: { accepted: 2, limited: 0, rejected: 0, missing: 0, unknown: 0, revoked: 0 },
  queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
  history: { available: true, refreshedAt: instant, rawOldestAt: instant, rawNewestAt: instant, gaps: [] },
  latestEvidenceAt: instant,
  businessConfirmation: { available: true, windowStart: instant, windowEnd: instant, resolution: '5m', ...scores,
    features: [{ featureId: 'feature-x', ...scores }], evidence, completeness },
  service: { configured: false },
  issues: [{ code: 'low-confirmation', severity: 'warning', summary: '确认率低' }],
})

caseTest('observability data adapters accept the server contracts and reject misleading projections', {
  category: 'unit', reason: 'The control UI must not render history or health values that do not satisfy the server contract.',
}, async () => {
  assert.equal((await readFeatureHistory(session(historyResult()), { since: instant, until: '2026-12-17T12:05:00.000Z' }, signal)).rows.length, 1)
  const backfilling = historyResult()
  backfilling.completeness = { status: 'projected-history', reason: 'backfilling', gaps: [
    { resolution: '5m', start: instant, end: '2026-12-17T12:05:00.000Z', reason: 'backfill-pending' },
  ] }
  assert.equal((await readFeatureHistory(session(backfilling), { since: instant, until: '2026-12-17T12:05:00.000Z' }, signal)).completeness.gaps[0]?.reason, 'backfill-pending')
  const unknownGap = historyResult()
  unknownGap.completeness = { status: 'projected-history', reason: 'gap', gaps: [
    { resolution: '5m', start: instant, end: '2026-12-17T12:05:00.000Z', reason: 'made-up' },
  ] }
  await assert.rejects(() => readFeatureHistory(session(unknownGap), { since: instant, until: '2026-12-17T12:05:00.000Z' }, signal), /历史统计结果格式不符/)
  const dishonest = historyResult()
  dishonest.rows[0]!.completionRate = 1
  await assert.rejects(() => readFeatureHistory(session(dishonest), { since: instant, until: '2026-12-17T12:05:00.000Z' }, signal), /历史统计结果格式不符/)
  assert.equal((await readVersionQuality(session({ ...historyResult(), scope: {}, versions: [{ featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
    ...scores, durationMs, firstObservedAt: instant, lastObservedAt: instant, evidence: 'retained' }] }), { since: instant, until: '2026-12-17T12:05:00.000Z' }, signal)).versions.length, 1)
  assert.equal((await readVersionComparison(session(comparisonResult()), { since: instant, until: '2026-12-17T12:05:00.000Z', baselineVersion: '1.0.0', candidateVersion: '1.1.0' }, signal)).rows.length, 1)
  const unknownWarning = comparisonResult()
  unknownWarning.rows[0]!.warnings = ['unknown-warning' as never]
  await assert.rejects(() => readVersionComparison(session(unknownWarning), { since: instant, until: '2026-12-17T12:05:00.000Z', baselineVersion: '1.0.0', candidateVersion: '1.1.0' }, signal), /版本对比结果格式不符/)
  assert.equal((await readObservationHealth(session(healthResult()), signal)).issues[0]?.code, 'low-confirmation')
  const badIssue = healthResult()
  badIssue.issues[0]!.code = 'made-up'
  await assert.rejects(() => readObservationHealth(session(badIssue), signal), /观测健康结果格式不符/)
  assert.ok(observationHealthIssueCodes.includes('alert-delivery-failed'))
  for (const code of observationHealthIssueCodes) {
    const result = healthResult()
    result.issues[0]!.code = code
    assert.equal((await readObservationHealth(session(result), signal)).issues[0]?.code, code)
  }
})
