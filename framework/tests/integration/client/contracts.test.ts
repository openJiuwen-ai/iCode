// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { readOtlpJsonBody } from '../../../../observability/telemetry/src/http-observation.js'
import { jsonBody } from '../../../shared/http/http.js'
import { checkedClientComponentsSnapshot } from '../../../shared/plugin-contracts/client-components.js'
import { BUSINESS_CALL_TIMEOUT_CODE, BUSINESS_TRANSPORT_UNREACHABLE_CODE, classifyBusinessFailure, formatBusinessFailureSummary, isBusinessOfflineError } from '../../../shared/plugin-contracts/calls.js'
import { componentTypes } from '../../../../engineering/release/contracts/component-types.js'

import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { passwordHash, passwordMatches } from '../../../shared/ids/ids.js'
import { assertTraceOperation } from '../../../../engineering/testing/trace.js'
import { inSpan, setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'

caseTest('HTTP JSON bodies preserve split UTF-8 characters and enforce the original byte budget', { category: 'unit', reason: 'Plugin manifests contain Chinese text and may split inside a multibyte character at any transport boundary; decoding chunks separately corrupts signed metadata, and non-ASCII bodies must retain their byte limit.' }, async () => {
  const value = { title: '工作台', description: '继续工作 🛠️', nested: { name: '项目' } }, bytes = Buffer.from(JSON.stringify(value))
  const request = (chunks: Buffer[]) => Readable.from(chunks) as IncomingMessage
  for (let split = 1; split < bytes.length; split++) {
    assert.deepEqual(await jsonBody(request([bytes.subarray(0, split), bytes.subarray(split)]), bytes.length), value, `byte split ${split}`)
  }
  await assert.rejects(jsonBody(request([bytes]), bytes.length - 1), /request body too large/)
  await assert.rejects(jsonBody(request([Buffer.from('{')]), 10), SyntaxError)
  const malformed = () => Object.assign(request([Buffer.from('veil7-request')]), { headers: {} })
  await assert.rejects(jsonBody(malformed()), { name: 'SyntaxError', message: 'invalid JSON request body' })
  await assert.rejects(readOtlpJsonBody(malformed()), { status: 400, message: 'invalid OTLP JSON body' })
  assert.deepEqual(await jsonBody(request([])), {})
  const failure = new Error('transport disconnected')
  const broken = Readable.from((async function* () { yield bytes.subarray(0, 4); throw failure })()) as IncomingMessage
  await assert.rejects(jsonBody(broken), error => error === failure)
})

caseTest('client component lifecycle snapshots carry bounded facts without business dispatch or private installation fields', { category: 'unit', reason: 'Portable public snapshot schema validates independent component identities, lifecycle revisions, copying and malformed or private fields before the Worker notification bridge.' }, () => {
  const snapshot = { contractVersion: 1, revision: 2, ready: true, components: [{ id: 'unfamiliar-provider', type: 'feature', version: '1.0.0', active: true, runtimeRevision: 4, digest: 'opaque-content-address', capabilities: ['external-records-v1'] }, { id: 'unfamiliar-resource', type: 'skill', version: '2.0.0', active: true }] }
  const checked = checkedClientComponentsSnapshot(snapshot)
  checked.components[0]!.version = 'mutated'
  checked.components[0]!.capabilities![0] = 'mutated'
  assert.equal(snapshot.components[0]!.version, '1.0.0')
  assert.deepEqual(snapshot.components[0]!.capabilities, ['external-records-v1'])
  for (const type of componentTypes) assert.equal(checkedClientComponentsSnapshot({ ...snapshot, components: [{ ...snapshot.components[0], type }] }).components[0]!.type, type)
  for (const bad of [
    { ...snapshot, contractVersion: 2 }, { ...snapshot, revision: -1 }, { ...snapshot, revision: 1.5 }, { ...snapshot, ready: undefined },
    { ...snapshot, dispatch: 'business.action' }, { ...snapshot, components: [...snapshot.components, snapshot.components[0]] },
    { ...snapshot, components: [{ ...snapshot.components[0], path: '/private/installation' }] },
    { ...snapshot, components: [{ ...snapshot.components[0], credentials: 'private' }] },
    { ...snapshot, components: [{ ...snapshot.components[0], runtimeRevision: 0 }] },
    { ...snapshot, components: [{ ...snapshot.components[0], type: 'unknown' }] },
    { ...snapshot, components: [{ ...snapshot.components[0], type: ['feature'] }] },
    { ...snapshot, components: [{ ...snapshot.components[0], capabilities: [] }] },
    { ...snapshot, components: [{ ...snapshot.components[0], capabilities: ['BadCap'] }] },
    { ...snapshot, components: [{ ...snapshot.components[0], capabilities: ['dup', 'dup'] }] },
  ]) assert.throws(() => checkedClientComponentsSnapshot(bad), /Invalid client component/)
})

caseTest('passwords use salted scrypt hashes', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  const encoded = passwordHash('correct horse battery staple')
  assert.equal(passwordMatches('correct horse battery staple', encoded), true)
  assert.equal(passwordMatches('wrong', encoded), false)
  assert.notEqual(encoded, passwordHash('correct horse battery staple'))
})

caseTest('OTel exporter records component and trace identity', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const records: Array<{ traceId: string; componentId: string }> = []
  const telemetry = setupTelemetry({ serviceName: 'contract-test', nodeId: 'node-a', emit: (record) => { records.push(record) } })
  await inSpan(telemetry.tracer, 'contract.call', { component: 'sample' }, async () => {})
  await telemetry.shutdown()
  assert.equal(records.length, 1)
  assert.equal(records[0]?.componentId, 'contract-test')
  assert.match(records[0]?.traceId ?? '', /^[a-f0-9]{32}$/)
})

caseTest('observe records one operation with component attribution, redacted attributes and actionable errors', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'contract-test', nodeId: 'node-a', emit: record => { records.push(record) } })
  await assert.rejects(telemetry.observe.run('agent.install', { componentId: 'agent-manager', version: '1.2.3', agentType: 'opencode', accessToken: 'must-not-leak' }, operation => {
    operation.event('package.selected', { version: '1.2.3' })
    throw new TypeError('installer failed')
  }), /installer failed/)
  await telemetry.shutdown()
  assertTraceOperation(records, { name: 'agent.install', status: 'error', componentId: 'agent-manager' })
  const operationIds = new Set(records.map(record => record.operationId).filter(Boolean))
  assert.equal(operationIds.size, 1)
  assert.equal(records.find(record => record.name === 'operation.failed')?.error?.type, 'TypeError')
  assert.equal(records.find(record => record.name === 'operation.failed')?.componentId, 'agent-manager')
  assert.equal(records.find(record => record.kind === 'span')?.version, '1.2.3')
  assert.match(records.find(record => record.kind === 'span')?.error?.stack ?? '', /installer failed/)
  assert.equal(records.some(record => JSON.stringify(record).includes('must-not-leak')), false)
})

caseTest('telemetry hot path uses a bounded queue and preserves an error at capacity', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'queue-test', emit: async record => { records.push(record) } })
  for (let index = 0; index < 1_500; index++) telemetry.observe.event('debug.sample', { index })
  telemetry.observe.event('operation.failed', {}, new Error('keep me'))
  await telemetry.shutdown()
  assert.equal(records.length, 1_000)
  assert.equal(records.some(record => record.error?.message === 'keep me'), true)
})

caseTest('business failure classification separates transport offline/timeout from explicit 401/403/5xx server rejections', {
  category: 'unit',
  reason: 'Pure contract classification test verifying offline/timeout transport failures never masquerade as auth/permission/server rejections and vice versa.',
}, () => {
  const timeoutCode = classifyBusinessFailure(Object.assign(new Error('business call exceeded its 10000ms budget'), { code: BUSINESS_CALL_TIMEOUT_CODE, status: 400 }))
  assert.equal(timeoutCode.kind, 'offline')
  assert.equal(isBusinessOfflineError(timeoutCode), true)
  const formattedTimeout = formatBusinessFailureSummary(Object.assign(new Error('business call exceeded its 10000ms budget'), { code: BUSINESS_CALL_TIMEOUT_CODE }))
  assert.equal(formattedTimeout.kind, 'offline')
  assert.equal(formattedTimeout.summary, '云端服务暂不可达')
  assert.equal(formattedTimeout.detail, 'business call exceeded its 10000ms budget')

  const unreachable = classifyBusinessFailure({ status: 'failed', error: 'fetch failed', errorCode: BUSINESS_TRANSPORT_UNREACHABLE_CODE })
  assert.equal(unreachable.kind, 'offline')
  assert.equal(isBusinessOfflineError(new Error('connect ECONNREFUSED 127.0.0.1:45832')), true)
  assert.equal(isBusinessOfflineError(new Error('business call exceeded its 10000ms budget')), true)

  assert.equal(classifyBusinessFailure(Object.assign(new Error('business request failed (401): session expired'), { status: 401 })).kind, 'auth')
  assert.equal(isBusinessOfflineError(Object.assign(new Error('business request failed (401): fetch failed'), { status: 401, code: BUSINESS_TRANSPORT_UNREACHABLE_CODE })), false)
  assert.equal(classifyBusinessFailure(Object.assign(new Error('business request failed (403): forbidden'), { status: 403 })).kind, 'forbidden')
  assert.equal(classifyBusinessFailure({ status: 'failed', error: 'business request failed (403): not member', errorStatus: 403 }).kind, 'forbidden')
  assert.equal(classifyBusinessFailure(Object.assign(new Error('business request failed (404): missing'), { status: 404 })).kind, 'not-found')
  for (const status of [500, 502, 503, 504]) {
    const serverErr = classifyBusinessFailure(Object.assign(new Error(`business request failed (${status}): upstream error`), { status }))
    assert.equal(serverErr.kind, 'server', `HTTP ${status} must stay classified as server error, never offline`)
    assert.equal(isBusinessOfflineError(serverErr), false)
    assert.equal(classifyBusinessFailure(new Error(`business request failed (${status}): gateway timeout`)).kind, 'server')
  }
})
