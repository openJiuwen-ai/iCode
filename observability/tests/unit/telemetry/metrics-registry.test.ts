// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { createMetricsRegistry } from '../../../telemetry/src/metrics/registry.js'
import { encodePrometheus, encodePrometheusBounded } from '../../../telemetry/src/metrics/prometheus.js'
import { decodeOtlpMetrics, encodeOtlpMetrics } from '../../../telemetry/src/metrics/otlp.js'
import { createMetricsSnapshotStore } from '../../../telemetry/src/metrics/snapshots.js'
import { nodeMetricPoints } from '../../../telemetry/src/metrics/node.js'
import { processMetricPoints, telemetryHealthPoints } from '../../../telemetry/src/metrics/process.js'
import { startMetricsPush } from '../../../telemetry/src/metrics/push.js'
import { createObserveMetrics } from '../../../telemetry/src/metrics/recorder.js'
import { observationMetricPoints } from '../../../diagnostics/src/observation-metrics.js'
import type { TelemetryHealth } from '../../../telemetry/contracts/evidence.js'
import type { MetricPoint } from '../../../telemetry/contracts/metrics.js'
import {
  checkedMetricsSnapshotTtlMs, checkedMetricsToken, metricHistogramBounds,
  metricNodeDynamicSeriesLimit, metricNodeFamilySeriesLimit, metricNodeRegistrySeriesLimit,
} from '../../../telemetry/src/metrics/limits.js'
import { createServer, type Server } from 'node:http'

const emptyHealth = (): TelemetryHealth => ({
  enabled: true, queued: 0, inFlight: 0, dropped: 0, failed: 0, timedOut: 0, invalid: 0, delivered: 0, closed: false,
})
const runtimeHealth = { uptimeSec: 5, rssBytes: 100, heapUsedBytes: 50, heapTotalBytes: 80, eventLoopP99Ms: 2.5 }
const database = { pools: 1, total: 4, idle: 2, waiting: 1, sessions: 2, inFlight: 3, slowQueries: 1, queryErrors: 2, slotRejections: 3, maxQueryMs: 1500 }
const point = (name: string, type: MetricPoint['type'], value: number, labels: Record<string, string> = {}): MetricPoint => ({ name, type, labels, value })

function listen(server: Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)))
}

function close(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise(resolve => server.close(() => resolve()))
}

async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('condition timed out')
}

caseTest('metrics registry enforces names, label allowlist, cardinality and histogram buckets', { category: 'unit', reason: 'Isolated validation of the metrics registry limits and serialization contract.' }, () => {
  assert.equal(checkedMetricsToken(undefined), undefined)
  assert.equal(checkedMetricsToken(''), undefined)
  assert.equal(checkedMetricsToken('a'.repeat(32)), 'a'.repeat(32))
  assert.throws(() => checkedMetricsToken('short'), /invalid metrics token/)
  assert.throws(() => checkedMetricsToken('bad token with spaces 0123456789'), /invalid metrics token/)
  assert.equal(checkedMetricsSnapshotTtlMs(undefined), 300_000)
  assert.equal(checkedMetricsSnapshotTtlMs(30_000), 30_000)
  assert.throws(() => checkedMetricsSnapshotTtlMs(29_999), /metrics snapshot TTL/)
  assert.throws(() => checkedMetricsSnapshotTtlMs(3_600_001), /metrics snapshot TTL/)
  const registry = createMetricsRegistry({ seriesLimit: 3 })
  registry.counter('icode_operation_total', { operation: 'a', terminal: 'ok' }, 2)
  registry.counter('icode_operation_total', { operation: 'a', terminal: 'ok' })
  registry.histogram('icode_operation_duration_seconds', { operation: 'a' }, 0.2)
  assert.throws(() => registry.counter('bad_name', {}), /invalid metric name/)
  assert.throws(() => registry.counter('icode_operation_total', { version: '1' } as never), /invalid metric label/)
  assert.throws(() => registry.counter('icode_operation_total', { operation: 'b' }, -1), /non-negative/)
  assert.throws(() => registry.histogram('icode_operation_duration_seconds', { operation: 'a' }, Number.NaN), /finite/)
  registry.counter('icode_operation_total', { operation: 'b', terminal: 'ok' })
  registry.counter('icode_operation_total', { operation: 'c', terminal: 'ok' })
  const snapshot = registry.snapshot()
  assert.equal(snapshot.series.find(item => item.name === 'icode_operation_total' && item.labels.operation === 'a')!.value, 3)
  assert.equal(snapshot.series.find(item => item.name === 'icode_metrics_series_dropped_total')!.value, 1)
  assert.equal(snapshot.series.find(item => item.name === 'icode_metrics_series')!.value, 3)
  const full = createMetricsRegistry({ seriesLimit: 2 })
  full.counter('icode_operation_total', { operation: 'a', terminal: 'ok' })
  full.histogram('icode_operation_duration_seconds', { operation: 'a' }, 0.1)
  full.counter('icode_operation_total', { operation: 'b', terminal: 'ok' })
  full.provider(() => [point('icode_process_uptime_seconds', 'gauge', 9)])
  const preserved = full.snapshot()
  assert.equal(preserved.series.find(item => item.name === 'icode_process_uptime_seconds')!.value, 9)
  assert.equal(preserved.series.find(item => item.name === 'icode_metrics_series_dropped_total')!.value, 1)
  assert.equal(preserved.series.find(item => item.name === 'icode_operation_total' && item.labels.operation === 'b'), undefined)
  const histogram = snapshot.histograms[0]!
  assert.equal(histogram.count, 1)
  assert.equal(histogram.sum, 0.2)
  assert.equal(histogram.buckets[0], 0)
  assert.equal(histogram.buckets[2], 1)
  assert.equal(histogram.buckets.at(-1), 1)
})

caseTest('metric series reuse normalized own labels across recorders and providers', { category: 'unit', reason: 'Label order, truncation and caller mutations must not split or overwrite an existing series.' }, () => {
  const registry = createMetricsRegistry({ seriesLimit: 3 })
  const operation = 'a'.repeat(128)
  const labels = { terminal: 'ok', operation: operation + '1' }
  Object.setPrototypeOf(labels, { component: 'inherited' })
  Object.defineProperty(labels, 'method', { value: 'POST' })
  registry.counter('icode_operation_total', labels)
  registry.histogram('icode_operation_duration_seconds', labels, 0.25)
  labels.terminal = 'error'
  registry.counter('icode_operation_total', labels, 2)
  const reordered = { operation: operation + '2', terminal: 'ok' }
  Object.assign(reordered, { route: undefined })
  registry.counter('icode_operation_total', reordered, 3)
  registry.histogram('icode_operation_duration_seconds', reordered, 0.5)
  registry.provider(() => [point('icode_operation_total', 'counter', 4, { operation, terminal: 'ok' })])
  const snapshot = registry.snapshot()
  assert.deepEqual(snapshot.series.filter(item => item.name === 'icode_operation_total'), [
    point('icode_operation_total', 'counter', 8, { operation, terminal: 'ok' }),
    point('icode_operation_total', 'counter', 2, { operation, terminal: 'error' }),
  ])
  assert.equal(snapshot.series.find(item => item.name === 'icode_metrics_series_dropped_total')!.value, 0)
  assert.equal(snapshot.histograms.length, 1)
  const histogram = snapshot.histograms[0]!
  assert.deepEqual(histogram.labels, { operation, terminal: 'ok' })
  assert.equal(histogram.count, 2)
  assert.equal(histogram.sum, 0.75)
})

caseTest('metrics providers sum telemetry health per component without duplicate series', { category: 'unit', reason: 'Verifies multi-instance provider aggregation and Prometheus family output.' }, () => {
  const registry = createMetricsRegistry()
  registry.provider(() => telemetryHealthPoints({ ...emptyHealth(), dropped: 2, queued: 1 }, 'teams-server'))
  registry.provider(() => telemetryHealthPoints({ ...emptyHealth(), dropped: 3, inFlight: 1 }, 'teams-server'))
  registry.provider(() => telemetryHealthPoints({ ...emptyHealth(), dropped: 1 }, 'teams-business-host'))
  registry.provider(() => processMetricPoints(runtimeHealth, false))
  const text = encodePrometheus(registry.snapshot())
  assert.match(text, /# HELP icode_telemetry_dropped_records_total .+\n# TYPE icode_telemetry_dropped_records_total counter/)
  assert.ok(text.includes('icode_telemetry_dropped_records_total{component="teams-business-host"} 1'))
  assert.ok(text.includes('icode_telemetry_dropped_records_total{component="teams-server"} 5'))
  assert.ok(text.includes('icode_telemetry_queue_depth{component="teams-server"} 2'))
  assert.ok(text.includes('icode_process_event_loop_delay_p99_seconds 0.0025'))
  const lines = text.split('\n').filter(line => line && !line.startsWith('#'))
  const identities = lines.map(line => line.slice(0, line.lastIndexOf(' ')))
  assert.equal(new Set(identities).size, identities.length)
  assert.deepEqual(identities, [...identities].sort((left, right) => left.localeCompare(right)))
})

caseTest('Prometheus encoder escapes labels, expands histograms and rejects duplicates', { category: 'unit', reason: 'Serialization contract for escaping, histogram buckets and duplicate detection.' }, () => {
  const registry = createMetricsRegistry()
  registry.counter('icode_operation_total', { operation: 'a"b\\c\nd' })
  registry.histogram('icode_operation_duration_seconds', { operation: 'a' }, 0.2)
  const text = encodePrometheus(registry.snapshot())
  assert.ok(text.includes('icode_operation_total{operation="a\\"b\\\\c\\nd"} 1'))
  assert.ok(text.includes('# TYPE icode_operation_duration_seconds histogram'))
  assert.ok(text.includes('icode_operation_duration_seconds_bucket{le="0.05",operation="a"} 0'))
  assert.ok(text.includes('icode_operation_duration_seconds_bucket{le="+Inf",operation="a"} 1'))
  assert.ok(text.includes('icode_operation_duration_seconds_sum{operation="a"} 0.2'))
  assert.ok(text.includes('icode_operation_duration_seconds_count{operation="a"} 1'))
  assert.equal(encodePrometheus({ series: [], histograms: [] }), '')
  assert.throws(() => encodePrometheus({
    series: [point('icode_a_total', 'counter', 1), point('icode_a_total', 'counter', 2)], histograms: [],
  }), /duplicate metric series/)
  assert.throws(() => encodePrometheus({
    series: [point('icode_a_total', 'counter', 1, { operation: 'a' }), point('icode_a_total', 'gauge', 2, { operation: 'b' })], histograms: [],
  }), /metric type mismatch/)
})

caseTest('OTLP metrics codec round-trips node snapshots and rejects malformed payloads', { category: 'unit', reason: 'Ingress validation contract for node metrics decoding.' }, () => {
  const series = [
    point('icode_node_process_uptime_seconds', 'gauge', 12),
    point('icode_node_plugin_database_connections', 'gauge', 3, { state: 'idle' }),
    point('icode_node_telemetry_dropped_records_total', 'counter', 7),
  ]
  const payload = encodeOtlpMetrics({ componentId: 'teams-business-host', version: '2.0.0', series })
  assert.deepEqual(decodeOtlpMetrics(payload), { componentId: 'teams-business-host', series, histograms: [] })
  const histogram = {
    name: 'icode_node_operation_duration_seconds', labels: { operation: 'node.operation' },
    bounds: metricHistogramBounds, buckets: metricHistogramBounds.map((_, index) => (index >= 2 ? 2 : 1)), sum: 0.3, count: 2,
  }
  const encodedHistogram = encodeOtlpMetrics({ componentId: 'client-core', series: [], histograms: [histogram] })
  assert.deepEqual(decodeOtlpMetrics(encodedHistogram), { componentId: 'client-core', series: [], histograms: [histogram] })
  const resource = (attributes: unknown, metric: unknown) => ({
    resourceMetrics: [{ resource: { attributes }, scopeMetrics: [{ metrics: [metric] }] }],
  })
  const baseAttributes = [{ key: 'service.name', value: { stringValue: 'client-core' } }, { key: 'icode.schema.version', value: { intValue: '1' } }]
  const gauge = (name: string, dataPoints: unknown, attributes: unknown[] = []) => ({ name, gauge: { dataPoints: [{ asInt: '1', attributes, ...(dataPoints as object) }] } })
  assert.throws(() => decodeOtlpMetrics({ resourceMetrics: [] }), /empty OTLP metrics batch/)
  assert.throws(() => decodeOtlpMetrics(resource([{ key: 'service.name', value: { stringValue: 'client-core' } }], gauge('icode_node_x', {}))), /unsupported OTLP metrics schema/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, { name: 'icode_node_x', histogram: { dataPoints: [] } })), /only cumulative histograms are accepted/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, { name: 'icode_node_x', gauge: { dataPoints: [] } })), /empty OTLP metrics data points/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('Bad-Name', {}))), /invalid OTLP metrics name/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_operation_total', {}))), /invalid OTLP metrics name/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_up', {}))), /reserved OTLP metrics name/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_metrics_age_seconds', {}))), /reserved OTLP metrics name/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_x', {}, [{ key: 'node', value: { stringValue: 'n' } }]))), /label key/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_x', {}, [{ key: 'component', value: { stringValue: 'c' } }]))), /label key/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_x', {}, [{ key: 'version', value: { stringValue: '1' } }]))), /label key/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_x', { asInt: undefined }))), /missing OTLP metrics data point value/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, {
    name: 'icode_node_x', sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ asInt: '1', attributes: [] }] },
  })), /cumulative monotonic/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, {
    name: 'icode_node_x', sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ asInt: '-1', attributes: [] }] },
  })), /negative/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, gauge('icode_node_x', {}, Array.from({ length: 9 }, () => ({
    key: 'operation', value: { stringValue: 'x' },
  }))))), /invalid OTLP metrics data point attributes/)
  assert.throws(() => decodeOtlpMetrics(encodeOtlpMetrics({ componentId: 'client-core', series: [
    point('icode_node_x', 'gauge', 1, { state: 'idle' }), point('icode_node_x', 'gauge', 2, { state: 'idle' }),
  ] })), /duplicate OTLP metrics series/)
  assert.throws(() => decodeOtlpMetrics(encodeOtlpMetrics({ componentId: 'client-core', series: [
    point('icode_node_x', 'gauge', 1), point('icode_node_x', 'counter', 2),
  ] })), /OTLP metrics name mixes types/)
  assert.throws(() => encodeOtlpMetrics({ componentId: 'Bad Id', series: [] }), /invalid metrics component id/)
  const histogramMetric = (dataPoint: unknown) => ({ name: 'icode_node_operation_duration_seconds', histogram: { aggregationTemporality: 2, dataPoints: [dataPoint] } })
  const validBucketCounts = [...metricHistogramBounds.map(() => '0'), '2']
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, {
    name: 'icode_node_x', histogram: { aggregationTemporality: 1, dataPoints: [] },
  })), /only cumulative histograms are accepted/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, histogramMetric({
    count: '2', sum: 0.3, bucketCounts: validBucketCounts, explicitBounds: metricHistogramBounds.map(value => value * 2), attributes: [],
  }))), /invalid OTLP metrics histogram bounds/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, histogramMetric({
    count: '2', sum: 0.3, bucketCounts: [...metricHistogramBounds.map(() => '0'), '1'], explicitBounds: metricHistogramBounds, attributes: [],
  }))), /invalid OTLP metrics histogram buckets/)
  assert.throws(() => decodeOtlpMetrics(resource(baseAttributes, histogramMetric({
    count: '2', sum: -1, bucketCounts: validBucketCounts, explicitBounds: metricHistogramBounds, attributes: [],
  }))), /invalid OTLP metrics histogram sum/)
  assert.throws(() => encodeOtlpMetrics({
    componentId: 'client-core', series: [], histograms: [{ ...histogram, buckets: [...histogram.buckets.slice(0, -1), 3] }],
  }), /invalid metrics histogram/)
})

caseTest('metrics snapshot store applies TTL, visibility, snapshot and fleet limits', { category: 'unit', reason: 'Remote snapshot retention and export bounds against a controlled clock.' }, () => {
  let nowMs = 1_000_000
  const store = createMetricsSnapshotStore({ ttlMs: 30_000, now: () => nowMs })
  const series = [point('icode_node_process_uptime_seconds', 'gauge', 12)]
  assert.equal(store.upsert({ nodeId: 'node-1', componentId: 'client-core', series }), 'stored')
  assert.equal(store.upsert({ nodeId: 'server', componentId: 'teams-business-host', series }), 'stored')
  const visible = store.read(new Set(['node-1']))
  assert.ok(visible.points.some(item => item.name === 'icode_node_up' && item.labels.node === 'node-1' && item.labels.component === 'client-core'))
  assert.ok(visible.points.some(item => item.name === 'icode_node_metrics_age_seconds' && item.labels.node === 'node-1'))
  assert.ok(visible.points.some(item => item.name === 'icode_node_up' && item.labels.node === 'server'))
  const hidden = store.read(new Set())
  assert.deepEqual(hidden.points.map(item => item.labels.node), ['server', 'server', 'server'])
  nowMs += 30_000
  assert.deepEqual(store.read(new Set(['node-1'])).points.map(item => item.labels.node), [])
  const tooMany = Array.from({ length: 201 }, () => point('icode_node_process_uptime_seconds', 'gauge', 1))
  assert.equal(store.upsert({ nodeId: 'node-2', componentId: 'client-core', series: tooMany }), 'snapshot-limit')
  const freshStore = createMetricsSnapshotStore({ ttlMs: 30_000, now: () => nowMs })
  for (let index = 0; index < 70; index++) {
    const nodeId = `node-${String(index).padStart(3, '0')}`
    const seriesForNode = Array.from({ length: 200 }, (_, item) => point(`icode_node_series_${item}`, 'gauge', 1))
    assert.equal(freshStore.upsert({ nodeId, componentId: 'client-core', series: seriesForNode }), 'stored')
  }
  const all = new Set(Array.from({ length: 70 }, (_, index) => `node-${String(index).padStart(3, '0')}`))
  const delivered = freshStore.read(all)
  assert.ok(delivered.points.length <= 12_000)
  assert.ok(delivered.fleetDropped > 0)
  assert.equal(delivered.snapshotDropped, 0)
  const text = encodePrometheus({ series: delivered.points, histograms: [] })
  assert.ok(text.includes('icode_node_up{component="client-core",node="node-000"} 1'))
  const stepped = createMetricsSnapshotStore({ ttlMs: 30_000, maxBytes: 131_072, now: () => nowMs })
  const bulk = () => Array.from({ length: 100 }, (_, index) => point(`icode_node_bulk_${index}`, 'gauge', 1, { state: 'x'.repeat(400) }))
  for (const nodeId of ['bulk-a', 'bulk-b', 'bulk-c']) assert.equal(stepped.upsert({ nodeId, componentId: 'client-core', series: bulk() }), 'stored')
  const kept = stepped.read(new Set(['bulk-a', 'bulk-b', 'bulk-c']))
  assert.equal(kept.points.some(item => item.labels.node === 'bulk-a' && item.name.startsWith('icode_node_bulk_')), false)
  assert.ok(kept.points.some(item => item.labels.node === 'bulk-c' && item.name === 'icode_node_bulk_0'))
  assert.ok(kept.snapshotDropped >= 1)
  const conflict = createMetricsSnapshotStore({ ttlMs: 30_000, now: () => nowMs })
  conflict.upsert({ nodeId: 'node-a', componentId: 'client-core', series: [point('icode_node_conflict', 'gauge', 1)] })
  conflict.upsert({ nodeId: 'node-b', componentId: 'client-core', series: [point('icode_node_conflict', 'counter', 2)] })
  const mergedConflict = conflict.read(new Set(['node-a', 'node-b']))
  assert.deepEqual(mergedConflict.points.filter(item => item.name === 'icode_node_conflict').map(item => [item.labels.node, item.type]), [['node-a', 'gauge']])
  assert.equal(mergedConflict.snapshotDropped, 1)
  assert.doesNotThrow(() => encodePrometheus({ series: mergedConflict.points, histograms: [] }))
  const histogramStore = createMetricsSnapshotStore({ ttlMs: 30_000, now: () => nowMs })
  const histogram = {
    name: 'icode_node_operation_duration_seconds', labels: { operation: 'node.operation' },
    bounds: metricHistogramBounds, buckets: metricHistogramBounds.map(() => 1), sum: 0.2, count: 1,
  }
  assert.equal(histogramStore.upsert({ nodeId: 'node-1', componentId: 'client-core', series: [], histograms: [histogram] }), 'stored')
  const histogramRead = histogramStore.read(new Set(['node-1']))
  assert.equal(histogramRead.histograms.length, 1)
  assert.deepEqual(histogramRead.histograms[0]!.labels, { operation: 'node.operation', node: 'node-1', component: 'client-core' })
  const histogramText = encodePrometheus({ series: histogramRead.points, histograms: histogramRead.histograms })
  assert.ok(histogramText.includes('icode_node_operation_duration_seconds_bucket{component="client-core",le="0.05",node="node-1",operation="node.operation"} 1'))
  assert.ok(histogramText.includes('icode_node_operation_duration_seconds_count{component="client-core",node="node-1",operation="node.operation"} 1'))
  const overSnapshot = createMetricsSnapshotStore({ ttlMs: 30_000, now: () => nowMs })
  const tooManyHistograms = Array.from({ length: 101 }, (_, index) => ({ ...histogram, labels: { operation: `op-${index}` } }))
  assert.equal(overSnapshot.upsert({
    nodeId: 'node-1', componentId: 'client-core',
    series: Array.from({ length: 100 }, (_, index) => point(`icode_node_series_${index}`, 'gauge', 1)),
    histograms: tooManyHistograms,
  }), 'snapshot-limit')
  const conflictStore = createMetricsSnapshotStore({ ttlMs: 30_000, now: () => nowMs })
  conflictStore.upsert({ nodeId: 'node-a', componentId: 'client-core', series: [point('icode_node_kind_conflict', 'gauge', 1)] })
  conflictStore.upsert({ nodeId: 'node-b', componentId: 'client-core', series: [], histograms: [{ ...histogram, name: 'icode_node_kind_conflict' }] })
  const mergedKinds = conflictStore.read(new Set(['node-a', 'node-b']))
  assert.equal(mergedKinds.histograms.some(item => item.name === 'icode_node_kind_conflict'), false)
  assert.equal(mergedKinds.snapshotDropped, 1)
})

caseTest('node, observation and process metric mapping reflects source state', { category: 'unit', reason: 'Pure mapping between existing runtime health state and metric points.' }, () => {
  const points = nodeMetricPoints({
    telemetry: { ...emptyHealth(), dropped: 4, failed: 2, queued: 1, inFlight: 2 },
    runtime: runtimeHealth,
    pluginDatabase: database,
  })
  assert.deepEqual(points.find(item => item.name === 'icode_node_process_uptime_seconds'), point('icode_node_process_uptime_seconds', 'gauge', 5))
  assert.deepEqual(points.find(item => item.name === 'icode_node_plugin_database_max_query_seconds'), point('icode_node_plugin_database_max_query_seconds', 'gauge', 1.5))
  assert.deepEqual(points.find(item => item.name === 'icode_node_plugin_database_connections' && item.labels.state === 'waiting'), point('icode_node_plugin_database_connections', 'gauge', 1, { state: 'waiting' }))
  assert.equal(points.find(item => item.name === 'icode_node_telemetry_queue_depth')!.value, 3)
  assert.equal(points.find(item => item.name === 'icode_node_telemetry_dropped_records_total')!.value, 4)
  assert.equal(nodeMetricPoints({ runtime: runtimeHealth }).length, 4)
  const observation = observationMetricPoints({
    storage: { startedAt: '2026-10-09T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, queued: 2, queuedBytes: 10, dropped: 1, evicted: 3, evictedImportant: 1, duplicates: 0, saveFailures: 2, restoreFailures: 0, cleanupFailures: 1, readFailures: 4, evidenceGap: true, stored: 9 },
    archive: { enabled: true, maxBytes: 100, retentionHours: 72, errorsRetentionHours: 168, compressedBytes: 40, chunkCount: 2, errorChunkCount: 1, bufferedRecords: 0, bufferedBytes: 0, archivedRecords: 5, droppedRecords: 1, prunedChunks: 0, prunedBytes: 0, flushFailures: 2, readFailures: 3, oldestAt: '2026-10-09T00:00:00.000Z', allOldestAt: null, newestAt: null, lastFlushedAt: null, lastError: null },
    queryLimits: { budgetRejected: 2, busy: 1, lastRejectedAt: null, lastReason: null },
    history: { available: true, refreshedAt: null, rawOldestAt: null, rawNewestAt: null, gaps: [] },
  })
  assert.equal(observation.find(item => item.name === 'icode_observation_evidence_gap')!.value, 1)
  assert.equal(observation.find(item => item.name === 'icode_observation_evicted_records_total' && item.labels.priority === 'important')!.value, 1)
  assert.equal(observation.find(item => item.name === 'icode_query_rejected_total' && item.labels.reason === 'busy')!.value, 1)
  assert.equal(observation.find(item => item.name === 'icode_observation_archive_oldest_timestamp_seconds')!.value, Date.parse('2026-10-09T00:00:00.000Z') / 1000)
  const withoutArchive = observationMetricPoints({
    storage: { startedAt: '2026-10-09T00:00:00.000Z', lastReceivedAt: null, lastSavedAt: null, queued: 0, queuedBytes: 0, dropped: 0, evicted: 0, evictedImportant: 0, duplicates: 0, saveFailures: 0, restoreFailures: 0, cleanupFailures: 0, readFailures: 0, evidenceGap: false, stored: 0 },
    queryLimits: { budgetRejected: 0, busy: 0, lastRejectedAt: null, lastReason: null },
    history: { available: false, refreshedAt: null, rawOldestAt: null, rawNewestAt: null, gaps: [{ resolution: '5m', reason: 'backfill-pending', start: null, end: null } as never], unavailableReason: 'storage' },
  })
  assert.equal(withoutArchive.some(item => item.name.startsWith('icode_observation_archive_')), false)
  assert.equal(withoutArchive.find(item => item.name === 'icode_history_projection_gaps')!.value, 1)
})

caseTest('node metrics push sends encoded snapshots and counts failures without throwing', { category: 'unit', reason: 'Push loop delivery, payload filtering and failure accounting against a local HTTP receiver.' }, async () => {
  const received: Array<{ url?: string; authorization?: string; body: unknown }> = []
  let reject = false
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    received.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    response.writeHead(reject ? 503 : 200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
  })
  const port = await listen(server)
  const registry = createMetricsRegistry()
  registry.provider(() => nodeMetricPoints({ runtime: runtimeHealth }))
  registry.counter('icode_operation_total', { component: 'client-core', operation: 'local.only', terminal: 'ok' })
  registry.histogram('icode_node_operation_duration_seconds', { operation: 'push.op' }, 0.2)
  const stop = startMetricsPush({ registry, componentId: 'client-core', version: '2.0.0', url: `http://127.0.0.1:${port}/api/node/otlp/v1/metrics`, credential: 'node-secret', intervalMs: 15 })
  try {
    await eventually(() => received.length >= 1)
    const first = received[0]!
    assert.equal(first.url, '/api/node/otlp/v1/metrics')
    assert.equal(first.authorization, 'Bearer node-secret')
    const decoded = decodeOtlpMetrics(first.body)
    assert.equal(decoded.componentId, 'client-core')
    assert.ok(decoded.series.some(item => item.name === 'icode_node_process_uptime_seconds' && item.value === 5))
    assert.ok(decoded.series.every(item => item.name.startsWith('icode_node_')))
    assert.equal(decoded.series.some(item => item.name === 'icode_operation_total'), false)
    assert.equal(decoded.histograms.length, 1)
    assert.equal(decoded.histograms[0]!.name, 'icode_node_operation_duration_seconds')
    assert.deepEqual(decoded.histograms[0]!.labels, { operation: 'push.op' })
    reject = true
    await eventually(() => received.length >= 3)
    reject = false
    await eventually(() => received.slice(-1).some(entry => decodeOtlpMetrics(entry.body).series.some(item => item.name === 'icode_node_metrics_push_failures_total' && item.value >= 1)))
  } finally {
    await stop()
    await close(server)
  }
})

caseTest('node metric recorder bounds dynamic operation and HTTP series per family and reports dropped series', {
  category: 'unit', reason: 'Dynamic operation and route cardinality must stay inside the bounded node snapshot transport instead of making every push fail.',
}, () => {
  const registry = createMetricsRegistry({ seriesLimit: metricNodeRegistrySeriesLimit })
  let invalid = 0
  const recorder = createObserveMetrics(registry, 'client-core', () => { invalid++ }, 'node')
  const overflow = 5
  for (let index = 0; index < metricNodeFamilySeriesLimit + overflow; index++) {
    const operation = `op.${index}`
    const route = `/api/example/${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + index % 26)}`
    recorder.counter('icode_operation_total', { operation, terminal: 'ok' })
    recorder.histogram('icode_operation_duration_seconds', { operation }, 0.1)
    recorder.counter('icode_http_requests_total', { method: 'GET', route, outcome: '2xx' })
    recorder.histogram('icode_http_request_duration_seconds', { method: 'GET', route }, 0.1)
  }
  const snapshot = registry.snapshot()
  assert.equal(snapshot.series.filter(point => point.name === 'icode_node_operation_total').length, metricNodeFamilySeriesLimit)
  assert.equal(snapshot.histograms.filter(point => point.name === 'icode_node_operation_duration_seconds').length, metricNodeFamilySeriesLimit)
  assert.equal(snapshot.series.filter(point => point.name === 'icode_node_http_requests_total').length, metricNodeFamilySeriesLimit)
  assert.equal(snapshot.histograms.filter(point => point.name === 'icode_node_http_request_duration_seconds').length, metricNodeFamilySeriesLimit)
  assert.equal(snapshot.series.filter(point => point.name.startsWith('icode_node_') && point.name !== 'icode_node_metrics_series_dropped_total').length + snapshot.histograms.length, metricNodeDynamicSeriesLimit)
  const dropped = () => snapshot.series.find(point => point.name === 'icode_node_metrics_series_dropped_total')
  assert.deepEqual(dropped()?.labels, { reason: 'cardinality' })
  assert.equal(dropped()?.value, overflow * 4)
  assert.equal(snapshot.series.some(point => point.labels.component !== undefined), false)
  assert.equal(invalid, 0)
  recorder.counter('icode_operation_total', { operation: 'op.0', terminal: 'ok' })
  recorder.counter('icode_operation_total', { operation: `op.${metricNodeFamilySeriesLimit}` }, 1)
  assert.equal(registry.snapshot().series.find(point => point.name === 'icode_node_metrics_series_dropped_total')?.value, overflow * 4 + 1)
  recorder.counter('not.a.node.metric' as never, {})
  assert.equal(invalid, 1)
  const encoded = encodeOtlpMetrics({
    componentId: 'client-core',
    series: registry.snapshot().series.filter(point => point.name.startsWith('icode_node_')),
    histograms: registry.snapshot().histograms.filter(point => point.name.startsWith('icode_node_')),
  })
  const decoded = decodeOtlpMetrics(encoded)
  assert.ok(decoded.series.length + decoded.histograms.length <= 100, 'bounded node snapshot stays inside the ingress data point limit')
  const local = createMetricsRegistry()
  const localRecorder = createObserveMetrics(local, 'teams-server', () => {})
  for (let index = 0; index < metricNodeFamilySeriesLimit + overflow; index++) localRecorder.counter('icode_operation_total', { operation: `local.${index}`, terminal: 'ok' })
  assert.equal(local.snapshot().series.filter(point => point.name === 'icode_operation_total').length, metricNodeFamilySeriesLimit + overflow)
})

caseTest('node metric recorder rejects invalid records before consuming family budget and matches registry label identity', {
  category: 'unit', reason: 'Invalid labels or values must count as instrumentation failures without stealing cardinality budget, and admission keys must use the same truncated label identity as the registry.',
}, () => {
  const registry = createMetricsRegistry({ seriesLimit: metricNodeRegistrySeriesLimit })
  let invalid = 0
  const recorder = createObserveMetrics(registry, 'client-core', () => { invalid++ }, 'node')
  recorder.counter('icode_operation_total', { operation: 'op.bogus', bogus: 'x' } as never)
  recorder.counter('icode_operation_total', { operation: 'op.negative' }, -1)
  recorder.counter('icode_operation_total', { operation: 'op.nan' }, Number.NaN)
  recorder.histogram('icode_operation_duration_seconds', { operation: 'op.nan' }, Number.NaN)
  recorder.histogram('icode_operation_duration_seconds', { operation: 'op.negative' }, -0.5)
  assert.equal(invalid, 5)
  const empty = registry.snapshot()
  assert.equal(empty.series.some(point => point.name.startsWith('icode_node_') && point.name !== 'icode_node_metrics_series_dropped_total'), false)
  assert.equal(empty.series.find(point => point.name === 'icode_node_metrics_series_dropped_total')?.value, 0)
  assert.equal(empty.histograms.length, 0)

  for (let index = 0; index < metricNodeFamilySeriesLimit; index++) {
    recorder.counter('icode_operation_total', { operation: `op.${index}`, terminal: 'ok' })
  }
  const full = registry.snapshot()
  assert.equal(full.series.filter(point => point.name === 'icode_node_operation_total').length, metricNodeFamilySeriesLimit)
  assert.equal(full.series.find(point => point.name === 'icode_node_metrics_series_dropped_total')?.value, 0)

  const longPrefix = `op.${'a'.repeat(130)}`
  const otherRegistry = createMetricsRegistry({ seriesLimit: metricNodeRegistrySeriesLimit })
  const otherResolver = createObserveMetrics(otherRegistry, 'client-core', () => { invalid++ }, 'node')
  otherResolver.counter('icode_operation_total', { operation: longPrefix })
  otherResolver.counter('icode_operation_total', { operation: `${longPrefix}tail` })
  const truncated = otherRegistry.snapshot()
  assert.equal(truncated.series.filter(point => point.name === 'icode_node_operation_total').length, 1, 'label values differing only past the registry truncation are the same series')
  assert.equal(truncated.series.find(point => point.name === 'icode_node_operation_total')?.value, 2)
  assert.equal(truncated.series.find(point => point.name === 'icode_node_metrics_series_dropped_total')?.value, 0)
})

caseTest('bounded Prometheus encoding trims tail histograms then tail series to stay inside the response byte budget', {
  category: 'unit', reason: 'A response byte budget must truncate the encoded output with an explicit response-budget counter instead of failing the whole scrape, measured on the expanded histogram lines Prometheus receives.',
}, () => {
  const lines = (text: string) => text.split('\n').filter(line => line && !line.startsWith('#'))
  const valueOf = (text: string, identity: string) => {
    const line = lines(text).find(item => item.startsWith(`${identity} `))
    return line === undefined ? undefined : Number(line.slice(identity.length + 1))
  }
  const budgetSeries = (dropped: number): MetricPoint[] => [
    point('icode_metrics_series_dropped_total', 'counter', dropped, { reason: 'response-budget' }),
  ]
  const series: MetricPoint[] = [
    point('icode_operation_total', 'counter', 2, { component: 'teams-server', operation: 'control.start', terminal: 'ok' }),
    ...Array.from({ length: 4 }, (_, index) => point('icode_node_process_uptime_seconds', 'gauge', index, { component: 'client-core', node: `node-${index}` })),
  ]
  const histogram = (node: string, index: number) => ({
    name: 'icode_node_operation_duration_seconds',
    labels: { component: 'client-core', node, operation: `op.${index}` },
    bounds: metricHistogramBounds, buckets: metricHistogramBounds.map(() => 1), sum: 0.3, count: 1,
  })
  const histograms = Array.from({ length: 8 }, (_, index) => histogram(`node-${Math.floor(index / 2)}`, index % 2))
  const exact = encodePrometheus({ series: [...series, ...budgetSeries(0)], histograms })
  const exactBytes = Buffer.byteLength(exact)

  const untouched = encodePrometheusBounded({ series, histograms }, exactBytes, budgetSeries)
  assert.equal(untouched.text, exact, 'a snapshot that already fits is emitted unchanged')
  assert.equal(untouched.bytes, exactBytes)
  assert.equal(untouched.droppedSeries, 0)
  assert.equal(untouched.droppedHistograms, 0)

  const perHistogram = Buffer.byteLength(encodePrometheus({ series: [], histograms: [histograms[0]!] }))
  const trimHistograms = encodePrometheusBounded({ series, histograms }, exactBytes - perHistogram, budgetSeries)
  assert.ok(trimHistograms.bytes <= exactBytes - perHistogram, 'encoded response stays inside the byte budget')
  assert.equal(trimHistograms.bytes, Buffer.byteLength(trimHistograms.text))
  assert.equal(trimHistograms.droppedSeries, 0, 'series take priority over histograms')
  assert.ok(trimHistograms.droppedHistograms >= 1)
  assert.equal(
    trimHistograms.droppedSeries + trimHistograms.droppedHistograms,
    valueOf(trimHistograms.text, 'icode_metrics_series_dropped_total{reason="response-budget"}'),
    'the response-budget counter reports every dropped entry of the truncated response',
  )
  const keptHistograms = lines(trimHistograms.text).filter(line => line.startsWith('icode_node_operation_duration_seconds_count'))
  assert.equal(keptHistograms.length, histograms.length - trimHistograms.droppedHistograms, 'kept histograms form a prefix of the admission order')
  assert.deepEqual(
    keptHistograms.map(line => line.slice(0, line.lastIndexOf(' '))),
    histograms.slice(0, histograms.length - trimHistograms.droppedHistograms).map(item =>
      `icode_node_operation_duration_seconds_count{component="client-core",node="${item.labels.node}",operation="${item.labels.operation}"}`),
    'tail histograms are dropped first',
  )
  assert.ok(lines(trimHistograms.text).some(line => line.startsWith('icode_operation_total{component="teams-server",operation="control.start",terminal="ok"} ')))

  const seriesBudget = Buffer.byteLength(encodePrometheus({ series: [...series.slice(0, 2), ...budgetSeries(10)], histograms: [] }))
  const trimSeries = encodePrometheusBounded({ series, histograms }, seriesBudget, budgetSeries)
  assert.ok(trimSeries.bytes <= seriesBudget)
  assert.equal(trimSeries.droppedHistograms, histograms.length, 'all histograms are dropped before any series')
  assert.equal(trimSeries.droppedSeries, series.length - 2, 'the leading operation and one node series still fit')
  assert.deepEqual(
    lines(trimSeries.text).filter(line => !line.startsWith('icode_metrics_series_dropped_total')).map(line => line.slice(0, line.lastIndexOf(' '))),
    [
      'icode_node_process_uptime_seconds{component="client-core",node="node-0"}',
      'icode_operation_total{component="teams-server",operation="control.start",terminal="ok"}',
    ],
  )
  assert.equal(trimSeries.text.includes('node="node-1"'), false)

  const repeated = encodePrometheusBounded({ series, histograms }, exactBytes - perHistogram, budgetSeries)
  assert.equal(repeated.text, trimHistograms.text, 'truncation is deterministic for the same input and budget')
})
