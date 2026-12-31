// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryExportResult, TelemetryQueryResult, TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { telemetryRecordIdentity } from '../../../../../observability/telemetry/contracts/evidence.js'

export interface TraceGroup {
  traceId: string
  spans: TelemetryRecord[]
  startedAt: string
  endedAt: string
  errorCount: number
  orphan: boolean
}

export interface EvidenceContext {
  kind: 'ready' | 'empty' | 'unavailable'
  nodes: Array<{ id: string; hostname: string }>
  missing: string[]
  group?: { id: string }
}

export interface TraceSpanRow {
  span: TelemetryRecord
  depth: number
  orphan: boolean
}
export interface MergedTelemetry {
  traceCoverage?: string
  records: TelemetryRecord[]
  truncated: boolean
  observedAt?: string
  limit: number
}
export function mergeTelemetry(results: TelemetryQueryResult[]): MergedTelemetry {
  const unique = new Map<string, TelemetryRecord>()
  for (const record of results.flatMap(result => result.records)) unique.set(telemetryRecordIdentity(record), record)
  const observed = results.map(result => result.observedAt).filter(Boolean).sort()
  return {
    records: [...unique.values()],
    traceCoverage: results[0]?.traceCoverage?.reason,
    truncated: results.some(result => result.truncated),
    ...(observed.length ? { observedAt: observed[0] } : {}),
    limit: Math.max(0, ...results.map(result => result.limit)),
  }
}

export function groupTraces(records: TelemetryRecord[]): TraceGroup[] {
  const groups = new Map<string, TelemetryRecord[]>()
  for (const record of records) groups.set(record.traceId, [...(groups.get(record.traceId) ?? []), record])
  return [...groups.entries()].map(([traceId, spans]) => {
    spans.sort((left, right) => left.startedAt.localeCompare(right.startedAt))
    const ids = new Set(spans.map(span => span.spanId))
    return {
      traceId, spans, startedAt: spans[0]!.startedAt,
      endedAt: spans.map(span => span.endedAt).sort().at(-1) ?? spans[0]!.endedAt,
      errorCount: spans.filter(span => span.status === 'error').length,
      orphan: spans.some(span => Boolean(span.parentSpanId && !ids.has(span.parentSpanId))),
    }
  }).sort((left, right) => right.startedAt.localeCompare(left.startedAt))
}

export function spanRows(group: TraceGroup): TraceSpanRow[] {
  const byId = new Map(group.spans.filter(span => !span.kind || span.kind === 'span').map(span => [span.spanId, span]))
  const depth = (span: TelemetryRecord, seen: Set<string>): { depth: number; orphan: boolean } => {
    if (!span.parentSpanId) return { depth: 0, orphan: false }
    const parent = byId.get(span.parentSpanId)
    if (!parent || seen.has(parent.spanId)) return { depth: 0, orphan: true }
    const next = depth(parent, new Set([...seen, parent.spanId]))
    return { depth: Math.min(10, next.depth + 1), orphan: next.orphan }
  }
  return group.spans.map(span => ({ span, ...depth(span, new Set([span.spanId])) }))
}

export function traceSummary(group: TraceGroup) {
  return {
    traceId: group.traceId,
    spans: group.spans.length,
    errors: group.errorCount,
    nodes: new Set(group.spans.map(span => span.nodeId)).size,
    orphan: group.orphan,
  }
}

const fileStamp = (value: string): string => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '') : value.replace(/[^0-9TZ]/g, '')
}

export function telemetryExportFile(result: TelemetryExportResult): { fileName: string; content: string } {
  const scope = result.scope.nodeId ?? result.scope.traceId ?? 'fleet'
  return {
    fileName: `telemetry-${scope}-${fileStamp(result.windowStart)}-${fileStamp(result.windowEnd)}${result.truncated ? '-truncated' : ''}.json`,
    content: JSON.stringify(result, null, 2),
  }
}
