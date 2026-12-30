// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { MetricLabels } from '../../contracts/metrics.js'
import { metricLabelKeys, metricNodeDynamicSeriesLimit, metricNodeFamilySeriesLimit } from './limits.js'
import type { MetricsRegistry } from './registry.js'

export interface ObserveMetricsRecorder {
  readonly component: string
  counter(name: string, labels: MetricLabels, value?: number): void
  histogram(name: string, labels: MetricLabels, seconds: number): void
}

export type ObserveMetricsScope = 'local' | 'node'

const recorders = new WeakMap<ObserveService, ObserveMetricsRecorder>()
const allowedLabelKeys: ReadonlySet<string> = new Set(metricLabelKeys)

export function observeMetrics(observe: ObserveService | undefined): ObserveMetricsRecorder | undefined {
  return observe === undefined ? undefined : recorders.get(observe)
}

const nodeMetricNames: Readonly<Record<string, string>> = {
  icode_operation_total: 'icode_node_operation_total',
  icode_operation_duration_seconds: 'icode_node_operation_duration_seconds',
  icode_http_requests_total: 'icode_node_http_requests_total',
  icode_http_request_duration_seconds: 'icode_node_http_request_duration_seconds',
}

export function createObserveMetrics(registry: MetricsRegistry, component: string, onInvalid: () => void, scope: ObserveMetricsScope = 'local'): ObserveMetricsRecorder {
  const guarded = (work: () => void) => {
    try { work() } catch { onInvalid() }
  }
  const admittedByFamily = new Map<string, Set<string>>()
  let admittedTotal = 0
  let dropped = 0
  if (scope === 'node') {
    registry.provider(() => [
      { name: 'icode_node_metrics_series_dropped_total', type: 'counter', labels: { reason: 'cardinality' }, value: dropped },
    ])
  }
  const metricName = (name: string) => {
    if (scope === 'local') return name
    const mapped = nodeMetricNames[name]
    if (mapped === undefined) throw new Error(`metric is not node-scoped: ${name}`)
    return mapped
  }
  const metricLabels = (labels: MetricLabels): MetricLabels => {
    const checked: MetricLabels = {}
    for (const [key, value] of Object.entries(labels)) {
      if (value === undefined || key === 'component') continue
      if (!allowedLabelKeys.has(key)) throw new Error(`invalid metric label: ${key}`)
      checked[key as keyof MetricLabels] = String(value).slice(0, 128)
    }
    if (scope === 'local') checked.component = component
    return checked
  }
  const admit = (name: string, labels: MetricLabels): boolean => {
    if (scope === 'local') return true
    const family = admittedByFamily.get(name) ?? new Set<string>()
    const key = Object.keys(labels).sort().map(label => `${label}=${labels[label as keyof MetricLabels]}`).join(',')
    if (family.has(key)) return true
    if (admittedTotal >= metricNodeDynamicSeriesLimit || family.size >= metricNodeFamilySeriesLimit) {
      dropped++
      return false
    }
    family.add(key)
    admittedByFamily.set(name, family)
    admittedTotal++
    return true
  }
  return {
    component,
    counter: (name, labels, value = 1) => guarded(() => {
      const target = metricName(name)
      const checked = metricLabels(labels)
      if (!Number.isFinite(value) || value < 0) throw new Error('metric counter value must be finite and non-negative')
      if (admit(target, checked)) registry.counter(target, checked, value)
    }),
    histogram: (name, labels, seconds) => guarded(() => {
      const target = metricName(name)
      const checked = metricLabels(labels)
      if (!Number.isFinite(seconds) || seconds < 0) throw new Error('metric duration must be finite and non-negative')
      if (admit(target, checked)) registry.histogram(target, checked, seconds)
    }),
  }
}

export function bindObserveMetrics(observe: ObserveService, recorder: ObserveMetricsRecorder): void {
  recorders.set(observe, recorder)
}
