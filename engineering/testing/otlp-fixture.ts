// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'

const value = (input: unknown): unknown => {
  if (typeof input === 'string') return { stringValue: input }
  if (typeof input === 'number') return Number.isInteger(input) ? { intValue: String(input) } : { doubleValue: input }
  if (typeof input === 'boolean') return { boolValue: input }
  if (Array.isArray(input)) return { arrayValue: { values: input.map(value) } }
  if (input && typeof input === 'object') return { kvlistValue: { values: Object.entries(input).map(([key, item]) => ({ key, value: value(item) })) } }
  return { stringValue: String(input) }
}
const attrs = (input: Record<string, unknown>) => Object.entries(input).filter(([, item]) => item !== undefined).map(([key, item]) => ({ key, value: value(item) }))
const nanos = (at: string) => String(BigInt(Date.parse(at)) * 1_000_000n)

export function otlpFixture(record: TelemetryRecord) {
  const resource = { attributes: attrs({ 'service.name': record.componentId, 'service.version': record.version, 'icode.node.id': record.nodeId }) }
  if (!record.kind || record.kind === 'span') return { signal: 'traces' as const, payload: { resourceSpans: [{ resource, scopeSpans: [{ spans: [{
    traceId: record.traceId, spanId: record.spanId, ...(record.parentSpanId ? { parentSpanId: record.parentSpanId } : {}), name: record.name,
    startTimeUnixNano: nanos(record.startedAt), endTimeUnixNano: nanos(record.endedAt), status: { code: record.status === 'error' ? 2 : 1, ...(record.error ? { message: record.error.message } : {}) },
    attributes: attrs({ 'icode.schema.version': 1, ...record.attributes, ...(record.operationId ? { 'operation.id': record.operationId } : {}), ...(record.transactionId ? { 'update.transaction.id': record.transactionId } : {}), ...(record.rolloutId ? { 'rollout.id': record.rolloutId } : {}) }),
    ...(record.error ? { events: [{ name: 'exception', timeUnixNano: nanos(record.endedAt), attributes: attrs({ 'exception.type': record.error.type, 'exception.message': record.error.message, ...(record.error.stack ? { 'exception.stacktrace': record.error.stack } : {}) }) }] } : {}),
  }] }] }] } }
  return { signal: 'logs' as const, payload: { resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{
    traceId: record.traceId, ...(record.parentSpanId ? { spanId: record.parentSpanId } : {}), timeUnixNano: nanos(record.startedAt), severityNumber: record.status === 'error' ? 17 : 9,
    attributes: attrs({ 'icode.schema.version': 1, 'icode.record.id': record.spanId, 'icode.record.kind': record.kind, 'event.name': record.name,
      'icode.component.id': record.componentId, 'icode.component.version': record.version,
      ...(record.operationId ? { 'operation.id': record.operationId } : {}), ...(record.transactionId ? { 'update.transaction.id': record.transactionId } : {}), ...(record.rolloutId ? { 'rollout.id': record.rolloutId } : {}) }),
    body: value({ attributes: record.attributes ?? {}, ...(record.error ? { error: record.error } : {}) }),
  }] }] }] } }
}

export async function sendNodeOtlp(baseUrl: string, credential: string, records: TelemetryRecord[]) {
  for (const record of records) {
    const { signal, payload } = otlpFixture(record)
    const response = await fetch(`${baseUrl}/api/node/otlp/v1/${signal}`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    if (!response.ok) throw new Error(`OTLP fixture rejected: ${response.status} ${await response.text()}`)
  }
}
