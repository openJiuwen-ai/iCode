// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryRecord } from '../contracts/evidence.js'
import { boundedTelemetryInstant } from '../contracts/evidence.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import { safeText, sensitiveAttribute } from './telemetry-record.js'

export type TelemetryInstantAcceptance = 'bounded' | 'any-instant'
const instantAccepted: Record<TelemetryInstantAcceptance, (value: unknown) => boolean> = {
  bounded: boundedTelemetryInstant,
  'any-instant': value => typeof value === 'string' && Number.isFinite(Date.parse(value)),
}

export const OBSERVATION_READ_MAX_BYTES = 12 * 1024 * 1024

export function checkObservationReadBudget(count: number, bytes: number, limit?: number) {
  if ((limit === undefined && count > 10_000) || bytes > OBSERVATION_READ_MAX_BYTES) {
    throw new HttpError(422, '观测查询超过容量限制，请缩小查询范围')
  }
}

const recordBytesCache = new WeakMap<TelemetryRecord, number>()

export const telemetryRecordBytes = (record: TelemetryRecord): number => {
  const cached = recordBytesCache.get(record)
  if (cached !== undefined) return cached
  const bytes = Buffer.byteLength(JSON.stringify(record))
  recordBytesCache.set(record, bytes)
  return bytes
}

export const isImportantTelemetryRecord = (record: TelemetryRecord) =>
  Boolean(record.status === 'error' || /^(?:update|process|diagnostic)\./.test(record.name))

export const telemetryRecords = (value: unknown, nodeId: string, acceptance: TelemetryInstantAcceptance = 'bounded'): TelemetryRecord[] => {
  const acceptsInstant = instantAccepted[acceptance]
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new HttpError(400, 'invalid telemetry batch')
  return value.map(raw => {
    const input = object(raw)
    const record: TelemetryRecord = {
      traceId: string(input.traceId, 'traceId', 32), spanId: string(input.spanId, 'spanId', 16),
      name: safeText(string(input.name, 'span name', 256), 256), startedAt: string(input.startedAt, 'startedAt', 64), endedAt: string(input.endedAt, 'endedAt', 64),
      status: string(input.status, 'span status') as TelemetryRecord['status'], nodeId: string(input.nodeId, 'nodeId'),
      componentId: string(input.componentId, 'componentId', 128), version: string(input.version, 'version', 128),
    }
    if (input.kind !== undefined) {
      const kind = string(input.kind, 'telemetry kind') as TelemetryRecord['kind']
      if (!['span', 'event', 'snapshot'].includes(kind!)) throw new HttpError(400, 'invalid telemetry kind')
      record.kind = kind
    }
    for (const field of ['operationId', 'transactionId', 'rolloutId'] as const) if (input[field] !== undefined) record[field] = string(input[field], field, 128)
    if (!/^[a-f0-9]{32}$/.test(record.traceId) || !/^[a-f0-9]{16}$/.test(record.spanId) || !['ok', 'error'].includes(record.status)
      || record.nodeId !== nodeId || !acceptsInstant(record.startedAt) || !acceptsInstant(record.endedAt)) throw new HttpError(400, 'invalid telemetry record')
    if (input.parentSpanId !== undefined) {
      record.parentSpanId = string(input.parentSpanId, 'parentSpanId', 16)
      if (!/^[a-f0-9]{16}$/.test(record.parentSpanId)) throw new HttpError(400, 'invalid parentSpanId')
    }
    if (input.attributes !== undefined) {
      const attributes = object(input.attributes)
      if (Object.keys(attributes).length > 64 || Object.entries(attributes).some(([key, item]) => key.length > 128 || !['string', 'number', 'boolean'].includes(typeof item) || String(item).length > 2_048)) throw new HttpError(400, 'invalid telemetry attributes')
      record.attributes = Object.fromEntries(
        Object.entries(attributes)
          .filter(([key]) => !sensitiveAttribute(key))
          .map(([key, item]) => [key, typeof item === 'string' ? safeText(item, 2_048) : item]),
      ) as TelemetryRecord['attributes']
    }
    if (input.error !== undefined) {
      const error = object(input.error)
      record.error = {
        type: safeText(string(error.type, 'error type', 256), 256),
        message: safeText(string(error.message, 'error message', 4_096), 4_096),
      }
      if (error.stack !== undefined) record.error.stack = safeText(string(error.stack, 'error stack', 8_192), 8_192)
    }
    if (input.events !== undefined) {
      if (!Array.isArray(input.events) || input.events.length > 20) throw new HttpError(400, 'invalid telemetry events')
      record.events = input.events.map(rawEvent => {
        const event = object(rawEvent)
        const at = string(event.at, 'event time', 64)
        if (!acceptsInstant(at)) throw new HttpError(400, 'invalid event time')
        let attributes: TelemetryRecord['attributes']
        if (event.attributes !== undefined) {
          const values = object(event.attributes)
          if (Object.keys(values).length > 50 || Object.entries(values).some(([key, value]) => key.length > 128 || !['string', 'number', 'boolean'].includes(typeof value) || String(value).length > 1_024)) throw new HttpError(400, 'invalid event attributes')
          attributes = Object.fromEntries(
            Object.entries(values)
              .filter(([key]) => !sensitiveAttribute(key))
              .map(([key, value]) => [key, typeof value === 'string' ? safeText(value, 1_024) : value]),
          ) as TelemetryRecord['attributes']
        }
        return { name: safeText(string(event.name, 'event name', 128), 128), at, ...(attributes ? { attributes } : {}) }
      })
    }
    if (input.breadcrumbs !== undefined) {
      if (!Array.isArray(input.breadcrumbs) || input.breadcrumbs.length > 20) throw new HttpError(400, 'invalid breadcrumbs')
      record.breadcrumbs = input.breadcrumbs.map(value => safeText(string(value, 'breadcrumb', 512), 512))
    }
    return record
  })
}
