// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { controlFlow } from '../../../../operations/tests/support/applications/deployment/control-flow.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createTeamsServer } from '../../../../console/src/server.js'
import type { EvidenceOperationEnvelope, EvidenceProblemEnvelope, TelemetryAggregateResult, TelemetryExportResult, TelemetryQueryResult, TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import type { ServerLogQueryResult } from '../../../telemetry/contracts/server-logs.js'
import type { HeartbeatResponse, NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { OperationState } from '../../../../operations/applications/contracts/operations.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { sendNodeOtlp } from '../../../../engineering/testing/otlp-fixture.js'

caseTest('Control keeps queryable evidence for failed and disconnected management requests', { category: 'trace-contract', reason: 'Verifies production HTTP instrumentation through real socket termination and the management evidence APIs.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-http-evidence-'))
  const records: TelemetryRecord[] = []
  const unexpected = async (): Promise<never> => { throw new Error('unexpected Business Host operation') }
  const app = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile: join(root, 'state.json'),
    recordTelemetry: record => records.push(record),
    businessRuntime: {
      identity: async () => ({ componentId: 'business-host', version: '1.0.0', sha256: 'a'.repeat(64) }),
      tools: async () => { throw Object.assign(new Error('tool inventory connection reset'), { code: 'ECONNRESET' }) },
      components: () => [], revision: unexpected, operation: unexpected, executeOperation: unexpected,
      apply: unexpected, rollback: unexpected, disable: unexpected, close: async () => {},
    },
  })
  const traceparent = (traceId: string) => `00-${traceId}-${'1'.repeat(16)}-01`
  const disconnectDuringBody = async (path: string, traceId: string) => {
    await new Promise<void>((resolve, reject) => {
      const outgoing = httpRequest(`${app.url}${path}`, {
        method: 'POST',
        headers: { traceparent: traceparent(traceId), 'content-type': 'application/json', 'content-length': 64 },
      })
      outgoing.setTimeout(5000, () => outgoing.destroy(new Error('Control did not read the partial request body')))
      outgoing.once('response', response => { response.resume(); reject(new Error(`Unexpected response ${response.statusCode}`)) })
      outgoing.once('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNRESET' ? resolve() : reject(error))
      app.server.prependOnceListener('request', incoming => {
        incoming.once('data', () => outgoing.destroy())
      })
      outgoing.write('{"username":')
    })
    await app.flushTrace()
  }
  try {
    const session = await requestJson<Session>(`${app.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'evidence-admin', password: 'correct-horse-password' }),
    })
    const headers = { authorization: `Bearer ${session.accessToken}` }
    const queryTrace = (traceId: string) => requestJson<TelemetryQueryResult>(`${app.url}/api/telemetry/query?traceId=${traceId}`, { headers })
    const queryLogs = (traceId: string) => requestJson<ServerLogQueryResult>(`${app.url}/api/server-logs/query?traceId=${traceId}`, { headers })
    const failed = '2'.repeat(32)
    const cancelled = '3'.repeat(32)
    const ingress = '4'.repeat(32)
    const success = '5'.repeat(32)
    const denied = '6'.repeat(32)

    const response = await fetch(`${app.url}/api/server-tools`, { headers: { ...headers, traceparent: traceparent(failed) } })
    checkpoint.equal(response.status, 500)
    await response.json()
    await disconnectDuringBody('/api/auth/login', cancelled)
    await disconnectDuringBody('/api/node/otlp/v1/traces', ingress)
    const health = await fetch(`${app.url}/health`, { headers: { traceparent: traceparent(success) } })
    checkpoint.equal(health.status, 200)
    await health.json()
    const unauthorized = await fetch(`${app.url}/api/server-tools`, { headers: { traceparent: traceparent(denied) } })
    checkpoint.equal(unauthorized.status, 401)
    await unauthorized.json()
    await app.flushTrace()

    let failedEvidence = await queryTrace(failed)
    let cancelledEvidence = await queryTrace(cancelled)
    const deadline = Date.now() + 5000
    while ((!failedEvidence.records.length || !cancelledEvidence.records.length) && Date.now() < deadline) {
      await delay(20)
      failedEvidence = await queryTrace(failed)
      cancelledEvidence = await queryTrace(cancelled)
    }
    checkpoint.deepEqual(failedEvidence.records.map(record => [record.name, record.status, record.attributes?.['http.response.status_code']]), [['control.http.request', 'error', 500]])
    checkpoint.deepEqual(cancelledEvidence.records.map(record => [record.name, record.status, record.attributes?.['result.outcome']]), [['control.http.request', 'error', 'cancelled']])
    checkpoint.ok((await queryLogs(failed)).items.some(item => item.componentId === 'http' && item.level === 'error'
      && item.message.includes('control.request.failed') && item.message.includes('tool inventory connection reset')))
    const cancelledLogs = (await queryLogs(cancelled)).items
    checkpoint.ok(cancelledLogs.some(item => item.componentId === 'http' && item.level === 'info'
      && item.message.includes('control.request.cancelled') && item.message.includes('request-body-disconnected')))
    checkpoint.ok(cancelledLogs.every(item => !item.message.includes('control.request.failed')))
    checkpoint.ok(records.some(record => record.traceId === ingress && record.name === 'control.http.request' && record.attributes?.['result.outcome'] === 'cancelled'))
    for (const traceId of [ingress, success, denied]) checkpoint.deepEqual((await queryTrace(traceId)).records, [])
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('server queries trace evidence and audits allowlisted node operations', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-observe-'))
  const dataFile = join(root, 'state.json')
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  const http = controlFlow(flow, () => app)
  let session!: Session
  let operation!: OperationState
  try {
    await http.request('/api/admin/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'observe-owner', password: 'correct-horse-password' }) }, { status: 201 }, async (checkpoint: Assertions, response) => {
    checkpoint.equal(response.status, 201)
    session = await response.json() as Session
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'observe-node', platform: 'linux' }, session.accessToken)
    const record: TelemetryRecord = {
      traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'bundle.apply',
      startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), status: 'ok',
      nodeId: node.nodeId, componentId: 'client-core', version: '2.0.0', attributes: { phase: 'apply', componentId: 'sample-tool-management', version: '1.1.0', extensionType: 'native', action: 'activate' },
    }
    await sendNodeOtlp(app.url, node.credential, [record])
    const evidence = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?traceId=${record.traceId}&componentId=sample-tool-management&version=1.1.0`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(evidence[0]?.name, record.name)
    checkpoint.equal(evidence[0]?.traceId, record.traceId)
    const extensionEvidence = await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?extensionType=native&action=activate`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(extensionEvidence[0]?.name, record.name)

    await sendNodeOtlp(app.url, node.credential, [
      { ...record, spanId: 'c'.repeat(16), name: 'bundle.prepare' },
      { ...record, spanId: 'd'.repeat(16), name: 'bundle.complete' },
    ])
    const structuredUrl = `${app.url}/api/telemetry/query?traceId=${record.traceId}`
    const headers = { authorization: `Bearer ${session.accessToken}` }
    const limited = await requestJson<TelemetryQueryResult>(`${structuredUrl}&limit=2`, { headers })
    checkpoint.deepEqual(limited.records.map(item => item.name), ['bundle.prepare', 'bundle.complete'])
    checkpoint.equal(limited.truncated, true)
    checkpoint.equal(limited.completeness, 'unknown')
    checkpoint.equal(limited.limit, 2)
    checkpoint.ok(Number.isFinite(Date.parse(limited.observedAt)))
    const exact = await requestJson<TelemetryQueryResult>(`${structuredUrl}&limit=3`, { headers })
    checkpoint.equal(exact.records.length, 3)
    checkpoint.equal(exact.truncated, false)
    checkpoint.equal(exact.completeness, 'unknown')
    checkpoint.equal((await fetch(`${structuredUrl}&limit=0`, { headers })).status, 400)
    checkpoint.equal((await fetch(`${structuredUrl}&window=1h`, { headers })).status, 400)
    checkpoint.equal((await fetch(`${app.url}/api/telemetry/query?nodeId=not-visible`, { headers })).status, 403)
    checkpoint.equal((await fetch(structuredUrl)).status, 401)
    for (const path of ['/api/evidence/operations', '/api/evidence/problems']) {
      checkpoint.equal((await fetch(`${app.url}${path}?nodeId=not-visible`, { headers })).status, 403,
        'evidence reads reject nodes the caller cannot see instead of returning an empty success')
      checkpoint.equal((await fetch(`${app.url}${path}?nodeId=control-ui`, { headers })).status, 403,
        'control browser spans stay outside node-scoped evidence reads')
    }

    const operationId = 'update-operation-1'
    const updateRecords: TelemetryRecord[] = ['update.verified', 'update.failed', 'diagnostic.snapshot', 'update.rolled-back'].map((name, index) => ({
      kind: name === 'diagnostic.snapshot' ? 'snapshot' : 'event', operationId, transactionId: operationId,
      traceId: String(index + 1).repeat(32), spanId: String(index + 1).repeat(16), name,
      startedAt: new Date(Date.now() + index).toISOString(), endedAt: new Date(Date.now() + index).toISOString(),
      status: name === 'update.failed' || name === 'diagnostic.snapshot' ? 'error' : 'ok', nodeId: node.nodeId,
      componentId: 'client-daemon', version: '2.4.20',
      ...(name === 'update.failed' ? { error: { type: 'Error', message: 'entry file missing', stack: 'Error: entry file missing' } } : {}),
      attributes: (name === 'diagnostic.snapshot' ? { currentVersion: '2.4.20', stagedVersion: '2.4.21', corePid: 0 } : { phase: name.slice(7) }) as Record<string, string | number | boolean>,
    }))
    await sendNodeOtlp(app.url, node.credential, updateRecords)
    const operationsEvidence = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?operationId=${operationId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(operationsEvidence.items[0]?.status, 'recovered')
    checkpoint.equal(operationsEvidence.items[0]?.lastSuccess?.name, 'update.verified')
    checkpoint.equal(operationsEvidence.items[0]?.firstFailure?.error?.message, 'entry file missing')
    checkpoint.equal(operationsEvidence.items[0]?.snapshot?.attributes?.stagedVersion, '2.4.21')
    checkpoint.deepEqual(operationsEvidence.scope, { fleet: true, operationId })
    checkpoint.equal(operationsEvidence.total, 1)
    checkpoint.equal(operationsEvidence.truncated, false)
    checkpoint.ok(Number.isFinite(Date.parse(operationsEvidence.observedAt)))
    const problems = await requestJson<EvidenceProblemEnvelope>(`${app.url}/api/evidence/problems?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(problems.items.find(problem => problem.error === 'entry file missing')?.status, 'recovered')
    checkpoint.equal(problems.items.some(problem => problem.name === 'diagnostic.snapshot'), false)
    checkpoint.deepEqual(problems.scope, { fleet: false, nodeId: node.nodeId })
    checkpoint.equal(problems.total, problems.items.length)
    checkpoint.equal(problems.truncated, false)
    checkpoint.ok(Number.isFinite(Date.parse(problems.observedAt)))
    const packageProblem = problems.items.find(problem => problem.error === 'entry file missing')!
    checkpoint.ok(packageProblem.lifecycle === 'recovered' && packageProblem.impact.affectedNodes === 1)
    const packageWindow = { since: new Date(Date.parse(updateRecords[1]!.startedAt) - 1_000).toISOString(), until: new Date(Date.parse(updateRecords[3]!.startedAt) + 1_000).toISOString() }
    const packageQuery = new URLSearchParams({ fingerprint: packageProblem.fingerprint, ...packageWindow })
    checkpoint.equal((await fetch(`${app.url}/api/evidence/diagnostic-package?${packageQuery}`)).status, 401)
    checkpoint.equal((await fetch(`${app.url}/api/evidence/diagnostic-package?${packageQuery}`, { headers })).status, 200)
    const packaged = await requestJson<import('../../../../observability/telemetry/contracts/evidence.js').DiagnosticPackage>(
      `${app.url}/api/evidence/diagnostic-package?${packageQuery}`, { headers })
    checkpoint.equal(packaged.problem.fingerprint, packageProblem.fingerprint)
    checkpoint.equal(packaged.problem.lifecycle, 'recovered')
    checkpoint.equal(packaged.snapshots.count, 1)
    checkpoint.equal(packaged.businessInstances.length, 1)
    checkpoint.ok(packaged.timeline.some(step => step.name === 'update.failed'))
    checkpoint.equal(packaged.recovery.status, 'recovered')
    checkpoint.equal((await fetch(`${app.url}/api/evidence/diagnostic-package?${packageQuery}&nodeId=not-visible`, { headers })).status, 403)
    checkpoint.equal((await fetch(`${app.url}/api/evidence/diagnostic-package?${packageQuery}&componentId=client-daemon`, { headers })).status, 200)
    const missingPackage = new URLSearchParams({ fingerprint: '0'.repeat(64), ...packageWindow })
    checkpoint.equal((await fetch(`${app.url}/api/evidence/diagnostic-package?${missingPackage}`, { headers })).status, 404)
    checkpoint.equal((await fetch(`${app.url}/api/evidence/diagnostic-package?${packageQuery}`, { headers: { authorization: 'Bearer invalid' } })).status, 401)
    const diagnosis = { nodeId: node.nodeId, componentId: 'client-daemon',
      since: updateRecords[1]!.startedAt, until: new Date(Date.parse(updateRecords[3]!.startedAt) + 1).toISOString() }
    const diagnosisQuery = (patch: Partial<typeof diagnosis> = {}) => new URLSearchParams({ ...diagnosis, ...patch })
    const scopedProblems = await requestJson<EvidenceProblemEnvelope>(`${app.url}/api/evidence/problems?${diagnosisQuery()}`, { headers })
    checkpoint.deepEqual(scopedProblems.scope, { fleet: false, ...diagnosis })
    checkpoint.equal(scopedProblems.items[0]?.error, 'entry file missing')
    const scopedOperations = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?${diagnosisQuery()}`, { headers })
    checkpoint.deepEqual(scopedOperations.items[0]?.traceIds, updateRecords.slice(1).map(record => record.traceId))
    const wrongComponent = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?${diagnosisQuery({ componentId: 'client-core' })}`, { headers })
    checkpoint.deepEqual(wrongComponent.items, [])
    const excludedFailure = await requestJson<EvidenceProblemEnvelope>(`${app.url}/api/evidence/problems?${diagnosisQuery({ since: updateRecords[0]!.startedAt, until: diagnosis.since })}`, { headers })
    checkpoint.deepEqual(excludedFailure.items, [], 'the end of the evidence window is exclusive')
    checkpoint.equal((await fetch(`${app.url}/api/evidence/problems?since=${encodeURIComponent(diagnosis.since)}`, { headers })).status, 400)
    const recoveredOperations = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?nodeId=${node.nodeId}&status=recovered`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.deepEqual(recoveredOperations.scope, { fleet: false, nodeId: node.nodeId, status: 'recovered' })
    checkpoint.ok(recoveredOperations.items.length > 0)
    checkpoint.ok(recoveredOperations.items.every(operation => operation.status === 'recovered'))

    const start = Date.now()
    const releaseFailure: TelemetryRecord = { ...record, kind: 'span', operationId: 'long-release', name: 'plugin.release',
      startedAt: new Date(start).toISOString(), endedAt: new Date(start + 20).toISOString(), status: 'error', error: { type: 'Error', message: 'candidate rejected' } }
    const staged: TelemetryRecord = { ...record, spanId: 'c'.repeat(16), kind: 'event', operationId: 'long-release', name: 'update.staged',
      startedAt: new Date(start + 10).toISOString(), endedAt: new Date(start + 10).toISOString() }
    await sendNodeOtlp(app.url, node.credential, [releaseFailure, staged])
    const longRelease = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?operationId=long-release`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(longRelease.items[0].lastSuccess?.name, 'update.staged', 'a long failed span must not erase stages completed while it ran')
    checkpoint.equal(longRelease.items[0].firstFailure?.name, 'plugin.release')
    checkpoint.equal(longRelease.items[0].startedAt, releaseFailure.startedAt)

    const proxyOperation = (operationId: string, status: 'ok' | 'error', offset: number): TelemetryRecord => ({
      kind: 'span', operationId, traceId: String(offset + 5).repeat(32), spanId: String(offset + 5).repeat(16), name: 'ui.core_proxy',
      startedAt: new Date(Date.now() + 10 + offset).toISOString(), endedAt: new Date(Date.now() + 10 + offset).toISOString(), status,
      nodeId: node.nodeId, componentId: 'ui-proxy', version: '2.4.24', ...(status === 'error' ? { error: { type: 'TypeError', message: 'fetch failed' } } : {}),
    })
    await sendNodeOtlp(app.url, node.credential, [proxyOperation('proxy-failed', 'error', 0), proxyOperation('proxy-recovered', 'ok', 1)])
    const recoveredProblems = await requestJson<EvidenceProblemEnvelope>(`${app.url}/api/evidence/problems?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(recoveredProblems.items.find(problem => problem.name === 'ui.core_proxy')?.status, 'open', 'a different request cannot prove recovery of the failed execution')

    const emptyOperations = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?operationId=missing-operation`, { headers })
    checkpoint.deepEqual(emptyOperations.items, [])
    checkpoint.equal(emptyOperations.total, 0)
    checkpoint.equal(emptyOperations.truncated, false)
    checkpoint.deepEqual(emptyOperations.scope, { fleet: true, operationId: 'missing-operation' })
    checkpoint.ok(Number.isFinite(Date.parse(emptyOperations.observedAt)))

    const bulkNode = await post<NodeRegistration>('/api/nodes/register', { hostname: 'observe-bulk', platform: 'linux' }, session.accessToken)
    const bulkStartedAt = Date.now()
    await sendNodeOtlp(app.url, bulkNode.credential, Array.from({ length: 101 }, (_, index) => ({
      kind: 'span' as const, operationId: `bulk-${index}`,
      traceId: (index + 1).toString(16).padStart(32, '0'), spanId: (index + 1).toString(16).padStart(16, '0'), name: 'bulk.step',
      startedAt: new Date(bulkStartedAt + index).toISOString(), endedAt: new Date(bulkStartedAt + index).toISOString(),
      status: 'ok' as const, nodeId: bulkNode.nodeId, componentId: 'client-core', version: '2.0.0',
    })))
    const bulkOperations = await requestJson<EvidenceOperationEnvelope>(`${app.url}/api/evidence/operations?nodeId=${bulkNode.nodeId}`, { headers })
    checkpoint.equal(bulkOperations.total, 101, 'the envelope keeps the pre-truncation total')
    checkpoint.equal(bulkOperations.items.length, 100, 'the visible list stops at the documented ceiling')
    checkpoint.equal(bulkOperations.truncated, true)
    checkpoint.deepEqual(bulkOperations.scope, { fleet: false, nodeId: bulkNode.nodeId })
    const emptyProblems = await requestJson<EvidenceProblemEnvelope>(`${app.url}/api/evidence/problems?nodeId=${bulkNode.nodeId}`, { headers })
    checkpoint.deepEqual(emptyProblems.items, [], 'a visible node without failed records returns an empty envelope, not an invisible-node error')
    checkpoint.equal(emptyProblems.total, 0)
    checkpoint.equal(emptyProblems.truncated, false)
    checkpoint.deepEqual(emptyProblems.scope, { fleet: false, nodeId: bulkNode.nodeId })
    checkpoint.ok(Number.isFinite(Date.parse(emptyProblems.observedAt)))

    const windowStart = '2026-03-01T00:00:00.000Z'
    const windowEnd = '2026-03-01T00:02:00.000Z'
    const windowOffset = (offsetMs: number) => new Date(Date.parse(windowStart) + offsetMs).toISOString()
    let windowIndex = 0
    const windowRecord = (name: string, offsetMs: number, extra: Partial<TelemetryRecord>): TelemetryRecord => {
      windowIndex++
      return {
        kind: 'span', traceId: String(windowIndex).padStart(32, '0'), spanId: String(windowIndex).padStart(16, '0'), name,
        startedAt: windowOffset(offsetMs), endedAt: windowOffset(offsetMs + 1), status: 'ok',
        nodeId: node.nodeId, componentId: 'window-core', version: '9.0.0', ...extra,
      }
    }
    await sendNodeOtlp(app.url, node.credential, [
      windowRecord('window.first', 10_000, { endedAt: windowOffset(10_100) }),
      windowRecord('window.second', 20_000, { endedAt: windowOffset(20_300) }),
      windowRecord('window.failed', 30_000, { endedAt: windowOffset(30_200), status: 'error', error: { type: 'Error', message: 'window failure' } }),
      windowRecord('window.staged', 70_000, { kind: 'event', endedAt: windowOffset(70_000) }),
      windowRecord('window.outside', 180_000, { endedAt: windowOffset(180_050) }),
    ])
    const windowQuery = `since=${windowStart}&until=${windowEnd}&componentId=window-core`
    const aggregate = await requestJson<TelemetryAggregateResult>(`${app.url}/api/telemetry/aggregate?${windowQuery}&bucketMs=60000`, { headers })
    checkpoint.equal(aggregate.windowStart, windowStart)
    checkpoint.equal(aggregate.windowEnd, windowEnd)
    checkpoint.equal(aggregate.bucketWidthMs, 60_000)
    checkpoint.equal(aggregate.buckets.length, 2)
    checkpoint.deepEqual(aggregate.buckets[0], {
      start: windowStart, end: '2026-03-01T00:01:00.000Z', count: 3, errors: 1, durationMs: { p50: 200, p95: 300, max: 300 },
    })
    checkpoint.deepEqual(aggregate.buckets[1], { start: '2026-03-01T00:01:00.000Z', end: windowEnd, count: 1, errors: 0 },
      'an event-only bucket omits duration statistics')
    checkpoint.equal(aggregate.total, 4)
    checkpoint.equal(aggregate.errors, 1)
    checkpoint.equal(aggregate.errorRate, 0.25)
    checkpoint.equal(aggregate.denominator, 'records')
    checkpoint.ok(Number.isSafeInteger(aggregate.retainedRecords) && aggregate.retainedRecords >= aggregate.total)
    checkpoint.ok(Number.isSafeInteger(aggregate.scannedRecords) && aggregate.scannedRecords >= aggregate.total)
    checkpoint.equal(aggregate.completeness.status, 'retained-records-only')
    checkpoint.ok(aggregate.completeness.reason.length > 0)
    checkpoint.ok(Number.isFinite(Date.parse(aggregate.generatedAt)))
    checkpoint.ok(Date.parse(aggregate.dataCutoff) >= Date.parse(windowEnd))
    checkpoint.deepEqual(aggregate.scope, { componentId: 'window-core' })

    const windowedQuery = await requestJson<TelemetryQueryResult>(`${app.url}/api/telemetry/query?${windowQuery}`, { headers })
    checkpoint.deepEqual(windowedQuery.records.map(item => item.name), ['window.first', 'window.second', 'window.failed', 'window.staged'],
      'the structured query accepts the optional window and keeps its response shape')
    checkpoint.equal(windowedQuery.completeness, 'unknown')
    const unboundedQuery = await requestJson<TelemetryQueryResult>(`${app.url}/api/telemetry/query?componentId=window-core`, { headers })
    checkpoint.equal(unboundedQuery.records.length, 5, 'omitting since/until keeps the previous unbounded read')
    checkpoint.equal((await requestJson<TelemetryRecord[]>(`${app.url}/api/telemetry?${windowQuery}`, { headers })).length, 5,
      'the legacy array endpoint ignores the new window parameters instead of rejecting them')

    const exported = await requestJson<TelemetryExportResult>(`${app.url}/api/telemetry/export?${windowQuery}&limit=2`, { headers })
    checkpoint.deepEqual(exported.records.map(item => item.name), ['window.failed', 'window.staged'])
    checkpoint.equal(exported.total, 4)
    checkpoint.equal(exported.truncated, true)
    checkpoint.equal(exported.limit, 2)
    checkpoint.equal(exported.timezone, 'UTC')
    checkpoint.equal(exported.completeness.status, 'retained-records-only')
    checkpoint.deepEqual(exported.scope, { componentId: 'window-core' })
    const boundedExport = await requestJson<TelemetryExportResult>(`${app.url}/api/telemetry/export?${windowQuery}`, { headers })
    checkpoint.equal(boundedExport.limit, 1_000)
    checkpoint.equal(boundedExport.truncated, false)
    checkpoint.equal(boundedExport.records.length, 4)

    for (const query of [
      `since=${windowStart}`,
      `until=${windowEnd}`,
      `since=${windowEnd}&until=${windowStart}`,
      `since=${windowStart}&until=${windowStart}`,
      `since=not-a-time&until=${windowEnd}`,
      `${windowQuery}&window=1h`,
      `${windowQuery}&since=${windowStart}`,
      `${windowQuery}&bucketMs=9000`,
      `since=${windowStart}&until=2026-03-01T08:21:00.000Z&bucketMs=60000`,
    ]) checkpoint.equal((await fetch(`${app.url}/api/telemetry/aggregate?${query}`, { headers })).status, 400, query)
    for (const query of [`${windowQuery}&limit=0`, `${windowQuery}&limit=1001`, `${windowQuery}&bucketMs=60000`, `since=${windowStart}`]) {
      checkpoint.equal((await fetch(`${app.url}/api/telemetry/export?${query}`, { headers })).status, 400, query)
    }
    checkpoint.equal((await fetch(`${app.url}/api/telemetry/aggregate?${windowQuery}&nodeId=not-visible`, { headers })).status, 403)
    checkpoint.equal((await fetch(`${app.url}/api/telemetry/export?${windowQuery}&nodeId=not-visible`, { headers })).status, 403)
    checkpoint.equal((await fetch(`${app.url}/api/telemetry/aggregate?${windowQuery}`)).status, 401)
    checkpoint.equal((await fetch(`${app.url}/api/telemetry/export?${windowQuery}`)).status, 401)
    checkpoint.equal((await fetch(`${app.url}/api/evidence/problem-report?${windowQuery}`)).status, 401)

    const denied = await fetch(`${app.url}/api/operations`, {
      method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: node.nodeId, kind: 'shell' }),
    })
    checkpoint.equal(denied.status, 400)

    operation = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)
    const heartbeat = await post<HeartbeatResponse>('/api/node/heartbeat', {
      nodeId: node.nodeId, hostname: 'observe-node', platform: 'linux', components: [],
    }, node.credential)
    checkpoint.equal(heartbeat.operations[0]?.id, operation.id)
    await post(`/api/node/operations/${operation.id}/result`, { status: 'succeeded', result: { checks: 3 } }, node.credential)
    const operations = await requestJson<OperationState[]>(`${app.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    checkpoint.equal(operations[0]?.status, 'succeeded')
    checkpoint.deepEqual(operations[0]?.result, { checks: 3 })
    checkpoint.ok(operations[0]?.completedAt)
    await sendNodeOtlp(app.url, node.credential, [{ ...record, kind: 'event', name: 'operation.started', operationId: 'unfinished', spanId: 'f'.repeat(16), attributes: { name: 'unfinished.call' } }])
    })
    await app.close()
    await rm(join(root, 'logs'), { recursive: true, force: true })
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
    const restored = await requestJson<OperationState[]>(`${app.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    await http.request('/api/evidence/operations?operationId=unfinished', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200 }, async (checkpoint: Assertions, response) => {
      checkpoint.equal(restored.find(value => value.id === operation.id)?.status, 'succeeded', 'audit state must survive ordinary log loss')
      checkpoint.equal(response.status, 200)
      const unfinished = await response.json() as EvidenceOperationEnvelope
      checkpoint.equal(unfinished.items[0].status, 'pending-confirmation', 'restart cannot turn a missing terminal record into success')
    })
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
