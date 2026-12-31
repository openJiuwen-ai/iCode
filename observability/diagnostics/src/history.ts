// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BusinessAnalysis } from '../contracts/feature-analysis.js'
import type { FeatureOutcome } from '../contracts/feature-summary.js'
import type {
  FeatureHistoryDurationSummary, FeatureHistoryOutcomeCounts, FeatureHistoryResolution,
  FeatureHistoryRow, FeatureVersionQualityRow,
} from '../contracts/history.js'

export const historyBucketMs: Record<FeatureHistoryResolution, number> = {
  '5m': 5 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
}

export const historyDurationRatio = 1.02
export const historyDurationBinLimit = 1_024
const historyDurationLogStep = Math.log(historyDurationRatio)
export const maxHistoryDurationMs = 7 * 24 * 60 * 60 * 1000
const safeDurationAdd = (left: number, right: number) => Math.min(Number.MAX_SAFE_INTEGER, left + right)

export const historyFeatureOutcomes: readonly FeatureOutcome[] = ['completed', 'failed', 'recovered', 'pending', 'unmatched']

export interface StoredFeatureHistoryRow {
  bucketStart: number
  featureId: string
  componentId: string
  version: string
  observed: number
  completed: number
  failed: number
  recovered: number
  pending: number
  unmatched: number
  durationSum: number
  durationMax: number
  durationCount: number
  durationCounts: Array<[number, number]>
}

export interface FeatureHistoryContribution {
  bucketStart: number
  featureId: string
  componentId: string
  version: string
  outcome: FeatureOutcome
  durationMs: number
}

export const historyDimensionKey = (featureId: string, componentId: string, version: string) =>
  `${featureId}\u0000${componentId}\u0000${version}`

export const historyBucketStart = (value: number | string, resolution: FeatureHistoryResolution) => {
  const ms = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(ms)) return undefined
  const width = historyBucketMs[resolution]
  return Math.floor(ms / width) * width
}

export const historyDurationBin = (durationMs: number) => {
  const value = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0
  if (value <= 1) return 0
  return Math.min(historyDurationBinLimit, Math.ceil(Math.log(value) / historyDurationLogStep))
}

export const historyDurationBinBound = (index: number) => Math.pow(historyDurationRatio, Math.min(historyDurationBinLimit, Math.max(0, index)))

export const featureHistoryEvidenceFor = (
  bucketStart: number,
  bucketEnd: number,
  rawOldestMs: number | null,
): FeatureHistoryRow['evidence'] => {
  if (rawOldestMs === null || !Number.isFinite(rawOldestMs)) return 'unknown'
  if (bucketEnd <= rawOldestMs) return 'historical-only'
  if (bucketStart < rawOldestMs) return 'partial'
  return 'retained'
}

export function emptyStoredHistoryRow(bucketStart: number, featureId: string, componentId: string, version: string): StoredFeatureHistoryRow {
  return {
    bucketStart, featureId, componentId, version,
    observed: 0, completed: 0, failed: 0, recovered: 0, pending: 0, unmatched: 0,
    durationSum: 0, durationMax: 0, durationCount: 0,
    durationCounts: [],
  }
}

const addDurationBin = (counts: Array<[number, number]>, index: number, count: number) => {
  const existing = counts.find(item => item[0] === index)
  if (existing) {
    existing[1] += count
    if (existing[1] === 0) counts.splice(counts.indexOf(existing), 1)
  } else if (count !== 0) {
    counts.push([index, count])
    counts.sort((left, right) => left[0] - right[0])
  }
}

export const historyDurationValue = (durationMs: number) =>
  Number.isFinite(durationMs) ? Math.min(maxHistoryDurationMs, Math.max(0, Math.round(durationMs))) : 0

export function addHistoryContribution(row: StoredFeatureHistoryRow, outcome: FeatureOutcome, durationMs: number) {
  const duration = historyDurationValue(durationMs)
  row.observed++
  row[outcome]++
  row.durationCount++
  row.durationSum = safeDurationAdd(row.durationSum, duration)
  row.durationMax = Math.max(row.durationMax, duration)
  addDurationBin(row.durationCounts, historyDurationBin(duration), 1)
}

export function removeHistoryContribution(row: StoredFeatureHistoryRow, outcome: FeatureOutcome, durationMs: number): boolean {
  const duration = historyDurationValue(durationMs)
  if (row.observed <= 0 || row[outcome] <= 0 || row.durationCount <= 0) return false
  const bin = historyDurationBin(duration)
  const found = row.durationCounts.find(([index]) => index === bin)
  if (!found || found[1] <= 0) return false
  row.observed--
  row[outcome]--
  row.durationCount--
  row.durationSum = Math.max(0, row.durationSum - duration)
  if (found[1] === 1) row.durationCounts = row.durationCounts.filter(([index]) => index !== bin)
  else found[1]--
  if (row.durationCount === 0) {
    row.durationSum = 0
    row.durationMax = 0
    row.durationCounts = []
  } else {
    const highest = row.durationCounts.at(-1)?.[0]
    const upper = highest === undefined ? 0 : Math.ceil(historyDurationBinBound(highest))
    row.durationMax = Math.min(row.durationMax, row.durationSum, upper)
  }
  return true
}

export function mergeStoredHistoryRow(target: StoredFeatureHistoryRow, source: StoredFeatureHistoryRow) {
  target.observed += source.observed
  target.completed += source.completed
  target.failed += source.failed
  target.recovered += source.recovered
  target.pending += source.pending
  target.unmatched += source.unmatched
  target.durationCount += source.durationCount
  target.durationSum = safeDurationAdd(target.durationSum, source.durationSum)
  target.durationMax = Math.max(target.durationMax, source.durationMax)
  for (const [index, count] of source.durationCounts) addDurationBin(target.durationCounts, index, count)
}

export function historyRowDelta(next: StoredFeatureHistoryRow, previous?: StoredFeatureHistoryRow): StoredFeatureHistoryRow {
  if (!previous) return structuredClone(next)
  const counts: Array<[number, number]> = []
  const indices = new Set([...next.durationCounts, ...previous.durationCounts].map(([index]) => index))
  for (const index of indices) {
    const count = (next.durationCounts.find(item => item[0] === index)?.[1] ?? 0) - (previous.durationCounts.find(item => item[0] === index)?.[1] ?? 0)
    if (count !== 0) counts.push([index, count])
  }
  counts.sort((left, right) => left[0] - right[0])
  return {
    ...next,
    observed: next.observed - previous.observed,
    completed: next.completed - previous.completed,
    failed: next.failed - previous.failed,
    recovered: next.recovered - previous.recovered,
    pending: next.pending - previous.pending,
    unmatched: next.unmatched - previous.unmatched,
    durationCount: next.durationCount - previous.durationCount,
    durationSum: next.durationSum - previous.durationSum,
    durationMax: next.durationMax,
    durationCounts: counts,
  }
}

export function applyHistoryRowDelta(target: StoredFeatureHistoryRow, delta: StoredFeatureHistoryRow) {
  target.observed += delta.observed
  target.completed += delta.completed
  target.failed += delta.failed
  target.recovered += delta.recovered
  target.pending += delta.pending
  target.unmatched += delta.unmatched
  target.durationCount += delta.durationCount
  target.durationSum += delta.durationSum
  target.durationMax = Math.max(target.durationMax, delta.durationMax)
  for (const [index, count] of delta.durationCounts) addDurationBin(target.durationCounts, index, count)
  if (target.observed < 0 || target.completed < 0 || target.failed < 0 || target.recovered < 0 || target.pending < 0 || target.unmatched < 0
    || target.durationCount < 0 || target.durationSum < 0 || target.durationCounts.some(([, count]) => count <= 0)) {
    throw new Error('history rollup became negative')
  }
}

export function historyRowOutcomes(row: Pick<StoredFeatureHistoryRow, 'completed' | 'failed' | 'recovered' | 'pending' | 'unmatched'>): FeatureHistoryOutcomeCounts {
  return { completed: row.completed, failed: row.failed, recovered: row.recovered, pending: row.pending, unmatched: row.unmatched }
}

const histogramQuantile = (counts: ReadonlyArray<[number, number]>, total: number, percentile: number, max: number) => {
  if (!total) return 0
  const rank = Math.max(1, Math.ceil(percentile * total))
  let cumulative = 0
  for (const [index, count] of counts) {
    if (cumulative + count >= rank) {
      if (index >= historyDurationBinLimit) return max
      const lower = index === 0 ? 0 : historyDurationBinBound(index - 1)
      const upper = historyDurationBinBound(index)
      const position = (rank - cumulative) / count
      return Math.min(max, Math.max(0, Math.round(lower + (upper - lower) * position)))
    }
    cumulative += count
  }
  return max
}

export function historyDurationSummary(row: Pick<StoredFeatureHistoryRow, 'durationCounts' | 'durationCount' | 'durationSum' | 'durationMax'>): FeatureHistoryDurationSummary | null {
  const samples = row.durationCounts.reduce((sum, [, count]) => sum + count, 0)
  if (!samples || row.durationCount !== samples) return null
  return {
    p50: histogramQuantile(row.durationCounts, samples, 0.5, row.durationMax),
    p95: histogramQuantile(row.durationCounts, samples, 0.95, row.durationMax),
    max: row.durationMax,
    average: Math.round(row.durationSum / samples),
    samples,
  }
}

export function featureHistoryRowMetrics(row: StoredFeatureHistoryRow): Pick<FeatureHistoryRow, 'observed' | 'confirmed' | 'outcomes' | 'completionRate' | 'confirmationRate' | 'durationMs'> {
  const outcomes = historyRowOutcomes(row)
  const confirmed = row.completed + row.failed + row.recovered
  return {
    observed: row.observed,
    confirmed,
    outcomes,
    completionRate: confirmed ? row.completed / confirmed : null,
    confirmationRate: row.observed ? confirmed / row.observed : null,
    durationMs: historyDurationSummary(row),
  }
}

export function featureHistoryDimensionOf(analysis: BusinessAnalysis): Pick<FeatureHistoryContribution, 'featureId' | 'componentId' | 'version'> | undefined {
  const featureId = typeof analysis.featureId === 'string' ? analysis.featureId.trim() : ''
  if (!featureId) return undefined
  const primary = analysis.primaryComponent ?? (analysis.components[0]
    ? { id: analysis.components[0].id, version: analysis.components[0].versions[0] ?? 'unknown' }
    : undefined)
  if (!primary) return undefined
  const dimension = (value: string | undefined) => (typeof value === 'string' ? value.trim() : '') || 'unknown'
  return {
    featureId,
    componentId: dimension(primary.id),
    version: dimension(primary.version),
  }
}

export function featureHistoryContributionFor(analysis: BusinessAnalysis): FeatureHistoryContribution | undefined {
  if (!analysis.featureId) return undefined
  const startedAt = Date.parse(analysis.startedAt)
  const settled = analysis.status === 'completed' || analysis.status === 'failed' || analysis.status === 'recovered'
  const endedAt = Date.parse(settled && analysis.concludedAt ? analysis.concludedAt : analysis.endedAt)
  if (!Number.isFinite(startedAt)) return undefined
  const bucketStart = historyBucketStart(startedAt, '5m')
  const dimension = featureHistoryDimensionOf(analysis)
  if (bucketStart === undefined || !dimension) return undefined
  return {
    bucketStart,
    ...dimension,
    outcome: analysis.status,
    durationMs: Number.isFinite(endedAt) ? historyDurationValue(endedAt - startedAt) : 0,
  }
}

export function featureHistoryContributions(analyses: readonly BusinessAnalysis[]): FeatureHistoryContribution[] {
  const contributions: FeatureHistoryContribution[] = []
  for (const analysis of analyses) {
    if (analysis.rootObserved === false) continue
    const contribution = featureHistoryContributionFor(analysis)
    if (contribution) contributions.push(contribution)
  }
  return contributions
}

export function historyRowsForContributions(contributions: readonly FeatureHistoryContribution[]): Map<number, Map<string, StoredFeatureHistoryRow>> {
  const buckets = new Map<number, Map<string, StoredFeatureHistoryRow>>()
  for (const contribution of contributions) {
    const bucket = buckets.get(contribution.bucketStart) ?? new Map<string, StoredFeatureHistoryRow>()
    const key = historyDimensionKey(contribution.featureId, contribution.componentId, contribution.version)
    const row = bucket.get(key) ?? emptyStoredHistoryRow(contribution.bucketStart, contribution.featureId, contribution.componentId, contribution.version)
    addHistoryContribution(row, contribution.outcome, contribution.durationMs)
    bucket.set(key, row)
    buckets.set(contribution.bucketStart, bucket)
  }
  return buckets
}

export function checkedStoredHistoryRow(value: unknown): StoredFeatureHistoryRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid history row')
  const row = value as Record<string, unknown>
  const counts = ['observed', 'completed', 'failed', 'recovered', 'pending', 'unmatched', 'durationSum', 'durationMax', 'durationCount']
  if (!Number.isSafeInteger(row.bucketStart) || typeof row.featureId !== 'string' || !row.featureId
    || typeof row.componentId !== 'string' || !row.componentId || typeof row.version !== 'string' || !row.version
    || counts.some(field => !Number.isSafeInteger(row[field]) || (row[field] as number) < 0)
    || !Array.isArray(row.durationCounts)) throw new Error('invalid history row')
  const histogram: Array<[number, number]> = []
  for (const item of row.durationCounts) {
    if (!Array.isArray(item) || item.length !== 2 || !Number.isSafeInteger(item[0]) || item[0] < 0 || item[0] > historyDurationBinLimit
      || !Number.isSafeInteger(item[1]) || item[1] < 1) throw new Error('invalid history duration histogram')
    const previous = histogram.at(-1)
    if (previous && previous[0] >= item[0]) throw new Error('invalid history duration histogram order')
    histogram.push([item[0] as number, item[1] as number])
  }
  const result = { ...row, durationCounts: histogram } as unknown as StoredFeatureHistoryRow
  if (result.observed !== result.completed + result.failed + result.recovered + result.pending + result.unmatched
    || result.durationCount !== result.durationCounts.reduce((sum, [, count]) => sum + count, 0)
    || result.durationCount !== result.observed
    || (result.durationCount === 0 ? result.durationSum !== 0 || result.durationMax !== 0 : result.durationMax > result.durationSum)) {
    throw new Error('invalid history row counters')
  }
  return result
}

export function featureVersionQualityRow(row: StoredFeatureHistoryRow, firstObservedAt: string, lastObservedAt: string, evidence: FeatureVersionQualityRow['evidence']): FeatureVersionQualityRow {
  const metrics = featureHistoryRowMetrics(row)
  return {
    featureId: row.featureId,
    componentId: row.componentId,
    version: row.version,
    ...metrics,
    firstObservedAt,
    lastObservedAt,
    evidence,
  }
}
