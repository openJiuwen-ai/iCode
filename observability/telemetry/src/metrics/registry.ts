// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MetricHistogramPoint, MetricLabels, MetricPoint, MetricSnapshot } from '../../contracts/metrics.js'
import { metricHistogramBounds, metricLabelKeys, metricPrefix, metricSeriesLimit } from './limits.js'

const labelKeys = new Set<string>(metricLabelKeys)
const orderedLabelKeys = [...labelKeys].sort()
const metricNamePattern = /^[a-z][a-z0-9_]{0,127}$/

interface SeriesRecord { name: string; type: 'counter' | 'gauge'; labels: Record<string, string>; value: number }
interface HistogramRecord { name: string; labels: Record<string, string>; bounds: readonly number[]; counts: number[]; count: number; sum: number }

export interface MetricsRegistry {
  counter(name: string, labels?: MetricLabels, value?: number): void
  histogram(name: string, labels: MetricLabels | undefined, seconds: number): void
  provider(read: () => MetricPoint[]): void
  snapshot(): MetricSnapshot
}

function checkedName(name: string): void {
  if (typeof name !== 'string' || !name.startsWith(metricPrefix) || !metricNamePattern.test(name)) {
    throw new Error(`invalid metric name: ${String(name)}`)
  }
}

function labelRecord(labels: MetricLabels | undefined): Record<string, string> {
  const output: Record<string, string> = {}
  if (!labels) return output
  for (const key of Object.keys(labels)) {
    const value = labels[key as keyof MetricLabels]
    if (value === undefined) continue
    if (!labelKeys.has(key)) throw new Error(`invalid metric label: ${key}`)
    output[key] = String(value).slice(0, 128)
  }
  return output
}

function seriesKey(name: string, labels: Record<string, string>): string {
  let result = name + '\0'
  let separator = ''
  for (const key of orderedLabelKeys) {
    if (!Object.hasOwn(labels, key)) continue
    result += separator + key + '=' + labels[key]
    separator = ','
  }
  return result
}

export function createMetricsRegistry(options: { seriesLimit?: number } = {}): MetricsRegistry {
  const seriesLimit = options.seriesLimit ?? metricSeriesLimit
  if (!Number.isSafeInteger(seriesLimit) || seriesLimit < 1) throw new Error('invalid metric series limit')
  const series = new Map<string, SeriesRecord>()
  const histograms = new Map<string, HistogramRecord>()
  const providers: Array<() => MetricPoint[]> = []
  let cardinalityDropped = 0
  const seriesCount = () => series.size + histograms.size

  const counter = (name: string, labels?: MetricLabels, value = 1) => {
    checkedName(name)
    if (!Number.isFinite(value) || value < 0) throw new Error('metric counter value must be finite and non-negative')
    const checked = labelRecord(labels)
    const key = seriesKey(name, checked)
    const existing = series.get(key)
    if (existing) {
      if (existing.type !== 'counter') throw new Error('metric type mismatch')
      existing.value += value
      return
    }
    if (seriesCount() >= seriesLimit) {
      cardinalityDropped++
      return
    }
    series.set(key, { name, type: 'counter', labels: checked, value })
  }

  const histogram = (name: string, labels: MetricLabels | undefined, seconds: number) => {
    checkedName(name)
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error('metric duration must be finite and non-negative')
    const checked = labelRecord(labels)
    const key = seriesKey(name, checked)
    let record = histograms.get(key)
    if (!record) {
      if (seriesCount() >= seriesLimit) {
        cardinalityDropped++
        return
      }
      record = { name, labels: checked, bounds: metricHistogramBounds, counts: metricHistogramBounds.map(() => 0), count: 0, sum: 0 }
      histograms.set(key, record)
    }
    record.count += 1
    record.sum += seconds
    for (let index = 0; index < record.bounds.length; index++) {
      if (seconds <= record.bounds[index]!) record.counts[index]! += 1
    }
  }

  const provider = (read: () => MetricPoint[]) => {
    if (typeof read !== 'function') throw new Error('metric provider must be a function')
    providers.push(read)
  }

  const snapshot = (): MetricSnapshot => {
    const merged = new Map<string, SeriesRecord>()
    for (const [key, record] of series) merged.set(key, { ...record, labels: { ...record.labels } })
    for (const read of providers) {
      for (const point of read()) {
        checkedName(point.name)
        if (point.type !== 'counter' && point.type !== 'gauge') throw new Error('invalid metric point type')
        if (!Number.isFinite(point.value)) throw new Error('metric value must be finite')
        const checked = labelRecord(point.labels)
        const key = seriesKey(point.name, checked)
        const existing = merged.get(key)
        if (existing) {
          if (existing.type !== point.type) throw new Error('metric type mismatch')
          existing.value += point.value
          continue
        }
        merged.set(key, { name: point.name, type: point.type, labels: checked, value: point.value })
      }
    }
    const points: MetricPoint[] = [...merged.values()].map(record => ({ name: record.name, type: record.type, labels: { ...record.labels }, value: record.value }))
    points.push({ name: `${metricPrefix}metrics_series`, type: 'gauge', labels: {}, value: merged.size + histograms.size })
    points.push({ name: `${metricPrefix}metrics_series_dropped_total`, type: 'counter', labels: { reason: 'cardinality' }, value: cardinalityDropped })
    const histogramPoints: MetricHistogramPoint[] = [...histograms.values()].map(record => ({
      name: record.name, labels: { ...record.labels }, bounds: record.bounds, buckets: [...record.counts], sum: record.sum, count: record.count,
    }))
    return { series: points, histograms: histogramPoints }
  }

  return { counter, histogram, provider, snapshot }
}
