// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MetricHistogramPoint, MetricPoint, MetricSnapshot } from '../../contracts/metrics.js'
import { metricHelp } from './limits.js'

export const prometheusContentType = 'text/plain; version=0.0.4; charset=utf-8'

const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0
const escapeLabelValue = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
const escapeHelp = (value: string) => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
const formatValue = (value: number) => value === Infinity ? '+Inf' : value === -Infinity ? '-Inf' : String(value)
const labelSortKey = (labels: Record<string, string>) => Object.keys(labels).sort(compareText).map(key => `${key}=${labels[key]}`).join(',')
const metricSortKey = (labels: Record<string, string>, extra?: readonly [string, string]) => {
  const entries = [...Object.entries(labels), ...(extra ? [extra] : [])].sort(([left], [right]) => compareText(left, right))
  return entries.map(([key, value]) => `${key}=${value}`).join(',')
}
const labelText = (labels: Record<string, string>, extra?: readonly [string, string]) => {
  if (!extra && Object.keys(labels).length === 0) return ''
  const entries = [...Object.entries(labels), ...(extra ? [extra] : [])].sort(([left], [right]) => compareText(left, right))
  return `{${entries.map(([key, value]) => `${key}="${escapeLabelValue(value)}"`).join(',')}}`
}

export function encodePrometheus(snapshot: MetricSnapshot): string {
  const families = new Map<string, { type: 'counter' | 'gauge' | 'histogram'; lines: string[] }>()
  const family = (name: string, type: 'counter' | 'gauge' | 'histogram') => {
    const existing = families.get(name)
    if (!existing) {
      const created = { type, lines: [] as string[] }
      families.set(name, created)
      return created
    }
    if (existing.type !== type) throw new Error(`metric type mismatch: ${name}`)
    return existing
  }
  const seen = new Set<string>()
  const series = [...snapshot.series].sort((left, right) =>
    compareText(left.name, right.name) || compareText(metricSortKey(left.labels), metricSortKey(right.labels)))
  for (const point of series) {
    if (point.type !== 'counter' && point.type !== 'gauge') throw new Error('invalid metric point type')
    if (!Number.isFinite(point.value)) throw new Error('metric value must be finite')
    const identity = `${point.name}\0${labelSortKey(point.labels)}`
    if (seen.has(identity)) throw new Error(`duplicate metric series: ${point.name}`)
    seen.add(identity)
    family(point.name, point.type).lines.push(`${point.name}${labelText(point.labels)} ${formatValue(point.value)}`)
  }
  const histograms = [...snapshot.histograms].sort((left, right) =>
    compareText(left.name, right.name) || compareText(metricSortKey(left.labels), metricSortKey(right.labels)))
  for (const point of histograms) {
    const identity = `${point.name}\0${labelSortKey(point.labels)}`
    if (seen.has(identity)) throw new Error(`duplicate metric series: ${point.name}`)
    seen.add(identity)
    if (point.buckets.length !== point.bounds.length || !Number.isFinite(point.sum) || !Number.isSafeInteger(point.count) || point.count < 0
      || point.buckets.some((count, index) => !Number.isSafeInteger(count) || count < 0 || count > point.count || (index > 0 && count < point.buckets[index - 1]!))) {
      throw new Error('invalid metric histogram')
    }
    const entry = family(point.name, 'histogram')
    for (let index = 0; index < point.bounds.length; index++) {
      entry.lines.push(`${point.name}_bucket${labelText(point.labels, ['le', String(point.bounds[index])])} ${point.buckets[index]}`)
    }
    entry.lines.push(`${point.name}_bucket${labelText(point.labels, ['le', '+Inf'])} ${point.count}`)
    entry.lines.push(`${point.name}_sum${labelText(point.labels)} ${formatValue(point.sum)}`)
    entry.lines.push(`${point.name}_count${labelText(point.labels)} ${point.count}`)
  }
  const lines: string[] = []
  for (const name of [...families.keys()].sort(compareText)) {
    const entry = families.get(name)!
    const help = metricHelp[name]
    if (help !== undefined) lines.push(`# HELP ${name} ${escapeHelp(help)}`)
    lines.push(`# TYPE ${name} ${entry.type}`)
    lines.push(...entry.lines)
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}

const seriesBytes = (point: MetricPoint) => Buffer.byteLength(`${point.name}${labelText(point.labels)} ${formatValue(point.value)}\n`)
const histogramBytes = (point: MetricHistogramPoint) => {
  let bytes = Buffer.byteLength(`${point.name}_sum${labelText(point.labels)} ${formatValue(point.sum)}\n`)
  bytes += Buffer.byteLength(`${point.name}_count${labelText(point.labels)} ${point.count}\n`)
  bytes += Buffer.byteLength(`${point.name}_bucket${labelText(point.labels, ['le', '+Inf'])} ${point.count}\n`)
  for (let index = 0; index < point.bounds.length; index++) {
    bytes += Buffer.byteLength(`${point.name}_bucket${labelText(point.labels, ['le', String(point.bounds[index])])} ${point.buckets[index]}\n`)
  }
  return bytes
}
const headerBytes = (name: string, type: string) => {
  const help = metricHelp[name]
  return Buffer.byteLength(`${help === undefined ? '' : `# HELP ${name} ${escapeHelp(help)}\n`}# TYPE ${name} ${type}\n`)
}

export interface PrometheusBoundedEncoding {
  text: string
  bytes: number
  droppedSeries: number
  droppedHistograms: number
}

export function encodePrometheusBounded(
  snapshot: MetricSnapshot,
  maxBytes: number,
  budgetSeries: (dropped: number) => readonly MetricPoint[],
): PrometheusBoundedEncoding {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid metrics response budget')
  const series = snapshot.series
  const histograms = snapshot.histograms
  const seriesSizes = series.map(seriesBytes)
  const histogramSizes = histograms.map(histogramBytes)
  const headers = new Map<string, number>()
  for (const point of series) if (!headers.has(point.name)) headers.set(point.name, headerBytes(point.name, point.type))
  for (const point of histograms) if (!headers.has(point.name)) headers.set(point.name, headerBytes(point.name, 'histogram'))
  let overhead = [...headers.values()].reduce((sum, value) => sum + value, 0)
  for (const point of budgetSeries(series.length + histograms.length)) overhead += seriesBytes(point)
  let used = seriesSizes.reduce((sum, value) => sum + value, 0) + histogramSizes.reduce((sum, value) => sum + value, 0)
  let keepSeries = series.length
  let keepHistograms = histograms.length
  while (used + overhead > maxBytes && keepHistograms > 0) {
    keepHistograms -= 1
    used -= histogramSizes[keepHistograms]!
  }
  while (used + overhead > maxBytes && keepSeries > 0) {
    keepSeries -= 1
    used -= seriesSizes[keepSeries]!
  }
  for (;;) {
    const droppedSeries = series.length - keepSeries
    const droppedHistograms = histograms.length - keepHistograms
    const text = encodePrometheus({
      series: [...series.slice(0, keepSeries), ...budgetSeries(droppedSeries + droppedHistograms)],
      histograms: histograms.slice(0, keepHistograms),
    })
    const bytes = Buffer.byteLength(text)
    if (bytes <= maxBytes || (keepSeries === 0 && keepHistograms === 0)) {
      return { text, bytes, droppedSeries, droppedHistograms }
    }
    if (keepHistograms > 0) keepHistograms -= 1
    else keepSeries -= 1
  }
}
