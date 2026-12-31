// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MetricHistogramPoint, MetricPoint } from '../../contracts/metrics.js'
import { metricControlLabelKeys, metricHistogramBounds, metricLabelKeys, metricRemotePrefix, metricReservedRemoteNames, metricSnapshotSeriesLimit } from './limits.js'

type Json = Record<string, unknown>
const labelKeys = new Set<string>(metricLabelKeys)
const metricNamePattern = /^[a-z][a-z0-9_]{0,127}$/
const componentNamePattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const maxDataPoints = 100

function object(value: unknown, name: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid OTLP metrics ${name}`)
  return value as Json
}

function list(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`invalid OTLP metrics ${name}`)
  return value
}

function resourceAttributeValue(value: unknown): string {
  const item = object(value, 'resource attribute value')
  if (typeof item.stringValue === 'string' && item.stringValue.length <= 256) return item.stringValue
  if (typeof item.intValue === 'string' && /^-?\d+$/.test(item.intValue)) return item.intValue
  if (typeof item.intValue === 'number' && Number.isSafeInteger(item.intValue)) return String(item.intValue)
  throw new Error('invalid OTLP metrics resource attribute value')
}

function resourceAttributes(value: unknown): Record<string, string> {
  const output: Record<string, string> = {}
  for (const raw of list(value, 'resource attributes', 32)) {
    const entry = object(raw, 'resource attribute')
    if (typeof entry.key !== 'string' || !entry.key || entry.key.length > 128) throw new Error('invalid OTLP metrics resource attribute key')
    output[entry.key] = resourceAttributeValue(entry.value)
  }
  return output
}

function labelAttributes(value: unknown): Record<string, string> {
  const output: Record<string, string> = {}
  for (const raw of list(value, 'data point attributes', 8)) {
    const entry = object(raw, 'data point attribute')
    const key = entry.key
    if (typeof key !== 'string' || !labelKeys.has(key) || metricControlLabelKeys.has(key)) throw new Error('invalid OTLP metrics label key')
    const item = object(entry.value, 'label value')
    if (typeof item.stringValue !== 'string' || item.stringValue.length > 128) throw new Error('invalid OTLP metrics label value')
    output[key] = item.stringValue
  }
  return output
}

function numericValue(point: Json): number {
  if (point.asInt !== undefined) {
    const text = String(point.asInt)
    if (!/^-?\d+$/.test(text)) throw new Error('invalid OTLP metrics int value')
    const parsed = Number(text)
    if (!Number.isSafeInteger(parsed)) throw new Error('invalid OTLP metrics int value')
    return parsed
  }
  if (typeof point.asDouble === 'number' && Number.isFinite(point.asDouble)) return point.asDouble
  throw new Error('missing OTLP metrics data point value')
}

function integerValue(value: unknown, name: string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid OTLP metrics ${name}`)
    return value
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error(`invalid OTLP metrics ${name}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) throw new Error(`invalid OTLP metrics ${name}`)
  return parsed
}

function checkedHistogram(point: MetricHistogramPoint): void {
  if (typeof point.name !== 'string' || !metricNamePattern.test(point.name)) throw new Error('invalid metrics series name')
  if (!Number.isSafeInteger(point.count) || point.count < 0 || !Number.isFinite(point.sum) || point.sum < 0) throw new Error('invalid metrics histogram')
  if (point.bounds.length !== metricHistogramBounds.length || point.buckets.length !== metricHistogramBounds.length) throw new Error('invalid metrics histogram')
  for (let index = 0; index < point.bounds.length; index++) {
    if (point.bounds[index] !== metricHistogramBounds[index]) throw new Error('invalid metrics histogram')
    const bucket = point.buckets[index]!
    if (!Number.isSafeInteger(bucket) || bucket < 0 || bucket > point.count || (index > 0 && bucket < point.buckets[index - 1]!)) {
      throw new Error('invalid metrics histogram')
    }
  }
}

const metricAttributes = (labels: Record<string, string>) =>
  Object.entries(labels).map(([key, value]) => ({ key, value: { stringValue: value } }))

export function encodeOtlpMetrics(input: { componentId: string; version?: string; series: readonly MetricPoint[]; histograms?: readonly MetricHistogramPoint[] }): unknown {
  if (!componentNamePattern.test(input.componentId)) throw new Error('invalid metrics component id')
  const histograms = input.histograms ?? []
  if (input.series.length + histograms.length > metricSnapshotSeriesLimit) throw new Error('metrics series exceed snapshot limit')
  const metrics: Record<string, unknown>[] = input.series.map(point => {
    if (typeof point.name !== 'string' || !metricNamePattern.test(point.name)) throw new Error('invalid metrics series name')
    if (!Number.isFinite(point.value)) throw new Error('invalid metrics series value')
    const numeric = Number.isInteger(point.value) && Math.abs(point.value) <= Number.MAX_SAFE_INTEGER
      ? { asInt: String(point.value) } : { asDouble: point.value }
    const dataPoint = { ...numeric, attributes: metricAttributes(point.labels) }
    return point.type === 'counter'
      ? { name: point.name, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [dataPoint] } }
      : { name: point.name, gauge: { dataPoints: [dataPoint] } }
  })
  for (const point of histograms) {
    checkedHistogram(point)
    const bucketCounts: number[] = []
    for (let index = 0; index < point.buckets.length; index++) {
      bucketCounts.push(point.buckets[index]! - (index > 0 ? point.buckets[index - 1]! : 0))
    }
    bucketCounts.push(point.count - (point.buckets.at(-1) ?? 0))
    metrics.push({
      name: point.name,
      histogram: {
        aggregationTemporality: 2,
        dataPoints: [{
          attributes: metricAttributes(point.labels),
          count: String(point.count),
          sum: point.sum,
          bucketCounts: bucketCounts.map(String),
          explicitBounds: [...point.bounds],
        }],
      },
    })
  }
  const attributes = [
    { key: 'service.name', value: { stringValue: input.componentId } },
    ...(input.version ? [{ key: 'service.version', value: { stringValue: input.version } }] : []),
    { key: 'icode.schema.version', value: { intValue: '1' } },
  ]
  return { resourceMetrics: [{ resource: { attributes }, scopeMetrics: [{ metrics }] }] }
}

export function decodeOtlpMetrics(payload: unknown): { componentId: string; series: MetricPoint[]; histograms: MetricHistogramPoint[] } {
  const root = object(payload, 'request')
  const resources = list(root.resourceMetrics, 'resourceMetrics', 4)
  if (resources.length === 0) throw new Error('empty OTLP metrics batch')
  const series: MetricPoint[] = []
  const histograms: MetricHistogramPoint[] = []
  const types = new Map<string, 'counter' | 'gauge' | 'histogram'>()
  const seen = new Set<string>()
  let points = 0
  let componentId: string | undefined
  for (const rawResource of resources) {
    const resource = object(rawResource, 'resourceMetrics')
    const attributes = resourceAttributes(object(resource.resource, 'resource').attributes)
    if (attributes['icode.schema.version'] !== '1') throw new Error('unsupported OTLP metrics schema')
    const name = attributes['service.name']
    if (typeof name !== 'string' || !componentNamePattern.test(name)) throw new Error('invalid OTLP metrics service.name')
    if (componentId !== undefined && componentId !== name) throw new Error('OTLP metrics batch mixes components')
    componentId = name
    for (const rawScope of list(resource.scopeMetrics, 'scopeMetrics', 8)) {
      const scope = object(rawScope, 'scopeMetrics')
      for (const rawMetric of list(scope.metrics, 'metrics', metricSnapshotSeriesLimit)) {
        const metric = object(rawMetric, 'metric')
        if (typeof metric.name !== 'string' || !metricNamePattern.test(metric.name)) throw new Error('invalid OTLP metrics name')
        if (!metric.name.startsWith(metricRemotePrefix)) throw new Error('invalid OTLP metrics name')
        if (metricReservedRemoteNames.has(metric.name)) throw new Error('reserved OTLP metrics name')
        const gauge = metric.gauge === undefined ? undefined : object(metric.gauge, 'gauge')
        const sum = metric.sum === undefined ? undefined : object(metric.sum, 'sum')
        const histogram = metric.histogram === undefined ? undefined : object(metric.histogram, 'histogram')
        if ([gauge, sum, histogram].filter(item => item !== undefined).length !== 1) throw new Error('unsupported OTLP metrics type')
        if (histogram !== undefined) {
          if (histogram.aggregationTemporality !== 2) throw new Error('only cumulative histograms are accepted')
          const type = types.get(metric.name)
          if (type !== undefined && type !== 'histogram') throw new Error('OTLP metrics name mixes types')
          types.set(metric.name, 'histogram')
          const dataPoints = list(histogram.dataPoints, 'dataPoints', maxDataPoints)
          if (!dataPoints.length) throw new Error('empty OTLP metrics data points')
          points += dataPoints.length
          if (points > maxDataPoints) throw new Error('OTLP metrics batch exceeds data point limit')
          for (const rawPoint of dataPoints) {
            const point = object(rawPoint, 'data point')
            const labels = labelAttributes(point.attributes)
            const count = integerValue(point.count, 'histogram count')
            if (typeof point.sum !== 'number' || !Number.isFinite(point.sum) || point.sum < 0) throw new Error('invalid OTLP metrics histogram sum')
            if (!Array.isArray(point.explicitBounds) || point.explicitBounds.length !== metricHistogramBounds.length
              || point.explicitBounds.some((bound, index) => bound !== metricHistogramBounds[index])) {
              throw new Error('invalid OTLP metrics histogram bounds')
            }
            if (!Array.isArray(point.bucketCounts) || point.bucketCounts.length !== metricHistogramBounds.length + 1) {
              throw new Error('invalid OTLP metrics histogram buckets')
            }
            const bucketCounts = point.bucketCounts.map(value => integerValue(value, 'histogram bucket count'))
            if (bucketCounts.reduce((total, value) => total + value, 0) !== count) throw new Error('invalid OTLP metrics histogram buckets')
            const buckets: number[] = []
            let cumulative = 0
            for (let index = 0; index < metricHistogramBounds.length; index++) {
              cumulative += bucketCounts[index]!
              buckets.push(cumulative)
            }
            const key = `${metric.name}\0${Object.keys(labels).sort().map(name => `${name}=${labels[name]}`).join(',')}`
            if (seen.has(key)) throw new Error('duplicate OTLP metrics series')
            seen.add(key)
            histograms.push({ name: metric.name, labels, bounds: metricHistogramBounds, buckets, sum: point.sum, count })
          }
          continue
        }
        if (sum !== undefined && (sum.aggregationTemporality !== 2 || sum.isMonotonic !== true)) {
          throw new Error('only cumulative monotonic sums are accepted')
        }
        const type = sum === undefined ? 'gauge' : 'counter'
        const known = types.get(metric.name)
        if (known !== undefined && known !== type) throw new Error('OTLP metrics name mixes types')
        types.set(metric.name, type)
        const dataPoints = list((gauge ?? sum)!.dataPoints, 'dataPoints', maxDataPoints)
        if (!dataPoints.length) throw new Error('empty OTLP metrics data points')
        points += dataPoints.length
        if (points > maxDataPoints) throw new Error('OTLP metrics batch exceeds data point limit')
        for (const rawPoint of dataPoints) {
          const point = object(rawPoint, 'data point')
          const value = numericValue(point)
          if (sum !== undefined && value < 0) throw new Error('negative OTLP metrics counter value')
          const labels = labelAttributes(point.attributes)
          const key = `${metric.name}\0${Object.keys(labels).sort().map(name => `${name}=${labels[name]}`).join(',')}`
          if (seen.has(key)) throw new Error('duplicate OTLP metrics series')
          seen.add(key)
          series.push({ name: metric.name, type, labels, value })
        }
      }
    }
  }
  return { componentId: componentId!, series, histograms }
}
