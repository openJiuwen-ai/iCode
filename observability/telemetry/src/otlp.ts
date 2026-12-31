// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryRecord } from '../contracts/evidence.js'
import { telemetryInstantInRange } from '../contracts/evidence.js'
export { OtlpBodyError, decodeOtlpBodyBuffer, readOtlpJsonBody } from './http-observation.js'

type OtlpSignal = 'traces' | 'logs'
type Json = Record<string, unknown>

const object = (value: unknown, name: string): Json => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid OTLP ${name}`)
  return value as Json
}
const list = (value: unknown, name: string, max = 1_000): unknown[] => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max) throw new Error(`invalid OTLP ${name}`)
  return value
}
const text = (value: unknown, name: string, max = 8_192) => {
  if (typeof value !== 'string' || !value || value.length > max) throw new Error(`invalid OTLP ${name}`)
  return value
}
const anyValue = (raw: unknown): unknown => {
  const value = object(raw, 'value')
  if (value.stringValue !== undefined) return String(value.stringValue)
  if (value.boolValue !== undefined) return Boolean(value.boolValue)
  if (value.intValue !== undefined) return Number(value.intValue)
  if (value.doubleValue !== undefined) return Number(value.doubleValue)
  if (value.arrayValue !== undefined) return list(object(value.arrayValue, 'array').values, 'array values').map(anyValue)
  if (value.kvlistValue !== undefined) return attributes(object(value.kvlistValue, 'map').values)
  throw new Error('invalid OTLP value')
}
const attributes = (raw: unknown): Json => Object.fromEntries(list(raw, 'attributes').map(item => {
  const entry = object(item, 'attribute')
  return [text(entry.key, 'attribute key', 128), anyValue(entry.value)]
}))
const iso = (value: unknown, name: string) => {
  const nanos = BigInt(text(String(value), name, 32))
  const ms = Number(nanos / 1_000_000n)
  if (!telemetryInstantInRange(ms)) throw new Error(`invalid OTLP ${name}`)
  return new Date(ms).toISOString()
}
const status = (raw: unknown): 'ok' | 'error' => {
  const code = raw && typeof raw === 'object' ? (raw as Json).code : undefined
  return code === 2 || code === '2' || code === 'STATUS_CODE_ERROR' ? 'error' : 'ok'
}
const resourceValues = (raw: unknown) => attributes(object(raw, 'resource').attributes)
const scopeItems = (payload: Json, signal: OtlpSignal) => {
  const resources = list(payload[signal === 'traces' ? 'resourceSpans' : 'resourceLogs'], `resource ${signal}`)
  return resources.flatMap(resourceRaw => {
    const resource = object(resourceRaw, `resource ${signal}`)
    const values = resourceValues(resource.resource)
    const scopes = list(resource[signal === 'traces' ? 'scopeSpans' : 'scopeLogs'], `scope ${signal}`)
    return scopes.flatMap(scopeRaw => {
      const scope = object(scopeRaw, `scope ${signal}`)
      return list(scope[signal === 'traces' ? 'spans' : 'logRecords'], signal).map(item => ({ item: object(item, signal), resource: values }))
    })
  })
}
const defaults = (resource: Json, nodeId: string) => ({
  nodeId,
  componentId: text(resource['service.name'], 'service.name', 128),
  version: text(resource['service.version'], 'service.version', 128),
})
const optionalOverride = (values: Json, key: string, field: 'componentId' | 'version' | 'operationId' | 'transactionId' | 'rolloutId', name: string) => {
  const value = values[key]
  return typeof value === 'string' && value.trim() ? { [field]: text(value, name, 128) } : {}
}
const scalarAttributes = (values: Json): Record<string, string | number | boolean> => Object.fromEntries(Object.entries(values)
  .filter((entry): entry is [string, string | number | boolean] => ['string', 'number', 'boolean'].includes(typeof entry[1])))

const spans = (payload: Json, nodeId: string): TelemetryRecord[] => scopeItems(payload, 'traces').map(({ item, resource }) => {
  const values = attributes(item.attributes)
  if (values['icode.schema.version'] !== 1) throw new Error('unsupported Teams OTLP schema')
  const events = list(item.events, 'span events', 20).map(raw => {
    const event = object(raw, 'span event')
    const values = scalarAttributes(attributes(event.attributes))
    return { name: text(event.name, 'event name', 128), at: iso(event.timeUnixNano, 'event time'),
      attributes: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 1_024) : value])) }
  })
  const failed = status(item.status) === 'error'
  const exceptionRaw = list(item.events, 'span events', 20).find(raw => object(raw, 'span event').name === 'exception')
  const exception = exceptionRaw ? scalarAttributes(attributes(object(exceptionRaw, 'exception event').attributes)) : undefined
  return {
    kind: 'span', traceId: text(item.traceId, 'traceId', 32), spanId: text(item.spanId, 'spanId', 16),
    ...(item.parentSpanId ? { parentSpanId: text(item.parentSpanId, 'parentSpanId', 16) } : {}),
    name: text(item.name, 'span name', 256), startedAt: iso(item.startTimeUnixNano, 'span start'), endedAt: iso(item.endTimeUnixNano, 'span end'),
    status: failed ? 'error' : 'ok', ...defaults(resource, nodeId),
    ...optionalOverride(values, 'componentId', 'componentId', 'componentId'),
    ...optionalOverride(values, 'version', 'version', 'version'),
    ...optionalOverride(values, 'operation.id', 'operationId', 'operation.id'),
    ...optionalOverride(values, 'update.transaction.id', 'transactionId', 'update.transaction.id'),
    ...optionalOverride(values, 'rollout.id', 'rolloutId', 'rollout.id'),
    ...(failed ? { error: { type: String(exception?.['exception.type'] ?? 'Error'), message: String(exception?.['exception.message'] ?? object(item.status, 'span status').message ?? 'operation failed'), ...(exception?.['exception.stacktrace'] ? { stack: String(exception['exception.stacktrace']) } : {}) } } : {}),
    ...(events.length ? { events } : {}), attributes: {
      ...scalarAttributes(values),
      ...(typeof resource['endpoint.id'] === 'string' && { 'endpoint.id': resource['endpoint.id'] }),
    },
  }
})

const logs = (payload: Json, nodeId: string): TelemetryRecord[] => scopeItems(payload, 'logs').map(({ item, resource }) => {
  const metadata = attributes(item.attributes)
  if (metadata['icode.schema.version'] !== 1) throw new Error('unsupported Teams OTLP schema')
  const body = item.body === undefined ? {} : object(anyValue(item.body), 'log body')
  const values = body.attributes === undefined ? {} : object(body.attributes, 'log attributes')
  const error = body.error === undefined ? undefined : object(body.error, 'log error')
  const at = iso(item.timeUnixNano, 'log time')
  return {
    kind: metadata['icode.record.kind'] === 'snapshot' ? 'snapshot' : 'event',
    traceId: text(item.traceId, 'traceId', 32), spanId: text(metadata['icode.record.id'], 'record id', 16),
    ...(item.spanId ? { parentSpanId: text(item.spanId, 'parent spanId', 16) } : {}),
    name: text(metadata['event.name'], 'event name', 128), startedAt: at, endedAt: at,
    status: error || Number(item.severityNumber) >= 17 ? 'error' : 'ok', ...defaults(resource, nodeId),
    ...optionalOverride(metadata, 'icode.component.id', 'componentId', 'icode.component.id'),
    ...optionalOverride(metadata, 'icode.component.version', 'version', 'icode.component.version'),
    ...optionalOverride(metadata, 'operation.id', 'operationId', 'operation.id'),
    ...optionalOverride(metadata, 'update.transaction.id', 'transactionId', 'update.transaction.id'),
    ...optionalOverride(metadata, 'rollout.id', 'rolloutId', 'rollout.id'),
    ...(error ? { error: { type: String(error.type ?? 'Error'), message: String(error.message ?? 'operation failed'), ...(error.stack ? { stack: String(error.stack) } : {}) } } : {}),
    attributes: scalarAttributes(values),
  }
})

export function decodeTeamsOtlp(payload: unknown, signal: OtlpSignal, nodeId: string): TelemetryRecord[] {
  const records = signal === 'traces' ? spans(object(payload, 'request'), nodeId) : logs(object(payload, 'request'), nodeId)
  if (!records.length || records.length > 100) throw new Error('invalid OTLP record batch')
  return records
}
