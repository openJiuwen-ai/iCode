// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryMetricFact, TelemetryRecord } from '../contracts/evidence.js'
import { telemetryRecordIdentity } from '../contracts/evidence.js'

export const metricMinuteMs = 60_000

export function telemetryMetricPoint(record: TelemetryRecord): Omit<TelemetryMetricFact, 'key'> {
  const startedAtMs = Date.parse(record.startedAt)
  const isSpan = record.kind === undefined || record.kind === 'span'
  const elapsed = isSpan ? Date.parse(record.endedAt) - startedAtMs : NaN
  return {
    startedAtMs, error: record.status === 'error',
    kind: isSpan ? 'span' : 'event',
    traceId: record.traceId,
    ...(Number.isFinite(elapsed) && elapsed >= 0 ? { durationMs: elapsed } : {}),
  }
}

export function telemetryMetricFact(record: TelemetryRecord): TelemetryMetricFact {
  return { ...telemetryMetricPoint(record), key: telemetryRecordIdentity(record) }
}

export function serverMetricMinutes(records: Iterable<TelemetryRecord>) {
  const minutes = new Map<number, TelemetryMetricFact[]>()
  let bytes = 0
  for (const record of records) {
    if (record.nodeId !== 'server') continue
    const fact = telemetryMetricFact(record)
    const minute = Math.floor(fact.startedAtMs / metricMinuteMs) * metricMinuteMs
    const bucket = minutes.get(minute)
    if (bucket) bucket.push(fact)
    else minutes.set(minute, [fact])
    bytes += fact.key.length * 2 + 128
  }
  return { minutes, bytes }
}
