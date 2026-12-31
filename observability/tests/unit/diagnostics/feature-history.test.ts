// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { holdTimeout } from '../../../../engineering/testing/async.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import type { FeatureOutcome } from '../../../diagnostics/contracts/feature-summary.js'
import { analyzeBusinessInstances, featureCatalog, featurePathId, type FeatureCatalog, type FeaturePathContract } from '../../../diagnostics/src/feature-analysis.js'
import {
  addHistoryContribution, checkedStoredHistoryRow, emptyStoredHistoryRow, featureHistoryContributions,
  featureHistoryRowMetrics, historyBucketMs, historyDimensionKey, historyDurationBin, historyDurationBinLimit,
  historyRowsForContributions, removeHistoryContribution,
  type StoredFeatureHistoryRow,
} from '../../../diagnostics/src/history.js'
import {
  checkedHistoryState, createFeatureHistoryStore, historyResolutionForWindow, openFeatureHistoryStore,
} from '../../../diagnostics/src/history-store.js'
import { FeatureHistoryProjection, joinBusinessState, openFeatureHistoryProjection, type BusinessConclusionState } from '../../../diagnostics/src/history-projection.js'
import {
  boundWorkQueue, classifyReadFailure, insertWorkInterval, resolveOwnedBuckets, takeBackgroundWork,
} from '../../../diagnostics/src/history-plan.js'
import { openObservationArchive } from '../../../telemetry/src/observation-archive.js'
import type { ObservationRecordReader } from '../../../telemetry/contracts/evidence.js'
import { controlBrowserObservationNodeId, type TelemetryRecord } from '../../../telemetry/contracts/evidence.js'

const baseMs = Date.parse('2026-12-17T12:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const bucket5m = (ms: number) => Math.floor(ms / historyBucketMs['5m']) * historyBucketMs['5m']

const completedPath: FeaturePathContract = (() => {
  const normalized = {
    actor: 'user' as const, trigger: 'interactive' as const, outcome: 'completed' as const,
    operations: [{ name: 'feature.root', componentId: 'client-core', terminal: 'ok' as const, checkpoints: [{ name: 'accepted', event: 'root.accepted' }] }],
  }
  return { id: featurePathId('feature-x', normalized), sources: [{ file: 'observability/tests/unit/diagnostics/feature-history.test.ts', scenario: 'completed' }], ...normalized }
})()
const failedPath: FeaturePathContract = (() => {
  const normalized = {
    actor: 'user' as const, trigger: 'interactive' as const, outcome: 'failed' as const,
    operations: [{ name: 'feature.root', componentId: 'client-core', terminal: 'error' as const, checkpoints: [{ name: 'failed', event: 'root.failed' }] }],
  }
  return { id: featurePathId('feature-x', normalized), sources: [{ file: 'observability/tests/unit/diagnostics/feature-history.test.ts', scenario: 'failed' }], ...normalized }
})()
const catalog: FeatureCatalog = featureCatalog([{ id: 'feature-x', paths: [completedPath, failedPath] }])

function businessRecords(options: {
  plan: string, offsetMs: number, trace: string, span: string, outcome: 'completed' | 'failed' | 'pending' | 'unmatched',
  componentId?: string, version?: string, durationMs?: number, nodeId?: string,
}): TelemetryRecord[] {
  const componentId = options.componentId ?? 'client-core', version = options.version ?? '1.0.0'
  const startedAt = iso(baseMs + options.offsetMs)
  const endedAt = iso(baseMs + options.offsetMs + (options.durationMs ?? 1_000))
  const base = {
    operationId: options.plan, traceId: options.trace.repeat(32), spanId: options.span.repeat(16),
    nodeId: options.nodeId ?? 'node-1', componentId, version, attributes: { 'update.plan_id': options.plan },
  }
  if (options.outcome === 'pending') {
    return [{
      ...base, kind: 'event', name: 'operation.started', status: 'ok', startedAt, endedAt: startedAt,
      attributes: { ...base.attributes, name: 'feature.root' },
    }]
  }
  const status = options.outcome === 'failed' ? 'error' : 'ok'
  const span: TelemetryRecord = { ...base, kind: 'span', name: 'feature.root', status, startedAt, endedAt }
  if (options.outcome === 'unmatched') return [span]
  const point: TelemetryRecord = {
    ...base, kind: 'event', parentSpanId: options.span.repeat(16),
    name: options.outcome === 'failed' ? 'root.failed' : 'root.accepted',
    status: options.outcome === 'failed' ? 'error' : 'ok',
    startedAt: iso(baseMs + options.offsetMs + 10), endedAt: iso(baseMs + options.offsetMs + 10),
  }
  return [span, point]
}

const sampleRow = (options: {
  bucketStart: number, featureId?: string, componentId?: string, version?: string,
  outcomes: Partial<Record<FeatureOutcome, number>>, durations: readonly number[],
}): StoredFeatureHistoryRow => {
  const row = emptyStoredHistoryRow(options.bucketStart, options.featureId ?? 'feature-x', options.componentId ?? 'client-core', options.version ?? '1.0.0')
  const entries: Array<[FeatureOutcome, number]> = []
  for (const outcome of ['completed', 'failed', 'recovered', 'pending', 'unmatched'] as const) {
    for (let index = 0; index < (options.outcomes[outcome] ?? 0); index++) entries.push([outcome, options.durations[entries.length % options.durations.length] ?? 100])
  }
  for (const [outcome, duration] of entries) addHistoryContribution(row, outcome, duration)
  return row
}

const bucketMap = (rows: readonly StoredFeatureHistoryRow[]) => {
  const buckets = new Map<number, Map<string, StoredFeatureHistoryRow>>()
  for (const row of rows) {
    const bucket = buckets.get(row.bucketStart) ?? new Map<string, StoredFeatureHistoryRow>()
    const key = historyDimensionKey(row.featureId, row.componentId, row.version)
    const existing = bucket.get(key)
    if (existing) {
      const clone = structuredClone(row)
      existing.observed += clone.observed
      existing.completed += clone.completed
      existing.failed += clone.failed
      existing.recovered += clone.recovered
      existing.pending += clone.pending
      existing.unmatched += clone.unmatched
      existing.durationCount += clone.durationCount
      existing.durationSum += clone.durationSum
      existing.durationMax = Math.max(existing.durationMax, clone.durationMax)
      const counts = new Map(existing.durationCounts)
      for (const [index, count] of clone.durationCounts) counts.set(index, (counts.get(index) ?? 0) + count)
      existing.durationCounts = [...counts].sort(([left], [right]) => left - right)
    } else bucket.set(key, structuredClone(row))
    buckets.set(row.bucketStart, bucket)
  }
  return buckets
}

caseTest('duration histograms keep bounded bins and completion only uses confirmed outcomes', {
  category: 'unit', reason: 'History rows must preserve the trusted completion and confirmation rates while storing low-cardinality durations.',
}, () => {
  const row = emptyStoredHistoryRow(bucket5m(baseMs), 'feature-x', 'client-core', '1.0.0')
  addHistoryContribution(row, 'completed', 100)
  addHistoryContribution(row, 'failed', 2_500)
  addHistoryContribution(row, 'pending', 300)
  addHistoryContribution(row, 'unmatched', 21_600_001)
  assert.equal(historyDurationBin(0), 0)
  assert.equal(historyDurationBin(1), 0)
  assert.ok(historyDurationBin(100) > 0)
  assert.ok(historyDurationBin(2_500) > historyDurationBin(100))
  assert.equal(historyDurationBin(1e12), historyDurationBinLimit)
  const metrics = featureHistoryRowMetrics(row)
  assert.equal(metrics.observed, 4)
  assert.equal(metrics.confirmed, 2)
  assert.equal(metrics.completionRate, 0.5)
  assert.equal(metrics.confirmationRate, 0.5)
  assert.deepEqual(metrics.outcomes, { completed: 1, failed: 1, recovered: 0, pending: 1, unmatched: 1 })
  assert.equal(metrics.durationMs?.max, 21_600_001)
  assert.equal(metrics.durationMs?.samples, 4)
  assert.equal(metrics.durationMs?.average, Math.round((100 + 2_500 + 300 + 21_600_001) / 4))
  assert.ok((metrics.durationMs?.p50 ?? 0) <= (metrics.durationMs?.p95 ?? 0))
  assert.ok((metrics.durationMs?.p95 ?? 0) <= (metrics.durationMs?.max ?? 0))
})

caseTest('replacing history buckets is idempotent and rebuilds hourly and daily rollups after corrections', {
  category: 'unit', reason: 'Restarted or repeated refreshes and late outcome corrections must replace the same bucket instead of adding counts again.',
}, () => {
  const start = bucket5m(baseMs)
  const nowMs = start + 2 * 60 * 60 * 1000
  const store = createFeatureHistoryStore(undefined, undefined)
  const completed = sampleRow({ bucketStart: start, outcomes: { completed: 2 }, durations: [1_000, 2_000] })
  const failed = sampleRow({ bucketStart: start, version: '1.1.0', outcomes: { failed: 1 }, durations: [3_000] })
  assert.equal(store.replaceBaseBuckets(bucketMap([completed, failed]), nowMs), true)
  assert.equal(store.replaceBaseBuckets(bucketMap([completed, failed]), nowMs), false)
  const five = store.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(five.rows.length, 2)
  assert.equal(five.rows.find(row => row.version === '1.0.0')?.observed, 2)
  assert.equal(five.rows.find(row => row.version === '1.1.0')?.outcomes.failed, 1)
  for (const resolution of ['1h', '1d'] as const) {
    const width = historyBucketMs[resolution]
    const result = store.queryHistory({ resolution, sinceMs: start, untilMs: start + width, rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 3)
  }
  const corrected = sampleRow({ bucketStart: start, outcomes: { completed: 2, recovered: 1 }, durations: [1_000, 2_000, 3_000] })
  assert.equal(store.replaceBaseBuckets(bucketMap([corrected]), nowMs), true)
  const after = store.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(after.rows.length, 1)
  assert.equal(after.rows[0]?.observed, 3)
  assert.equal(after.rows[0]?.outcomes.failed, 0)
  assert.equal(after.rows[0]?.outcomes.recovered, 1)
  assert.equal(after.rows[0]?.confirmed, 3)
  const hour = store.queryHistory({ resolution: '1h', sinceMs: start, untilMs: start + historyBucketMs['1h'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(hour.rows[0]?.observed, 3)
  assert.equal(hour.rows[0]?.outcomes.recovered, 1)
  const day = store.queryHistory({ resolution: '1d', sinceMs: start, untilMs: start + historyBucketMs['1d'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(day.rows[0]?.observed, 3)
})

caseTest('history persistence distinguishes retained evidence from historical-only aggregates and rejects corrupt stores', {
  category: 'unit', reason: 'Projected history must survive restarts while failed reads are explicit rather than replaced by empty data.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-store-'))
  const file = join(root, 'history.json')
  try {
    const start = bucket5m(baseMs)
    const nowMs = start + 10 * 60 * 1000
    const store = await openFeatureHistoryStore(file, nowMs)
    store.replaceBaseBuckets(bucketMap([sampleRow({ bucketStart: start, outcomes: { completed: 1, failed: 1 }, durations: [500, 1_500] })]), nowMs)
    store.recordGap({ resolution: '5m', start: iso(start), end: iso(start + historyBucketMs['5m']), reason: 'read-budget' }, nowMs)
    store.setRoots(new Map([['update.plan_id\u0000plan-1', { identity: 'update.plan_id\u0000plan-1', bucketStart: start, pending: true }]]), nowMs)
    store.updateCoverage({ rawOldestAt: iso(start + historyBucketMs['5m']), rawNewestAt: iso(nowMs), refreshedAt: iso(nowMs) }, nowMs)
    await store.save()
    const reopened = await openFeatureHistoryStore(file, nowMs)
    assert.equal(reopened.pendingRoots.get('update.plan_id\u0000plan-1'), start, 'open business roots persist for late terminals')
    const historical = reopened.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start + historyBucketMs['5m'], rawNewestAt: iso(nowMs), nowMs })
    assert.equal(historical.rows[0]?.observed, 2)
    assert.equal(historical.rows[0]?.evidence, 'historical-only')
    assert.equal(historical.completeness.gaps.length, 1)
    assert.deepEqual(historical.evidence, { rawOldestAt: iso(start + historyBucketMs['5m']), rawNewestAt: iso(nowMs), historyOnlyBefore: iso(start + historyBucketMs['5m']) })
    assert.equal(historyResolutionForWindow(nowMs - 7 * 24 * 60 * 60 * 1000, nowMs, nowMs), '5m')
    assert.equal(historyResolutionForWindow(nowMs - 90 * 24 * 60 * 60 * 1000, nowMs, nowMs), '1d')
    assert.equal(historyResolutionForWindow(nowMs - 91 * 24 * 60 * 60 * 1000, nowMs, nowMs), undefined)
    assert.equal(historyResolutionForWindow(nowMs - 20 * 24 * 60 * 60 * 1000, nowMs, nowMs), '1h')
    assert.equal(historyResolutionForWindow(nowMs - 40 * 24 * 60 * 60 * 1000, nowMs, nowMs), '1d')
    const snapshot = JSON.parse(await readFile(file, 'utf8'))
    assert.doesNotThrow(() => checkedHistoryState(snapshot))
    await writeFile(file, '{not json', 'utf8')
    await assert.rejects(() => openFeatureHistoryStore(file, nowMs), /Unexpected|JSON|Unexpected end|Unexpected token/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('version comparison compares samples, latency, and flags insufficient or low-confirmation evidence', {
  category: 'unit', reason: 'Release quality comparisons must expose sample gaps and confirmation quality instead of showing misleading deltas.',
}, () => {
  const start = bucket5m(baseMs), nowMs = start + 10 * 60 * 1000
  const store = createFeatureHistoryStore(undefined, undefined)
  const rows: StoredFeatureHistoryRow[] = []
  for (let index = 0; index < 60; index++) rows.push(sampleRow({ bucketStart: start, featureId: 'feature-x', componentId: 'comp-a', version: '1.0.0', outcomes: { completed: 1 }, durations: [3_200] }))
  for (let index = 0; index < 50; index++) rows.push(sampleRow({ bucketStart: start, featureId: 'feature-x', componentId: 'comp-a', version: '1.1.0', outcomes: { completed: 1 }, durations: [8_500] }))
  for (let index = 0; index < 10; index++) rows.push(sampleRow({ bucketStart: start, featureId: 'feature-x', componentId: 'comp-a', version: '1.1.0', outcomes: { failed: 1 }, durations: [8_500] }))
  for (let index = 0; index < 10; index++) rows.push(sampleRow({ bucketStart: start, featureId: 'feature-y', componentId: 'comp-a', version: '1.0.0', outcomes: { completed: 1 }, durations: [100] }))
  for (let index = 0; index < 10; index++) rows.push(sampleRow({ bucketStart: start, featureId: 'feature-y', componentId: 'comp-a', version: '1.1.0', outcomes: { completed: 1 }, durations: [200] }))
  for (let index = 0; index < 5; index++) rows.push(sampleRow({ bucketStart: start, featureId: 'feature-z', componentId: 'comp-a', version: '1.1.0', outcomes: { completed: 1 }, durations: [400] }))
  store.replaceBaseBuckets(bucketMap(rows), nowMs)
  const comparison = store.queryVersionComparison({
    resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], nowMs,
    rawOldestMs: start, rawNewestAt: iso(nowMs), baselineVersion: '1.0.0', candidateVersion: '1.1.0',
  })
  const x = comparison.rows.find(row => row.featureId === 'feature-x')
  assert.ok(x)
  assert.equal(x.comparable, true)
  assert.equal(x.baseline?.observed, 60)
  assert.equal(x.candidate?.observed, 60)
  assert.ok(Math.abs((x.completionRateDelta ?? 0) - (50 / 60 - 1)) < 1e-9)
  assert.ok(Math.abs((x.durationP95Ratio ?? 0) - 8_500 / 3_200) < 0.1)
  assert.deepEqual(x.warnings, [])
  const y = comparison.rows.find(row => row.featureId === 'feature-y')
  assert.ok(y)
  assert.equal(y.comparable, false)
  assert.deepEqual(y.warnings, ['baseline-sample-insufficient', 'candidate-sample-insufficient'])
  const z = comparison.rows.find(row => row.featureId === 'feature-z')
  assert.ok(z)
  assert.equal(z.comparable, false)
  assert.ok(z.warnings.includes('baseline-missing'))
  assert.ok(z.warnings.includes('new-in-candidate'))
})

caseTest('history projection deduplicates raw replay, updates late arrivals, survives restart and freezes evicted buckets', {
  category: 'unit', reason: 'The background projection is the idempotent boundary that keeps history correct across duplicate delivery, restarts and raw retention.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-projection-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 20 * 60 * 1000
  let raw: TelemetryRecord[] = []
  let oldestAt: string | null = iso(baseMs - 60 * 60 * 1000)
  const observation: ObservationRecordReader = {
    get count() { return raw.length },
    async readRecords(predicate = () => true) { return raw.filter(predicate) },
    async readWindow(window, predicate = () => true, limit) {
      const since = window.since ? Date.parse(window.since) : Number.NEGATIVE_INFINITY
      const until = window.until ? Date.parse(window.until) : Number.POSITIVE_INFINITY
      const matched = raw.filter(record => {
        const at = Date.parse(record.startedAt)
        return at >= since && at < until && predicate(record)
      })
      const duplicated = matched.flatMap(record => [record, { ...record }])
      return limit === undefined ? duplicated : duplicated.slice(-limit)
    },
    async readEvidence(predicate = () => true) { return { available: true, records: raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt, newestAt: iso(nowMs) }),
    liveWindowMs: 15 * 60 * 1000, marginMs: 2 * 60 * 1000, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    const completed = businessRecords({ plan: 'plan-1', offsetMs: 15 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed', durationMs: 1_200 })
    const failed = businessRecords({ plan: 'plan-2', offsetMs: 16 * 60 * 1000, trace: '2', span: 'b', outcome: 'failed', durationMs: 2_400 })
    raw = [...completed, ...failed]
    projection.notify(raw)
    const first = await projection.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(first.rows.length, 1)
    assert.equal(first.rows[0]?.observed, 2)
    assert.equal(first.rows[0]?.outcomes.completed, 1)
    assert.equal(first.rows[0]?.outcomes.failed, 1)
    assert.equal(first.rows[0]?.confirmationRate, 1)
    assert.equal(first.rows[0]?.completionRate, 0.5)
    projection.notify(raw)
    const replayed = await projection.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(replayed.rows[0]?.observed, 2)
    const pending = businessRecords({ plan: 'plan-3', offsetMs: 15 * 60 * 1000 + 60_000, trace: '3', span: 'c', outcome: 'pending' })
    raw = [...raw, ...pending]
    projection.notify(pending)
    const late = await projection.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(late.rows[0]?.observed, 3)
    assert.equal(late.rows[0]?.outcomes.pending, 1)
    assert.equal(late.rows[0]?.confirmationRate, 2 / 3)
    await projection.refresh({ force: true })
    await projection.close()

    const restarted = await openFeatureHistoryProjection(options)
    const afterRestart = await restarted.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(afterRestart.rows[0]?.observed, 3)
    raw = []
    oldestAt = iso(nowMs)
    await restarted.refresh({ force: true })
    const evicted = await restarted.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(evicted.rows[0]?.observed, 3)
    assert.equal(evicted.rows[0]?.evidence, 'historical-only')
    assert.equal(evicted.evidence.historyOnlyBefore, oldestAt)
    await restarted.close()

    await writeFile(file, '{broken', 'utf8')
    const corrupt = await openFeatureHistoryProjection(options)
    assert.equal(corrupt.health().available, false)
    await assert.rejects(() => corrupt.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs }), (error: unknown) => error instanceof HttpError && error.status === 503)
    await corrupt.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection excludes nodes outside visibility and records read-budget gaps instead of partial totals', {
  category: 'unit', reason: 'Projected feature statistics must respect node visibility and never present a partial slice as complete history.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-visibility-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 20 * 60 * 1000
  let raw = [
    ...businessRecords({ plan: 'plan-visible', offsetMs: 15 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed' }),
    ...businessRecords({ plan: 'plan-hidden', offsetMs: 15 * 60 * 1000 + 1000, trace: '2', span: 'b', outcome: 'failed', nodeId: 'node-hidden' }),
  ]
  let failOverBudget = false
  const observation: ObservationRecordReader = {
    get count() { return raw.length },
    async readRecords(predicate = () => true) { return raw.filter(predicate) },
    async readWindow(window, predicate = () => true, limit) {
      const since = window.since ? Date.parse(window.since) : Number.NEGATIVE_INFINITY
      const until = window.until ? Date.parse(window.until) : Number.POSITIVE_INFINITY
      if (failOverBudget && (until - since) > 0) throw new HttpError(422, 'observation query exceeds capacity')
      const matched = raw.filter(record => {
        const at = Date.parse(record.startedAt)
        return at >= since && at < until && predicate(record)
      })
      return limit === undefined ? matched : matched.slice(-limit)
    },
    async readEvidence(predicate = () => true) { return { available: true, records: raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 15 * 60 * 1000, marginMs: 0, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    const visible = await projection.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(visible.rows.length, 1)
    assert.equal(visible.rows[0]?.observed, 1)
    assert.equal(visible.rows[0]?.outcomes.failed, 0)
    failOverBudget = true
    const late = businessRecords({ plan: 'plan-late', offsetMs: 10 * 60 * 1000, trace: '3', span: 'c', outcome: 'completed' })
    raw = [...raw, ...late]
    projection.notify(late)
    const gapped = await projection.query({ resolution: '5m', sinceMs: nowMs - 15 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(gapped.completeness.gaps.length > 0, true)
    assert.ok(gapped.completeness.gaps.every(gap => gap.reason === 'read-budget'))
    assert.equal(gapped.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

const windowedObservation = (rawRef: { raw: TelemetryRecord[] }, hooks: { onReadWindow?: (window: { since?: string; until?: string }) => void } = {}): ObservationRecordReader => ({
  get count() { return rawRef.raw.length },
  async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
  async readWindow(window, predicate = () => true, limit) {
    hooks.onReadWindow?.(window)
    const since = window.since ? Date.parse(window.since) : Number.NEGATIVE_INFINITY
    const until = window.until ? Date.parse(window.until) : Number.POSITIVE_INFINITY
    const matched = rawRef.raw.filter(record => {
      const at = Date.parse(record.startedAt)
      return at >= since && at < until && predicate(record)
    })
    return limit === undefined ? matched : matched.slice(-limit)
  },
  async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
})

caseTest('history projection keeps one long business in the bucket of its root across read windows', {
  category: 'unit', reason: 'A business that ends far after its root started must still be counted once, with its final outcome, in the bucket of its root.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-long-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 3 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const rootSpan: TelemetryRecord = {
    kind: 'span', name: 'feature.root', status: 'ok', operationId: 'plan-long', traceId: '1'.repeat(32), spanId: 'a'.repeat(16),
    nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': 'plan-long' },
    startedAt: iso(baseMs + 10 * 60 * 1000), endedAt: iso(baseMs + 10 * 60 * 1000 + 90 * 60 * 1000),
  }
  const terminal: TelemetryRecord = {
    kind: 'event', name: 'root.accepted', status: 'ok', operationId: 'plan-long', traceId: '1'.repeat(32), spanId: 'b'.repeat(16),
    parentSpanId: 'a'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': 'plan-long' },
    startedAt: iso(baseMs + 100 * 60 * 1000), endedAt: iso(baseMs + 100 * 60 * 1000),
  }
  rawRef.raw = [rootSpan, terminal]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 3 * 60 * 60 * 1000, marginMs: 5 * 60 * 1000, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const rows = result.rows.filter(row => row.featureId === 'feature-x')
    assert.equal(rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the long business is counted exactly once')
    assert.equal(rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'its final outcome is completed, not pending or unmatched')
    assert.equal(rows.reduce((sum, row) => sum + row.outcomes.pending + row.outcomes.unmatched, 0), 0)
    assert.equal(rows[0]?.start, iso(bucket5m(baseMs + 10 * 60 * 1000)), 'it lands in the bucket of its root')
    assert.equal(rows[0]?.durationMs?.max, 90 * 60 * 1000)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection honours the minimum refresh interval under continuous telemetry', {
  category: 'unit', reason: 'Continuous telemetry must not bypass the refresh interval and rescan the whole window on every batch.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-throttle-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs
  const rawRef = { raw: [] as TelemetryRecord[] }
  let reads = 0
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 15 * 60 * 1000, marginMs: 0, minRefreshIntervalMs: 2_000, observe: { event() {} },
  }
  const debounce = holdTimeout(t, 50)
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const afterStartup = reads
    for (let index = 0; index < 5; index++) {
      nowMs += 80
      rawRef.raw.push(...businessRecords({ plan: `plan-${index}`, offsetMs: 0, trace: String(index + 1), span: 'a', outcome: 'completed' }))
      projection.notify(rawRef.raw.slice(-2))
    }
    await debounce()
    await projection.refresh()
    assert.equal(reads, afterStartup, 'no window read happens before the interval elapses')
    nowMs += 2_000
    await projection.refresh()
    assert.ok(reads > afterStartup, 'the pending refresh runs once the interval has elapsed')
    const afterInterval = reads
    projection.notify(rawRef.raw.slice(-2))
    await projection.refresh()
    assert.equal(reads, afterInterval, 'the next batch waits for the interval again')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection re-queues an unowned settlement closure without the buckets the pass already projected', {
  category: 'unit', reason: 'A sliced pass leaves the boundary bucket unowned and reschedules that business closure; re-queueing the closure from its own start puts the already-projected prefix back at the front of the queue, so front slicing re-reads it on every pass and the queue never drains.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-closure-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowMs = baseMs + 6 * hour
  const liveStart = nowMs - hour
  const rawRef = { raw: [] as TelemetryRecord[] }
  for (const [plan, trace, offsetMs] of [['plan-a', '1', 0], ['plan-b', '2', 30 * 60 * 1000], ['plan-c', '3', 4 * hour]] as const) {
    rawRef.raw.push(...businessRecords({ plan, offsetMs, trace, span: 'a', outcome: 'completed' }))
  }
  let reads: string[][] = []
  const observation = windowedObservation(rawRef, { onReadWindow: window => { reads.push([window.since ?? '', window.until ?? '']) } })
  try {
    const projection = await openFeatureHistoryProjection({
      file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      backfillSliceMs: 2 * hour, backgroundSliceMs: 2 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    let passes = 0
    let liveReadsMissing = 0
    let previousPendingStart = Number.NEGATIVE_INFINITY
    let regressed = 0
    let fragmented = 0
    while (passes < 16) {
      reads = []
      await projection.refresh({ force: true })
      passes++
      const covered = reads.some(([since, until]) => Date.parse(since) <= liveStart && Date.parse(until) >= liveStart)
        && reads.some(([since, until]) => Date.parse(since) <= nowMs && Date.parse(until) >= nowMs)
      if (!covered) liveReadsMissing++
      const gaps = projection.health().gaps
      if (gaps.length > 1) fragmented++
      const pendingStart = gaps.length ? Math.min(...gaps.map(gap => Date.parse(gap.start))) : Number.POSITIVE_INFINITY
      if (pendingStart < previousPendingStart) regressed++
      previousPendingStart = pendingStart
      if (!gaps.length) break
    }
    const whole = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const completed = whole.rows.reduce((sum, row) => sum + row.outcomes.completed, 0)
    assert.equal(completed, 3, `all three businesses must be projected once the queue drains (${passes} passes, completed=${completed})`)
    assert.equal(projection.health().gaps.length, 0, `the pending queue must drain instead of cycling (${passes} passes)`)
    assert.equal(liveReadsMissing, 0, 'every pass must keep reading the live window')
    assert.equal(regressed, 0, 'a pass must never queue work behind the range the previous pass had already projected')
    assert.equal(fragmented, 0, 'the pending queue must stay one range instead of fragmenting into closures')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection keeps its settlement window within the background pass budget', {
  category: 'unit', reason: 'A queued closure that cannot fit one pass can never be owned, so it is re-queued from its own front forever; the settlement window must therefore scale with the background pass budget rather than being chosen independently.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-closure-window-'))
  try {
    const probe = async (name: string, options: { backgroundSliceMs?: number; backfillSliceMs?: number }) => {
      const nowMs = baseMs + 6 * 60 * 60 * 1000
      const projection = await openFeatureHistoryProjection({
        file: join(root, `${name}.json`), observation: windowedObservation({ raw: [] }), catalog,
        now: () => nowMs, visibleNodeIds: () => ['node-1'],
        rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
        minRefreshIntervalMs: 0, observe: { event() {} }, ...options,
      })
      const internals = projection as unknown as { settlementWindowMs: number; backgroundSliceMs: number; marginMs: number }
      const widest = { width: historyBucketMs['5m'] + 2 * internals.marginMs + internals.settlementWindowMs, margin: internals.marginMs, budget: internals.backgroundSliceMs }
      await projection.close()
      return widest
    }
    for (const [name, options] of [['default', {}], ['narrow', { backgroundSliceMs: 3 * 60 * 60 * 1000 }], ['wide', { backgroundSliceMs: 8 * 60 * 60 * 1000 }]] as const) {
      const widest = await probe(name, options)
      assert.ok(widest.width + 3 * widest.margin <= widest.budget,
        `${name}: the widest settlement closure costs ${widest.width + 3 * widest.margin}ms of read span but the pass budget is only ${widest.budget}ms`)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection keeps fold scheduling within the background pass budget', {
  category: 'unit', reason: 'A queued fold that cannot fit one pass can never be owned, so a fragment whose root..terminal range exceeds the background budget is not queued; the tracked business keeps its last conclusion instead of re-scanning forever.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-closure-budget-'))
  const file = join(root, 'closure-budget.json')
  try {
    const hour = 60 * 60 * 1000
    let nowMs = baseMs + 10 * 60 * 1000
    const rawRef = { raw: [] as TelemetryRecord[] }
    rawRef.raw = [...businessRecords({ plan: 'plan-fold-budget', offsetMs: 60_000, trace: '1', span: 'a', outcome: 'pending' })]
    const observation = windowedObservation(rawRef)
    const projection = await openFeatureHistoryProjection({
      file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      backgroundSliceMs: 3 * hour, backfillSliceMs: 2 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await projection.refresh({ force: true })
    nowMs = baseMs + 4 * hour + 10 * 60 * 1000
    rawRef.raw.push({
      kind: 'event', name: 'root.accepted', status: 'ok', operationId: 'plan-fold-budget', traceId: '1'.repeat(32),
      spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      startedAt: iso(baseMs + 4 * hour), endedAt: iso(baseMs + 4 * hour),
    })
    await projection.refresh({ force: true })
    const afterFragment = projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs,
    })
    const row = afterFragment.rows.find(candidate => candidate.start === iso(bucket5m(baseMs + 60_000)))
    assert.equal(row?.outcomes.pending, 1, 'the business keeps its last observed conclusion')
    assert.deepEqual(projection.health().gaps, [], 'an over-budget fold is never queued as pending work')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection lets concurrent readers share one refresh pass', {
  category: 'unit', reason: 'A burst of history-backed requests must not queue one archive-sized pass per reader behind the serialization chain.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-share-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs
  const rawRef = { raw: [] as TelemetryRecord[] }
  let reads = 0
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  try {
    const projection = await openFeatureHistoryProjection({
      file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: 15 * 60 * 1000, marginMs: 0, minRefreshIntervalMs: 2_000, observe: { event() {} },
    })
    await projection.refresh({ force: true })
    const afterStartup = reads
    await Promise.all([
      projection.refresh({ force: true }), projection.refresh({ force: true }),
      projection.refresh({ force: true }), projection.refresh({ force: true }),
    ])
    assert.equal(reads - afterStartup, 1, 'one shared pass answers the whole burst')
    await projection.refresh({ force: true })
    assert.equal(reads - afterStartup, 2)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection shrinks the read margin when splitting, backs off on busy and clears backfilled gaps', {
  category: 'unit', reason: 'With the default 30 minute margin a 5m bucket reads 65 minutes and can never get under budget; busy must not be hammered and recovered gaps must not linger.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-budget-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const reads: Array<{ since: number; until: number }> = []
  let busy = false
  const budgetMs = 40 * 60 * 1000
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true, limit) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      reads.push({ since, until })
      if (busy) throw new HttpError(429, 'busy')
      if (until - since > budgetMs) throw new HttpError(422, 'over budget')
      const matched = rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
      return limit === undefined ? matched : matched.slice(-limit)
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  rawRef.raw = businessRecords({ plan: 'plan-budget', offsetMs: 10 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed' })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 60 * 60 * 1000), newestAt: iso(nowMs) }),
    liveWindowMs: 60 * 60 * 1000, marginMs: 30 * 60 * 1000, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    const result = await projection.query({ resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs })
    const total = result.rows.reduce((sum, row) => sum + row.observed, 0)
    assert.equal(total, 1, 'splitting with a shrinking margin eventually fits the budget and counts the business')
    assert.ok(reads.some(read => read.until - read.since <= budgetMs), 'at least one narrowed read fits the budget')
    assert.equal(result.completeness.gaps.length, 0)

    reads.length = 0
    busy = true
    rawRef.raw.push(...businessRecords({ plan: 'plan-busy', offsetMs: 30 * 60 * 1000, trace: '2', span: 'b', outcome: 'completed' }))
    projection.notify(rawRef.raw.slice(-2))
    const busyResult = await projection.query({ resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.ok(busyResult.completeness.gaps.length > 0)
    assert.ok(busyResult.completeness.gaps.every(gap => gap.reason === 'busy'))
    assert.ok(reads.length <= 4, `busy is not split into a retry storm (reads=${reads.length})`)
    assert.ok(reads.every(read => read.until - read.since >= 30 * 60 * 1000), 'a busy read is never bisected into smaller chunks')
    assert.equal(busyResult.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'the gap keeps the previously persisted rows')

    busy = false
    const cleared = await projection.query({ resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(cleared.completeness.gaps.length, 0, 'a successful re-read clears the stale busy gap')
    assert.equal(cleared.rows.reduce((sum, row) => sum + row.observed, 0), 2)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection recomputes late records that land just before the live window', {
  category: 'unit', reason: 'Late telemetry whose bucket sits within the margin band before the live start must be recomputed, not silently dropped.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-late-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 3 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const observation = windowedObservation(rawRef)
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 60 * 60 * 1000, marginMs: 30 * 60 * 1000, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const late = businessRecords({ plan: 'plan-late-band', offsetMs: 100 * 60 * 1000, trace: '3', span: 'c', outcome: 'completed' })
    rawRef.raw.push(...late)
    projection.notify(late)
    const result = await projection.query({ resolution: '5m', sinceMs: nowMs - 2 * 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the late business is projected')
    assert.equal(result.rows[0]?.start, iso(bucket5m(baseMs + 100 * 60 * 1000)))
    assert.equal(result.rows[0]?.outcomes.completed, 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection interrupts an in-flight pass on close and slices a long startup backfill', {
  category: 'unit', reason: 'Shutdown must stop a running refresh and still save, and a multi-hour backfill must not block queries for its whole range.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-close-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 6 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const releases: Array<() => void> = []
  let held = false
  let firstHeld: (() => void) | undefined
  const heldOnce = new Promise<void>(resolve => { firstHeld = resolve })
  const reads: Array<{ since: number; until: number }> = []
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      if (held) { const released = new Promise<void>(resolve => { releases.push(resolve) }); firstHeld?.(); await released }
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      reads.push({ since, until })
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 6 * 60 * 60 * 1000), newestAt: iso(nowMs) }),
    liveWindowMs: 60 * 60 * 1000, marginMs: 5 * 60 * 1000, minRefreshIntervalMs: 0, observe: { event() {} },
    backfillSliceMs: 2 * 60 * 60 * 1000,
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const sliceMs = 2 * 60 * 60 * 1000
    const firstPassSpan = Math.max(...reads.map(read => read.until - read.since))
    assert.ok(firstPassSpan <= sliceMs + 2 * (5 * 60 * 1000), `the first refresh reads at most one 2h slice (widest read ${firstPassSpan}ms)`)
    const readAfterFirst = reads.length
    for (let slice = 0; slice < 6; slice++) await projection.refresh({ force: true })
    assert.ok(reads.length > readAfterFirst, 'later refreshes continue the backfill')
    const covered = new Set<number>()
    for (const read of reads) for (let at = read.since; at < read.until; at += 60 * 1000) covered.add(Math.floor(at / 60_000))
    const liveStartMinute = Math.floor((nowMs - 60 * 60 * 1000) / 60_000)
    const backfillStartMinute = Math.floor((baseMs - 6 * 60 * 60 * 1000) / 60_000)
    let uncovered = 0
    for (let minute = backfillStartMinute; minute <= liveStartMinute; minute++) if (!covered.has(minute)) uncovered++
    assert.ok(uncovered <= 1, `the whole 6h backfill range is eventually read (uncovered minutes ${uncovered})`)
    await projection.close()

    held = true
    const blocking = await openFeatureHistoryProjection({ ...options, rawCoverage: () => ({ oldestAt: iso(baseMs - 6 * 60 * 60 * 1000), newestAt: iso(nowMs) }) })
    const inflight = blocking.refresh({ force: true })
    await heldOnce
    assert.ok(releases.length > 0, 'a read is in flight')
    const closing = blocking.close()
    const settle = Promise.all([inflight, closing])
    for (let guard = 0; guard < 200; guard++) {
      const pending = releases.splice(0)
      if (!pending.length) { await new Promise(resolve => setTimeout(resolve, 10)); continue }
      for (const release of pending) release()
      await new Promise(resolve => setTimeout(resolve, 5))
      if (await Promise.race([settle.then(() => true), Promise.resolve(false)])) break
    }
    await settle
    assert.equal(blocking.failure, undefined)
    const afterClose = await openFeatureHistoryProjection(options)
    assert.equal(afterClose.health().available, true)
    await afterClose.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection updates the root bucket when a delayed terminal arrives under the default live window', {
  category: 'unit', reason: 'With production 60m/30m settings a business rooted 93 minutes before its terminal must settle in its root bucket instead of staying pending or duplicating.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-delayed-terminal-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const plan = 'plan-delayed-terminal', rootAt = baseMs + 2 * 60 * 1000, terminalAt = baseMs + 95 * 60 * 1000
  const common = {
    operationId: plan, traceId: '4'.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
    attributes: { 'update.plan_id': plan },
  }
  const rootSpan: TelemetryRecord = {
    ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok',
    startedAt: iso(rootAt), endedAt: iso(rootAt + 1_000),
  }
  const started: TelemetryRecord = {
    ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
    startedAt: iso(rootAt), endedAt: iso(rootAt), attributes: { ...common.attributes, name: 'feature.root' },
  }
  const terminal: TelemetryRecord = {
    ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
    startedAt: iso(terminalAt), endedAt: iso(terminalAt),
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    rawRef.raw = [rootSpan, started]
    projection.notify(rawRef.raw)
    const pending = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(pending.rows.find(row => row.start === iso(bucket5m(rootAt)))?.outcomes.pending, 1)
    nowMs = baseMs + 100 * 60 * 1000
    rawRef.raw = [...rawRef.raw, terminal]
    projection.notify([terminal])
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = done.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.ok(row)
    assert.equal(row.outcomes.completed, 1, 'the delayed terminal settles the root bucket')
    assert.equal(row.outcomes.pending, 0)
    assert.equal(done.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1, 'the late terminal is not counted a second time')
    assert.equal(done.rows.reduce((sum, candidate) => sum + candidate.outcomes.unmatched, 0), 0)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection does not duplicate a business whose root precedes the live read coverage', {
  category: 'unit', reason: 'With default 60m/30m settings a later refresh must read each owned boundary bucket with a full left margin so a cross-boundary business is never re-counted as an orphan unmatched.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-boundary-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs - 30 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 2 * 60 * 60 * 1000), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const plan = 'plan-boundary'
  const rootAt = baseMs - 68 * 60 * 1000, terminalAt = baseMs - 64 * 60 * 1000
  const common = {
    operationId: plan, traceId: '5'.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
    attributes: { 'update.plan_id': plan },
  }
  rawRef.raw = [
    { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', startedAt: iso(rootAt), endedAt: iso(terminalAt) },
    { ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', startedAt: iso(terminalAt), endedAt: iso(terminalAt) },
  ]
  const rootBucket = bucket5m(rootAt)
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    const before = await projection.query({ resolution: '5m', sinceMs: rootBucket, untilMs: nowMs, nowMs })
    assert.equal(before.rows.find(row => row.start === iso(rootBucket))?.outcomes.completed, 1)
    nowMs = baseMs
    await projection.refresh({ force: true })
    const after = await projection.query({ resolution: '5m', sinceMs: rootBucket, untilMs: nowMs, nowMs })
    assert.equal(after.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the business is counted once across refresh boundaries')
    assert.equal(after.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1)
    assert.equal(after.rows.reduce((sum, row) => sum + row.outcomes.unmatched, 0), 0, 'no orphan unmatched is written into the neighbouring bucket')
    nowMs = baseMs + 60 * 60 * 1000
    await projection.refresh({ force: true })
    const later = await projection.query({ resolution: '1h', sinceMs: rootBucket, untilMs: nowMs, nowMs })
    assert.equal(later.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    assert.equal(later.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection reports the unbackfilled range as an explicit gap while startup backfill is in progress', {
  category: 'unit', reason: 'A first upgrade that slices a long archive must not present partially backfilled history as gap-free complete results.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-backfill-gap-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 6 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000, observe: { event() {} },
  }
  const liveStart = baseMs + 5 * 60 * 60 * 1000
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const whole = await projection.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(whole.completeness.gaps.length, 1)
    assert.equal(whole.completeness.gaps[0]?.reason, 'backfill-pending')
    assert.equal(whole.completeness.gaps[0]?.start, iso(baseMs + 2 * 60 * 60 * 1000))
    assert.equal(whole.completeness.gaps[0]?.end, iso(liveStart))
    const live = await projection.query({ resolution: '5m', sinceMs: nowMs - 30 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(live.completeness.gaps.length, 0, 'the already projected live window is not inside the pending gap')
    await projection.refresh({ force: true })
    const midway = await projection.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(midway.completeness.gaps.length, 1)
    assert.equal(midway.completeness.gaps[0]?.start, iso(baseMs + 4 * 60 * 60 * 1000))
    assert.equal(midway.completeness.gaps[0]?.end, iso(liveStart))
    await projection.refresh({ force: true })
    const done = await projection.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(done.completeness.gaps.length, 0, 'the gap clears once the archive range is projected')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection keeps persisted rows inside a failed read window and clears the gap once the window is read again', {
  category: 'unit', reason: 'With default 60m/30m settings a failed chunk must record a gap and keep its buckets untouched instead of being papered over by a neighbouring margin read.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-gapped-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 3 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-gapped-a', offsetMs: (nowMs - 38 * 60 * 1000) - baseMs, trace: '5', span: 'e', outcome: 'completed' }),
    ...businessRecords({ plan: 'plan-gapped-b', offsetMs: (nowMs - 30 * 60 * 1000) - baseMs, trace: '6', span: 'f', outcome: 'completed' }),
  ]
  let failFirstChunk = false
  const failedReads: Array<{ since: number; until: number }> = []
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      if (failFirstChunk && until <= nowMs - 20 * 60 * 1000) { failedReads.push({ since, until }); throw new HttpError(422, 'over budget') }
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const before = await projection.query({ resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(before.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 2)
    failFirstChunk = true
    await projection.refresh({ force: true })
    assert.ok(failedReads.length > 0, 'the injected 422 was actually hit')
    const after = await projection.query({ resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.ok(after.completeness.gaps.length > 0)
    assert.ok(after.completeness.gaps.every(gap => gap.reason === 'read-budget'))
    assert.equal(after.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 2, 'no persisted row is lost or rewritten by the partial pass')
    failFirstChunk = false
    const recovered = await projection.query({ resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(recovered.completeness.gaps.length, 0)
    assert.equal(recovered.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 2)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection ignores terminal fragments whose root is not observed', {
  category: 'unit', reason: 'A terminal lifecycle event without its root span must not be counted as a standalone unmatched business.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-orphan-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  const plan = 'plan-orphan'
  const rawRef: { raw: TelemetryRecord[] } = {
    raw: [{
      kind: 'event', name: 'operation.completed', status: 'ok', operationId: plan, traceId: '6'.repeat(32), spanId: 'a'.repeat(16),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      attributes: { 'update.plan_id': plan, name: 'feature.root' },
      startedAt: iso(baseMs + 2 * 60 * 1000), endedAt: iso(baseMs + 2 * 60 * 1000),
    }],
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 0, 'the rootless terminal fragment is not counted')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection keeps persisted 5m/1h/1d rows as the default live window advances', {
  category: 'unit', reason: 'With production defaults (60m live window, 30m margin) a later refresh must only own buckets its reads actually covered and never wipe older persisted buckets.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-advance-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: businessRecords({ plan: 'plan-retained', offsetMs: 2 * 60 * 1000, trace: '8', span: '1', outcome: 'completed' }) }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 30 * 60 * 1000), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const first = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(first.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    const hourStart = Math.floor(baseMs / historyBucketMs['1h']) * historyBucketMs['1h']
    const dayStart = Math.floor(baseMs / historyBucketMs['1d']) * historyBucketMs['1d']
    for (let step = 1; step <= 8; step++) {
      nowMs = baseMs + 10 * 60 * 1000 + step * 30 * 60 * 1000
      await projection.refresh()
      const five = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
      const hour = await projection.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
      const day = await projection.query({ resolution: '1d', sinceMs: baseMs, untilMs: nowMs, nowMs })
      assert.equal(five.rows.find(row => row.start === iso(baseMs))?.outcomes.completed, 1, `5m bucket kept at step ${step}`)
      assert.equal(hour.rows.find(row => row.start === iso(hourStart))?.observed, 1, `1h rollup kept at step ${step}`)
      assert.equal(day.rows.find(row => row.start === iso(dayStart))?.observed, 1, `1d rollup kept at step ${step}`)
    }
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection retries a failed startup backfill instead of keeping only the live window', {
  category: 'unit', reason: 'A refresh that throws after clearing startupPending must put the backfill back so the next refresh retries it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-retry-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 4 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = businessRecords({ plan: 'plan-retry', offsetMs: -(3 * 60 * 60 * 1000) + (nowMs - baseMs), trace: '7', span: '0', outcome: 'completed' })
  let fail = true
  const observation = windowedObservation(rawRef)
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => { if (fail) throw new Error('archive detached'); return { oldestAt: iso(baseMs), newestAt: iso(nowMs) } },
    minRefreshIntervalMs: 0, observe: { event() {} },
    liveWindowMs: 60 * 60 * 1000, marginMs: 30 * 60 * 1000,
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await assert.rejects(projection.refresh({ force: true }), /archive detached/)
    assert.ok(projection.failure, 'the failure is recorded for the health view')
    fail = false
    await projection.refresh({ force: true })
    const result = await projection.query({ resolution: '5m', sinceMs: nowMs - 4 * 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(result.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'the retried backfill projects the old business')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection resumes a pending archive backfill after restart', {
  category: 'unit', reason: 'A first-upgrade backfill interrupted by a normal restart must continue the persisted pending range instead of silently dropping it.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-backfill-restart-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 6 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const observation = windowedObservation(rawRef)
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000, observe: { event() {} },
  }
  const liveStart = baseMs + 5 * 60 * 60 * 1000
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-slice-1', offsetMs: 30 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed' }),
    ...businessRecords({ plan: 'plan-slice-2', offsetMs: 3 * 60 * 60 * 1000, trace: '2', span: 'b', outcome: 'completed' }),
  ]
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    const afterFirst = await first.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(afterFirst.completeness.gaps[0]?.reason, 'backfill-pending')
    assert.equal(afterFirst.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    await first.close()

    const restarted = await openFeatureHistoryProjection(options)
    await restarted.refresh({ force: true })
    const resumed = await restarted.query({ resolution: '5m', sinceMs: baseMs + 3 * 60 * 60 * 1000, untilMs: baseMs + 3 * 60 * 60 * 1000 + 5 * 60 * 1000, nowMs })
    assert.equal(resumed.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the persisted pending range resumes after restart')
    const midway = await restarted.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(midway.completeness.gaps[0]?.reason, 'backfill-pending')
    assert.equal(midway.completeness.gaps[0]?.start, iso(baseMs + 4 * 60 * 60 * 1000))
    assert.equal(midway.completeness.gaps[0]?.end, iso(liveStart))
    await restarted.refresh({ force: true })
    const done = await restarted.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(done.completeness.gaps.length, 0, 'the resumed backfill finishes the persisted range')
    assert.equal(done.rows.reduce((sum, row) => sum + row.observed, 0), 2)
    await restarted.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection retries a failed archive backfill slice instead of dropping it', {
  category: 'unit', reason: 'A busy observation store during a backfill slice must not permanently skip the slice range.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-backfill-retry-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 6 * 60 * 60 * 1000
  const rawRef = { raw: businessRecords({ plan: 'plan-retry-slice', offsetMs: 60 * 60 * 1000, trace: '3', span: 'c', outcome: 'completed' }) }
  let sliceBusy = true
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      if (sliceBusy && until <= baseMs + 3 * 60 * 60 * 1000) throw new HttpError(429, 'busy')
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const failed = await projection.query({ resolution: '5m', sinceMs: baseMs + 55 * 60 * 1000, untilMs: baseMs + 65 * 60 * 1000, nowMs })
    assert.equal(failed.rows.reduce((sum, row) => sum + row.observed, 0), 0)
    assert.ok(failed.completeness.gaps.some(gap => gap.reason === 'busy'))
    sliceBusy = false
    await projection.refresh({ force: true })
    const retried = await projection.query({ resolution: '5m', sinceMs: baseMs + 55 * 60 * 1000, untilMs: baseMs + 65 * 60 * 1000, nowMs })
    assert.equal(retried.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the failed slice is retried on the next refresh')
    assert.equal(retried.rows[0]?.outcomes.completed, 1)
    assert.equal(retried.completeness.gaps.length, 0)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection retries a late dirty interval whose read failed outside the live window', {
  category: 'unit', reason: 'A busy read for an older late-record dirty range must be queued again rather than dropped.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-dirty-retry-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 3 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  let dirtyBusy = false
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      if (dirtyBusy && until <= baseMs + 2 * 60 * 60 * 1000) throw new HttpError(429, 'busy')
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, observe: { event() {} },
  }
  const late = businessRecords({ plan: 'plan-dirty-retry', offsetMs: 10 * 60 * 1000, trace: '4', span: 'd', outcome: 'completed' })
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    rawRef.raw.push(...late)
    dirtyBusy = true
    projection.notify(late)
    await projection.refresh({ force: true })
    const missed = await projection.query({ resolution: '5m', sinceMs: baseMs + 5 * 60 * 1000, untilMs: baseMs + 15 * 60 * 1000, nowMs })
    assert.equal(missed.rows.reduce((sum, row) => sum + row.observed, 0), 0)
    assert.ok(missed.completeness.gaps.some(gap => gap.reason === 'busy'))
    dirtyBusy = false
    await projection.refresh({ force: true })
    const retried = await projection.query({ resolution: '5m', sinceMs: baseMs + 5 * 60 * 1000, untilMs: baseMs + 15 * 60 * 1000, nowMs })
    assert.equal(retried.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the failed dirty range is retried')
    assert.equal(retried.rows[0]?.outcomes.completed, 1)
    assert.equal(retried.completeness.gaps.length, 0)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection settles a root in the live left-margin band for a weak-identity terminal', {
  category: 'unit', reason: 'With default 60m/30m settings a root bucket in the live left-margin band must settle even when the terminal carries only operationId identity.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-margin-band-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 1_000, terminalAt = baseMs + 79 * 60 * 1000
  const operationId = 'op-margin-band', traceId = '7'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0' }
  const rootSpan: TelemetryRecord = {
    ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok',
    attributes: { 'update.plan_id': 'plan-margin-band' }, startedAt: iso(rootAt), endedAt: iso(rootAt + 900),
  }
  const started: TelemetryRecord = {
    ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
    attributes: { 'update.plan_id': 'plan-margin-band', name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt),
  }
  const terminal: TelemetryRecord = {
    ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
    startedAt: iso(terminalAt), endedAt: iso(terminalAt),
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    rawRef.raw = [rootSpan, started]
    projection.notify(rawRef.raw)
    const pending = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(pending.rows.find(row => row.start === iso(bucket5m(rootAt)))?.outcomes.pending, 1)
    nowMs = baseMs + 79 * 60 * 1000
    rawRef.raw.push(terminal)
    projection.notify([terminal])
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = done.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.ok(row)
    assert.equal(row.outcomes.completed, 1, 'the weak-identity terminal settles the root bucket in the margin band')
    assert.equal(row.outcomes.pending, 0)
    assert.equal(done.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1)
    assert.equal(projection.internalStore?.pendingRoots.size, 0, 'the open-root aliases are cleared once the outcome is applied')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection settles a left-margin-band root when the terminal is read without notify', {
  category: 'unit', reason: 'A terminal observed through a normal read (restart reconcile or archive backfill) must still settle a root bucket inside the live left-margin band.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-margin-no-notify-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 1_000, terminalAt = baseMs + 79 * 60 * 1000
  const operationId = 'op-margin-no-notify', traceId = '8'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': 'plan-margin-no-notify' } }
  const rootSpan: TelemetryRecord = { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', startedAt: iso(rootAt), endedAt: iso(rootAt + 900) }
  const started: TelemetryRecord = { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { ...common.attributes, name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) }
  const terminal: TelemetryRecord = { ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', startedAt: iso(terminalAt), endedAt: iso(terminalAt) }
  try {
    const projection = await openFeatureHistoryProjection(options)
    rawRef.raw = [rootSpan, started]
    projection.notify(rawRef.raw)
    const pending = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(pending.rows.find(row => row.start === iso(bucket5m(rootAt)))?.outcomes.pending, 1)
    nowMs = baseMs + 79 * 60 * 1000
    rawRef.raw.push(terminal)
    await projection.refresh({ force: true })
    const stored = projection.internalStore?.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: null, rawNewestAt: null, nowMs,
    })
    const row = stored?.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.ok(row)
    assert.equal(row.outcomes.completed, 1, 'the left-margin-band root bucket is owned without any notify dirty interval')
    assert.equal(row.outcomes.pending, 0)
    assert.equal(stored?.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection reschedules a weak-identity terminal whose root lies outside live coverage', {
  category: 'unit', reason: 'A terminal carrying only operationId must match the open root alias and settle the business instead of leaving it pending forever.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-weak-terminal-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 1_000, terminalAt = baseMs + 150 * 60 * 1000
  const operationId = 'op-weak-late', traceId = '9'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0' }
  const rootSpan: TelemetryRecord = { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', attributes: { 'update.plan_id': 'plan-weak-late' }, startedAt: iso(rootAt), endedAt: iso(rootAt + 900) }
  const started: TelemetryRecord = { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { 'update.plan_id': 'plan-weak-late', name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) }
  const terminal: TelemetryRecord = { ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', startedAt: iso(terminalAt), endedAt: iso(terminalAt) }
  try {
    const projection = await openFeatureHistoryProjection(options)
    rawRef.raw = [rootSpan, started]
    projection.notify(rawRef.raw)
    await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    nowMs = baseMs + 150 * 60 * 1000
    rawRef.raw.push(terminal)
    projection.notify([terminal])
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = done.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.ok(row)
    assert.equal(row.outcomes.completed, 1, 'the weak identity matched the open root alias and settled the root bucket')
    assert.equal(row.outcomes.pending, 0)
    assert.equal(done.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1)
    assert.equal(projection.internalStore?.pendingRoots.size, 0)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection reschedules an orphan terminal from its tracked root alias without notify', {
  category: 'unit', reason: 'When a terminal is observed only through reads (restart or archive backfill), its open-root alias must schedule the root..terminal range for the next pass.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-orphan-reschedule-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 1_000, terminalAt = baseMs + 150 * 60 * 1000
  const operationId = 'op-orphan-reschedule', traceId = '0'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0' }
  const rootSpan: TelemetryRecord = { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', attributes: { 'update.plan_id': 'plan-orphan-reschedule' }, startedAt: iso(rootAt), endedAt: iso(rootAt + 900) }
  const started: TelemetryRecord = { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { 'update.plan_id': 'plan-orphan-reschedule', name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) }
  const terminal: TelemetryRecord = { ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', startedAt: iso(terminalAt), endedAt: iso(terminalAt) }
  try {
    const projection = await openFeatureHistoryProjection(options)
    rawRef.raw = [rootSpan, started]
    projection.notify(rawRef.raw)
    await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    nowMs = baseMs + 150 * 60 * 1000
    rawRef.raw.push(terminal)
    await projection.refresh({ force: true })
    const waiting = projection.internalStore?.queryHistory({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: null, rawNewestAt: null, nowMs })
    assert.equal(waiting?.rows.find(row => row.start === iso(bucket5m(rootAt)))?.outcomes.pending, 1)
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = done.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.ok(row)
    assert.equal(row.outcomes.completed, 1, 'the scheduled pass settles the orphaned business')
    assert.equal(row.outcomes.pending, 0)
    assert.equal(done.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection advances past a permanently over-budget bucket without rescanning it', {
  category: 'unit', reason: 'A 5 minute bucket that still exceeds the read budget is permanent for the immutable archive; the backfill must record the gap and continue instead of retrying the slice forever.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-permanent-budget-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 6 * 60 * 60 * 1000
  const badStart = baseMs + 30 * 60 * 1000, badEnd = badStart + historyBucketMs['5m']
  const rawRef = { raw: businessRecords({ plan: 'plan-after-bad', offsetMs: 3 * 60 * 60 * 1000, trace: '3', span: 'c', outcome: 'completed' }) }
  const badReads: Array<{ since: number; until: number }> = []
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      if (since < badEnd && until > badStart) { badReads.push({ since, until }); throw new HttpError(422, 'over budget') }
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    assert.ok(badReads.length > 0, 'the permanent bucket was attempted during the first slice')
    const afterFirst = await projection.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const pendingGap = afterFirst.completeness.gaps.find(gap => gap.reason === 'backfill-pending')
    assert.ok(pendingGap)
    assert.equal(pendingGap.start, iso(baseMs + 2 * 60 * 60 * 1000), 'the backfill pointer advanced past the failed slice')
    assert.ok(afterFirst.completeness.gaps.some(gap => gap.reason === 'read-budget'))
    const attemptsBefore = badReads.length
    await projection.refresh({ force: true })
    await projection.refresh({ force: true })
    assert.equal(badReads.length, attemptsBefore, 'later refreshes never rescan the permanently over-budget bucket')
    const done = await projection.query({ resolution: '1h', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(done.completeness.gaps.some(gap => gap.reason === 'backfill-pending'), false, 'the backfill completes the remaining archive')
    assert.ok(done.completeness.gaps.some(gap => gap.reason === 'read-budget'), 'the permanent gap stays explicit')
    const projected = await projection.query({ resolution: '5m', sinceMs: baseMs + 3 * 60 * 60 * 1000, untilMs: baseMs + 3 * 60 * 60 * 1000 + historyBucketMs['5m'], nowMs })
    assert.equal(projected.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'slices after the permanent gap are still projected')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection leaves a permanent observation-unavailable dirty gap instead of rescanning it', {
  category: 'unit', reason: 'An unreadable archive chunk outside the live window must stay an explicit gap instead of being queued back forever.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-permanent-unavailable-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 3 * 60 * 60 * 1000
  const badStart = baseMs + 5 * 60 * 1000, badEnd = baseMs + 15 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  let unreadable = false
  const badReads: Array<{ since: number; until: number }> = []
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      if (unreadable && since < badEnd && until > badStart) { badReads.push({ since, until }); throw new Error('archive chunk unreadable') }
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, observe: { event() {} },
  }
  const late = businessRecords({ plan: 'plan-unreadable', offsetMs: 10 * 60 * 1000, trace: '4', span: 'd', outcome: 'completed' })
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    rawRef.raw.push(...late)
    unreadable = true
    projection.notify(late)
    await projection.refresh({ force: true })
    assert.ok(badReads.length > 0)
    const failed = await projection.query({ resolution: '5m', sinceMs: baseMs + 5 * 60 * 1000, untilMs: baseMs + 15 * 60 * 1000, nowMs })
    assert.equal(failed.rows.reduce((sum, row) => sum + row.observed, 0), 0)
    assert.ok(failed.completeness.gaps.some(gap => gap.reason === 'observation-unavailable'))
    const attemptsBefore = badReads.length
    await projection.refresh({ force: true })
    assert.ok(badReads.length > attemptsBefore, 'a transient read failure is retried')
    const afterRetry = badReads.length
    await projection.refresh({ force: true })
    assert.ok(badReads.length > afterRetry, 'bounded retries continue before declaring the gap permanent')
    const exhaustedAt = badReads.length
    await projection.refresh({ force: true })
    assert.equal(badReads.length, exhaustedAt, 'after bounded retries the unreadable range is not rescanned')
    const after = await projection.query({ resolution: '5m', sinceMs: baseMs + 5 * 60 * 1000, untilMs: baseMs + 15 * 60 * 1000, nowMs })
    assert.ok(after.completeness.gaps.some(gap => gap.reason === 'observation-unavailable'), 'the permanent gap stays explicit')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection persists fallback dimensions for blank record component and version', {
  category: 'unit', reason: 'An accepted record with empty component or version must never persist a row that breaks history loading or the UI contract after restart.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-blank-dimensions-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  const plan = 'plan-blank'
  const blankAt = baseMs + 2 * 60 * 1000
  const common = {
    operationId: plan, traceId: '1'.repeat(32), nodeId: 'node-1',
    attributes: { 'update.plan_id': plan },
  }
  const rawRef: { raw: TelemetryRecord[] } = {
    raw: [
      { ...common, kind: 'event', name: 'noise.started', status: 'ok', spanId: 'b'.repeat(16), componentId: '   ', version: '', startedAt: iso(blankAt), endedAt: iso(blankAt) },
      { ...common, kind: 'span', name: 'feature.root', status: 'ok', spanId: 'a'.repeat(16), componentId: 'client-core', version: '', startedAt: iso(blankAt + 100), endedAt: iso(blankAt + 900) },
    ],
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(result.rows.length, 1)
    assert.equal(result.rows[0]?.componentId, 'unknown')
    assert.equal(result.rows[0]?.version, 'unknown')
    assert.equal(result.rows[0]?.observed, 1)
    await projection.close()
    const reopened = await openFeatureHistoryStore(file, nowMs)
    const stored = reopened.queryHistory({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs })
    assert.equal(stored.rows[0]?.componentId, 'unknown')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history store folds archive backfill older than the 5m retention into hourly and daily tiers', {
  category: 'unit', reason: 'Archive retention longer than the 5m query window must still populate the hourly and daily history it covers.',
}, () => {
  const nowMs = baseMs
  const store = createFeatureHistoryStore()
  const start = bucket5m(nowMs - 10 * 24 * 60 * 60 * 1000)
  const buckets = new Map<number, Map<string, StoredFeatureHistoryRow>>()
  for (let index = 0; index < 24; index++) {
    const bucketStart = start + index * historyBucketMs['5m']
    const key = historyDimensionKey('feature-x', 'client-core', '1.0.0')
    buckets.set(bucketStart, new Map([[key, sampleRow({ bucketStart, outcomes: { completed: 1 }, durations: [100] })]]))
  }
  store.replaceBaseBuckets(buckets, nowMs)
  const hourly = store.queryHistory({ resolution: '1h', sinceMs: start, untilMs: start + 2 * 60 * 60 * 1000, rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(hourly.rows.length, 2)
  assert.equal(hourly.rows.reduce((sum, row) => sum + row.observed, 0), 24)
  const daily = store.queryHistory({ resolution: '1d', sinceMs: start, untilMs: start + 24 * 60 * 60 * 1000, rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(daily.rows.reduce((sum, row) => sum + row.observed, 0), 24)
  const five = store.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + 2 * 60 * 60 * 1000, rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(five.rows.length, 0, 'the internal base ledger beyond 7d is not exposed as 5m history')
  const old40 = bucket5m(nowMs - 40 * 24 * 60 * 60 * 1000)
  store.replaceBaseBuckets(bucketMap([sampleRow({ bucketStart: old40, outcomes: { completed: 1 }, durations: [100] })]), nowMs)
  const oldDaily = store.queryHistory({ resolution: '1d', sinceMs: old40, untilMs: old40 + 24 * 60 * 60 * 1000, rawOldestMs: null, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(oldDaily.rows.reduce((sum, row) => sum + row.observed, 0), 1)
  const oldHourly = store.queryHistory({ resolution: '1h', sinceMs: old40, untilMs: old40 + 60 * 60 * 1000, rawOldestMs: null, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(oldHourly.rows.length, 0)
})

caseTest('history store keeps pruned-boundary hour and day rollups exact when a surviving 5m bucket is replaced', {
  category: 'unit', reason: 'Rebuilding a rollup at the 5m retention boundary must not drop base contributions already older than the 5m query window.',
}, () => {
  const store = createFeatureHistoryStore()
  const finalNow = baseMs + 30 * 60 * 1000
  const cutoff = finalNow - 7 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000
  const hourStart = Math.floor(cutoff / historyBucketMs['1h']) * historyBucketMs['1h']
  const insertNow = hourStart + 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000
  const buckets = new Map<number, Map<string, StoredFeatureHistoryRow>>()
  for (let index = 0; index < 12; index++) {
    const bucketStart = hourStart + index * historyBucketMs['5m']
    const key = historyDimensionKey('feature-x', 'client-core', '1.0.0')
    buckets.set(bucketStart, new Map([[key, sampleRow({ bucketStart, outcomes: { completed: 1 }, durations: [100] })]]))
  }
  store.replaceBaseBuckets(buckets, insertNow)
  store.prune(finalNow)
  const before = store.queryHistory({ resolution: '1h', sinceMs: hourStart, untilMs: hourStart + 60 * 60 * 1000, rawOldestMs: null, rawNewestAt: iso(finalNow), nowMs: finalNow })
  assert.equal(before.rows.reduce((sum, row) => sum + row.observed, 0), 12)
  const replacedStart = hourStart + 9 * historyBucketMs['5m']
  store.replaceBaseBuckets(bucketMap([sampleRow({ bucketStart: replacedStart, outcomes: { completed: 2 }, durations: [100, 100] })]), finalNow)
  const hourly = store.queryHistory({ resolution: '1h', sinceMs: hourStart, untilMs: hourStart + 60 * 60 * 1000, rawOldestMs: null, rawNewestAt: iso(finalNow), nowMs: finalNow })
  assert.equal(hourly.rows.reduce((sum, row) => sum + row.observed, 0), 13)
  const daily = store.queryHistory({ resolution: '1d', sinceMs: hourStart, untilMs: hourStart + 24 * 60 * 60 * 1000, rawOldestMs: null, rawNewestAt: iso(finalNow), nowMs: finalNow })
  assert.equal(daily.rows.reduce((sum, row) => sum + row.observed, 0), 13)
  const five = store.queryHistory({ resolution: '5m', sinceMs: replacedStart, untilMs: replacedStart + historyBucketMs['5m'], rawOldestMs: null, rawNewestAt: iso(finalNow), nowMs: finalNow })
  assert.equal(five.rows[0]?.observed, 2)
})

caseTest('history projection preserves persisted buckets when the raw evidence lower bound is unknown', {
  category: 'unit', reason: 'When the archive has been cleared, late telemetry must not clear or partially overwrite persisted buckets that were built from richer evidence.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-lost-boundary-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 3 * 60 * 60 * 1000
  let oldestAt: string | null = iso(baseMs)
  const rawRef = {
    raw: [
      ...businessRecords({ plan: 'plan-old-a', offsetMs: 10 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed' }),
      ...businessRecords({ plan: 'plan-old-b', offsetMs: 20 * 60 * 1000, trace: '2', span: 'b', outcome: 'completed' }),
    ],
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt, newestAt: iso(nowMs) }), minRefreshIntervalMs: 60 * 60 * 1000, observe: { event() {} },
  }
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    const before = await first.query({ resolution: '5m', sinceMs: baseMs, untilMs: baseMs + 30 * 60 * 1000, nowMs })
    assert.equal(before.rows.reduce((sum, row) => sum + row.observed, 0), 2)
    await first.close()

    oldestAt = null
    rawRef.raw = businessRecords({ plan: 'plan-late-old', offsetMs: 10 * 60 * 1000, trace: '9', span: 'z', outcome: 'completed' })
    const cleared = await openFeatureHistoryProjection(options)
    cleared.notify(rawRef.raw)
    await cleared.refresh({ force: true })
    const after = await cleared.query({ resolution: '5m', sinceMs: baseMs, untilMs: baseMs + 30 * 60 * 1000, nowMs })
    assert.equal(after.rows.reduce((sum, row) => sum + row.observed, 0), 2, 'persisted buckets are neither cleared nor partially overwritten')
    assert.equal(after.rows.find(row => row.start === iso(baseMs + 10 * 60 * 1000))?.outcomes.completed, 1)
    assert.equal(after.rows.every(row => row.evidence === 'unknown'), true)
    oldestAt = iso(baseMs + 5 * 60 * 1000)
    await cleared.refresh({ force: true })
    const stillFrozen = await cleared.query({ resolution: '5m', sinceMs: baseMs, untilMs: baseMs + 30 * 60 * 1000, nowMs })
    assert.equal(stillFrozen.rows.reduce((sum, row) => sum + row.observed, 0), 2)
    nowMs = baseMs + 3 * 60 * 60 * 1000 + 10 * 60 * 1000
    const live = businessRecords({ plan: 'plan-after-loss', offsetMs: (3 * 60 * 60 + 9 * 60) * 1000, trace: '8', span: 'y', outcome: 'completed' })
    rawRef.raw = [...rawRef.raw, ...live]
    cleared.notify(live)
    await cleared.refresh({ force: true })
    const projected = await cleared.query({ resolution: '5m', sinceMs: baseMs + 3 * 60 * 60 * 1000 + 5 * 60 * 1000, untilMs: baseMs + 3 * 60 * 60 * 1000 + 10 * 60 * 1000, nowMs })
    assert.equal(projected.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'new buckets after the loss still project')
    await cleared.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection clamps a far-future terminal timestamp to a bounded reschedule range', {
  category: 'unit', reason: 'A far-future endedAt must not expand the orphan reschedule into an unbounded number of archived chunks.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-future-terminal-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  let reads = 0
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 1_000
  const operationId = 'op-future-terminal', traceId = 'a'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0' }
  const rootSpan: TelemetryRecord = { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', attributes: { 'update.plan_id': 'plan-future-terminal' }, startedAt: iso(rootAt), endedAt: iso(rootAt + 900) }
  const started: TelemetryRecord = { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { 'update.plan_id': 'plan-future-terminal', name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) }
  try {
    const projection = await openFeatureHistoryProjection(options)
    rawRef.raw = [rootSpan, started]
    projection.notify(rawRef.raw)
    await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    nowMs = baseMs + 3 * 60 * 60 * 1000
    const terminalStart = nowMs - 5 * 60 * 1000
    const terminal: TelemetryRecord = {
      ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
      startedAt: iso(terminalStart), endedAt: iso(nowMs + 7 * 24 * 60 * 60 * 1000),
    }
    rawRef.raw.push(terminal)
    reads = 0
    await projection.refresh({ force: true })
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = done.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.ok(row)
    assert.equal(row.outcomes.completed, 1)
    assert.ok(reads < 30, `the reschedule stays bounded (reads=${reads})`)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history store bounds a bucket over the row cardinality cap and records a limit gap', {
  category: 'unit', reason: 'Node-controlled component and version dimensions must not grow one bucket into an unbounded number of persisted rows.',
}, () => {
  const nowMs = baseMs
  const start = bucket5m(nowMs)
  const store = createFeatureHistoryStore()
  const rows = new Map<string, StoredFeatureHistoryRow>()
  for (let index = 0; index < 200; index++) {
    const version = `1.0.${index}`
    rows.set(historyDimensionKey('feature-x', `component-${index}`, version), sampleRow({
      bucketStart: start, componentId: `component-${index}`, version, outcomes: { completed: 1 }, durations: [100],
    }))
  }
  store.replaceBaseBuckets(new Map([[start, rows]]), nowMs)
  const result = store.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(result.rows.length, 1, 'the bucket is folded to one bounded summary row')
  assert.equal(result.rows[0]?.componentId, 'unknown')
  assert.equal(result.rows[0]?.version, 'unknown')
  assert.equal(result.rows[0]?.observed, 200, 'the folded row preserves the observed total')
  assert.ok(result.completeness.gaps.some(gap => gap.reason === 'cardinality-limit'))
  assert.equal(store.snapshot().tiers['5m'].length, 1)
  store.clearGaps(new Set([start]), nowMs)
  store.replaceBaseBuckets(new Map([[start, rows]]), nowMs + 60_000)
  const again = store.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.ok(again.completeness.gaps.some(gap => gap.reason === 'cardinality-limit'), 'the folded bucket stays an explicit gap on later refreshes')
  const reopened = createFeatureHistoryStore(checkedHistoryState(store.snapshot()))
  const persisted = reopened.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.ok(persisted.completeness.gaps.some(gap => gap.reason === 'cardinality-limit'), 'the limit gap survives a restart')
  store.replaceBaseBuckets(bucketMap([sampleRow({ bucketStart: start, outcomes: { completed: 1 }, durations: [100] })]), nowMs + 120_000)
  const fits = store.queryHistory({ resolution: '5m', sinceMs: start, untilMs: start + historyBucketMs['5m'], rawOldestMs: start, rawNewestAt: iso(nowMs), nowMs })
  assert.equal(fits.completeness.gaps.some(gap => gap.reason === 'cardinality-limit'), false, 'a bucket that fits the cap clears its own limit gap')
})

caseTest('history store keeps recorded gaps within the loadable bound through every mutation', {
  category: 'unit', reason: 'Splitting one recorded gap must not push the gap list past the count the loader accepts, which would make the persisted history permanently unloadable after a restart.',
}, () => {
  const nowMs = baseMs
  const store = createFeatureHistoryStore()
  const width = historyBucketMs['5m']
  const first = bucket5m(baseMs - 400 * width)
  const bucketEnd = (bucketStart: number) => iso(bucketStart + width)
  const target = first + 3 * width
  store.recordGap({ resolution: '5m', start: iso(target), end: bucketEnd(target + 2 * width), reason: 'cardinality-limit' }, nowMs)
  for (let index = 1; index < 64; index++) {
    const start = first + index * 10 * width
    store.recordGap({ resolution: '5m', start: iso(start), end: bucketEnd(start), reason: 'cardinality-limit' }, nowMs)
  }
  const atCap = store.snapshot().coverage.gaps.length
  assert.equal(atCap, 64)
  store.replaceBaseBuckets(bucketMap([sampleRow({ bucketStart: target + width, outcomes: { completed: 1 }, durations: [100] })]), nowMs)
  const gaps = store.snapshot().coverage.gaps
  assert.ok(gaps.length <= 64, `the gap list stays within the loadable bound (${gaps.length})`)
  const reported = store.queryHistory({ resolution: '1h', sinceMs: first, untilMs: first + 700 * width, rawOldestMs: first, rawNewestAt: iso(nowMs), nowMs })
  assert.ok(reported.completeness.gaps.length <= 64, `a query reports at most the loadable gap count (${reported.completeness.gaps.length})`)
  assert.doesNotThrow(() => checkedHistoryState(JSON.parse(JSON.stringify(store.snapshot()))))
  assert.equal(gaps.some(gap => Date.parse(gap.start) === target + width), false, 'the refilled bucket no longer carries a limit gap')
})

caseTest('history store does not rewrite for a refreshedAt-only heartbeat', {
  category: 'unit', reason: 'A refresh that changed no bucket or coverage boundary must not force a full snapshot fsync rewrite.',
}, () => {
  const store = createFeatureHistoryStore()
  store.markClean()
  const changed = store.updateCoverage({ refreshedAt: iso(baseMs + 1_000) }, baseMs + 1_000)
  assert.equal(changed, true)
  assert.equal(store.dirty, false, 'a heartbeat alone is not a persisted content change')
  store.updateCoverage({ rawOldestAt: iso(baseMs) }, baseMs + 2_000)
  assert.equal(store.dirty, true)
})

caseTest('history projection notify ignores hidden-node and browser-only telemetry', {
  category: 'unit', reason: 'Only records that can enter the projection may arm a background refresh.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-notify-visibility-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  let reads = 0
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 60_000, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    reads = 0
    const hidden = businessRecords({ plan: 'plan-hidden', offsetMs: 2 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed', nodeId: 'node-hidden' })
    const browser = businessRecords({ plan: 'plan-browser', offsetMs: 2 * 60 * 1000, trace: '2', span: 'b', outcome: 'completed', nodeId: controlBrowserObservationNodeId })
    rawRef.raw.push(...hidden, ...browser)
    projection.notify([...hidden, ...browser])
    const throttled = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(reads, 0, 'hidden/browser telemetry does not arm a forced refresh')
    assert.equal(throttled.rows.length, 0)
    const visible = businessRecords({ plan: 'plan-visible', offsetMs: 2 * 60 * 1000, trace: '3', span: 'c', outcome: 'completed' })
    rawRef.raw.push(...visible)
    projection.notify(visible)
    const fresh = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.ok(reads > 0, 'visible telemetry still forces the pending refresh')
    assert.equal(fresh.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('history projection retries a transient archive timeout instead of dropping the backfill slice', {
  category: 'unit', reason: 'A read timeout does not prove the immutable archive chunk is corrupt; the backfill slice must be retried and recovered.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-timeout-retry-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 6 * 60 * 60 * 1000
  const rawRef = { raw: businessRecords({ plan: 'plan-timeout-retry', offsetMs: 60 * 60 * 1000, trace: '3', span: 'c', outcome: 'completed' }) }
  let oldReadsFail = true
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      if (oldReadsFail && until <= baseMs + 3 * 60 * 60 * 1000) {
        throw Object.assign(new Error('archive read timed out'), { name: 'TimeoutError' })
      }
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 60 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const failed = await projection.query({ resolution: '5m', sinceMs: baseMs + 55 * 60 * 1000, untilMs: baseMs + 65 * 60 * 1000, nowMs })
    assert.equal(failed.rows.reduce((sum, row) => sum + row.observed, 0), 0)
    assert.ok(failed.completeness.gaps.some(gap => gap.reason === 'observation-unavailable'))
    oldReadsFail = false
    await projection.refresh({ force: true })
    const recovered = await projection.query({ resolution: '5m', sinceMs: baseMs + 55 * 60 * 1000, untilMs: baseMs + 65 * 60 * 1000, nowMs })
    assert.equal(recovered.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the timed-out slice is retried after the timeout clears')
    assert.equal(recovered.rows[0]?.outcomes.completed, 1)
    assert.equal(recovered.completeness.gaps.length, 0)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection clamps extreme business durations and reloads safely', {
  category: 'unit', reason: 'A far-future endedAt must not overflow duration sums into unsafe integers that make the persisted history unloadable after restart.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-extreme-duration-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  const farFuture = '+275760-09-13T00:00:00.000Z'
  const recordsFor = (plan: string, trace: string, span: string): TelemetryRecord[] => {
    const common = { operationId: plan, traceId: trace.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': plan } }
    return [
      { ...common, kind: 'span', name: 'feature.root', spanId: span.repeat(16), status: 'ok', startedAt: iso(baseMs + 2 * 60 * 1000), endedAt: farFuture },
      { ...common, kind: 'event', name: 'root.accepted', spanId: 'f'.repeat(16), parentSpanId: span.repeat(16), status: 'ok', startedAt: farFuture, endedAt: farFuture },
    ]
  }
  const rawRef = { raw: [...recordsFor('plan-extreme-a', '1', 'a'), ...recordsFor('plan-extreme-b', '2', 'b')] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = result.rows.find(candidate => candidate.start === iso(bucket5m(baseMs + 2 * 60 * 1000)))
    assert.ok(row)
    assert.equal(row.observed, 2)
    assert.equal(row.durationMs?.max, 7 * 24 * 60 * 60 * 1000)
    assert.ok(Number.isSafeInteger(projection.internalStore?.snapshot().tiers['5m'][0]?.durationSum))
    await projection.close()
    const reopened = await openFeatureHistoryStore(file, nowMs)
    const stored = reopened.queryHistory({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs })
    assert.equal(stored.rows.find(candidate => candidate.start === row.start)?.observed, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history work planning bounds a pass and replaces a bucket only from a complete evidence closure', {
  category: 'unit', reason: 'Queued work and bucket ownership are the two places where node controlled timestamps used to decide how much a refresh reads and what it may overwrite.',
}, () => {
  const width = historyBucketMs['5m']
  const merged = insertWorkInterval(insertWorkInterval([], { start: baseMs, end: baseMs + width }, 4), { start: baseMs + width, end: baseMs + 3 * width }, 4)
  assert.deepEqual(merged, [{ start: baseMs, end: baseMs + 3 * width }])
  const crowded = boundWorkQueue(Array.from({ length: 10 }, (_, index) => ({ start: baseMs + index * 2 * width, end: baseMs + index * 2 * width + width })), 3)
  assert.equal(crowded.length, 3, 'the queue keeps at most the configured entries')
  assert.equal(crowded[0]?.start, baseMs, 'consolidation never drops work')
  assert.equal(crowded.at(-1)?.end, baseMs + 19 * width)
  const budget = 2 * 60 * 60 * 1000
  const long = [{ start: baseMs, end: baseMs + 26 * 60 * 60 * 1000 }]
  const first = takeBackgroundWork(long, budget)
  assert.equal(first.spanMs, budget, 'one pass reads at most the background budget')
  assert.deepEqual(first.deferred, [{ start: baseMs + budget, end: baseMs + 26 * 60 * 60 * 1000 }])
  const second = takeBackgroundWork(first.deferred, budget)
  assert.equal(second.intervals[0]?.start, baseMs + budget, 'the next pass continues where the previous one stopped')
  const margin = 30 * 60 * 1000
  const interval = { start: baseMs, end: baseMs + 60 * 60 * 1000 }
  const full = resolveOwnedBuckets({ intervals: [interval], covered: [{ start: baseMs - 2 * margin, end: baseMs + 90 * 60 * 1000 }], marginMs: margin })
  assert.ok(full.has(baseMs), 'a bucket whose full closure was read is replaceable')
  const noLeftMargin = resolveOwnedBuckets({ intervals: [interval], covered: [{ start: baseMs - margin + width, end: baseMs + 90 * 60 * 1000 }], marginMs: margin })
  assert.equal(noLeftMargin.has(baseMs), false, 'a bucket without its left margin is not replaceable')
  const noRightMargin = resolveOwnedBuckets({ intervals: [interval], covered: [{ start: baseMs - 2 * margin, end: baseMs + 60 * 60 * 1000 }], marginMs: margin })
  assert.equal(noRightMargin.has(baseMs + 55 * 60 * 1000), false, 'a bucket whose trailing margin was not read is not replaceable')
  const rejected = resolveOwnedBuckets({ intervals: [interval], covered: [{ start: baseMs - 2 * margin, end: baseMs + 90 * 60 * 1000 }], marginMs: margin, accept: () => false })
  assert.equal(rejected.size, 0, 'evidence floors still veto replacement')
  assert.equal(classifyReadFailure(new HttpError(422, 'over budget')), 'read-budget')
  assert.equal(classifyReadFailure(new HttpError(429, 'busy')), 'busy')
  assert.equal(classifyReadFailure(Object.assign(new Error('archive read timed out'), { name: 'TimeoutError' })), 'observation-unavailable')
})

caseTest('history projection bounds the work one refresh does for node reported timestamps', {
  category: 'unit', reason: 'A node may report records whose timestamps span months; a single refresh must not split that span into thousands of archive reads.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-bounded-work-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  let reads = 0
  holdTimeout(t, 50)
  const rawRef = { raw: [] as TelemetryRecord[] }
  for (let index = 1; index <= 2160; index++) {
    rawRef.raw.push(...businessRecords({
      plan: `plan-spread-${index}`, offsetMs: -index * 60 * 60 * 1000,
      trace: index.toString(16).slice(-1), span: (index % 16).toString(16), outcome: 'completed',
    }))
  }
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 91 * 24 * 60 * 60 * 1000), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    await projection.refresh({ force: true })
    const firstPass = reads
    assert.ok(firstPass <= 12, `one refresh stays within the live window plus one background slice (reads=${firstPass})`)
    reads = 0
    await projection.refresh({ force: true })
    assert.ok(reads > 0, 'the queued span keeps making progress')
    assert.ok(reads <= firstPass, `every later refresh is bounded too (reads=${reads})`)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection drains a long queued span across bounded refreshes', {
  category: 'unit', reason: 'Bounding one pass must not lose the rest of the reported range: the queue drains pass by pass.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-drain-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  const entities = 48
  const rawRef = { raw: [] as TelemetryRecord[] }
  for (let index = 1; index <= entities; index++) {
    rawRef.raw.push(...businessRecords({
      plan: `plan-drain-${index}`, offsetMs: -index * 60 * 60 * 1000,
      trace: index.toString(16).slice(-1), span: (index % 16).toString(16), outcome: 'completed',
    }))
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 3 * 24 * 60 * 60 * 1000), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    for (let pass = 0; pass < 14; pass++) await projection.refresh({ force: true })
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs - 3 * 24 * 60 * 60 * 1000, untilMs: nowMs, nowMs })
    assert.equal(result.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), entities, 'every queued business is projected once the queue drains')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection reports queued but unprojected ranges as explicit gaps', {
  category: 'unit', reason: 'Work that is queued across refreshes must be visible as a gap so a query never presents partially drained history as gap-free results.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-pending-gap-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  const entities = 10
  const rawRef = { raw: [] as TelemetryRecord[] }
  for (let index = 0; index < entities; index++) {
    rawRef.raw.push(...businessRecords({
      plan: `plan-pending-gap-${index}`, offsetMs: -(index * 60 * 60 * 1000) - 120 * 60 * 1000,
      trace: 'a', span: 'b', outcome: 'completed',
    }))
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 12 * 60 * 60 * 1000), newestAt: iso(nowMs) }),
    minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const whole = { resolution: '5m' as const, sinceMs: baseMs - 12 * 60 * 60 * 1000, untilMs: nowMs, nowMs }
  const projection = await openFeatureHistoryProjection(options)
  const stored = () => projection.internalStore!.queryHistory({ ...whole, rawOldestMs: baseMs - 12 * 60 * 60 * 1000, rawNewestAt: iso(nowMs) })
  try {
    projection.notify(rawRef.raw)
    await projection.refresh({ force: true })
    const partial = stored()
    const partialObserved = partial.rows.reduce((sum, row) => sum + row.observed, 0)
    assert.ok(partialObserved < entities, `the first pass projects only part of the queued span (observed=${partialObserved})`)
    assert.ok(partial.completeness.gaps.some(gap => gap.reason === 'backfill-pending'),
      'the range that is still queued is an explicit pending gap')
    for (let pass = 0; pass < 12; pass++) await projection.refresh({ force: true })
    const drained = stored()
    assert.equal(drained.rows.reduce((sum, row) => sum + row.observed, 0), entities, 'the queue drains over later passes')
    assert.equal(drained.completeness.gaps.length, 0, 'no pending gap remains once the queue is drained')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection skips reading while the evidence source is unavailable', {
  category: 'unit', reason: 'An observation store that failed to restore cannot answer a read; the projection must keep its queued work instead of failing reads on every refresh and inflating the store read-failure counter.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-evidence-unavailable-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000
  let available = false
  let failedReads = 0
  const rawRef = { raw: businessRecords({ plan: 'plan-unavailable', offsetMs: 2 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed' }) }
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true) {
      if (!available) {
        failedReads++
        throw new Error('observation storage is unavailable')
      }
      const since = Date.parse(window.since!), until = Date.parse(window.until!)
      return rawRef.raw.filter(record => { const at = Date.parse(record.startedAt); return at >= since && at < until && predicate(record) })
    },
    async readEvidence(predicate = () => true) {
      return available
        ? { available: true as const, records: rawRef.raw.filter(predicate) }
        : { available: false as const, reason: 'storage-unavailable' as const, records: [] as const }
    },
  }
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: available ? iso(baseMs) : null, newestAt: available ? iso(nowMs) : null, available }),
    minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    await projection.refresh({ force: true })
    await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(failedReads, 0, 'an unavailable evidence source is never read')
    assert.equal(projection.health().available, true, 'the history store stays readable with an unavailable evidence source')
    available = true
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.ok(failedReads === 0, 'the recovered source is read successfully')
    assert.equal(result.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'the queued work runs once evidence is available again')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection never downgrades a settled bucket from a truncated read', {
  category: 'unit', reason: 'A replayed or late record must not re-own a settled long business bucket using a read that cannot see its terminal, which would replace the completed outcome with pending.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-downgrade-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 160 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  holdTimeout(t, 50)
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 60 * 1000, terminalAt = baseMs + 150 * 60 * 1000
  const operationId = 'op-downgrade', traceId = 'c'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0' }
  const attributes = { 'update.plan_id': 'plan-downgrade' }
  const rootRecords: TelemetryRecord[] = [
    { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', attributes, startedAt: iso(rootAt), endedAt: iso(rootAt + 900) },
    { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { ...attributes, name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) },
  ]
  const terminal: TelemetryRecord = { ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', startedAt: iso(terminalAt), endedAt: iso(terminalAt) }
  rawRef.raw = [...rootRecords, terminal]
  const bucketStart = iso(bucket5m(rootAt))
  const reading = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs })
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    await projection.refresh({ force: true })
    assert.equal(reading(projection).rows.find(row => row.start === bucketStart)?.outcomes.completed, 1, 'the long business settles first')
    nowMs = baseMs + 300 * 60 * 1000
    rawRef.raw = [...rootRecords, terminal]
    projection.notify(rootRecords)
    await projection.refresh({ force: true })
    const afterReplay = reading(projection).rows.find(row => row.start === bucketStart)
    assert.equal(afterReplay?.outcomes.completed, 1, 'the replayed root keeps the settled outcome')
    assert.equal(afterReplay?.outcomes.pending, 0, 'the truncated read is not written as pending')
    await projection.refresh({ force: true })
    const scheduled = reading(projection).rows.find(row => row.start === bucketStart)
    assert.equal(scheduled?.outcomes.completed, 1)
    assert.equal(reading(projection).rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the business is never counted twice')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection stops rescheduling a business longer than one pass can settle', {
  category: 'unit', reason: 'A root and terminal further apart than the settlement window must keep the last observed outcome instead of being rescanned on every refresh.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-unsettleable-'))
  const file = join(root, 'history.json')
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  let reads = 0
  holdTimeout(t, 50)
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const rootAt = baseMs + 1_000, terminalAt = baseMs + 8 * 60 * 60 * 1000
  const operationId = 'op-settle-window', traceId = 'b'.repeat(32)
  const common = { operationId, traceId, nodeId: 'node-1', componentId: 'client-core', version: '1.0.0' }
  const attributes = { 'update.plan_id': 'plan-settle-window' }
  rawRef.raw = [
    { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', attributes, startedAt: iso(rootAt), endedAt: iso(rootAt + 900) },
    { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { ...attributes, name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) },
  ]
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    nowMs = terminalAt + 2 * 60 * 1000
    rawRef.raw.push({ ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', startedAt: iso(terminalAt), endedAt: iso(terminalAt) })
    reads = 0
    await projection.refresh({ force: true })
    const liveOnly = reads
    for (let pass = 0; pass < 3; pass++) {
      reads = 0
      await projection.refresh({ force: true })
      assert.ok(reads <= liveOnly, `refresh ${pass + 1} reads only the live window (live=${liveOnly}, reads=${reads})`)
    }
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = result.rows.find(candidate => candidate.start === iso(bucket5m(rootAt)))
    assert.equal(row?.outcomes.pending, 1, 'the business keeps its last observed outcome instead of being lost')
    assert.equal(result.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection re-queues a bucket whose settlement closure it could not cover', {
  category: 'unit', reason: 'A bucket the pass owns but drops from the replacement set because its settlement closure was not read is unconfirmed: queue advancement must not skip it, or its rows are lost silently with no gap reported.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-dropped-bucket-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 8 * 60 * 60 * 1000
  const bucketStart = bucket5m(baseMs + 60 * 60 * 1000)
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-done', offsetMs: 60 * 60 * 1000, trace: '1', span: 'a', outcome: 'completed' }),
    ...businessRecords({ plan: 'plan-open', offsetMs: 60 * 60 * 1000 + 120_000, trace: '2', span: 'b', outcome: 'pending' }),
  ]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    let passes = 0
    while (passes < 24) {
      await projection.refresh({ force: true })
      passes++
      if (!projection.health().gaps.length) break
    }
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const row = result.rows.find(candidate => candidate.start === iso(bucketStart))
    assert.ok(row, `the dropped bucket must be projected once the queue drains (${passes} passes)`)
    assert.equal(row.outcomes.completed, 1, 'the settled business in the dropped bucket is not lost')
    assert.equal(row.outcomes.pending, 1, 'the open business in the dropped bucket is not lost')
    assert.equal(result.rows.reduce((sum, candidate) => sum + candidate.observed, 0), 2)
    assert.equal(projection.health().gaps.length, 0, 'a drained queue reports no pending gap')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection repairs a corrected outcome observed through a read margin', {
  category: 'unit', reason: 'A business that settled earlier can report a new outcome while its root bucket is only visible through a read margin; that conclusion must be scheduled and persisted instead of leaving the stale outcome and counting the retry separately.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-correction-'))
  const file = join(root, 'history.json')
  const nowRef = { value: baseMs + 10 * 60 * 1000 }
  const rawRef = { raw: [] as TelemetryRecord[] }
  const failed = businessRecords({ plan: 'plan-retry', offsetMs: 60_000, trace: '3', span: 'c', outcome: 'failed' })
  rawRef.raw = [...failed]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({ resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value })
  const total = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    read(projection).rows.reduce((sum, row) => sum + row.observed, 0)
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    await projection.refresh({ force: true })
    assert.equal(read(projection).rows.find(row => row.start === iso(bucket5m(baseMs + 60_000)))?.outcomes.failed, 1, 'the first attempt settles as failed')
    rawRef.raw.push(...businessRecords({ plan: 'plan-retry', offsetMs: 75 * 60 * 1000, trace: '4', span: 'd', outcome: 'completed' }))
    nowRef.value = baseMs + 95 * 60 * 1000
    projection.notify(rawRef.raw.slice(-2))
    for (let pass = 0; pass < 4; pass++) await projection.refresh({ force: true })
    const repaired = read(projection).rows.find(row => row.start === iso(bucket5m(baseMs + 60_000)))
    assert.equal(repaired?.outcomes.completed, 1, 'the corrected outcome replaces the stale failure')
    assert.equal(repaired?.outcomes.failed, 0, 'the stale failure is gone')
    assert.equal(total(projection), 1, 'the retry is not counted as a second business')
    assert.deepEqual(projection.health().gaps, [], 'the repair leaves no pending work behind')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection folds a retried business into its own root bucket when a sibling business shares the row', {
  category: 'unit', reason: 'Rows aggregate businesses by feature/component/version, so a conclusion cannot be matched against row counts; the retry must fold into the same business root, replace the stale outcome and stay counted once after the root leaves the read window.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-shared-row-'))
  const file = join(root, 'history.json')
  const nowRef = { value: baseMs + 20 * 60 * 1000 }
  const rawRef = { raw: [] as TelemetryRecord[] }
  const bucket = bucket5m(baseMs + 60_000)
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-a', offsetMs: 60_000, trace: '5', span: 'a', outcome: 'completed' }),
    ...businessRecords({ plan: 'plan-b', offsetMs: 240_000, trace: '6', span: 'b', outcome: 'failed' }),
  ]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  const rowAt = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>, start: number) =>
    read(projection).rows.find(row => row.start === iso(start))
  const total = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    read(projection).rows.reduce((sum, row) => sum + row.observed, 0)
  try {
    const projection = await openFeatureHistoryProjection(options)
    projection.notify(rawRef.raw)
    await projection.refresh({ force: true })
    assert.equal(rowAt(projection, bucket)?.outcomes.completed, 1, 'A settles as completed')
    assert.equal(rowAt(projection, bucket)?.outcomes.failed, 1, 'B settles as failed')
    nowRef.value = baseMs + 95 * 60 * 1000
    rawRef.raw.push(...businessRecords({ plan: 'plan-b', offsetMs: 75 * 60 * 1000, trace: '7', span: 'c', outcome: 'completed' }))
    for (let pass = 0; pass < 6; pass++) await projection.refresh({ force: true })
    const folded = rowAt(projection, bucket)
    assert.equal(folded?.outcomes.completed, 2, 'the retry folds into its own root bucket alongside its sibling')
    assert.equal(folded?.outcomes.failed, 0, 'the stale failure is replaced')
    assert.equal(total(projection), 2, 'both businesses are still counted exactly once')
    for (let minutes = 100; minutes <= 165; minutes += 5) {
      nowRef.value = baseMs + minutes * 60 * 1000
      await projection.refresh({ force: true })
      assert.equal(total(projection), 2, `at +${minutes} minutes the retry is still counted once (total=${total(projection)})`)
    }
    assert.equal(rowAt(projection, bucket)?.outcomes.completed, 2, 'the root bucket keeps the folded conclusion')
    assert.equal(rowAt(projection, bucket)?.outcomes.failed, 0)
    assert.equal(rowAt(projection, bucket5m(baseMs + 75 * 60 * 1000)), undefined, 'no phantom business appears at the retry time')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection keeps a backfilled business root while its bucket is still in the ledger', {
  category: 'unit', reason: 'During archive backfill a business root is historical while the process clock is not: pruning the root memory by wall-clock age drops it the moment it is recorded and the later retry slice counts the business twice.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-backfill-root-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowMs = baseMs + 10 * hour
  const rootAt = baseMs + 30 * 60 * 1000
  const retryAt = baseMs + 150 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-archive', offsetMs: 30 * 60 * 1000, trace: 'a', span: 'a', outcome: 'failed' }),
    ...businessRecords({ plan: 'plan-archive', offsetMs: 150 * 60 * 1000, trace: 'b', span: 'b', outcome: 'completed' }),
  ]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    backfillSliceMs: hour, backgroundSliceMs: 6 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    for (let pass = 0; pass < 24; pass++) await projection.refresh({ force: true })
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const rootRow = result.rows.find(row => row.start === iso(bucket5m(rootAt)))
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the backfilled retry is not counted as a second business')
    assert.equal(rootRow?.outcomes.completed, 1, 'the retry outcome folds into the archived root bucket')
    assert.equal(rootRow?.outcomes.failed, 0, 'the archived failure is replaced')
    assert.equal(result.rows.find(row => row.start === iso(bucket5m(retryAt))), undefined, 'no phantom business appears at the retry time')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection resolves an upgraded store whose businesses were never indexed', {
  category: 'unit', reason: 'A store written before the root index existed has rows but no remembered roots: an unknown business must be resolved by indexing its ledger bucket, never treated as new, or an upgraded history double counts retries.',
}, async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'feature-history-upgrade-'))
  const file = join(rootDir, 'history.json')
  const hour = 60 * 60 * 1000
  const rootAt = baseMs + 5 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const nowRef = { value: baseMs + 30 * 60 * 1000 }
  rawRef.raw = [...businessRecords({ plan: 'plan-upgrade', offsetMs: 5 * 60 * 1000, trace: 'c', span: 'a', outcome: 'failed' })]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    await first.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete stored.indexedRanges
    stored.pendingRoots = []
    nowRef.value = baseMs + 3 * hour + 10 * 60 * 1000
    ;(stored.coverage as Record<string, unknown>).refreshedAt = iso(nowRef.value)
    await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')

    rawRef.raw.push(...businessRecords({ plan: 'plan-upgrade', offsetMs: 3 * hour, trace: 'd', span: 'b', outcome: 'completed' }))
    const upgraded = await openFeatureHistoryProjection(options)
    let passes = 0
    while (passes < 20) {
      await upgraded.refresh({ force: true })
      passes++
      const rows = read(upgraded).rows
      const observed = rows.reduce((sum, row) => sum + row.observed, 0)
      assert.ok(observed <= 1, `pass ${passes} counted the upgraded retry twice (observed=${observed})`)
      if (!upgraded.health().gaps.length && rows.some(row => row.outcomes.completed === 1)) break
    }
    const rows = read(upgraded).rows
    assert.equal(rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the pre-upgrade business is counted once after its retry')
    const rootRow = rows.find(row => row.start === iso(bucket5m(rootAt)))
    assert.equal(rootRow?.outcomes.completed, 1, 'the retry outcome lands in the pre-upgrade root bucket')
    assert.equal(rootRow?.outcomes.failed, 0)
    assert.equal(upgraded.health().gaps.length, 0, 'the upgraded store converges to no pending work')
    await upgraded.close()
  } finally { await rm(rootDir, { recursive: true, force: true }) }
})

caseTest('history store persists only whole bucket bounds so a real wall-clock survives a reload', {
  category: 'unit', reason: 'The retention bound is a wall-clock instant, not a bucket boundary: writing it into a persisted range makes the strict reader reject the whole history file on the next start.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-unaligned-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 10 * 60 * 1000 + 3_456
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs - 120 * 24 * 60 * 60 * 1000), newestAt: iso(nowMs) }),
    backfillSliceMs: 2 * 60 * 60 * 1000, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    assert.equal(first.health().available, true)
    await first.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as { indexedRanges?: Array<{ start: number; end: number }> }
    for (const range of stored.indexedRanges ?? []) {
      assert.equal(range.start % historyBucketMs['5m'], 0, `persisted index range start ${range.start} must align to a bucket`)
      assert.equal(range.end % historyBucketMs['5m'], 0, `persisted index range end ${range.end} must align to a bucket`)
    }
    const reopened = await openFeatureHistoryProjection(options)
    const health = reopened.health()
    assert.equal(health.available, true, `history reload failed: ${health.unavailableReason ?? 'unknown'}`)
    await reopened.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection keeps projecting the live window while the evidence boundary is unknown', {
  category: 'unit', reason: 'A bucket the projection can never own can never be indexed by it either: using one as an unindexed-root candidate would defer live businesses forever and starve the live window.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-unknown-boundary-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 10 * 60 * 1000 }
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [...businessRecords({ plan: 'plan-old', offsetMs: 60_000, trace: 'e', span: 'a', outcome: 'completed' })]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: null, newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: null, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  try {
    const first = await openFeatureHistoryProjection({ ...options, rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }) })
    await first.refresh({ force: true })
    await first.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete stored.indexedRanges
    stored.pendingRoots = []
    ;(stored.coverage as Record<string, unknown>).rawOldestAt = null
    ;(stored.coverage as Record<string, unknown>).refreshedAt = iso(nowRef.value)
    await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')

    nowRef.value = baseMs + 3 * hour + 10 * 60 * 1000
    const liveOffset = nowRef.value - baseMs - 5 * 60 * 1000
    rawRef.raw.push(...businessRecords({ plan: 'plan-live', offsetMs: liveOffset, trace: 'f', span: 'b', outcome: 'completed' }))
    const liveBucket = bucket5m(nowRef.value - 5 * 60 * 1000)
    const upgraded = await openFeatureHistoryProjection(options)
    let projected = 0
    for (let pass = 0; pass < 8; pass++) {
      await upgraded.refresh({ force: true })
      const row = read(upgraded).rows.find(candidate => candidate.start === iso(liveBucket))
      projected = row?.outcomes.completed ?? 0
      if (projected >= 1) break
    }
    assert.equal(projected, 1, 'the live business is projected instead of being deferred behind a bucket that can never be owned')
    assert.equal(read(upgraded).rows.find(candidate => candidate.start === iso(liveBucket))?.observed, 1)
    await upgraded.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection roots a business in its earliest bucket when the retry is read before the backfilled root', {
  category: 'unit', reason: 'Evidence can be observed in any order: a live retry read before the archive slice holding the original root must still end up rooted in that earlier bucket, and the bucket written meanwhile must be recomputed away instead of counting the business twice.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-reverse-order-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const rootAt = baseMs + 9 * hour + 30 * 60 * 1000
  const retryAt = baseMs + 12 * hour + 5 * 60 * 1000
  const nowMs = baseMs + 12 * hour + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-order', offsetMs: 9 * hour + 30 * 60 * 1000, trace: 'a', span: 'a', outcome: 'failed' }),
    ...businessRecords({ plan: 'plan-order', offsetMs: 12 * hour + 5 * 60 * 1000, trace: 'b', span: 'b', outcome: 'completed' }),
  ]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    backfillSliceMs: 2 * hour, backgroundSliceMs: 6 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    let passes = 0
    while (passes < 24) {
      await projection.refresh({ force: true })
      passes++
      if (!projection.health().gaps.length) break
    }
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const rootRow = result.rows.find(row => row.start === iso(bucket5m(rootAt)))
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 1, `the business is counted once (${passes} passes)`)
    assert.equal(rootRow?.outcomes.completed, 1, 'the retry outcome lands in the earliest bucket of the business')
    assert.equal(rootRow?.outcomes.failed, 0, 'the original failure does not survive as a second business')
    assert.equal(result.rows.find(row => row.start === iso(bucket5m(retryAt))), undefined,
      'the bucket that held the retry before its root was backfilled is cleared again')
    assert.equal(projection.health().gaps.length, 0, 'no pending work remains once the fold settles')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection updates a known root conclusion when the retry is read outside the root read budget', {
  category: 'unit', reason: 'Complete evidence for a known business must update its single root contribution directly instead of being dropped because re-reading root..retry in one pass exceeds the background budget.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-wide-retry-'))
  const file = join(root, 'history.json')
  const fiveHours = 5 * 60 * 60 * 1000
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [...businessRecords({ plan: 'plan-wide-retry', offsetMs: 60_000, trace: '1', span: 'a', outcome: 'failed' })]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs,
    })
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const rootBucket = bucket5m(baseMs + 60_000)
    assert.equal(read(projection).rows.find(row => row.start === iso(rootBucket))?.outcomes.failed, 1, 'the first attempt settles as failed')
    nowMs = baseMs + fiveHours + 10 * 60 * 1000
    const retryRecords = businessRecords({ plan: 'plan-wide-retry', offsetMs: fiveHours + 60_000, trace: '2', span: 'b', outcome: 'completed' })
    rawRef.raw.push(...retryRecords)
    projection.notify(retryRecords)
    await projection.refresh({ force: true })
    const rows = read(projection).rows
    assert.equal(rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the business is counted once')
    const rootRow = rows.find(row => row.start === iso(rootBucket))
    assert.equal(rootRow?.outcomes.completed, 1, 'the retry conclusion replaces the old failure at the root bucket')
    assert.equal(rootRow?.outcomes.failed, 0, 'the stale failure is gone')
    assert.equal(rows.find(row => row.start === iso(bucket5m(baseMs + fiveHours + 60_000))), undefined, 'the retry is not counted at its own bucket')
    assert.deepEqual(projection.health().gaps, [], 'no pending work or gap remains')
    await projection.close()
    const persisted = JSON.parse(await readFile(file, 'utf8'))
    assert.doesNotThrow(() => checkedHistoryState(persisted), 'the corrected ledger stays loadable after a delta correction')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection moves a retry read before its backfilled root out of the retry bucket after it left the live window', {
  category: 'unit', reason: 'When a live retry is observed first and the archive slice holding its root is read after the retry left the live window, the single business contribution must move to the root bucket without depending on a fold range surviving queue advancement.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-reverse-late-root-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const rootOffset = 8 * hour + 40 * 60 * 1000
  const retryOffset = 10 * hour + 35 * 60 * 1000
  let nowMs = baseMs + 10 * hour + 55 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [
    ...businessRecords({ plan: 'plan-reverse', offsetMs: rootOffset, trace: 'a', span: 'a', outcome: 'failed' }),
    ...businessRecords({ plan: 'plan-reverse', offsetMs: retryOffset, trace: 'b', span: 'b', outcome: 'completed' }),
  ]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    backfillSliceMs: 2 * hour, backgroundSliceMs: 6 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    for (let pass = 0; pass < 4; pass++) await projection.refresh({ force: true })
    assert.equal(projection.internalStore!.queryHistory({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs })
      .rows.find(row => row.start === iso(bucket5m(baseMs + retryOffset)))?.outcomes.completed, 1, 'the retry is projected live before the root slice is read')
    nowMs = baseMs + 13 * hour + 40 * 60 * 1000
    for (let pass = 0; pass < 4; pass++) await projection.refresh({ force: true })
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the business is counted once')
    const rootRow = result.rows.find(row => row.start === iso(bucket5m(baseMs + rootOffset)))
    assert.equal(rootRow?.outcomes.completed, 1, 'the conclusion lands in the earliest bucket of the business')
    assert.equal(rootRow?.outcomes.failed, 0, 'the original failure is replaced rather than kept as a second count')
    assert.equal(result.rows.find(row => row.start === iso(bucket5m(baseMs + retryOffset))), undefined, 'the retry bucket is cleared')
    assert.deepEqual(projection.health().gaps, [], 'no pending work remains')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection keeps a settled retry conclusion when only the older failed root evidence is replayed', {
  category: 'unit', reason: 'Re-reading a slice that only contains the older failed attempt must not downgrade the already settled retry conclusion at the same root bucket or count the business again.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-stale-replay-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  const rootRecords = businessRecords({ plan: 'plan-stale-replay', offsetMs: 60_000, trace: '3', span: 'a', outcome: 'failed' })
  rawRef.raw = [...rootRecords]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowMs, rawOldestMs: baseMs, rawNewestAt: iso(nowMs), nowMs,
    })
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const rootBucket = bucket5m(baseMs + 60_000)
    rawRef.raw.push(...businessRecords({ plan: 'plan-stale-replay', offsetMs: 95 * 60_000, trace: '4', span: 'b', outcome: 'completed' }))
    nowMs = baseMs + 130 * 60 * 1000
    await projection.refresh({ force: true })
    assert.equal(read(projection).rows.find(row => row.start === iso(rootBucket))?.outcomes.completed, 1, 'the retry settles the root bucket')
    nowMs = baseMs + 4 * hour
    projection.notify(rootRecords)
    await projection.refresh({ force: true })
    const rows = read(projection).rows
    const row = rows.find(candidate => candidate.start === iso(rootBucket))
    assert.equal(row?.outcomes.completed, 1, 'the settled completed conclusion is not downgraded by the old failure')
    assert.equal(row?.outcomes.failed, 0, 'the old failure is not written again')
    assert.equal(rows.reduce((sum, candidate) => sum + candidate.observed, 0), 1, 'the business stays counted once')
    assert.deepEqual(projection.health().gaps, [], 'the replayed range drains cleanly')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection upgrades an older pending root without counting its retry twice', {
  category: 'unit', reason: 'A persisted root written without contribution metadata must be hydrated through a rebuilt closure bucket instead of adding a delta on top of its old pending row.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-legacy-root-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const rootAt = baseMs + 60_000
  const retryAt = baseMs + 3 * hour
  let nowMs = baseMs + 10 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  rawRef.raw = [...businessRecords({ plan: 'plan-legacy-root', offsetMs: 60_000, trace: '1', span: 'a', outcome: 'pending' })]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    await first.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete stored.indexedRanges
    stored.pendingRoots = (stored.pendingRoots as Array<{ identity: string; bucketStart: number }>)
      .map(entry => ({ identity: entry.identity, bucketStart: entry.bucketStart }))
    await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')

    nowMs = baseMs + 3 * hour + 10 * 60 * 1000
    rawRef.raw.push(...businessRecords({ plan: 'plan-legacy-root', offsetMs: 3 * hour, trace: '2', span: 'b', outcome: 'completed' }))
    const upgraded = await openFeatureHistoryProjection(options)
    for (let pass = 0; pass < 6; pass++) await upgraded.refresh({ force: true })
    const result = await upgraded.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    const rows = result.rows
    assert.equal(rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the upgraded business is counted once')
    const rootRow = rows.find(row => row.start === iso(bucket5m(rootAt)))
    assert.equal(rootRow?.outcomes.completed, 1, 'the retry outcome replaces the legacy pending row')
    assert.equal(rootRow?.outcomes.pending, 0, 'the old pending count is gone')
    assert.equal(rows.find(row => row.start === iso(bucket5m(retryAt))), undefined, 'no second row appears at the retry bucket')
    assert.deepEqual(upgraded.health().gaps, [], 'the hydrated closure leaves no pending work')
    await upgraded.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history contribution removal keeps rows valid across repeated deductions and reloads', {
  category: 'unit', reason: 'Contribution deltas must keep every persisted row loadable: removing the maximum sample must leave an integer durationMax that never exceeds the remaining sum, even after consecutive removals.',
}, () => {
  const bucketStart = bucket5m(baseMs)
  const key = historyDimensionKey('feature-x', 'client-core', '1.0.0')
  const row = emptyStoredHistoryRow(bucketStart, 'feature-x', 'client-core', '1.0.0')
  for (const duration of [1_000, 1_000, 5_000]) addHistoryContribution(row, 'completed', duration)
  assert.equal(removeHistoryContribution(row, 'completed', 5_000), true, 'the maximum sample is removed')
  assert.equal(row.durationCount, 2)
  assert.equal(row.durationSum, 2_000)
  assert.ok(Number.isSafeInteger(row.durationMax), `durationMax must stay an integer (${row.durationMax})`)
  assert.ok(row.durationMax <= row.durationSum, 'durationMax never exceeds the remaining sum')
  assert.ok(row.durationMax >= 1_000, 'durationMax stays an upper bound of the remaining samples')
  assert.doesNotThrow(() => checkedStoredHistoryRow(row), 'a row after removing the maximum passes the loader checks')
  assert.equal(removeHistoryContribution(row, 'completed', 1_000), true, 'a second deduction keeps the row valid')
  assert.equal(row.durationCount, 1)
  assert.equal(row.durationSum, 1_000)
  assert.ok(Number.isSafeInteger(row.durationMax))
  assert.ok(row.durationMax <= row.durationSum)
  assert.ok(row.durationMax >= 1_000)
  assert.doesNotThrow(() => checkedStoredHistoryRow(row))
  const nowMs = baseMs + 10 * 60 * 1000
  const store = createFeatureHistoryStore()
  store.replaceBaseBuckets(new Map([[bucketStart, new Map([[key, row]])]]), nowMs)
  const reopened = createFeatureHistoryStore(checkedHistoryState(store.snapshot()))
  const rows = reopened.queryHistory({ resolution: '5m', sinceMs: bucketStart, untilMs: bucketStart + historyBucketMs['5m'], rawOldestMs: bucketStart, rawNewestAt: iso(nowMs), nowMs }).rows
  assert.equal(rows[0]?.observed, 1, 'the reloaded ledger keeps the remaining observation')
  assert.equal(rows[0]?.durationMs?.max, 1_000)
  const invalid = { ...structuredClone(row), durationMax: 1_003.367_304_057_962_4 }
  assert.throws(() => store.replaceBaseBuckets(new Map([[bucketStart, new Map([[key, invalid]])]]), nowMs), /invalid history row/)
})

caseTest('history projection keeps an upgraded settled business when a truncated read only sees its root', {
  category: 'unit', reason: 'A history file written before the root index only remembers pending roots, so a settled business has no metadata. Re-reading its bucket from a truncated range must preserve the persisted rows and queue the settlement closure instead of overwriting the completed row with a truncated conclusion.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-old-settled-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 2 * hour }
  const rawRef = { raw: [] as TelemetryRecord[] }
  const rootAt = baseMs + 60_000, terminalAt = baseMs + 101 * 60 * 1000
  const common = {
    operationId: 'plan-old-settled', traceId: 'c'.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
    attributes: { 'update.plan_id': 'plan-old-settled' },
  }
  const rootRecords: TelemetryRecord[] = [
    { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', startedAt: iso(rootAt), endedAt: iso(rootAt + 900) },
    { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { ...common.attributes, name: 'feature.root' }, startedAt: iso(rootAt), endedAt: iso(rootAt) },
  ]
  const terminal: TelemetryRecord = {
    ...common, kind: 'event', name: 'root.accepted', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
    startedAt: iso(terminalAt), endedAt: iso(terminalAt),
  }
  rawRef.raw = [...rootRecords, terminal]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    const bucketStart = bucket5m(rootAt)
    assert.equal(read(first).rows.find(row => row.start === iso(bucketStart))?.outcomes.completed, 1, 'the business settles as completed before the upgrade')
    await first.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete stored.indexedRanges
    stored.pendingRoots = []
    nowRef.value = baseMs + 5 * hour
    ;(stored.coverage as Record<string, unknown>).refreshedAt = iso(nowRef.value)
    await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')
    const upgraded = await openFeatureHistoryProjection(options)
    upgraded.notify(rootRecords)
    await upgraded.refresh({ force: true })
    const kept = read(upgraded).rows.find(row => row.start === iso(bucketStart))
    assert.equal(kept?.outcomes.completed, 1, 'the truncated read does not rewrite the persisted conclusion')
    assert.equal(kept?.outcomes.pending, 0)
    assert.equal(kept?.outcomes.unmatched, 0)
    assert.equal(read(upgraded).rows.reduce((sum, row) => sum + row.observed, 0), 1, 'the business stays counted once')
    assert.ok(upgraded.health().gaps.some(gap => Date.parse(gap.start) <= bucketStart && Date.parse(gap.end) > bucketStart),
      'the settlement closure is queued as pending work')
    for (let pass = 0; pass < 4 && upgraded.health().gaps.length; pass++) await upgraded.refresh({ force: true })
    const settled = read(upgraded).rows
    assert.equal(settled.reduce((sum, row) => sum + row.observed, 0), 1, 'the rebuilt closure counts the business once')
    assert.equal(settled.find(row => row.start === iso(bucketStart))?.outcomes.completed, 1, 'the closure rebuild keeps the completed conclusion')
    assert.equal(settled.find(row => row.start === iso(bucketStart))?.outcomes.unmatched, 0)
    assert.deepEqual(upgraded.health().gaps, [], 'the queued closure drains cleanly')
    await upgraded.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('business state join forms an order-independent semilattice across conclusions and legacy watermarks', {
  category: 'unit', reason: 'Store hydration, multi-alias merges and cross-pass updates all rely on one monotonic join law; verifying idempotency, commutativity and associativity rules out ordering bugs by construction.',
}, () => {
  const outcomes: FeatureOutcome[] = ['pending', 'unmatched', 'failed', 'recovered', 'completed']
  let seed = 0x1234_5678
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
  const randomState = (): BusinessConclusionState => {
    const bucketIndex = nextInt(8)
    const bucketStart = baseMs + bucketIndex * historyBucketMs['5m']
    const startedAt = bucketStart + nextInt(60_000)
    const outcome = outcomes[nextInt(outcomes.length)]!
    const evidenceEndedAt = startedAt + nextInt(10 * 60_000)
    return {
      bucketStart,
      pending: outcome === 'pending' || outcome === 'unmatched',
      startedAt,
      evidenceEndedAt,
      outcome,
      featureId: `feature-${nextInt(2)}`,
      componentId: `comp-${nextInt(2)}`,
      version: `1.${nextInt(3)}.0`,
    }
  }
  for (let index = 0; index < 300; index++) {
    const a = randomState(), b = randomState(), c = randomState()
    const aa = joinBusinessState(a, a)
    assert.equal(aa.ok, true)
    if (aa.ok) assert.deepEqual(aa.state, a, 'idempotent')
    const ab = joinBusinessState(a, b), ba = joinBusinessState(b, a)
    assert.deepEqual(ab, ba, 'commutative')
    assert.equal(ab.ok, true)
    if (ab.ok) {
      const abC = joinBusinessState(ab.state, c)
      const bc = joinBusinessState(b, c)
      assert.equal(bc.ok, true)
      if (bc.ok) {
        const aBc = joinBusinessState(a, bc.state)
        assert.deepEqual(abC, aBc, 'associative')
      }
    }
  }
  const settledFailed: BusinessConclusionState = {
    bucketStart: baseMs, pending: false, startedAt: baseMs + 1_000, evidenceEndedAt: baseMs + 10_000,
    outcome: 'failed', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
  }
  const laterUnmatched: BusinessConclusionState = {
    bucketStart: baseMs + 60 * 60_000, pending: true, startedAt: baseMs + 60 * 60_000, evidenceEndedAt: baseMs + 61 * 60_000,
    outcome: 'unmatched', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
  }
  const merged = joinBusinessState(settledFailed, laterUnmatched)
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(merged.state.outcome, 'failed')
    assert.equal(merged.state.pending, false)
    assert.equal(merged.state.evidenceEndedAt, baseMs + 10_000, 'unsettled evidence must not advance a settled watermark')
  }
  const legacy: BusinessConclusionState = { bucketStart: baseMs, pending: false, evidenceEndedAt: baseMs + 20_000 }
  assert.deepEqual(joinBusinessState(legacy, settledFailed), joinBusinessState(settledFailed, legacy))
  assert.equal(joinBusinessState(legacy, settledFailed).ok, false)
})

caseTest('history projection preserves newer settled conclusions across multi-alias merges and respects canonical bucket writability', {
  category: 'unit', reason: 'Bridging two tracked businesses across passes must apply the same semilattice join instead of keeping the older bucket conclusion with a bumped watermark, and must never subtract one bucket when the canonical bucket is frozen.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-multi-alias-merge-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 15 * 60 * 1000 }
  const oldestRef = { value: iso(baseMs) as string | null }
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: oldestRef.value, newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: oldestRef.value ? Date.parse(oldestRef.value) : null,
      rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  const attempt = (offsetMs: number, trace: string, span: string, outcome: 'completed' | 'failed', attributes: Record<string, string>, opId: string): TelemetryRecord[] => {
    const startedAt = iso(baseMs + offsetMs), endedAt = iso(baseMs + offsetMs + 10_000)
    const status = outcome === 'failed' ? 'error' : 'ok'
    const base = { operationId: opId, traceId: trace.repeat(32), spanId: span.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes }
    return [
      { ...base, kind: 'span', name: 'feature.root', status, startedAt, endedAt },
      { ...base, kind: 'event', parentSpanId: span.repeat(16), name: outcome === 'failed' ? 'root.failed' : 'root.accepted', status, startedAt: endedAt, endedAt },
    ]
  }
  try {
    oldestRef.value = null
    rawRef.raw = attempt(60_000, '1', 'a', 'failed', { 'update.plan_id': 'plan-1' }, 'op-a')
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    nowRef.value = baseMs + 2 * hour + 10 * 60 * 1000
    rawRef.raw.push(...attempt(2 * hour, '2', 'b', 'completed', { 'deployment.plan_id': 'dep-1' }, 'op-b'))
    await projection.refresh({ force: true })
    assert.equal(read(projection).rows.reduce((sum, row) => sum + row.observed, 0), 2)

    nowRef.value = baseMs + 2 * hour + 20 * 60 * 1000
    const bridgeEvent: TelemetryRecord = {
      kind: 'event', name: 'bridge.linked', status: 'ok', operationId: 'op-bridge', traceId: '3'.repeat(32), spanId: 'c'.repeat(16),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      attributes: { 'update.plan_id': 'plan-1', 'deployment.plan_id': 'dep-1' },
      startedAt: iso(baseMs + 2 * hour + 15 * 60 * 1000), endedAt: iso(baseMs + 2 * hour + 15 * 60 * 1000),
    }
    rawRef.raw.push(bridgeEvent)
    await projection.refresh({ force: true })
    const frozenRows = read(projection).rows
    assert.equal(frozenRows.find(row => row.start === iso(bucket5m(baseMs + 60_000)))?.outcomes.failed, 1, 'frozen canonical bucket stays untouched')
    assert.equal(frozenRows.find(row => row.start === iso(bucket5m(baseMs + 2 * hour)))?.outcomes.completed, 1, 'later completed row is not dropped while canonical bucket is unwritable')

    oldestRef.value = iso(baseMs)
    await projection.refresh({ force: true })
    const mergedRows = read(projection).rows
    assert.equal(mergedRows.reduce((sum, row) => sum + row.observed, 0), 1, 'merged multi-alias business is counted once')
    const rootRow = mergedRows.find(row => row.start === iso(bucket5m(baseMs + 60_000)))
    assert.equal(rootRow?.outcomes.completed, 1, 'newer completed conclusion survives merge into the earliest bucket')
    assert.equal(rootRow?.outcomes.failed, 0, 'stale failed conclusion is replaced')
    assert.equal(mergedRows.find(row => row.start === iso(bucket5m(baseMs + 2 * hour))), undefined, 'secondary bucket is cleared')
    assert.doesNotThrow(() => checkedHistoryState(projection.internalStore!.snapshot()), 'merged snapshot stays loadable')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection does not let an unmatched retry span poison a settled watermark before its checkpoint arrives', {
  category: 'unit', reason: 'An unsettled span observed before its child checkpoint must not advance the settled evidenceEndedAt watermark or inflate duration, otherwise the completed checkpoint with the same span endedAt is permanently ignored.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-watermark-poison-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 10 * 60 * 1000 }
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  try {
    rawRef.raw = businessRecords({ plan: 'plan-watermark', offsetMs: 60_000, trace: '1', span: 'a', outcome: 'failed', durationMs: 5_000 })
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const rootBucket = bucket5m(baseMs + 60_000)
    assert.equal(read(projection).rows.find(row => row.start === iso(rootBucket))?.outcomes.failed, 1)
    assert.equal(read(projection).rows.find(row => row.start === iso(rootBucket))?.durationMs?.max, 5_000)

    nowRef.value = baseMs + 2 * hour + 10 * 60 * 1000
    const retrySpan: TelemetryRecord = {
      kind: 'span', name: 'feature.root', status: 'ok', operationId: 'op-retry-span', traceId: '2'.repeat(32), spanId: 'b'.repeat(16),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': 'plan-watermark' },
      startedAt: iso(baseMs + 2 * hour), endedAt: iso(baseMs + 2 * hour + 60_000),
    }
    rawRef.raw.push(retrySpan)
    await projection.refresh({ force: true })
    const midRow = read(projection).rows.find(row => row.start === iso(rootBucket))
    assert.equal(midRow?.outcomes.failed, 1, 'unmatched retry keeps prior settled failure')
    assert.equal(midRow?.durationMs?.max, 5_000, 'unmatched retry does not inflate duration of the prior settled failure')

    const retryCheckpoint: TelemetryRecord = {
      kind: 'event', name: 'root.accepted', status: 'ok', operationId: 'op-retry-span', traceId: '2'.repeat(32),
      spanId: 'c'.repeat(16), parentSpanId: 'b'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      attributes: { 'update.plan_id': 'plan-watermark' },
      startedAt: iso(baseMs + 2 * hour + 5_000), endedAt: iso(baseMs + 2 * hour + 5_000),
    }
    rawRef.raw.push(retryCheckpoint)
    await projection.refresh({ force: true })
    const finalRows = read(projection).rows
    assert.equal(finalRows.reduce((sum, row) => sum + row.observed, 0), 1)
    const finalRow = finalRows.find(row => row.start === iso(rootBucket))
    assert.equal(finalRow?.outcomes.completed, 1, 'completed checkpoint updates the root bucket instead of being blocked by the unmatched watermark')
    assert.equal(finalRow?.outcomes.failed, 0)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection preserves settled businesses on rootless prelude replays and evicts hidden-node roots on rebuild', {
  category: 'unit', reason: 'Rebuilding a bucket when only a rootless prelude span is inside the read window must keep the tracked business, while hiding a node must drop both its rebuilt rows and its root memory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-prelude-evict-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 50 * 60 * 1000 }
  let visibleNodes = ['node-1', 'node-2']
  const rawRef = { raw: [] as TelemetryRecord[] }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => visibleNodes,
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  try {
    const prelude: TelemetryRecord = {
      kind: 'span', name: 'deploy.prepare', status: 'ok', operationId: 'op-prelude', traceId: '1'.repeat(32), spanId: 'a'.repeat(16),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': 'plan-prelude' },
      startedAt: iso(baseMs + 60_000), endedAt: iso(baseMs + 61_000),
    }
    const rootAndTerminal = businessRecords({ plan: 'plan-prelude', offsetMs: 41 * 60_000, trace: '2', span: 'b', outcome: 'completed' })
    const node2Business = businessRecords({ plan: 'plan-node2', offsetMs: 60_000, trace: '3', span: 'c', outcome: 'completed', nodeId: 'node-2' })
    rawRef.raw = [prelude, ...rootAndTerminal, ...node2Business]
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const bucket0 = bucket5m(baseMs + 60_000)
    assert.equal(read(projection).rows.find(row => row.start === iso(bucket0))?.outcomes.completed, 2)

    nowRef.value = baseMs + 3 * hour
    visibleNodes = ['node-1']
    projection.notify([prelude])
    await projection.refresh({ force: true })
    const after = read(projection).rows.find(row => row.start === iso(bucket0))
    assert.equal(after?.outcomes.completed, 1, 'rootless prelude replay keeps plan-prelude intact while dropping revoked node-2')
    assert.equal(projection.internalStore!.roots.has('update.plan_id\u0000plan-node2'), false, 'revoked node root is evicted alongside its rebuilt bucket row')
    assert.equal(projection.internalStore!.roots.has('update.plan_id\u0000plan-prelude'), true, 'visible prelude business root stays tracked')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection protects unindexed settled buckets from truncated failed-root reads and converges under narrow 2h budget', {
  category: 'unit', reason: 'An unindexed legacy bucket can hold a completed retry whose initial root alone looks like a settled failure; truncated reads must still defer to the settlement closure without livelocking under a narrow 2h background budget.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-unindexed-retry-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 2 * hour }
  const rawRef = { raw: [] as TelemetryRecord[] }
  const firstAttempt = businessRecords({ plan: 'plan-old-retry', offsetMs: 60_000, trace: '1', span: 'a', outcome: 'failed' })
  const retryAttempt = businessRecords({ plan: 'plan-old-retry', offsetMs: 100 * 60_000, trace: '2', span: 'b', outcome: 'completed' })
  rawRef.raw = [...firstAttempt, ...retryAttempt]
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const read = (projection: Awaited<ReturnType<typeof openFeatureHistoryProjection>>) =>
    projection.internalStore!.queryHistory({
      resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, rawOldestMs: baseMs, rawNewestAt: iso(nowRef.value), nowMs: nowRef.value,
    })
  try {
    const first = await openFeatureHistoryProjection(options)
    await first.refresh({ force: true })
    const bucket0 = bucket5m(baseMs + 60_000)
    assert.equal(read(first).rows.find(row => row.start === iso(bucket0))?.outcomes.completed, 1)
    await first.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete stored.indexedRanges
    stored.pendingRoots = []
    nowRef.value = baseMs + 5 * hour
    ;(stored.coverage as Record<string, unknown>).refreshedAt = iso(nowRef.value)
    await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')

    const upgraded = await openFeatureHistoryProjection(options)
    upgraded.notify(firstAttempt)
    await upgraded.refresh({ force: true })
    assert.equal(read(upgraded).rows.find(row => row.start === iso(bucket0))?.outcomes.completed, 1, 'truncated read does not downgrade pre-upgrade completed row to failed')
    for (let pass = 0; pass < 4 && upgraded.health().gaps.length; pass++) await upgraded.refresh({ force: true })
    assert.equal(read(upgraded).rows.find(row => row.start === iso(bucket0))?.outcomes.completed, 1, 'settlement closure preserves completed outcome')
    assert.equal(read(upgraded).rows.find(row => row.start === iso(bucket0))?.outcomes.failed, 0)
    assert.deepEqual(upgraded.health().gaps, [])
    await upgraded.close()

    const narrowFile = join(root, 'narrow.json')
    const narrowNow = baseMs + 2 * hour
    const narrowRaw = {
      raw: [
        ...businessRecords({ plan: 'plan-old-pending', offsetMs: 100 * 60_000, trace: '3', span: 'c', outcome: 'pending' }),
      ],
    }
    const seedNarrow = await openFeatureHistoryProjection({
      file: narrowFile, observation: windowedObservation(narrowRaw), catalog, now: () => narrowNow, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(narrowNow) }), minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await seedNarrow.refresh({ force: true })
    await seedNarrow.close()
    const narrowStored = JSON.parse(await readFile(narrowFile, 'utf8')) as Record<string, unknown>
    delete narrowStored.indexedRanges
    narrowStored.pendingRoots = []
    const narrowLiveNow = baseMs + 2 * hour + 15 * 60_000
    ;(narrowStored.coverage as Record<string, unknown>).refreshedAt = iso(narrowLiveNow)
    await writeFile(narrowFile, `${JSON.stringify(narrowStored)}\n`, 'utf8')
    narrowRaw.raw.push(...businessRecords({ plan: 'plan-live-narrow', offsetMs: 2 * hour + 10 * 60_000, trace: '4', span: 'd', outcome: 'completed' }))
    const narrowProjection = await openFeatureHistoryProjection({
      file: narrowFile, observation: windowedObservation(narrowRaw), catalog, now: () => narrowLiveNow, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(narrowLiveNow) }),
      backfillSliceMs: 2 * hour, backgroundSliceMs: 2 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    for (let pass = 0; pass < 6; pass++) await narrowProjection.refresh({ force: true })
    const narrowResult = await narrowProjection.query({ resolution: '5m', sinceMs: baseMs, untilMs: narrowLiveNow, nowMs: narrowLiveNow })
    assert.equal(narrowResult.rows.find(row => row.start === iso(bucket5m(baseMs + 2 * hour + 10 * 60_000)))?.outcomes.completed, 1,
      'narrow 2h budget converges without livelocking behind an unindexed legacy bucket')
    assert.deepEqual(narrowProjection.health().gaps, [])
    await narrowProjection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection folds a non-terminal fragment on a pending business once without oscillating', {
  category: 'unit', reason: 'A pending business that receives a non-terminal fragment outside its read margin must fold once to check for settlement and then stop rescanning until new evidence arrives.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-fragment-oscillate-'))
  const file = join(root, 'history.json')
  const hour = 60 * 60 * 1000
  const nowRef = { value: baseMs + 10 * 60 * 1000 }
  const rawRef = { raw: [] as TelemetryRecord[] }
  let reads = 0
  const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
  const options = {
    file, observation, catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }), minRefreshIntervalMs: 0, observe: { event() {} },
  }
  const common = { operationId: 'op-osc', traceId: '5'.repeat(32), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0', attributes: { 'update.plan_id': 'plan-osc' } }
  try {
    rawRef.raw = [
      { ...common, kind: 'span', name: 'feature.root', spanId: 'a'.repeat(16), status: 'ok', startedAt: iso(baseMs + 60_000), endedAt: iso(baseMs + 61_000) },
      { ...common, kind: 'event', name: 'operation.started', spanId: 'a'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok', attributes: { ...common.attributes, name: 'feature.root' }, startedAt: iso(baseMs + 60_000), endedAt: iso(baseMs + 60_000) },
    ]
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })

    nowRef.value = baseMs + 2 * hour + 10 * 60 * 1000
    rawRef.raw.push({
      ...common, kind: 'event', name: 'step.progress', spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
      startedAt: iso(baseMs + 2 * hour), endedAt: iso(baseMs + 2 * hour),
    })
    await projection.refresh({ force: true })
    await projection.refresh({ force: true })
    assert.deepEqual(projection.health().gaps, [], 'fold drained')
    reads = 0
    await projection.refresh({ force: true })
    const liveReadCount = reads
    assert.deepEqual(projection.health().gaps, [], 'steady pass does not re-queue the already-folded fragment')
    for (let pass = 0; pass < 3; pass++) {
      reads = 0
      await projection.refresh({ force: true })
      assert.equal(reads, liveReadCount, `pass ${pass + 1} reads only live without oscillating`)
      assert.deepEqual(projection.health().gaps, [])
    }

    const terminal: TelemetryRecord = {
      ...common, kind: 'event', name: 'root.accepted', spanId: 'c'.repeat(16), parentSpanId: 'a'.repeat(16), status: 'ok',
      startedAt: iso(baseMs + 2 * hour + 60_000), endedAt: iso(baseMs + 2 * hour + 60_000),
    }
    rawRef.raw.push(terminal)
    projection.notify([terminal])
    await projection.refresh({ force: true })
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, nowMs: nowRef.value })
    assert.equal(done.rows.find(row => row.start === iso(bucket5m(baseMs + 60_000)))?.outcomes.completed, 1)
    assert.equal(done.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history store validates commitProjection atomically, prunes expired roots and ranges together, and keeps rollback compatibility', {
  category: 'unit', reason: 'An invalid row must never leave roots or indexed ranges half-mutated in memory, prune must keep roots and indexedRanges aligned to the 5m ledger cutoff, and snapshots must remain loadable by older readers.',
}, () => {
  const bucket0 = bucket5m(baseMs)
  const bucket1 = bucket0 + historyBucketMs['5m']
  const nowMs = bucket1 + 123_456
  const store = createFeatureHistoryStore(undefined, undefined)
  const validRow = sampleRow({ bucketStart: bucket0, outcomes: { completed: 1 }, durations: [1_000] })
  const key = historyDimensionKey('feature-x', 'client-core', '1.0.0')
  store.commitProjection({
    buckets: new Map([[bucket0, new Map([[key, validRow]])]]),
    roots: new Map([['update.plan_id\u0000p1', {
      identity: 'update.plan_id\u0000p1', bucketStart: bucket0, pending: false, rootKey: 'update.plan_id\u0000p1',
      startedAt: bucket0 + 1_000, evidenceEndedAt: bucket0 + 2_000, outcome: 'completed',
      featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
    }]]),
    indexed: [bucket0],
  }, nowMs)
  store.markClean()

  const badRow = { ...structuredClone(validRow), bucketStart: bucket1, durationMax: 999.5 }
  assert.throws(() => store.commitProjection({
    buckets: new Map([[bucket1, new Map([[key, badRow]])]]),
    roots: new Map([['update.plan_id\u0000p2', { identity: 'update.plan_id\u0000p2', bucketStart: bucket1, pending: true }]]),
    indexed: [bucket1],
  }, nowMs), /invalid history row/)
  assert.equal(store.dirty, false, 'failed atomic commit does not mark store dirty')
  assert.equal(store.roots.has('update.plan_id\u0000p2'), false, 'failed commit leaves roots untouched')
  assert.equal(store.isIndexedBucket(bucket1), false, 'failed commit leaves indexedRanges untouched')

  assert.throws(() => store.setRoots(new Map([['update.plan_id\u0000bad', {
    identity: 'update.plan_id\u0000bad', bucketStart: bucket1, pending: false, evidenceEndedAt: 12.5,
  }]]), nowMs), /invalid history pending root/)
  assert.equal(store.dirty, false)

  const snap = store.snapshot()
  assert.doesNotThrow(() => checkedHistoryState(snap))
  assert.equal(snap.schemaVersion, 1)
  assert.ok(snap.pendingRoots.length <= 4096)
  for (const entry of snap.pendingRoots) {
    assert.ok(typeof entry.identity === 'string' && entry.identity.length > 0)
    assert.equal(entry.bucketStart % historyBucketMs['5m'], 0)
  }

  const farFutureMs = bucket0 + 95 * 24 * 60 * 60 * 1000 + 3_456
  store.markIndexed([farFutureMs - (farFutureMs % historyBucketMs['5m'])], farFutureMs)
  store.prune(farFutureMs)
  assert.equal(store.roots.size, 0, 'expired business root is pruned with its 5m bucket')
  for (const range of store.indexedRanges) {
    assert.equal(range.start % historyBucketMs['5m'], 0)
    assert.equal(range.end % historyBucketMs['5m'], 0)
    assert.ok(range.start >= bucket1, 'pruned indexed range start advances to the retention cutoff')
  }
  assert.doesNotThrow(() => checkedHistoryState(store.snapshot()))

  const gStart = bucket5m(farFutureMs)
  store.recordGap({ resolution: '5m', start: iso(gStart), end: iso(gStart + 3 * historyBucketMs['5m']), reason: 'busy' }, farFutureMs)
  store.clearGaps(new Set([gStart]), farFutureMs)
  assert.equal(store.coverage.gaps.length, 1, 'unrecovered remainder stays explicit')
  assert.equal(store.coverage.gaps[0]?.start, iso(gStart + historyBucketMs['5m']))
  assert.equal(store.coverage.gaps[0]?.end, iso(gStart + 3 * historyBucketMs['5m']))
  store.clearGaps(new Set([gStart + historyBucketMs['5m'], gStart + 2 * historyBucketMs['5m']]), farFutureMs)
  assert.equal(store.coverage.gaps.length, 0, 'gap spanning two backfill slices clears once every bucket recovers')
})

caseTest('history projection schedules and projects untracked businesses discovered only in unowned read margins without notify', {
  category: 'unit', reason: 'A read covers [start - 2*margin, end + margin] while only owning [start - margin, end). New businesses seen only in the unowned leading or trailing margin without notify must schedule their root bucket and expose a pending gap instead of being silently dropped.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-unowned-margin-'))
  const minute = 60_000
  const hour = 60 * minute
  try {
    const nowMs = baseMs + 2 * hour
    const rawRef = { raw: [] as TelemetryRecord[] }
    let reads = 0
    const observation = windowedObservation(rawRef, { onReadWindow: () => { reads++ } })
    const store = createFeatureHistoryStore()
    const projection = new FeatureHistoryProjection({
      file: join(root, 'mem.json'), observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    }, store, undefined)
    await projection.refresh({ force: true })
    assert.equal(projection.health().gaps.length, 0)
    rawRef.raw.push(...businessRecords({ plan: 'plan-left-margin', offsetMs: 20 * minute + 1_000, trace: 'a', span: '1', outcome: 'completed' }))
    await projection.refresh({ force: true })
    assert.equal(projection.health().gaps.some(gap => gap.reason === 'backfill-pending' && Date.parse(gap.start) <= baseMs + 20 * minute && Date.parse(gap.end) >= baseMs + 25 * minute), true,
      'pass 1 must expose a pending gap for the discovered unowned root bucket')
    await projection.refresh({ force: true })
    assert.deepEqual(projection.health().gaps, [], 'pass 2 drains the scheduled root bucket')
    const afterTwo = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(afterTwo.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'left-margin business is projected')
    assert.equal(afterTwo.rows[0]?.start, iso(baseMs + 20 * minute))
    const readsBeforeStable = reads
    await projection.refresh({ force: true })
    const stableReads = reads - readsBeforeStable
    const readsBeforeFourth = reads
    await projection.refresh({ force: true })
    assert.equal(reads - readsBeforeFourth, stableReads, 'subsequent refreshes stay on live-only reads without rescheduling')
    assert.deepEqual(projection.health().gaps, [])
    await projection.close()

    const file2 = join(root, 'pending-margin.json')
    const raw2 = { raw: [] as TelemetryRecord[] }
    const seed = await openFeatureHistoryProjection({
      file: file2, observation: windowedObservation(raw2), catalog, now: () => nowMs - 5 * minute,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs - 5 * minute) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await seed.refresh({ force: true })
    await seed.close()
    raw2.raw.push(
      {
        kind: 'event', name: 'operation.started', status: 'ok', operationId: 'op-pm-1', traceId: 'b'.padEnd(32, '0'), spanId: 'b'.padEnd(16, '0'),
        nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
        attributes: { 'update.plan_id': 'plan-pending-margin', name: 'feature.root' },
        startedAt: iso(baseMs + 20 * minute + 1_000), endedAt: iso(baseMs + 20 * minute + 1_000),
      },
    )
    const restarted = await openFeatureHistoryProjection({
      file: file2, observation: windowedObservation(raw2), catalog, now: () => nowMs,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await restarted.refresh({ force: true })
    await restarted.refresh({ force: true })
    assert.deepEqual(restarted.health().gaps, [])
    const pendingRes = await restarted.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(pendingRes.rows.reduce((sum, row) => sum + row.outcomes.pending, 0), 1, 'unsettled left-margin business is projected as pending')
    raw2.raw.push(...businessRecords({ plan: 'plan-pending-margin', offsetMs: 110 * minute, trace: 'c', span: '2', outcome: 'completed' }))
    await restarted.refresh({ force: true })
    const settledRes = await restarted.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(settledRes.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1)
    assert.equal(settledRes.rows.reduce((sum, row) => sum + row.outcomes.pending, 0), 0)
    assert.equal(settledRes.rows[0]?.start, iso(baseMs + 20 * minute))
    await restarted.close()

    const file3 = join(root, 'dirty-margins.json')
    const now3 = baseMs + 6 * hour
    const raw3 = { raw: [] as TelemetryRecord[] }
    const dirtyProj = await openFeatureHistoryProjection({
      file: file3, observation: windowedObservation(raw3), catalog, now: () => now3,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(now3) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    for (let pass = 0; pass < 8; pass++) {
      await dirtyProj.refresh({ force: true })
      if (!dirtyProj.health().gaps.length) break
    }
    const notified = businessRecords({ plan: 'plan-dirty-center', offsetMs: 2 * hour + 1_000, trace: 'd', span: '1', outcome: 'completed' })
    const leftUnnotified = businessRecords({ plan: 'plan-dirty-left', offsetMs: 45 * minute + 1_000, trace: 'e', span: '2', outcome: 'completed' })
    const rightUnnotified = businessRecords({ plan: 'plan-dirty-right', offsetMs: 2 * hour + 45 * minute + 1_000, trace: 'f', span: '3', outcome: 'completed' })
    raw3.raw.push(...notified, ...leftUnnotified, ...rightUnnotified)
    dirtyProj.notify(notified)
    for (let pass = 0; pass < 6; pass++) {
      await dirtyProj.refresh({ force: true })
      if (!dirtyProj.health().gaps.length) break
    }
    assert.deepEqual(dirtyProj.health().gaps, [])
    const dirtyRes = await dirtyProj.query({ resolution: '5m', sinceMs: baseMs, untilMs: now3, nowMs: now3 }, { refresh: false })
    assert.equal(dirtyRes.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 3,
      'businesses in both the left leading margin and right trailing margin of a dirty slice are projected')
    await dirtyProj.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection schedules earlier roots discovered in unowned margins without delta-writing unindexed buckets', {
  category: 'unit', reason: 'An unindexed empty bucket must never receive incremental delta rows before it is owned and indexed, and an earlier unsettled root visible in a read margin must still move the business to its true root bucket.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-earlier-margin-'))
  const minute = 60_000
  const hour = 60 * minute
  const nowMs = baseMs + 2 * hour
  try {
    const file1 = join(root, 'settled-unindexed.json')
    const raw1 = { raw: businessRecords({ plan: 'plan-move-settled', offsetMs: 110 * minute + 1_000, trace: '1', span: 'a', outcome: 'completed' }) }
    const seed1 = await openFeatureHistoryProjection({
      file: file1, observation: windowedObservation(raw1), catalog, now: () => nowMs - 5 * minute,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs + 55 * minute), newestAt: iso(nowMs - 5 * minute) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await seed1.refresh({ force: true })
    assert.equal(seed1.internalStore!.isIndexedBucket(baseMs + 20 * minute), false, '12:20 starts unindexed')
    await seed1.close()

    raw1.raw.push(...businessRecords({ plan: 'plan-move-settled', offsetMs: 20 * minute + 1_000, trace: '2', span: 'b', outcome: 'failed' }))
    const proj1 = await openFeatureHistoryProjection({
      file: file1, observation: windowedObservation(raw1), catalog, now: () => nowMs,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await proj1.refresh({ force: true })
    assert.equal(proj1.internalStore!.isIndexedBucket(baseMs + 20 * minute), false, 'pass 1 does not own 12:20 yet')
    assert.equal(proj1.internalStore!.hasBaseRows(baseMs + 20 * minute), false, 'unindexed 12:20 must never receive delta rows before being indexed')
    assert.equal(proj1.health().gaps.some(gap => gap.reason === 'backfill-pending'), true, 'pass 1 queues 12:20 for closure rebuild')
    for (let pass = 0; pass < 4; pass++) {
      await proj1.refresh({ force: true })
      if (!proj1.health().gaps.length) break
    }
    assert.deepEqual(proj1.health().gaps, [])
    assert.equal(proj1.internalStore!.isIndexedBucket(baseMs + 20 * minute), true, '12:20 is now indexed')
    const res1 = await proj1.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(res1.rows.length, 1)
    assert.equal(res1.rows[0]?.start, iso(baseMs + 20 * minute))
    assert.equal(res1.rows[0]?.outcomes.completed, 1, 'newer completed retry conclusion is preserved at the earliest root bucket')
    await proj1.close()

    const file2 = join(root, 'unsettled-earlier.json')
    const raw2 = { raw: businessRecords({ plan: 'plan-move-unsettled', offsetMs: 110 * minute + 1_000, trace: '3', span: 'c', outcome: 'completed' }) }
    const seed2 = await openFeatureHistoryProjection({
      file: file2, observation: windowedObservation(raw2), catalog, now: () => nowMs - 5 * minute,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs + 55 * minute), newestAt: iso(nowMs - 5 * minute) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await seed2.refresh({ force: true })
    await seed2.close()

    raw2.raw.push({
      kind: 'event', name: 'operation.started', status: 'ok', operationId: 'op-early-unsettled',
      traceId: '4'.padEnd(32, '0'), spanId: '4'.padEnd(16, '0'),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      attributes: { 'update.plan_id': 'plan-move-unsettled', name: 'feature.root' },
      startedAt: iso(baseMs + 20 * minute + 1_000), endedAt: iso(baseMs + 20 * minute + 1_000),
    })
    const proj2 = await openFeatureHistoryProjection({
      file: file2, observation: windowedObservation(raw2), catalog, now: () => nowMs,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    for (let pass = 0; pass < 4; pass++) {
      await proj2.refresh({ force: true })
      if (!proj2.health().gaps.length) break
    }
    assert.deepEqual(proj2.health().gaps, [])
    const res2 = await proj2.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(res2.rows.length, 1)
    assert.equal(res2.rows[0]?.start, iso(baseMs + 20 * minute), 'earlier unsettled root in left margin relocates the business to 12:20')
    assert.equal(res2.rows[0]?.outcomes.completed, 1, 'settled conclusion from 13:50 is preserved')
    await proj2.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection schedules an unindexed legacy bucket discovered in a left leading margin via its settlement closure', {
  category: 'unit', reason: 'An unindexed legacy bucket with pre-upgrade rows first encountered in an unowned left margin must schedule its full settlement closure rather than a single 5m bucket or being ignored.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-legacy-margin-'))
  const file = join(root, 'history.json')
  const minute = 60_000
  const hour = 60 * minute
  const nowMs = baseMs + 2 * hour
  const rawRef = {
    raw: [
      ...businessRecords({ plan: 'plan-legacy-margin', offsetMs: 20 * minute + 1_000, trace: '1', span: 'a', outcome: 'failed' }),
      ...businessRecords({ plan: 'plan-legacy-margin', offsetMs: 20 * minute + 10_000, trace: '2', span: 'b', outcome: 'completed' }),
    ],
  }
  try {
    const seed = await openFeatureHistoryProjection({
      file, observation: windowedObservation(rawRef), catalog, now: () => nowMs,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    await seed.refresh({ force: true })
    await seed.close()
    const stored = JSON.parse(await readFile(file, 'utf8')) as { indexedRanges?: unknown; pendingRoots: unknown[] }
    delete stored.indexedRanges
    stored.pendingRoots = []
    await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')

    const upgraded = await openFeatureHistoryProjection({
      file, observation: windowedObservation(rawRef), catalog, now: () => nowMs,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    for (let pass = 0; pass < 4; pass++) {
      await upgraded.refresh({ force: true })
      if (!upgraded.health().gaps.length) break
    }
    assert.deepEqual(upgraded.health().gaps, [])
    assert.equal(upgraded.internalStore!.isIndexedBucket(baseMs + 20 * minute), true, 'legacy bucket is indexed after closure rebuild')
    const result = await upgraded.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(result.rows.reduce((sum, row) => sum + row.observed, 0), 1)
    assert.equal(result.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1)
    await upgraded.close()

    const file2 = join(root, 'legacy-earlier-revisit.json')
    const now2 = baseMs + 8 * hour
    const raw2 = {
      raw: [
        {
          kind: 'span' as const, name: 'feature.root', status: 'ok' as const, operationId: 'op-leg-1530',
          traceId: '11'.padEnd(32, '0'), spanId: '11'.padEnd(16, '0'),
          nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
          attributes: { 'update.plan_id': 'plan-leg-earlier' },
          startedAt: iso(baseMs + 3 * hour + 32 * minute), endedAt: iso(baseMs + 3 * hour + 32 * minute + 2_000),
        },
        ...businessRecords({ plan: 'plan-leg-earlier', offsetMs: 6 * hour + 10 * minute, trace: '12', span: 'a', outcome: 'completed' }),
      ],
    }
    const seed2 = await openFeatureHistoryProjection({
      file: file2, observation: windowedObservation(raw2), catalog, now: () => now2,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(now2) }),
      backfillSliceMs: hour, backgroundSliceMs: 6 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    for (let pass = 0; pass < 8; pass++) {
      await seed2.refresh({ force: true })
      if (!seed2.health().gaps.length) break
    }
    await seed2.close()
    const stored2 = JSON.parse(await readFile(file2, 'utf8')) as {
      indexedRanges?: unknown
      pendingRoots: Array<{ identity: string; bucketStart: number }>
    }
    delete stored2.indexedRanges
    stored2.pendingRoots = [{ identity: 'update.plan_id\u0000plan-leg-earlier', bucketStart: baseMs + 3 * hour + 30 * minute }]
    await writeFile(file2, `${JSON.stringify(stored2)}\n`, 'utf8')
    const earlierRoot: TelemetryRecord = {
      kind: 'span', name: 'feature.root', status: 'ok', operationId: 'op-leg-1300',
      traceId: '13'.padEnd(32, '0'), spanId: '13'.padEnd(16, '0'),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      attributes: { 'update.plan_id': 'plan-leg-earlier' },
      startedAt: iso(baseMs + hour + 2 * minute), endedAt: iso(baseMs + hour + 2 * minute + 2_000),
    }
    raw2.raw.push(earlierRoot)
    const upgraded2 = await openFeatureHistoryProjection({
      file: file2, observation: windowedObservation(raw2), catalog, now: () => now2,
      visibleNodeIds: () => ['node-1'], rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(now2) }),
      backfillSliceMs: hour, backgroundSliceMs: 6 * hour, minRefreshIntervalMs: 0, observe: { event() {} },
    })
    upgraded2.notify([earlierRoot])
    for (let pass = 0; pass < 12; pass++) {
      await upgraded2.refresh({ force: true })
      if (!upgraded2.health().gaps.length) break
    }
    assert.deepEqual(upgraded2.health().gaps, [])
    const result2 = await upgraded2.query({ resolution: '5m', sinceMs: baseMs, untilMs: now2, nowMs: now2 }, { refresh: false })
    assert.equal(result2.rows.length, 1, 'business has a single attributed row after legacy hydration and revisit')
    assert.equal(result2.rows[0]?.start, iso(baseMs + hour), 'attribution moved to the earlier 13:00 root bucket')
    assert.equal(result2.rows[0]?.outcomes.completed, 1, 'final completed conclusion is preserved')
    await upgraded2.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection does not cascade or livelock on margin reads after maxPendingRoots eviction and restart', {
  category: 'unit', reason: 'When maxPendingRoots (4096) evicts older roots across a multi-hour archive, persisting rootsEvictedThrough must prevent restarting processes from cascading backwards hour-by-hour with fake backfill-pending gaps while still admitting notified records and un-notified arrivals into empty buckets.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-eviction-margin-'))
  const file = join(root, 'history.json')
  const minute = 60_000
  const hour = 60 * minute
  const nowMs = baseMs + 12 * hour
  const liveReadFloor = baseMs + 10 * hour
  const rawRef = { raw: [] as TelemetryRecord[] }
  let seq = 0
  const makeCompactCompleted = (id: string, offsetMs: number, endOffsetMs = offsetMs + 1_000): TelemetryRecord[] => {
    const hex = (++seq).toString(16).padStart(8, '0')
    const traceId = `a${hex}`.padEnd(32, '0')
    const spanId = `b${hex}`.padEnd(16, '0')
    const eventSpanId = `c${hex}`.padEnd(16, '0')
    const startedAt = iso(baseMs + offsetMs)
    const endedAt = iso(baseMs + endOffsetMs)
    return [
      {
        kind: 'span', name: 'feature.root', status: 'ok', operationId: `op-${id}`, traceId, spanId,
        nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
        attributes: { 'update.plan_id': `plan-${id}` }, startedAt, endedAt,
      },
      {
        kind: 'event', name: 'root.accepted', status: 'ok', operationId: `op-${id}`, traceId, spanId: eventSpanId, parentSpanId: spanId,
        nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
        attributes: { 'update.plan_id': `plan-${id}` }, startedAt: endedAt, endedAt,
      },
    ]
  }
  for (let m = 0; m <= 10 * 60; m += 30) {
    rawRef.raw.push(...makeCompactCompleted(`hist-${m}`, m * minute + 1_000))
  }
  for (let i = 0; i < 4100; i++) {
    const bucketOffset = (10 * 60 + 30 + (i % 18) * 5) * minute + (i % 240) * 1_000
    rawRef.raw.push(...makeCompactCompleted(`new-${i}`, bucketOffset))
  }
  let readRanges: Array<[number, number]> = []
  const observation = windowedObservation(rawRef, {
    onReadWindow: window => { readRanges.push([Date.parse(window.since ?? ''), Date.parse(window.until ?? '')]) },
  })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const proj = await openFeatureHistoryProjection(options)
    for (let pass = 0; pass < 16; pass++) {
      await proj.refresh({ force: true })
      if (!proj.health().gaps.length) break
    }
    assert.deepEqual(proj.health().gaps, [])
    assert.equal(proj.internalStore!.roots.size, 4096, 'roots hit the 4096 eviction cap')
    assert.equal(proj.internalStore!.roots.has('update.plan_id\u0000plan-hist-600'), false, '10h roots were evicted by newer buckets')
    assert.ok((proj.internalStore!.rootsEvictedThrough ?? 0) >= liveReadFloor, 'persisted eviction bound covers evicted historical buckets')
    const initialTotal = (await proj.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false }))
      .rows.reduce((sum, row) => sum + row.outcomes.completed, 0)
    assert.equal(initialTotal, 4121)

    for (let pass = 0; pass < 3; pass++) {
      readRanges = []
      await proj.refresh({ force: true })
      assert.deepEqual(proj.health().gaps, [], `in-memory pass ${pass}: no dirty gap re-queued`)
      assert.ok(readRanges.every(([since]) => since >= liveReadFloor), `in-memory pass ${pass}: stayed on live read`)
    }
    await proj.close()

    const reopened = await openFeatureHistoryProjection(options)
    for (let pass = 0; pass < 5; pass++) {
      readRanges = []
      await reopened.refresh({ force: true })
      assert.deepEqual(reopened.health().gaps, [], `reopened pass ${pass}: zero fake backfill-pending gaps after restart`)
      assert.ok(readRanges.every(([since]) => since >= liveReadFloor), `reopened pass ${pass}: zero backwards archive cascade`)
    }
    const afterRestart = (await reopened.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false }))
      .rows.reduce((sum, row) => sum + row.outcomes.completed, 0)
    assert.equal(afterRestart, 4121)

    const notifiedLate = makeCompactCompleted('late-notified', 10 * hour + 50_000)
    rawRef.raw.push(...notifiedLate)
    reopened.notify(notifiedLate)
    for (let pass = 0; pass < 4; pass++) {
      await reopened.refresh({ force: true })
      if (!reopened.health().gaps.length) break
    }
    assert.deepEqual(reopened.health().gaps, [])
    const afterNotified = (await reopened.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false }))
      .rows.reduce((sum, row) => sum + row.outcomes.completed, 0)
    assert.equal(afterNotified, 4122, 'notified late arrival into evicted non-empty bucket still projects')

    const emptyBucketLate = makeCompactCompleted('late-empty', 10 * hour + 15 * minute + 1_000)
    rawRef.raw.push(...emptyBucketLate)
    for (let pass = 0; pass < 4; pass++) {
      await reopened.refresh({ force: true })
      if (!reopened.health().gaps.length) break
    }
    assert.deepEqual(reopened.health().gaps, [])
    const afterEmpty = (await reopened.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false }))
      .rows.reduce((sum, row) => sum + row.outcomes.completed, 0)
    assert.equal(afterEmpty, 4123, 'un-notified arrival into empty bucket inside left margin still projects')
    readRanges = []
    await reopened.refresh({ force: true })
    assert.deepEqual(reopened.health().gaps, [])
    assert.ok(readRanges.every(([since]) => since >= liveReadFloor), 'projection stabilizes without cascading after projecting empty bucket')

    const badSnap = { ...reopened.internalStore!.snapshot(), rootsEvictedThrough: baseMs + 1_000 }
    assert.throws(() => checkedHistoryState(badSnap), /eviction bound/, 'unaligned rootsEvictedThrough is rejected')
    const prunedStore = createFeatureHistoryStore(reopened.internalStore!.snapshot(), undefined)
    prunedStore.prune(nowMs + 100 * 24 * hour)
    assert.equal(prunedStore.rootsEvictedThrough, undefined, 'expired rootsEvictedThrough clears during prune')
    await reopened.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection excludes trailing unmatched spans from settled duration and watermark in the same read', {
  category: 'unit', reason: 'A trailing unmatched span sharing the same durable business identity in the same read must not inflate the settled conclusion durationMs or evidenceEndedAt watermark, while a subsequent real retry checkpoint must still update both.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-trailing-duration-'))
  const file = join(root, 'history.json')
  const minute = 60_000
  const hour = 60 * minute
  const nowMs = baseMs + 3 * hour
  const completedEnd = baseMs + minute + 1_000
  const trailingStart = baseMs + 2 * hour
  const trailingEnd = baseMs + 3 * hour - 1_000
  const rawRef = {
    raw: [
      ...businessRecords({ plan: 'plan-trailing', offsetMs: minute, trace: '1', span: 'a', outcome: 'completed', durationMs: 1_000 }),
      {
        kind: 'span' as const, name: 'feature.root', status: 'ok' as const, operationId: 'op-trailing-root',
        traceId: '2'.repeat(32), spanId: 'b'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
        attributes: { 'update.plan_id': 'plan-trailing' },
        startedAt: iso(trailingStart), endedAt: iso(trailingEnd),
      },
      ...businessRecords({ plan: 'plan-nonroot-trailing', offsetMs: 2 * minute, trace: '3', span: 'c', outcome: 'completed', durationMs: 1_500 }),
      {
        kind: 'span' as const, name: 'feature.trailing', status: 'ok' as const, operationId: 'op-nonroot-trailing',
        traceId: '4'.repeat(32), spanId: 'd'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
        attributes: { 'update.plan_id': 'plan-nonroot-trailing' },
        startedAt: iso(trailingStart), endedAt: iso(trailingEnd),
      },
    ] as TelemetryRecord[],
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 4 * hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
  }
  try {
    const proj = await openFeatureHistoryProjection(options)
    await proj.refresh({ force: true })
    const res = await proj.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(res.rows.length, 1)
    assert.equal(res.rows[0]?.outcomes.completed, 2)
    assert.equal(res.rows[0]?.durationMs?.max, 1_500, 'trailing unmatched spans must not inflate settled durationMs.max')
    assert.equal(res.rows[0]?.durationMs?.average, 1_250, 'trailing unmatched spans must not inflate settled durationMs.average')
    const storedRoot = proj.internalStore!.roots.get('update.plan_id\u0000plan-trailing')
    assert.equal(storedRoot?.evidenceEndedAt, completedEnd, 'settled watermark uses concludedAt rather than trailing unmatched endedAt')
    assert.equal(storedRoot?.concludedAt, completedEnd)
    await proj.close()

    const narrowed = await openFeatureHistoryProjection({ ...options, liveWindowMs: hour })
    await narrowed.refresh({ force: true })
    await narrowed.refresh({ force: true })
    assert.deepEqual(narrowed.health().gaps, [], 'non-root trailing span does not oscillate folds')
    const afterReload = await narrowed.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(afterReload.rows[0]?.durationMs?.max, 1_500)
    assert.equal(afterReload.rows[0]?.durationMs?.average, 1_250)

    const checkpoint: TelemetryRecord = {
      kind: 'event', name: 'root.accepted', status: 'ok', operationId: 'op-trailing-root',
      traceId: '2'.repeat(32), spanId: 'e'.repeat(16), parentSpanId: 'b'.repeat(16),
      nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
      attributes: { 'update.plan_id': 'plan-trailing' },
      startedAt: iso(trailingStart + 5_000), endedAt: iso(trailingStart + 5_000),
    }
    rawRef.raw.push(checkpoint)
    narrowed.notify([checkpoint])
    for (let pass = 0; pass < 4; pass++) {
      await narrowed.refresh({ force: true })
      if (!narrowed.health().gaps.length) break
    }
    assert.deepEqual(narrowed.health().gaps, [])
    const updated = await narrowed.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(updated.rows[0]?.outcomes.completed, 2)
    assert.equal(updated.rows[0]?.durationMs?.max, trailingEnd - (baseMs + minute), 'settled retry updates duration to the true completion span')
    await narrowed.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history store evicts multi-alias rootKey groups atomically at maxPendingRoots and hydration never collides on split snapshots', {
  category: 'unit', reason: 'Evicting individual alias entries across the 4096 root cap splits a multi-alias business group and leaves a dangling rootKey that collides with a freshly discovered business; eviction must drop whole rootKey groups atomically and hydration must re-canonicalize any split snapshot.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-group-evict-'))
  const file = join(root, 'history.json')
  const minute = 60_000
  const hour = 60 * minute
  const nowMs = baseMs + 2 * hour
  const assertRootGroupIntegrity = (snap: ReturnType<ReturnType<typeof createFeatureHistoryStore>['snapshot']>, label: string) => {
    const present = new Set(snap.pendingRoots.map(entry => entry.identity))
    assert.ok(snap.pendingRoots.length <= 4096, `${label}: respects 4096 cap`)
    for (const entry of snap.pendingRoots) {
      if (entry.rootKey !== undefined) {
        assert.equal(present.has(entry.rootKey), true, `${label}: rootKey ${entry.rootKey} must never dangle`)
      }
    }
  }
  try {
    const store = createFeatureHistoryStore(undefined, undefined)
    const boundaryBucket = bucket5m(baseMs + 10 * minute)
    const newerBucket = bucket5m(baseMs + 70 * minute)
    const boundaryDep = 'deployment.plan_id\u0000dep-boundary'
    const boundaryPlan = 'update.plan_id\u0000plan-boundary'
    const nextRoots = new Map<string, {
      identity: string; bucketStart: number; pending: boolean; evidenceEndedAt: number; concludedAt: number
      rootKey: string; startedAt: number; outcome: FeatureOutcome; featureId: string; componentId: string; version: string
    }>()
    for (const identity of [boundaryDep, boundaryPlan]) {
      nextRoots.set(identity, {
        identity, bucketStart: boundaryBucket, pending: false, evidenceEndedAt: boundaryBucket + 1_000, concludedAt: boundaryBucket + 1_000,
        rootKey: boundaryDep, startedAt: boundaryBucket, outcome: 'completed', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
      })
    }
    for (let i = 0; i < 4095; i++) {
      const identity = `update.plan_id\u0000plan-newer-${i.toString().padStart(4, '0')}`
      nextRoots.set(identity, {
        identity, bucketStart: newerBucket, pending: false, evidenceEndedAt: newerBucket + 1_000, concludedAt: newerBucket + 1_000,
        rootKey: identity, startedAt: newerBucket, outcome: 'completed', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
      })
    }
    store.setRoots(nextRoots, nowMs)
    const snap1 = store.snapshot()
    assertRootGroupIntegrity(snap1, '4097 boundary')
    assert.equal(store.roots.size, 4095, 'entire 2-alias boundary group evicted atomically instead of keeping 1 orphan alias')
    assert.equal(store.roots.has(boundaryDep), false)
    assert.equal(store.roots.has(boundaryPlan), false)
    assert.equal(store.rootsEvictedThrough, boundaryBucket)

    const mixedRoots = new Map(nextRoots)
    mixedRoots.delete(boundaryDep)
    mixedRoots.delete(boundaryPlan)
    const pendBucket = bucket5m(baseMs + 5 * minute)
    for (const alias of ['deployment.plan_id\u0000dep-pend', 'request.id\u0000req-pend', 'update.plan_id\u0000plan-pend']) {
      mixedRoots.set(alias, {
        identity: alias, bucketStart: pendBucket, pending: true, evidenceEndedAt: pendBucket + 1_000, concludedAt: pendBucket + 1_000,
        rootKey: 'deployment.plan_id\u0000dep-pend', startedAt: pendBucket, outcome: 'pending', featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
      })
    }
    const storeMixed = createFeatureHistoryStore(undefined, undefined)
    storeMixed.setRoots(mixedRoots, nowMs)
    assertRootGroupIntegrity(storeMixed.snapshot(), 'pending+settled mixed')
    assert.equal(storeMixed.roots.has('deployment.plan_id\u0000dep-pend'), true)
    assert.equal(storeMixed.roots.has('request.id\u0000req-pend'), true)
    assert.equal(storeMixed.roots.has('update.plan_id\u0000plan-pend'), true)

    const huge = new Map<string, { identity: string; bucketStart: number; pending: boolean; rootKey: string }>()
    const strongA = 'deployment.plan_id\u0000dep-huge'
    const strongB = 'update.plan_id\u0000plan-huge'
    const droppedWeakKey = 'operationId\u0000op-00000'
    huge.set(strongA, { identity: strongA, bucketStart: newerBucket, pending: false, rootKey: droppedWeakKey })
    huge.set(strongB, { identity: strongB, bucketStart: newerBucket, pending: false, rootKey: droppedWeakKey })
    for (let i = 0; i < 4100; i++) {
      const weak = `operationId\u0000op-${i.toString().padStart(5, '0')}`
      huge.set(weak, { identity: weak, bucketStart: newerBucket, pending: false, rootKey: droppedWeakKey })
    }
    const storeHuge = createFeatureHistoryStore(undefined, undefined)
    storeHuge.setRoots(huge, nowMs)
    const snapHuge = storeHuge.snapshot()
    assertRootGroupIntegrity(snapHuge, 'single >4096-alias group')
    assert.equal(storeHuge.roots.size, 4096)
    assert.equal(storeHuge.roots.has(strongA), true, 'strong identity survives weak-alias trimming')
    assert.equal(storeHuge.roots.has(strongB), true, 'second strong identity survives weak-alias trimming')
    assert.equal(storeHuge.roots.has(droppedWeakKey), false, 'weak alias was trimmed')

    const splitBucket = bucket5m(baseMs + 10 * minute)
    const liveBucket = bucket5m(baseMs + 90 * minute)
    const seedRow = emptyStoredHistoryRow(splitBucket, 'feature-x', 'client-core', '1.0.0')
    addHistoryContribution(seedRow, 'completed', 1_000)
    const splitStore = createFeatureHistoryStore({
      schemaVersion: 1,
      updatedAt: iso(nowMs),
      coverage: { rawOldestAt: iso(baseMs), rawNewestAt: iso(nowMs), refreshedAt: iso(nowMs), rawBoundaryLostAt: null, gaps: [] },
      pendingRoots: [{
        identity: 'update.plan_id\u0000plan-split',
        bucketStart: splitBucket,
        pending: false,
        evidenceEndedAt: splitBucket + 1_000,
        concludedAt: splitBucket + 1_000,
        rootKey: 'deployment.plan_id\u0000dep-split',
        startedAt: splitBucket,
        outcome: 'completed',
        featureId: 'feature-x',
        componentId: 'client-core',
        version: '1.0.0',
      }],
      indexedRanges: [{ start: splitBucket, end: splitBucket + historyBucketMs['5m'] }],
      tiers: { '5m': [seedRow], '1h': [], '1d': [] },
    }, file)
    const rawRef = {
      raw: [
        {
          kind: 'span' as const, name: 'feature.root', status: 'ok' as const, operationId: 'op-new-dep',
          traceId: '9'.repeat(32), spanId: '9'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
          attributes: { 'deployment.plan_id': 'dep-split' },
          startedAt: iso(liveBucket + 1_000), endedAt: iso(liveBucket + 2_000),
        },
        {
          kind: 'event' as const, name: 'root.accepted', status: 'ok' as const, operationId: 'op-new-dep',
          traceId: '9'.repeat(32), spanId: '8'.repeat(16), parentSpanId: '9'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
          attributes: { 'deployment.plan_id': 'dep-split' },
          startedAt: iso(liveBucket + 1_500), endedAt: iso(liveBucket + 1_500),
        },
      ] as TelemetryRecord[],
    }
    const splitProj = new FeatureHistoryProjection({
      file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, minRefreshIntervalMs: 0, observe: { event() {} },
    }, splitStore, undefined)
    await splitProj.refresh({ force: true })
    assertRootGroupIntegrity(splitStore.snapshot(), 'post-split-hydration')
    assert.equal(splitStore.roots.has('update.plan_id\u0000plan-split'), true, 'surviving sibling root is preserved rather than overwritten')
    assert.equal(splitStore.roots.get('update.plan_id\u0000plan-split')?.rootKey, 'update.plan_id\u0000plan-split', 'rootKey re-canonicalized onto surviving alias')
    assert.equal(splitStore.roots.has('deployment.plan_id\u0000dep-split'), true)
    assert.equal(splitStore.baseRows(splitBucket).size, 1, 'prior bucket contribution stays intact')
    await splitProj.close()

    const capStore = createFeatureHistoryStore(undefined, undefined)
    const capBuckets = new Map<number, Map<string, StoredFeatureHistoryRow>>()
    const startCap = bucket5m(nowMs - 10 * 24 * hour)
    let inserted = 0
    for (let b = 0; inserted < 150_000; b++) {
      const bucketStart = startCap + b * historyBucketMs['5m']
      const rows = new Map<string, StoredFeatureHistoryRow>()
      const count = Math.min(64, 150_000 - inserted)
      for (let d = 0; d < count; d++) {
        const row = emptyStoredHistoryRow(bucketStart, `f-${d}`, 'client-core', '1.0.0')
        addHistoryContribution(row, 'completed', 100)
        rows.set(historyDimensionKey(`f-${d}`, 'client-core', '1.0.0'), row)
      }
      capBuckets.set(bucketStart, rows)
      inserted += count
    }
    capStore.replaceBaseBuckets(capBuckets, nowMs)
    const overflowBucket = bucket5m(nowMs)
    const overflowRow = emptyStoredHistoryRow(overflowBucket, 'feature-x', 'client-core', '1.0.0')
    addHistoryContribution(overflowRow, 'completed', 100)
    const overflowRoots = new Map([['update.plan_id\u0000plan-overflow', {
      identity: 'update.plan_id\u0000plan-overflow', bucketStart: overflowBucket, pending: false,
      evidenceEndedAt: overflowBucket + 100, concludedAt: overflowBucket + 100, rootKey: 'update.plan_id\u0000plan-overflow',
      startedAt: overflowBucket, outcome: 'completed' as const, featureId: 'feature-x', componentId: 'client-core', version: '1.0.0',
    }]])
    capStore.commitProjection({
      buckets: new Map([[overflowBucket, new Map([[historyDimensionKey('feature-x', 'client-core', '1.0.0'), overflowRow]])]]),
      roots: overflowRoots,
      indexed: [overflowBucket],
    }, nowMs)
    assert.equal(capStore.hasBaseRows(overflowBucket), false, 'bucket over 150k hard cap is skipped')
    assert.equal(capStore.hasCardinalityLimit(overflowBucket), true, 'cardinality-limit gap recorded for skipped bucket')
    assert.equal(capStore.isIndexedBucket(overflowBucket), false, 'skipped bucket is not falsely marked indexed')
    assert.equal(capStore.roots.has('update.plan_id\u0000plan-overflow'), false, 'roots pointing to skipped bucket are not falsely persisted')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection preserves concurrent notify intervals arriving during an in-flight refresh', {
  category: 'unit', reason: 'A late record notified while a refresh is awaiting async readWindow must not be trimmed by the in-flight pass settledBuckets.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-concurrent-notify-'))
  const file = join(root, 'history.json')
  const minute = 60_000
  const hour = 60 * minute
  const nowMs = baseMs + 4 * hour
  const targetOffset = 30 * minute + 1_000
  const rawRef = { raw: [] as TelemetryRecord[] }
  let projRef: FeatureHistoryProjection | undefined
  let injected = false
  const lateRecords = businessRecords({ plan: 'plan-concurrent', offsetMs: targetOffset, trace: '7', span: 'a', outcome: 'completed' })
  const observation: ObservationRecordReader = {
    get count() { return rawRef.raw.length },
    async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
    async readWindow(window, predicate = () => true, limit) {
      const since = window.since ? Date.parse(window.since) : Number.NEGATIVE_INFINITY
      const until = window.until ? Date.parse(window.until) : Number.POSITIVE_INFINITY
      const matched = rawRef.raw.filter(record => {
        const at = Date.parse(record.startedAt)
        return at >= since && at < until && predicate(record)
      })
      if (!injected && projRef && since <= baseMs + targetOffset && until > baseMs + targetOffset) {
        injected = true
        await Promise.resolve()
        rawRef.raw.push(...lateRecords)
        projRef.notify(lateRecords)
      }
      return limit === undefined ? matched : matched.slice(-limit)
    },
    async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
  }
  try {
    const proj = await openFeatureHistoryProjection({
      file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
      liveWindowMs: hour, marginMs: 30 * minute, backfillSliceMs: 2 * hour, backgroundSliceMs: 6 * hour,
      minRefreshIntervalMs: 0, observe: { event() {} },
    })
    projRef = proj
    await proj.refresh({ force: true })
    assert.equal(injected, true, 'concurrent notify fired while readWindow was in flight')
    assert.equal(proj.health().gaps.some(gap => gap.reason === 'backfill-pending' && Date.parse(gap.start) <= baseMs + 30 * minute && Date.parse(gap.end) >= baseMs + 35 * minute), true,
      'concurrently notified bucket stays queued instead of being trimmed by the stale in-flight pass')
    for (let pass = 0; pass < 6; pass++) {
      await proj.refresh({ force: true })
      if (!proj.health().gaps.length) break
    }
    assert.deepEqual(proj.health().gaps, [])
    const result = await proj.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs }, { refresh: false })
    assert.equal(result.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'concurrently notified late record is projected')
    await proj.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection matches full-history oracle across randomized out-of-order passes, retries, bridges, busy failures, upgrades and reloads', {
  category: 'unit', reason: 'Randomized multi-pass execution across arbitrary arrival orders, backfill slices, alias bridges, transient busy failures, true pre-index legacy upgrades, narrow 3h budgets and restarts verifies count conservation, gap clearing, convergence and persistence validity as a class.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-fuzz-'))
  const hour = 60 * 60 * 1000
  let seed = 0xdead_beef
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % max
  }
  try {
    for (let trial = 0; trial < 12; trial++) {
      const file = join(root, `trial-${trial}.json`)
      const rawAll: TelemetryRecord[] = []
      const businessCount = 5 + nextInt(5)
      for (let b = 0; b < businessCount; b++) {
        const planId = `plan-t${trial}-b${b}`
        const depId = `dep-t${trial}-b${b}`
        const thirdId = `req-t${trial}-b${b}`
        const mode = nextInt(4)
        const firstOffset = (nextInt(12) * 35 + 1) * 60_000
        const attempts = 1 + nextInt(3)
        let lastOffset = firstOffset
        let finalVersion = '1.0.0'
        let emittedAttempts = 0
        for (let a = 0; a < attempts; a++) {
          const offset = a === 0 ? firstOffset : lastOffset + (1 + nextInt(14)) * 15 * 60_000
          if (offset > 11 * hour) break
          lastOffset = offset
          emittedAttempts++
          const outcome: 'completed' | 'failed' | 'pending' = a + 1 < attempts
            ? (nextInt(2) === 0 ? 'failed' : 'pending')
            : (nextInt(3) === 0 ? 'failed' : 'completed')
          const version = a === 0 ? '1.0.0' : (nextInt(2) === 0 ? '1.0.0' : '1.1.0')
          finalVersion = version
          const attrs: Record<string, string> = mode === 1 && a === 1
            ? { 'deployment.plan_id': depId }
            : mode === 1 && a >= 2
              ? { 'update.plan_id': planId, 'deployment.plan_id': depId }
              : mode === 2 && a === 1
                ? { 'deployment.plan_id': depId }
                : mode === 2 && a === 2
                  ? { 'deployment.plan_id': depId, 'request.id': thirdId }
                  : { 'update.plan_id': planId }
          const startedAt = iso(baseMs + offset), endedAt = iso(baseMs + offset + 3_000)
          const base = {
            operationId: `op-t${trial}-b${b}-a${a}`, traceId: `${(trial % 15 + 1).toString(16)}${b.toString(16)}${a.toString(16)}`.padEnd(32, '0'),
            spanId: `${(b % 15 + 1).toString(16)}${a.toString(16)}`.padEnd(16, '0'),
            nodeId: 'node-1', componentId: 'client-core', version, attributes: attrs,
          }
          if (outcome === 'pending') {
            rawAll.push({
              ...base, kind: 'event', name: 'operation.started', status: 'ok', startedAt, endedAt: startedAt,
              attributes: { ...attrs, name: 'feature.root' },
            })
          } else {
            const status = outcome === 'failed' ? 'error' : 'ok'
            rawAll.push(
              { ...base, kind: 'span', name: 'feature.root', status, startedAt, endedAt },
              {
                ...base, kind: 'event', parentSpanId: base.spanId, name: outcome === 'failed' ? 'root.failed' : 'root.accepted',
                status, startedAt: iso(baseMs + offset + 1_500), endedAt: iso(baseMs + offset + 1_500),
              },
            )
          }
        }
        if ((mode === 1 && emittedAttempts === 2) || (mode === 2 && emittedAttempts >= 2)) {
          const bridgeOffset = Math.min(11 * hour + 30 * 60_000, lastOffset + 5 * 60_000)
          rawAll.push({
            kind: 'event', name: 'bridge.linked', status: 'ok', operationId: `op-bridge-${trial}-${b}`,
            traceId: `f${b.toString(16)}`.padEnd(32, 'a'), spanId: `e${b.toString(16)}`.padEnd(16, 'b'),
            nodeId: 'node-1', componentId: 'client-core', version: finalVersion,
            attributes: { 'update.plan_id': planId, 'deployment.plan_id': depId },
            startedAt: iso(baseMs + bridgeOffset), endedAt: iso(baseMs + bridgeOffset),
          })
        }
      }

      const rawRef = { raw: [] as TelemetryRecord[] }
      let injectBusy = true
      const observation: ObservationRecordReader = {
        get count() { return rawRef.raw.length },
        async readRecords(predicate = () => true) { return rawRef.raw.filter(predicate) },
        async readWindow(window, predicate = () => true, limit) {
          if (injectBusy && nextInt(8) === 0) throw new HttpError(429, 'busy')
          const since = window.since ? Date.parse(window.since) : Number.NEGATIVE_INFINITY
          const until = window.until ? Date.parse(window.until) : Number.POSITIVE_INFINITY
          const matched = rawRef.raw.filter(record => {
            const at = Date.parse(record.startedAt)
            return at >= since && at < until && predicate(record)
          })
          return limit === undefined ? matched : matched.slice(-limit)
        },
        async readEvidence(predicate = () => true) { return { available: true, records: rawRef.raw.filter(predicate) } },
      }
      const nowRef = { value: baseMs + 12 * hour + nextInt(4 * 60_000) + 1_234 }
      const bgBudget = trial % 3 === 0 ? 3 * hour : 6 * hour
      const bfSlice = trial % 2 === 0 ? hour : 2 * hour
      const shuffled = [...rawAll]
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = nextInt(i + 1)
        ;[shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]
      }
      const makeOptions = () => ({
        file, observation, catalog, now: () => nowRef.value, visibleNodeIds: () => ['node-1'],
        rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowRef.value) }),
        backfillSliceMs: bfSlice, backgroundSliceMs: bgBudget, minRefreshIntervalMs: 0, observe: { event() {} },
      })
      let projection = await openFeatureHistoryProjection(makeOptions())
      if (trial % 4 === 1) {
        injectBusy = false
        rawRef.raw.push(...rawAll)
        for (let pass = 0; pass < 40; pass++) {
          await projection.refresh({ force: true })
          assert.doesNotThrow(() => checkedHistoryState(projection.internalStore!.snapshot()), `trial ${trial} backfill pass ${pass} snapshot valid`)
          if (pass === 3) {
            await projection.close()
            projection = await openFeatureHistoryProjection(makeOptions())
          }
          if (!projection.health().gaps.length) break
        }
      } else {
        const stepCount = 5
        const batchSize = Math.ceil(shuffled.length / stepCount)
        for (let step = 0; step < stepCount; step++) {
          const batch = shuffled.slice(step * batchSize, (step + 1) * batchSize)
          rawRef.raw.push(...batch)
          nowRef.value += nextInt(8 * 60_000) + 789
          if (batch.length) projection.notify(batch)
          await projection.refresh({ force: true })
          assert.doesNotThrow(() => checkedHistoryState(projection.internalStore!.snapshot()), `trial ${trial} step ${step} snapshot valid`)
          if (step === 2) {
            await projection.close()
            if (trial % 3 === 0) {
              const stored = JSON.parse(await readFile(file, 'utf8')) as {
                indexedRanges?: unknown
                pendingRoots: Array<{ identity: string; bucketStart: number; pending?: boolean }>
              }
              delete stored.indexedRanges
              stored.pendingRoots = stored.pendingRoots
                .filter(entry => entry.pending !== false)
                .map(entry => ({ identity: entry.identity, bucketStart: entry.bucketStart }))
              await writeFile(file, `${JSON.stringify(stored)}\n`, 'utf8')
            }
            projection = await openFeatureHistoryProjection(makeOptions())
          }
        }
        injectBusy = false
        for (let pass = 0; pass < 60; pass++) {
          await projection.refresh({ force: true })
          assert.doesNotThrow(() => checkedHistoryState(projection.internalStore!.snapshot()), `trial ${trial} drain pass ${pass} snapshot valid`)
          if (!projection.health().gaps.length) break
        }
        const marginOffset = nowRef.value - baseMs - (95 + nextInt(20)) * 60_000
        if (marginOffset >= 5 * 60_000) {
          const marginRecords = businessRecords({
            plan: `plan-t${trial}-unnotified`, offsetMs: marginOffset, trace: `u${trial}`, span: 'u', outcome: 'completed',
          })
          rawAll.push(...marginRecords)
          rawRef.raw.push(...marginRecords)
          for (let pass = 0; pass < 10; pass++) {
            await projection.refresh({ force: true })
            assert.doesNotThrow(() => checkedHistoryState(projection.internalStore!.snapshot()), `trial ${trial} margin pass ${pass} snapshot valid`)
            if (pass > 0 && !projection.health().gaps.length) break
          }
        }
      }
      assert.deepEqual(projection.health().gaps, [], `trial ${trial}: queue and transient gaps must drain cleanly`)
      const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowRef.value, nowMs: nowRef.value })
      const oracleBuckets = new Map<string, { observed: number; completed: number; failed: number; pending: number; unmatched: number; durationSum: number }>()
      for (const [bucketStart, rows] of historyRowsForContributions(featureHistoryContributions(analyzeBusinessInstances(rawAll, catalog)))) {
        for (const row of rows.values()) {
          oracleBuckets.set(`${iso(bucketStart)}\u0000${row.version}`, {
            observed: row.observed, completed: row.completed, failed: row.failed,
            pending: row.pending, unmatched: row.unmatched, durationSum: row.durationSum,
          })
        }
      }
      const snap = projection.internalStore!.snapshot()
      const presentRootIds = new Set(snap.pendingRoots.map(entry => entry.identity))
      for (const entry of snap.pendingRoots) {
        if (entry.rootKey !== undefined) {
          assert.equal(presentRootIds.has(entry.rootKey), true, `trial ${trial}: persisted rootKey must never dangle`)
        }
      }
      const actualBuckets = new Map<string, { observed: number; completed: number; failed: number; pending: number; unmatched: number; durationSum: number }>()
      for (const row of snap.tiers['5m']) {
        actualBuckets.set(`${iso(row.bucketStart)}\u0000${row.version}`, {
          observed: row.observed, completed: row.completed, failed: row.failed,
          pending: row.pending, unmatched: row.unmatched, durationSum: row.durationSum,
        })
      }
      assert.deepEqual(actualBuckets, oracleBuckets, `trial ${trial}: incremental projection counts and durationSum must match full-history oracle`)
      await projection.close()
      const reopened = await openFeatureHistoryProjection(makeOptions())
      assert.equal(reopened.health().available, true, `trial ${trial}: persisted file reloads cleanly`)
      await reopened.close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('dense history reads subdivide the source without changing the five minute ownership boundary', {
  category: 'unit', reason: 'A raw query can exceed capacity even when the compacted history fits the pass.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'history-dense-'))
  const width = historyBucketMs['5m']
  const nowMs = baseMs + 2 * width
  const raw = [0, 1, 2].flatMap(i => businessRecords({
    plan: 'dense-' + i, offsetMs: width / 2 + (i - 1) * 1000, trace: String(i + 1), span: String(i + 4), outcome: 'completed',
  }))
  const reads: number[] = []
  const observation = windowedObservation({ raw }, { onReadWindow: window => {
    const size = Date.parse(window.until!) - Date.parse(window.since!)
    reads.push(size)
    if (size > 90_000) throw new HttpError(422, 'dense source')
  } })
  const projection = await openFeatureHistoryProjection({
    file: join(root, 'history.json'), observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 2 * width, marginMs: 0, minRefreshIntervalMs: 0, observe: { event() {} },
  })
  try {
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.deepEqual(result.completeness.gaps, [])
    assert.equal(result.rows.reduce((n, row) => n + row.outcomes.completed, 0), 3)
    assert.ok(reads.includes(width) && reads.some(size => size <= 90_000))
  } finally {
    await projection.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('history projection bounds retained records per pass, persists incremental progress and drains deferred backfill', {
  category: 'unit', reason: 'Bisecting over-budget chunks must not accumulate unbounded records in one pass; hitting the pass budget must persist closed buckets and defer the remaining range.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-pass-budget-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 4 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  for (let bucket = 0; bucket < 16; bucket++) {
    for (let item = 0; item < 2; item++) {
      const id = bucket * 2 + item
      rawRef.raw.push(...businessRecords({
        plan: `plan-pass-${id}`, offsetMs: bucket * historyBucketMs['5m'] + (item + 1) * 30_000,
        trace: (id % 16).toString(16), span: ((id + 3) % 16).toString(16), outcome: 'completed',
      }))
    }
  }
  const reads: Array<{ start: number; end: number }> = []
  const observation = windowedObservation(rawRef, { onReadWindow: window => {
    reads.push({ start: Date.parse(window.since!), end: Date.parse(window.until!) })
  } })
  const options = {
    file, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 30 * 60 * 1000, marginMs: 5 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000,
    minRefreshIntervalMs: 0, maxPassRecords: 24, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    await projection.refresh({ force: true })
    const saved = checkedHistoryState(JSON.parse(await readFile(file, 'utf8')))
    const firstObserved = saved.tiers['5m'].reduce((sum, row) => sum + row.observed, 0)
    assert.ok(reads.length > 0)
    assert.equal(reads.some((range, i) => reads.slice(0, i).some(parent =>
      parent.start <= range.start && parent.end >= range.end && parent.end - parent.start > range.end - range.start
    )), false, 'pass pressure must not re-read subsets of an already loaded chunk')
    assert.ok(firstObserved > 0 && firstObserved < 32, `first pass persists incremental subset (observed=${firstObserved})`)
    assert.ok(saved.coverage.gaps.some(gap => gap.reason === 'backfill-pending'), 'deferred tail stays explicit as backfill-pending')
    assert.equal(saved.coverage.gaps.some(gap => gap.reason === 'read-budget'), false, 'deferral does not mark a permanent read-budget gap')
    for (let pass = 0; pass < 10; pass++) await projection.refresh({ force: true })
    const done = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.equal(done.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 32, 'subsequent passes drain every deferred business')
    assert.equal(done.completeness.gaps.length, 0, 'all backfill-pending gaps clear once drained')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection advances past a dense prefix whose closure exceeds the pass record budget', {
  category: 'unit', reason: 'When even a single bucket closure exceeds maxPassRecords of relevant records, backfill must record a read-budget gap and advance instead of looping forever.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-dense-prefix-'))
  const file = join(root, 'history.json')
  const nowMs = baseMs + 4 * 60 * 60 * 1000
  const rawRef = { raw: [] as TelemetryRecord[] }
  for (let index = 0; index < 12; index++) {
    rawRef.raw.push(...businessRecords({
      plan: `plan-dense-${index}`, offsetMs: index * 60_000 + 10_000,
      trace: (index % 16).toString(16), span: ((index + 1) % 16).toString(16), outcome: 'completed',
    }))
  }
  for (let index = 0; index < 3; index++) {
    rawRef.raw.push(...businessRecords({
      plan: `plan-after-${index}`, offsetMs: (90 + index * 5) * 60_000 + 10_000,
      trace: ((index + 5) % 16).toString(16), span: ((index + 7) % 16).toString(16), outcome: 'completed',
    }))
  }
  const options = {
    file, observation: windowedObservation(rawRef), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    liveWindowMs: 30 * 60 * 1000, marginMs: 5 * 60 * 1000, backfillSliceMs: 2 * 60 * 60 * 1000,
    minRefreshIntervalMs: 0, maxPassRecords: 10, observe: { event() {} },
  }
  try {
    const projection = await openFeatureHistoryProjection(options)
    for (let pass = 0; pass < 10; pass++) await projection.refresh({ force: true })
    const result = await projection.query({ resolution: '5m', sinceMs: baseMs, untilMs: nowMs, nowMs })
    assert.ok(result.completeness.gaps.some(gap => gap.reason === 'read-budget'), 'unprojectable dense prefix stays an explicit read-budget gap')
    assert.equal(result.completeness.gaps.some(gap => gap.reason === 'backfill-pending'), false, 'backfill finishes without stalling on the dense prefix')
    const afterObserved = result.rows
      .filter(row => Date.parse(row.start) >= baseMs + 90 * 60_000)
      .reduce((sum, row) => sum + row.outcomes.completed, 0)
    assert.equal(afterObserved, 3, 'normal buckets after the dense prefix are projected accurately')
    await projection.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection filters unrelated noise inside dense gzip archives without tripping read budget or losing attribution', {
  category: 'unit', reason: 'A dense archive with >10,000 unrelated HTTP spans in one 5m bucket must project real features across disjoint backfill and live clusters without 422 gaps or false dirty loops.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-dense-archive-'))
  const dataFile = join(root, 'server.json')
  const historyFile = `${dataFile}.feature-history.json`
  const oldestMs = baseMs - 48 * 60 * 60 * 1000
  const nowMs = baseMs + 20 * 60 * 1000
  try {
    const archive = await openObservationArchive({
      dataFile, now: () => nowMs, flushBytes: 512 * 1024, maxBufferedBytes: 32 * 1024 * 1024,
    })
    const makeNoise = (atMs: number, index: number): TelemetryRecord => ({
      kind: index % 2 === 0 ? 'span' : 'event',
      operationId: `http-noise-${index}`,
      traceId: (index + 1).toString(16).padStart(32, '0'),
      spanId: (index + 1).toString(16).padStart(16, '0'),
      name: index % 2 === 0 ? 'service.http.request' : 'operation.completed',
      startedAt: iso(atMs), endedAt: iso(atMs + 5), status: 'ok',
      nodeId: 'server', componentId: 'teams-business-host', version: '1.0.0',
      attributes: {
        'http.request.method': 'GET',
        'url.path': `/api/v1/data/objects/locate?k=${index}`,
        'name': 'service.http.request',
      },
    })
    const batch: TelemetryRecord[] = []
    for (let index = 0; index < 12_000; index++) {
      batch.push(makeNoise(oldestMs + 10 * 60_000 + (index % 240_000), index))
      if (batch.length === 1_000) {
        archive.enqueue(batch.splice(0))
        await archive.flush()
      }
    }
    const oldFeature = businessRecords({
      plan: 'plan-old-dense', offsetMs: -(48 * 60 * 60 * 1000) + 12 * 60_000,
      trace: 'a', span: '1', outcome: 'completed',
    })
    const liveFeature = businessRecords({
      plan: 'plan-live-dense', offsetMs: 10 * 60_000,
      trace: 'b', span: '2', outcome: 'completed',
    })
    archive.enqueue([...oldFeature, ...liveFeature])
    await archive.close()

    const reopened = await openObservationArchive({ dataFile, now: () => nowMs })
    const observation: ObservationRecordReader = {
      get count() { return reopened.state.archivedRecords },
      async readRecords(predicate = () => true, limit) { return reopened.readWindow({ since: iso(oldestMs), until: iso(nowMs + 1) }, predicate, limit) },
      async readWindow(window, predicate = () => true, limit) { return reopened.readWindow(window, predicate, limit) },
      async readEvidence(predicate = () => true) { return { available: true, records: await reopened.readWindow({ since: iso(oldestMs), until: iso(nowMs + 1) }, predicate) } },
    }
    const projection = await openFeatureHistoryProjection({
      file: historyFile, observation, catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
      rawCoverage: () => ({ oldestAt: reopened.state.allOldestAt, newestAt: reopened.state.newestAt }),
      minRefreshIntervalMs: 0, observe: { event() {} },
    })
    projection.notify([makeNoise(oldestMs + 10 * 60_000, 99_999)])
    await projection.refresh({ force: true })
    const saved = checkedHistoryState(JSON.parse(await readFile(historyFile, 'utf8')))
    assert.equal(saved.coverage.gaps.some(gap => gap.reason === 'read-budget'), false, 'noise in 5m bucket does not trip read-budget')
    const oldResult = await projection.query({
      resolution: '5m', sinceMs: oldestMs, untilMs: oldestMs + 2 * 60 * 60 * 1000, nowMs,
    }, { refresh: false })
    assert.equal(oldResult.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'old backfill feature is projected despite 12k noise records')
    const liveResult = await projection.query({
      resolution: '5m', sinceMs: nowMs - 60 * 60 * 1000, untilMs: nowMs, nowMs,
    }, { refresh: false })
    assert.equal(liveResult.rows.reduce((sum, row) => sum + row.outcomes.completed, 0), 1, 'live feature is projected in its own cluster')
    await projection.close()
    await reopened.close()
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('history projection resumes a dense live window across a restart without starving its last buckets', {
  category: 'unit', reason: 'A live window larger than the byte budget must resume its unread tail and keep one contribution per business.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'feature-history-live-budget-'))
  const file = join(root, 'history.json')
  const width = historyBucketMs['5m']
  const nowMs = baseMs + 12 * width
  const raw = Array.from({ length: 12 }, (_, index) => businessRecords({
    plan: 'live-budget-' + index, offsetMs: index * width + 1_000,
    trace: index.toString(16), span: index.toString(16), outcome: 'completed',
  })).flat()
  const options = {
    file, observation: windowedObservation({ raw }), catalog, now: () => nowMs, visibleNodeIds: () => ['node-1'],
    rawCoverage: () => ({ oldestAt: iso(baseMs), newestAt: iso(nowMs) }),
    marginMs: width, minRefreshIntervalMs: 0, maxPassBytes: 5_000,
  }
  try {
    for (let i = 0; i < 10; i++) {
      const projection = await openFeatureHistoryProjection(options)
      await projection.refresh({ force: true })
      await projection.close()
      const state = checkedHistoryState(JSON.parse(await readFile(file, 'utf8')))
      const count = state.tiers['5m'].reduce((sum, row) => sum + row.completed, 0)
      assert.ok(count <= 12)
      if (!i) assert.ok(count > 0 && count < 12)
      if (!state.coverage.gaps.length) {
        assert.equal(count, 12)
        return
      }
      assert.ok(state.coverage.gaps.every(gap => gap.reason === 'backfill-pending'))
    }
    assert.fail('live window kept replaying the same prefix')
  } finally { await rm(root, { recursive: true, force: true }) }
})
