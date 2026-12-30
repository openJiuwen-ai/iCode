// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamsServer } from '../../../../console/src/server.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import { decodeOtlpMetrics, encodeOtlpMetrics } from '../../../telemetry/src/metrics/otlp.js'
import { createMetricsRegistry } from '../../../telemetry/src/metrics/registry.js'
import { startMetricsPush } from '../../../telemetry/src/metrics/push.js'
import { nodeMetricPoints } from '../../../telemetry/src/metrics/node.js'
import { createMetricsRoute } from '../../../telemetry/src/routes/metrics.js'
import { createMetricsSnapshotStore } from '../../../telemetry/src/metrics/snapshots.js'
import { metricHistogramBounds, metricResponseMaxBytes } from '../../../telemetry/src/metrics/limits.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setupTelemetry } from '../../../telemetry/src/telemetry.js'
import { observeHttp } from '../../../telemetry/src/http-observation.js'
import { ROOT_CONTEXT } from '@opentelemetry/api'

const token = 'metrics-scrape-token-0123456789abcdef'
const environmentPlugins = { defaults: [], disabled: [], config: {} }
const delay = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))

async function waitFor<T>(read: () => Promise<T | false | undefined>, description: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(50)
  }
  throw new Error(`deadline exceeded: ${description}`)
}

function parseSeries(text: string): Array<{ identity: string; name: string; value: string }> {
  return text.split('\n').filter(line => line && !line.startsWith('#')).map(line => {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{.*\})? (\S+)$/.exec(line)
    assert.ok(match, `invalid series line: ${line}`)
    return { identity: `${match[1]}${match[2] ?? ''}`, name: match[1]!, value: match[3]! }
  })
}

caseTest('Control closes /metrics without a configured token and rejects invalid credentials', { category: 'unit', reason: 'Isolated export endpoint gating against real Control HTTP.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-closed-'))
  await assert.rejects(createTeamsServer({ environmentPlugins, dataFile: join(root, 'invalid.json'), metricsToken: 'short' }), /invalid metrics token/)
  await assert.rejects(createTeamsServer({ environmentPlugins, dataFile: join(root, 'invalid-ttl.json'), metricsSnapshotTtlMs: 1 }), /metrics snapshot TTL/)
  await assert.rejects(createTeamsServer({ environmentPlugins, dataFile: join(root, 'invalid-alert.json'), alertWebhookUrl: 'http://alerts.example.com/hook' }), /must use https/)
  const closed = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'closed.json') })
  const open = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'open.json'), metricsToken: token })
  try {
    const missing = await fetch(`${closed.url}/metrics`)
    assert.equal(missing.status, 404)
    const body = await missing.json() as { error: string }
    assert.deepEqual(body, { error: 'not found' })
    assert.equal((await fetch(`${open.url}/metrics`)).status, 401)
    const wrong = await fetch(`${open.url}/metrics`, { headers: { authorization: 'Bearer wrong-token-wrong-token-wrong-token' } })
    assert.equal(wrong.status, 401)
    assert.deepEqual(await wrong.json(), { error: 'unauthorized' })
    const accepted = await fetch(`${open.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(accepted.status, 200)
    await accepted.text()
  } finally {
    await closed.close()
    await open.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control exports Prometheus metrics with token auth and writes no per-scrape journal', { category: 'unit', reason: 'Verifies the Control metrics route output, authentication, request logging exclusion and duplicate-free families.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-export-'))
  const app = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'state.json'), metricsToken: token })
  try {
    const journalDirectory = join(root, 'logs', 'control-operations')
    const first = await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8')
    assert.equal(first.headers.get('cache-control'), 'no-store')
    assert.equal(first.headers.get('x-content-type-options'), 'nosniff')
    const firstText = await first.text()
    assert.ok(firstText.includes('icode_operation_total{component="teams-server",operation="control.start",terminal="ok"}'))
    assert.equal((await fetch(`${app.url}/health`)).status, 200)
    const response = await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.ok(text.includes('# HELP icode_operation_total Finished operations by component and terminal status.'))
    assert.ok(text.includes('# TYPE icode_operation_total counter'))
    assert.ok(text.includes('icode_operation_total{component="teams-server",operation="control.http.request",terminal="ok"} 1'))
    assert.ok(text.includes('icode_http_requests_total{component="teams-server",method="GET",outcome="2xx",route="/health"} 1'))
    assert.equal(text.includes('route="/metrics"'), false, 'metrics scrapes are excluded from HTTP traffic metrics')
    assert.ok(text.includes('# TYPE icode_http_request_duration_seconds histogram'))
    assert.ok(text.includes('icode_telemetry_dropped_records_total{component="teams-server"}'))
    assert.ok(text.includes('icode_process_uptime_seconds'))
    assert.ok(text.includes('icode_observation_stored_records'))
    assert.ok(text.includes('icode_history_projection_available'))
    assert.ok(/^icode_metrics_series \d+$/m.test(text))
    assert.ok(text.includes('icode_metrics_series_dropped_total{reason="cardinality"} 0'))
    assert.ok(text.includes('icode_alert_notifications_total{outcome="delivered"} 0'))
    assert.equal(parseSeries(text).find(series => series.identity === 'icode_telemetry_dropped_records_total{component="teams-server"}')?.value, '0', 'record-only instances must not report telemetry drops')
    const parsed = parseSeries(text)
    assert.equal(new Set(parsed.map(series => series.identity)).size, parsed.length, 'metric series must be unique')
    const head = await fetch(`${app.url}/metrics`, { method: 'HEAD', headers: { authorization: `Bearer ${token}` } })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    const third = parseSeries(await (await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text())
    const thirdIdentities = new Set(third.map(series => series.identity))
    assert.equal(thirdIdentities.size, third.length)
    assert.ok(parsed.every(series => thirdIdentities.has(series.identity)))
    await app.flushTrace()
    const journals = await readdir(journalDirectory)
    assert.equal(journals.length, 1, 'only the health request commits a journal')
    assert.match(journals[0]!, /^management-[a-f0-9-]{36}\.ndjson$/)
    const journalRecords = (await Promise.all(journals.map(async name => (await readFile(join(journalDirectory, name), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { attributes?: Record<string, unknown>; name?: string })))).flat()
    assert.ok(journalRecords.some(record => record.name === 'control.http.request'), 'ordinary requests stay journaled')
    assert.equal(journalRecords.some(record => record.attributes?.['http.route'] === '/metrics' || record.attributes?.['url.path'] === '/metrics'), false, 'metrics scrapes never reach the control-operations journal')
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control ingests node and business metrics snapshots and exports node and component labels', { category: 'unit', reason: 'OTLP metrics ingress authentication, validation and snapshot export through real Control HTTP.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-ingest-'))
  const businessToken = 'business-metrics-token-0123456789'
  const app = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'state.json'), metricsToken: token, businessToken })
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'metrics-admin', password: 'correct-horse-password' }),
    })
    const node = await requestJson<NodeRegistration>(`${app.url}/api/nodes/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ hostname: 'metrics-node', platform: 'linux' }),
    })
    const nodePayload = encodeOtlpMetrics({
      componentId: 'client-core', version: '2.0.0', series: [
        { name: 'icode_node_process_uptime_seconds', type: 'gauge', labels: {}, value: 12 },
        { name: 'icode_node_telemetry_dropped_records_total', type: 'counter', labels: {}, value: 4 },
      ],
    })
    const post = (path: string, body: unknown, authorization?: string) => fetch(`${app.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    })
    assert.equal((await post('/api/node/otlp/v1/metrics', nodePayload)).status, 401)
    const accepted = await post('/api/node/otlp/v1/metrics', nodePayload, `Bearer ${node.credential}`)
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), { partialSuccess: {} })
    const invalid = await post('/api/node/otlp/v1/metrics', { resourceMetrics: [] }, `Bearer ${node.credential}`)
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'invalid OTLP metrics payload' })
    const wrongType = await post('/api/node/otlp/v1/metrics', nodePayload, `Bearer ${token}-x`)
    assert.equal(wrongType.status, 401)
    const businessPayload = encodeOtlpMetrics({
      componentId: 'teams-business-host', version: '2.0.0', series: [
        { name: 'icode_node_plugin_database_connections', type: 'gauge', labels: { state: 'idle' }, value: 2 },
      ],
    })
    assert.equal((await post('/api/internal/business/otlp/v1/metrics', businessPayload)).status, 401)
    const stored = await post('/api/internal/business/otlp/v1/metrics', businessPayload, `Bearer ${businessToken}`)
    assert.equal(stored.status, 200)
    const text = await (await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text()
    assert.ok(text.includes(`icode_node_up{component="client-core",node="${node.nodeId}"} 1`))
    assert.ok(text.includes(`icode_node_metrics_age_seconds{component="client-core",node="${node.nodeId}"}`))
    assert.ok(text.includes(`icode_node_process_uptime_seconds{component="client-core",node="${node.nodeId}"} 12`))
    assert.ok(text.includes(`icode_node_telemetry_dropped_records_total{component="client-core",node="${node.nodeId}"} 4`))
    assert.ok(text.includes('icode_node_up{component="teams-business-host",node="server"} 1'))
    assert.ok(text.includes('icode_node_plugin_database_connections{component="teams-business-host",node="server",state="idle"} 2'))
    assert.ok(text.includes('icode_metrics_series_dropped_total{reason="snapshot-limit"} 0'))
    const parsed = parseSeries(text)
    assert.equal(new Set(parsed.map(series => series.identity)).size, parsed.length, 'metric series must be unique')
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control rejects invalid metric ingress and filters conflicting remote types without failing export', { category: 'unit', reason: 'Hostile or mistaken node metrics must not block the global scrape endpoint.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-ingress-validation-'))
  const app = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'state.json'), metricsToken: token })
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'metrics-guard-admin', password: 'correct-horse-password' }),
    })
    const register = (hostname: string) => requestJson<NodeRegistration>(`${app.url}/api/nodes/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ hostname, platform: 'linux' }),
    })
    const first = await register('metrics-guard-1')
    const second = await register('metrics-guard-2')
    const post = (body: unknown, credential: string) => fetch(`${app.url}/api/node/otlp/v1/metrics`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify(body),
    })
    const sample = { name: 'icode_node_guard_total', type: 'gauge' as const, labels: {}, value: 1 }
    const invalidPayloads = [
      encodeOtlpMetrics({ componentId: 'client-core', series: [sample, { ...sample, value: 2 }] }),
      encodeOtlpMetrics({ componentId: 'client-core', series: [sample, { ...sample, type: 'counter' }] }),
      encodeOtlpMetrics({ componentId: 'client-core', series: [{ name: 'icode_node_up', type: 'gauge', labels: {}, value: 1 }] }),
      encodeOtlpMetrics({ componentId: 'client-core', series: [{ name: 'icode_operation_total', type: 'gauge', labels: {}, value: 1 }] }),
      encodeOtlpMetrics({ componentId: 'client-core', series: [{ name: 'icode_node_guard_total', type: 'gauge', labels: { node: 'spoof' }, value: 1 }] }),
    ]
    for (const payload of invalidPayloads) {
      const rejected = await post(payload, first.credential)
      assert.equal(rejected.status, 400)
      assert.deepEqual(await rejected.json(), { error: 'invalid OTLP metrics payload' })
    }
    const gauge = await post(encodeOtlpMetrics({ componentId: 'client-core', series: [
      { name: 'icode_node_process_uptime_seconds', type: 'gauge', labels: {}, value: 12 },
    ] }), first.credential)
    assert.equal(gauge.status, 200)
    const conflicting = await post(encodeOtlpMetrics({ componentId: 'client-core', series: [
      { name: 'icode_node_process_uptime_seconds', type: 'counter', labels: {}, value: 5 },
    ] }), second.credential)
    assert.equal(conflicting.status, 200)
    const response = await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(response.status, 200)
    const parsed = parseSeries(await response.text())
    assert.equal(parsed.filter(series => series.name === 'icode_node_process_uptime_seconds').length, 1)
    assert.equal(parsed.find(series => series.identity === 'icode_metrics_series_dropped_total{reason="snapshot-limit"}')?.value, '1')
    assert.equal(new Set(parsed.map(series => series.identity)).size, parsed.length)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control exports real node metrics pushes and removes revoked nodes from the public scrape', { category: 'unit', reason: 'Runs the production push loop against a real Control HTTP endpoint and verifies snapshot visibility through authenticated /metrics.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-push-'))
  const app = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'state.json'), metricsToken: token })
  const stops: Array<() => Promise<void>> = []
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'metrics-push-admin', password: 'correct-horse-password' }),
    })
    const register = (hostname: string) => requestJson<NodeRegistration>(`${app.url}/api/nodes/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ hostname, platform: 'linux' }),
    })
    const core = await register('metrics-push-core')
    const daemon = await register('metrics-push-daemon')
    const scrape = async () => (await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text()
    const push = (credential: string, componentId: string, value: number) => {
      const registry = createMetricsRegistry()
      registry.provider(() => [
        { name: 'icode_node_process_uptime_seconds', type: 'gauge', labels: {}, value },
        { name: 'icode_node_telemetry_queue_depth', type: 'gauge', labels: {}, value: 0 },
      ])
      stops.push(startMetricsPush({ registry, componentId, version: '2.0.0', url: `${app.url}/api/node/otlp/v1/metrics`, credential, intervalMs: 50 }))
    }
    push(core.credential, 'client-core', 12)
    push(daemon.credential, 'client-daemon', 34)
    await waitFor(async () => {
      const text = await scrape()
      return text.includes(`icode_node_up{component="client-core",node="${core.nodeId}"} 1`)
        && text.includes(`icode_node_up{component="client-daemon",node="${daemon.nodeId}"} 1`)
        && text.includes(`icode_node_process_uptime_seconds{component="client-core",node="${core.nodeId}"} 12`)
        && text.includes(`icode_node_process_uptime_seconds{component="client-daemon",node="${daemon.nodeId}"} 34`) && text
    }, 'pushed node snapshots appear on /metrics')
    const pushed = await scrape()
    assert.ok(pushed.includes(`icode_node_metrics_push_attempts_total{component="client-core",node="${core.nodeId}"}`))
    assert.ok(pushed.includes(`icode_node_metrics_push_failures_total{component="client-core",node="${core.nodeId}"} 0`))
    assert.ok(pushed.includes('icode_metrics_series_dropped_total{reason="snapshot-limit"} 0'))
    assert.ok(pushed.includes('icode_http_requests_total{component="teams-server",method="POST",outcome="2xx",route="/api/node/otlp/v1/metrics"}'))
    const revoked = await fetch(`${app.url}/api/nodes/${daemon.nodeId}/revoke`, { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}` } })
    assert.equal(revoked.status, 200)
    await waitFor(async () => {
      const text = await scrape()
      return !text.includes(daemon.nodeId) && text.includes(`icode_node_up{component="client-core",node="${core.nodeId}"} 1`) && text
    }, 'revoked node snapshot disappears from /metrics')
    const parsed = parseSeries(await scrape())
    assert.equal(new Set(parsed.map(series => series.identity)).size, parsed.length, 'metric series must be unique')
  } finally {
    for (const stop of stops) await stop()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('node telemetry pushes operation and HTTP metrics with histograms into the Control scrape', { category: 'unit', reason: 'Verifies the production node telemetry recorder binds observed operations and HTTP requests to node-scoped families exported through Control.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-node-operations-'))
  const app = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'state.json'), metricsToken: token })
  let telemetry: ReturnType<typeof setupTelemetry> | undefined
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'metrics-node-admin', password: 'correct-horse-password' }),
    })
    const node = await requestJson<NodeRegistration>(`${app.url}/api/nodes/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ hostname: 'metrics-node-operations', platform: 'linux' }),
    })
    const registry = createMetricsRegistry()
    telemetry = setupTelemetry({
      serviceName: 'client-core', nodeId: node.nodeId, metrics: {
        registry,
        push: { url: `${app.url}/api/node/otlp/v1/metrics`, credential: node.credential, intervalMs: 40 },
      },
    })
    await telemetry.observe.run('node.operation', { 'operation.id': 'op-node-1' }, async () => 7)
    await observeHttp(telemetry.observe, {
      name: 'core.local_api', method: 'GET', path: '/api/example/12345', parent: ROOT_CONTEXT,
      response: { statusCode: 200 }, errorStatus: () => 500,
    }, async () => 'ok')
    const scrape = async () => (await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text()
    const expected = [
      `icode_node_operation_total{component="client-core",node="${node.nodeId}",operation="node.operation",terminal="ok"} 1`,
      `icode_node_operation_duration_seconds_count{component="client-core",node="${node.nodeId}",operation="node.operation"} 1`,
      `icode_node_operation_duration_seconds_bucket{component="client-core",le="+Inf",node="${node.nodeId}",operation="node.operation"} 1`,
      `icode_node_http_requests_total{component="client-core",method="GET",node="${node.nodeId}",outcome="2xx",route="/api/example/:id"} 1`,
      `icode_node_http_request_duration_seconds_count{component="client-core",method="GET",node="${node.nodeId}",route="/api/example/:id"} 1`,
    ]
    const text = await waitFor(async () => {
      const current = await scrape()
      return expected.every(line => current.includes(line)) && current
    }, 'node operation and HTTP metrics appear on /metrics')
    assert.ok(text.includes('# TYPE icode_node_operation_duration_seconds histogram'))
    assert.equal(text.includes('icode_node_operation_total{component="client-core",operation='), false, 'node series keep node labels instead of local component-only series')
  } finally {
    await telemetry?.shutdown()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('node metric push keeps fixed node series when operation and route cardinality exceeds the family budget', { category: 'unit', reason: 'High-cardinality operation names and HTTP routes must never push a node snapshot over the transport limits and remove the node from /metrics.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-metrics-node-cardinality-'))
  const app = await createTeamsServer({ environmentPlugins, dataFile: join(root, 'state.json'), metricsToken: token })
  let telemetry: ReturnType<typeof setupTelemetry> | undefined
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'metrics-cardinality-admin', password: 'correct-horse-password' }),
    })
    const node = await requestJson<NodeRegistration>(`${app.url}/api/nodes/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ hostname: 'metrics-node-cardinality', platform: 'linux' }),
    })
    const registry = createMetricsRegistry()
    telemetry = setupTelemetry({
      serviceName: 'client-core', nodeId: node.nodeId, metrics: {
        registry,
        push: { url: `${app.url}/api/node/otlp/v1/metrics`, credential: node.credential, intervalMs: 40 },
      },
    })
    registry.provider(() => nodeMetricPoints({
      telemetry: telemetry!.state(),
      runtime: { uptimeSec: 5, rssBytes: 100, heapUsedBytes: 50, heapTotalBytes: 80, eventLoopP99Ms: 2.5 },
    }))
    const routes: string[] = []
    for (let index = 0; index < 60; index++) {
      await telemetry.observe.run(`node.operation.${index}`, { 'operation.id': `op-${index}` }, async () => index)
      const token = String.fromCharCode(97 + Math.floor(index / 26)) + String.fromCharCode(97 + index % 26)
      const path = `/api/example/${token}${'x'.repeat(60)}`
      routes.push(path)
      await observeHttp(telemetry.observe, {
        name: 'core.local_api', method: 'GET', path, parent: ROOT_CONTEXT,
        response: { statusCode: 200 }, errorStatus: () => 500,
      }, async () => 'ok')
    }
    const scrape = async () => (await fetch(`${app.url}/metrics`, { headers: { authorization: `Bearer ${token}` } })).text()
    const droppedLine = new RegExp(`icode_node_metrics_series_dropped_total\\{component="client-core",node="${node.nodeId}",reason="cardinality"\\} ([1-9]\\d*)`)
    const text = await waitFor(async () => {
      const current = await scrape()
      return current.includes(`icode_node_up{component="client-core",node="${node.nodeId}"} 1`) && droppedLine.test(current) && current
    }, 'bounded node snapshot with dropped cardinality series appears on /metrics')
    assert.ok(text.includes(`icode_node_process_uptime_seconds{component="client-core",node="${node.nodeId}"}`))
    assert.ok(text.includes(`icode_node_operation_total{component="client-core",node="${node.nodeId}",operation="node.operation.0",terminal="ok"} 1`))
    assert.equal(text.includes('operation="node.operation.59"'), false, 'operations beyond the family budget are not admitted')
    assert.equal(text.includes(routes[59]!), false, 'routes beyond the family budget are not admitted')
    assert.match(text, new RegExp(`icode_node_metrics_push_failures_total\\{component="client-core",node="${node.nodeId}"\\} 0`))
    const decoded = decodeOtlpMetrics(encodeOtlpMetrics({
      componentId: 'client-core',
      series: registry.snapshot().series.filter(point => point.name.startsWith('icode_node_')),
      histograms: registry.snapshot().histograms.filter(point => point.name.startsWith('icode_node_')),
    }))
    assert.ok(decoded.series.length + decoded.histograms.length <= 100)
  } finally {
    await telemetry?.shutdown()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Control /metrics truncates the tail inside the response byte budget when many nodes publish full histogram snapshots', {
  category: 'unit',
  reason: 'Fleet series limits count each histogram once while Prometheus expands it into thirteen lines; the encoded response budget must therefore truncate the tail with an explicit response-budget counter instead of returning 503 for every scrape.',
}, async () => {
  const registry = createMetricsRegistry()
  registry.counter('icode_operation_total', { component: 'teams-server', operation: 'control.start', terminal: 'ok' })
  const snapshots = createMetricsSnapshotStore({ ttlMs: 60_000 })
  const nodeIds = Array.from({ length: 32 }, (_, index) => `node-${String(index).padStart(3, '0')}`)
  for (const nodeId of nodeIds) {
    const histograms = Array.from({ length: 100 }, (_, index) => ({
      name: 'icode_node_operation_duration_seconds',
      labels: { operation: `op.${index}` },
      bounds: metricHistogramBounds, buckets: metricHistogramBounds.map(() => 1), sum: 0.4, count: 1,
    }))
    assert.equal(snapshots.upsert({
      nodeId,
      componentId: 'client-core',
      series: [{ name: 'icode_node_process_uptime_seconds', type: 'gauge' as const, labels: {}, value: 7 }],
      histograms,
    }), 'stored')
  }
  const route = createMetricsRoute({ registry, token, snapshots, visibleNodeIds: () => nodeIds })
  let status = 0
  let text = ''
  const response = {
    writeHead(code: number) { status = code; return this },
    end(body?: string) { text = body ?? ''; return this },
  } as unknown as ServerResponse
  const request = { method: 'GET', headers: { authorization: `Bearer ${token}` } } as unknown as IncomingMessage
  await route(request, response, new URL('http://127.0.0.1/metrics'))
  assert.equal(status, 200)
  assert.ok(Buffer.byteLength(text) <= metricResponseMaxBytes, 'encoded response stays inside the 4 MiB budget')
  const parsed = parseSeries(text)
  assert.equal(new Set(parsed.map(item => item.identity)).size, parsed.length, 'truncated response keeps series unique')
  const dropped = Number(parsed.find(item => item.identity === 'icode_metrics_series_dropped_total{reason="response-budget"}')?.value)
  assert.ok(dropped > 0, 'the response-budget counter reports trimmed tail entries')
  assert.ok(text.includes('icode_operation_total{component="teams-server",operation="control.start",terminal="ok"} 1'), 'Control local series are kept')
  assert.ok(text.includes('icode_node_operation_duration_seconds_count{component="client-core",node="node-000",operation="op.0"} 1'), 'leading node histograms are kept')
  assert.ok(text.includes('icode_node_up{component="client-core",node="node-031"} 1'), 'tail node series are kept while histograms are dropped first')
  assert.equal(text.includes('icode_node_operation_duration_seconds_count{component="client-core",node="node-031"'), false, 'the trailing node histogram is dropped')
  const keptHistograms = parsed.filter(item => item.name === 'icode_node_operation_duration_seconds_count').length
  assert.equal(keptHistograms, nodeIds.length * 100 - dropped, 'every dropped entry is a histogram and no series is trimmed in this layout')
})
