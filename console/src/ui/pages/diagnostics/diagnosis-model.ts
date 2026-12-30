// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { problemDiagnosisId, type TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

const exactId = /^[0-9a-f]{32}$/i

export function globalDiagnosisId(value: string): string | undefined {
  const id = problemDiagnosisId(value)
  if (id) return id
  const matches = [...value.matchAll(/(?:诊断 ID|请求标识)\s*[：:]\s*([a-f0-9-]+)(?![a-z0-9-])/gi)]
  return matches.length === 1 ? problemDiagnosisId(matches[0]![1]!) : undefined
}

export function diagnosisId(value: string): string | undefined {
  const text = value.trim()
  if (exactId.test(text)) return text.toLowerCase()
  const matches = [...text.matchAll(/诊断 ID[：:]\s*([a-f0-9]{32})(?![a-f0-9])/gi)]
  return matches.length === 1 ? matches[0]![1]!.toLowerCase() : undefined
}

export function observedFailures(records: readonly TelemetryRecord[]): TelemetryRecord[] {
  const spans = records.filter(record => !record.kind || record.kind === 'span')
  const byId = new Map(spans.map(record => [record.spanId, record]))
  const failedSpans = spans.filter(record => record.status === 'error')
  const propagated = new Set<string>()
  for (const record of failedSpans) {
    const visited = new Set([record.spanId])
    const ancestors: string[] = []
    let parent = record.parentSpanId
    while (parent && !visited.has(parent)) {
      visited.add(parent)
      ancestors.push(parent)
      parent = byId.get(parent)?.parentSpanId
    }
    if (!parent) for (const id of ancestors) propagated.add(id)
  }

  const separateEvents = records.filter(record => {
    if (record.kind !== 'event' || record.status !== 'error') return false
    const parent = record.parentSpanId ? byId.get(record.parentSpanId) : undefined
    return record.name !== 'operation.failed' || parent?.status !== 'error'
      || record.error?.type !== parent.error?.type || record.error?.message !== parent.error?.message
  })
  return [...failedSpans.filter(record => !propagated.has(record.spanId)), ...separateEvents]
}
