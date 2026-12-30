// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { noteTraceCheck } from './trace-audit.js'
import assert from 'node:assert/strict'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'

export function assertTraceSpan(records: TelemetryRecord[], expected: {
  name: string; status: 'ok' | 'error'; componentId?: string; traceId?: string
}) {
  const spans = records.filter(r => r.kind === 'span' && r.name === expected.name
    && (!expected.componentId || r.componentId === expected.componentId)
    && (!expected.traceId || r.traceId === expected.traceId))
  assert.equal(spans.length, 1, `expected one span for ${expected.name}`)
  const span = spans[0]
  assert.match(span.traceId, /^[a-f0-9]{32}$/)
  assert.notEqual(span.traceId, '0'.repeat(32))
  assert.match(span.spanId, /^[a-f0-9]{16}$/)
  assert.notEqual(span.spanId, '0'.repeat(16))
  assert.equal(span.status, expected.status)
  assert.ok(Number.isFinite(Date.parse(span.startedAt)) && Date.parse(span.endedAt) >= Date.parse(span.startedAt), 'valid operation duration')
  if (expected.status === 'error') assert.ok(span.error, 'failure evidence is required')
  noteTraceCheck('span', span)
  return span
}

export function assertTraceOperation(records: TelemetryRecord[], expected: Parameters<typeof assertTraceSpan>[1]) {
  const span = assertTraceSpan(records, expected)
  assert.ok(span.operationId, 'operation correlation is required')
  const own = records.filter(r => r.operationId === span.operationId)
  assert.ok(own.every(r => r.traceId === span.traceId), `operation must retain its trace: ${own.map(r => `${r.componentId}:${r.name}:${r.traceId}`).join(',')}`)
  const lifecycle = own.filter(r => r.componentId === span.componentId && r.parentSpanId === span.spanId
    && r.attributes?.name === expected.name && /^operation\./.test(r.name))
  assert.deepEqual(lifecycle.map(r => r.name).sort(), ['operation.started', expected.status === 'ok' ? 'operation.completed' : 'operation.failed'].sort())
  assert.ok(lifecycle.every(r => r.parentSpanId === span.spanId), 'operation events must belong to their span')
  const terminal = lifecycle.find(r => r.name !== 'operation.started')!
  assert.equal(terminal.status, expected.status)
  if (expected.status === 'error') assert.ok(terminal.error)
  noteTraceCheck('operation', span)
  return span
}

export async function waitForTraceOperation(read: () => TelemetryRecord[] | Promise<TelemetryRecord[]>, expected: Parameters<typeof assertTraceSpan>[1], timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const records = await read()
    if (records.some(r => r.kind === 'span' && r.name === expected.name)
      && records.some(r => r.name === (expected.status === 'ok' ? 'operation.completed' : 'operation.failed') && r.attributes?.name === expected.name)) {
      return assertTraceOperation(records, expected)
    }
    assert.ok(Date.now() < deadline, `missing delivered Trace for ${expected.name}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
