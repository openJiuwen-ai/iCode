// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type MetricLabelKey =
  | 'component'
  | 'operation'
  | 'terminal'
  | 'method'
  | 'route'
  | 'outcome'
  | 'reason'
  | 'priority'
  | 'node'
  | 'state'

export type MetricLabels = Partial<Record<MetricLabelKey, string>>

export type MetricPointType = 'counter' | 'gauge'

export interface MetricPoint {
  name: string
  type: MetricPointType
  labels: Record<string, string>
  value: number
}

export interface MetricHistogramPoint {
  name: string
  labels: Record<string, string>
  bounds: readonly number[]
  buckets: readonly number[]
  sum: number
  count: number
}

export interface MetricSnapshot {
  series: MetricPoint[]
  histograms: MetricHistogramPoint[]
}

export interface NodeMetricsInput {
  telemetry?: import('./evidence.js').TelemetryHealth
  runtime?: import('./evidence.js').ProcessRuntimeHealth
  pluginDatabase?: {
    pools: number
    total: number
    idle: number
    waiting: number
    sessions: number
    inFlight: number
    slowQueries: number
    queryErrors: number
    slotRejections: number
    maxQueryMs: number
  }
}
