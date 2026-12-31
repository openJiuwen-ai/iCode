// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface DiagnosisWindow {
  since: string
  until: string
}

export interface DiagnosisScope extends DiagnosisWindow {
  componentId?: string
  issueComponentId?: string
  traceId?: string
  showTrace?: true
  showLogs?: true
}

export function parseDiagnosisScope(params: URLSearchParams): DiagnosisScope | undefined {
  const since = params.get('since')
  const until = params.get('until')
  const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
  if (!since || !until || !instant.test(since) || !instant.test(until) || !(Date.parse(until) > Date.parse(since))) return undefined
  const componentId = params.get('componentId')?.trim()
  const issueComponentId = params.get('issueComponentId')?.trim()
  const traceId = params.get('traceId')?.toLowerCase()
  if (traceId !== undefined && !/^[0-9a-f]{32}$/.test(traceId)) return undefined
  if (params.get('logs') === '1' && !traceId) return undefined
  return {
    since, until,
    ...(componentId ? { componentId } : issueComponentId ? { issueComponentId } : {}),
    ...(params.get('trace') === '1' || traceId ? { showTrace: true } : {}),
    ...(traceId ? { traceId, ...(params.get('logs') === '1' ? { showLogs: true } : {}) } : {}),
  }
}

export function encodeDiagnosisScope(scope: DiagnosisScope): string {
  const params = new URLSearchParams()
  params.set('since', scope.since)
  params.set('until', scope.until)
  if (scope.componentId) params.set('componentId', scope.componentId)
  if (scope.issueComponentId && !scope.componentId) params.set('issueComponentId', scope.issueComponentId)
  if (scope.traceId) params.set('traceId', scope.traceId)
  if (scope.showTrace && !scope.traceId) params.set('trace', '1')
  if (scope.traceId && scope.showLogs) params.set('logs', '1')
  return params.toString()
}

export type TraceRangeKey = '1m' | '15m' | '1h' | '6h' | '24h'
export const traceRangeOptions: Array<{ value: TraceRangeKey; label: string }> = [
  { value: '1m', label: '1 分钟' }, { value: '15m', label: '15 分钟' }, { value: '1h', label: '1 小时' },
  { value: '6h', label: '6 小时' }, { value: '24h', label: '24 小时' },
]
const traceRangeMs: Record<TraceRangeKey, number> = { '1m': 60_000, '15m': 900_000, '1h': 3_600_000, '6h': 21_600_000, '24h': 86_400_000 }
export const traceWindowFor = (range: TraceRangeKey, now = Date.now()): DiagnosisWindow => ({
  since: new Date(now - traceRangeMs[range]).toISOString(), until: new Date(now).toISOString(),
})
export const traceRangeFor = (window: DiagnosisWindow) =>
  traceRangeOptions.find(({ value }) => traceRangeMs[value] === Date.parse(window.until) - Date.parse(window.since))?.value

export const traceWindowLabel = (window: DiagnosisWindow) => {
  const iso = (value: string) => new Date(value).toISOString()
  return `${iso(window.since)} → ${iso(window.until)}（UTC）`
}
