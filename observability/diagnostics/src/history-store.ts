// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  featureHistoryMaxBuckets, featureHistoryResolutions, featureHistoryRetentionMs,
  versionQualityThresholds,
  type FeatureHistoryCompleteness, type FeatureHistoryEvidenceWindow, type FeatureHistoryGap,
  type FeatureHistoryResolution, type FeatureHistoryResult, type FeatureHistoryRow,
  type FeatureVersionQualityResult, type FeatureVersionQualityRow,
  type VersionQualityComparisonResult, type VersionQualityComparisonRow, type VersionQualitySample,
} from '../contracts/history.js'
import {
  checkedStoredHistoryRow, emptyStoredHistoryRow, featureHistoryEvidenceFor,
  featureHistoryRowMetrics, featureVersionQualityRow, historyBucketMs, historyDimensionKey,
  historyFeatureOutcomes, mergeStoredHistoryRow, type StoredFeatureHistoryRow,
} from './history.js'
import type { FeatureOutcome } from '../contracts/feature-summary.js'

const HISTORY_STORE_SCHEMA_VERSION = 1
const maxRecordedGaps = 64
const maxPendingRoots = 4096
const maxRowsPerBucket = 64
const maxBaseHistoryRows = 150_000
const gapReasons = ['read-budget', 'busy', 'observation-unavailable', 'backfill-pending', 'cardinality-limit'] as const
const retentionGraceMs: Record<FeatureHistoryResolution, number> = {
  '5m': historyBucketMs['1h'],
  '1h': historyBucketMs['1d'],
  '1d': historyBucketMs['1d'],
}
const cutoffFor = (resolution: FeatureHistoryResolution, nowMs: number) =>
  nowMs - featureHistoryRetentionMs[resolution] - retentionGraceMs[resolution]
const bucketCeil = (ms: number) => Math.ceil(ms / historyBucketMs['5m']) * historyBucketMs['5m']

export interface StoredFeatureHistoryCoverage {
  rawOldestAt: string | null
  rawNewestAt: string | null
  refreshedAt: string | null
  rawBoundaryLostAt: string | null
  gaps: FeatureHistoryGap[]
}

export interface StoredRoot {
  identity: string
  bucketStart: number
  pending: boolean
  evidenceEndedAt?: number
  concludedAt?: number
  rootKey?: string
  startedAt?: number
  outcome?: FeatureOutcome
  featureId?: string
  componentId?: string
  version?: string
}

export interface StoredHistoryInterval {
  start: number
  end: number
}

export interface StoredFeatureHistoryState {
  schemaVersion: 1
  updatedAt: string
  coverage: StoredFeatureHistoryCoverage
  pendingRoots: StoredRoot[]
  indexedRanges?: StoredHistoryInterval[]
  rootsEvictedThrough?: number
  tiers: Record<FeatureHistoryResolution, StoredFeatureHistoryRow[]>
}

const iso = (ms: number | null) => ms === null || !Number.isFinite(ms) ? null : new Date(ms).toISOString()

const emptyState = (nowMs: number): StoredFeatureHistoryState => ({
  schemaVersion: HISTORY_STORE_SCHEMA_VERSION,
  updatedAt: new Date(nowMs).toISOString(),
  coverage: { rawOldestAt: null, rawNewestAt: null, refreshedAt: null, rawBoundaryLostAt: null, gaps: [] },
  pendingRoots: [],
  indexedRanges: [],
  tiers: { '5m': [], '1h': [], '1d': [] },
})

export function checkedHistoryState(value: unknown): StoredFeatureHistoryState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid history store')
  const raw = value as Record<string, unknown>
  if (raw.schemaVersion !== HISTORY_STORE_SCHEMA_VERSION || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) {
    throw new Error('invalid history store')
  }
  const coverage = raw.coverage as Record<string, unknown> | undefined
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)
    || !optionalInstantString(coverage.rawOldestAt) || !optionalInstantString(coverage.rawNewestAt) || !optionalInstantString(coverage.refreshedAt)
    || !optionalInstantString(coverage.rawBoundaryLostAt) || !Array.isArray(coverage.gaps)) throw new Error('invalid history coverage')
  const gaps: FeatureHistoryGap[] = coverage.gaps.map(gap => checkedGap(gap))
  if (gaps.length > maxRecordedGaps) throw new Error('invalid history coverage gaps')
  const pendingRoots = checkedPendingRoots(raw.pendingRoots)
  const indexedRanges = checkedIndexedRanges(raw.indexedRanges)
  const rootsEvictedThrough = checkedRootsEvictedThrough(raw.rootsEvictedThrough)
  const tiers = raw.tiers as Record<string, unknown> | undefined
  if (!tiers || typeof tiers !== 'object' || Array.isArray(tiers)) throw new Error('invalid history tiers')
  const checkedTiers = {} as Record<FeatureHistoryResolution, StoredFeatureHistoryRow[]>
  for (const resolution of featureHistoryResolutions) {
    const rows = tiers[resolution]
    if (!Array.isArray(rows)) throw new Error('invalid history tier')
    const width = historyBucketMs[resolution]
    const seen = new Set<string>()
    checkedTiers[resolution] = rows.map(row => {
      const checked = checkedStoredHistoryRow(row)
      if (checked.bucketStart % width !== 0) throw new Error('invalid history bucket alignment')
      const key = `${checked.bucketStart}\u0000${historyDimensionKey(checked.featureId, checked.componentId, checked.version)}`
      if (seen.has(key)) throw new Error('duplicate history row')
      seen.add(key)
      return checked
    })
  }
  return {
    schemaVersion: HISTORY_STORE_SCHEMA_VERSION,
    updatedAt: raw.updatedAt,
    coverage: {
      rawOldestAt: coverage.rawOldestAt as string | null,
      rawNewestAt: coverage.rawNewestAt as string | null,
      refreshedAt: coverage.refreshedAt as string | null,
      rawBoundaryLostAt: (coverage.rawBoundaryLostAt ?? null) as string | null,
      gaps,
    },
    pendingRoots,
    indexedRanges,
    ...(rootsEvictedThrough === undefined ? {} : { rootsEvictedThrough }),
    tiers: checkedTiers,
  }
}

function checkedIndexedRanges(value: unknown): StoredHistoryInterval[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxRecordedGaps) throw new Error('invalid history index ranges')
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid history index range')
    const range = entry as Record<string, unknown>
    if (typeof range.start !== 'number' || !Number.isSafeInteger(range.start) || range.start % historyBucketMs['5m'] !== 0
      || typeof range.end !== 'number' || !Number.isSafeInteger(range.end) || range.end % historyBucketMs['5m'] !== 0
      || range.start >= range.end) throw new Error('invalid history index range')
    return { start: range.start, end: range.end }
  })
}

function checkedRootsEvictedThrough(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value % historyBucketMs['5m'] !== 0) {
    throw new Error('invalid history root eviction bound')
  }
  return value
}

function checkedPendingRoot(entry: unknown, seen?: Set<string>): StoredRoot {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid history pending root')
  const root = entry as Record<string, unknown>
  if (typeof root.identity !== 'string' || !root.identity || seen?.has(root.identity)
    || typeof root.bucketStart !== 'number' || !Number.isSafeInteger(root.bucketStart)
    || root.bucketStart % historyBucketMs['5m'] !== 0) throw new Error('invalid history pending root')
  if (root.pending !== undefined && typeof root.pending !== 'boolean') throw new Error('invalid history pending root')
  const ended = root.evidenceEndedAt
  if (ended !== undefined && (typeof ended !== 'number' || !Number.isSafeInteger(ended))) throw new Error('invalid history pending root')
  const concluded = root.concludedAt
  if (concluded !== undefined && (typeof concluded !== 'number' || !Number.isSafeInteger(concluded))) throw new Error('invalid history pending root')
  if (root.rootKey !== undefined && (typeof root.rootKey !== 'string' || !root.rootKey)) throw new Error('invalid history pending root')
  const hasContribution = root.startedAt !== undefined || root.outcome !== undefined
    || root.featureId !== undefined || root.componentId !== undefined || root.version !== undefined
  if (hasContribution && (typeof root.startedAt !== 'number' || !Number.isSafeInteger(root.startedAt)
    || typeof root.outcome !== 'string' || !(historyFeatureOutcomes as readonly string[]).includes(root.outcome)
    || typeof root.featureId !== 'string' || !root.featureId
    || typeof root.componentId !== 'string' || !root.componentId
    || typeof root.version !== 'string' || !root.version)) throw new Error('invalid history pending root')
  seen?.add(root.identity)
  return {
    identity: root.identity,
    bucketStart: root.bucketStart,
    pending: root.pending ?? true,
    ...(ended === undefined ? {} : { evidenceEndedAt: ended }),
    ...(concluded === undefined ? {} : { concludedAt: concluded }),
    ...(root.rootKey === undefined ? {} : { rootKey: root.rootKey }),
    ...(hasContribution ? {
      startedAt: root.startedAt as number, outcome: root.outcome as FeatureOutcome,
      featureId: root.featureId as string, componentId: root.componentId as string, version: root.version as string,
    } : {}),
  }
}

function checkedPendingRoots(value: unknown): StoredRoot[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maxPendingRoots) throw new Error('invalid history pending roots')
  const seen = new Set<string>()
  return value.map(entry => checkedPendingRoot(entry, seen))
}

const optionalInstantString = (value: unknown) => value === null || value === undefined || typeof value === 'string' && Number.isFinite(Date.parse(value))
function checkedGap(value: unknown): FeatureHistoryGap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid history gap')
  const gap = value as Record<string, unknown>
  if (typeof gap.resolution !== 'string' || !(featureHistoryResolutions as readonly string[]).includes(gap.resolution)
    || typeof gap.start !== 'string' || !Number.isFinite(Date.parse(gap.start))
    || typeof gap.end !== 'string' || !Number.isFinite(Date.parse(gap.end)) || Date.parse(gap.start) >= Date.parse(gap.end)
    || !gapReasons.includes(gap.reason as typeof gapReasons[number])) throw new Error('invalid history gap')
  return gap as unknown as FeatureHistoryGap
}

type BucketRows = Map<string, StoredFeatureHistoryRow>
type TierMap = Map<number, BucketRows>

const mergeRanges = (ranges: readonly StoredHistoryInterval[]): StoredHistoryInterval[] => {
  const ordered = ranges.filter(range => Number.isFinite(range.start) && Number.isFinite(range.end) && range.start < range.end)
    .map(range => ({ start: range.start, end: range.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: StoredHistoryInterval[] = []
  for (const range of ordered) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push(range)
  }
  return merged.length > maxRecordedGaps ? merged.slice(merged.length - maxRecordedGaps) : merged
}

const boundGaps = (gaps: readonly FeatureHistoryGap[]): FeatureHistoryGap[] => {
  const sorted = gaps.map(gap => ({ ...gap }))
    .sort((left, right) => Date.parse(left.start) - Date.parse(right.start) || left.resolution.localeCompare(right.resolution))
  if (sorted.length <= maxRecordedGaps) return sorted
  const surplus = sorted.length - maxRecordedGaps
  const pending = sorted.filter(gap => gap.reason === 'backfill-pending').slice(0, surplus)
  const droppable = new Set(pending)
  const kept = sorted.filter(gap => !droppable.has(gap))
  return kept.length <= maxRecordedGaps ? kept : kept.slice(kept.length - maxRecordedGaps)
}

const rowEqual = (left: StoredFeatureHistoryRow, right: StoredFeatureHistoryRow) =>
  left.observed === right.observed && left.completed === right.completed && left.failed === right.failed
  && left.recovered === right.recovered && left.pending === right.pending && left.unmatched === right.unmatched
  && left.durationCount === right.durationCount && left.durationSum === right.durationSum && left.durationMax === right.durationMax
  && left.durationCounts.length === right.durationCounts.length
  && left.durationCounts.every(([index, count], position) => {
    const other = right.durationCounts[position]
    return other !== undefined && other[0] === index && other[1] === count
  })

const mapEqual = (left: BucketRows | undefined, right: BucketRows | undefined) => {
  if (!left || !left.size) return !right || !right.size
  if (!right || left.size !== right.size) return false
  for (const [key, row] of left) {
    const other = right.get(key)
    if (!other || !rowEqual(row, other)) return false
  }
  return true
}

const rootEqual = (left: StoredRoot, right: StoredRoot) =>
  left.identity === right.identity && left.bucketStart === right.bucketStart && left.pending === right.pending
  && left.evidenceEndedAt === right.evidenceEndedAt && left.concludedAt === right.concludedAt && left.rootKey === right.rootKey
  && left.startedAt === right.startedAt && left.outcome === right.outcome
  && left.featureId === right.featureId && left.componentId === right.componentId && left.version === right.version

function tierMap(rows: readonly StoredFeatureHistoryRow[]): TierMap {
  const map: TierMap = new Map()
  for (const row of rows) {
    const bucket = map.get(row.bucketStart) ?? new Map<string, StoredFeatureHistoryRow>()
    bucket.set(historyDimensionKey(row.featureId, row.componentId, row.version), row)
    map.set(row.bucketStart, bucket)
  }
  return map
}

function flattenTier(map: TierMap): StoredFeatureHistoryRow[] {
  const rows: StoredFeatureHistoryRow[] = []
  for (const [bucketStart, bucket] of [...map].sort(([left], [right]) => left - right)) {
    for (const row of [...bucket.values()].sort((left, right) =>
      left.featureId.localeCompare(right.featureId) || left.componentId.localeCompare(right.componentId) || left.version.localeCompare(right.version))) {
      rows.push({ ...row, bucketStart, durationCounts: row.durationCounts.map(([index, count]) => [index, count]) })
    }
  }
  return rows
}

async function atomicWrite(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}-${randomUUID()}.tmp`
  const handle = await open(temporary, 'w', 0o600)
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close()
    try {
      await unlink(temporary)
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], 'history snapshot write and cleanup failed')
      }
    }
    throw error
  }
  await handle.close()
  await rename(temporary, file)
}

export interface HistoryQueryOptions {
  resolution: FeatureHistoryResolution
  sinceMs: number
  untilMs: number
  featureId?: string
  componentId?: string
  version?: string
  rawOldestMs: number | null
  rawNewestAt: string | null
  nowMs: number
}

export interface VersionQualityQueryOptions {
  resolution: FeatureHistoryResolution
  sinceMs: number
  untilMs: number
  featureId?: string
  componentId?: string
  rawOldestMs: number | null
  rawNewestAt: string | null
  nowMs: number
}

export interface VersionComparisonQueryOptions extends VersionQualityQueryOptions {
  baselineVersion: string
  candidateVersion: string
}

export function createFeatureHistoryStore(initial: StoredFeatureHistoryState = emptyState(Date.now()), file?: string) {
  const tiers: Record<FeatureHistoryResolution, TierMap> = {
    '5m': tierMap(initial.tiers['5m']),
    '1h': tierMap(initial.tiers['1h']),
    '1d': tierMap(initial.tiers['1d']),
  }
  const coverage: StoredFeatureHistoryCoverage = {
    rawOldestAt: initial.coverage.rawOldestAt,
    rawNewestAt: initial.coverage.rawNewestAt,
    refreshedAt: initial.coverage.refreshedAt,
    rawBoundaryLostAt: initial.coverage.rawBoundaryLostAt,
    gaps: initial.coverage.gaps.map(gap => ({ ...gap })),
  }
  let roots = new Map(initial.pendingRoots.map(entry => [entry.identity, entry] as const))
  let indexedRanges: StoredHistoryInterval[] = mergeRanges(initial.indexedRanges ?? [])
  let rootsEvictedThrough: number | undefined = initial.rootsEvictedThrough
  let baseRowCount = [...tiers['5m'].values()].reduce((sum, bucket) => sum + bucket.size, 0)
  let updatedAt = initial.updatedAt
  let dirty = false

  const snapshot = (): StoredFeatureHistoryState => ({
    schemaVersion: HISTORY_STORE_SCHEMA_VERSION,
    updatedAt,
    coverage: { ...coverage, gaps: boundGaps(coverage.gaps) },
    pendingRoots: [...roots]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([, root]) => root),
    indexedRanges: indexedRanges.map(range => ({ ...range })),
    ...(rootsEvictedThrough === undefined ? {} : { rootsEvictedThrough }),
    tiers: {
      '5m': flattenTier(tiers['5m']),
      '1h': flattenTier(tiers['1h']),
      '1d': flattenTier(tiers['1d']),
    },
  })

  const rebuildBucket = (parent: '1h' | '1d', parentStart: number) => {
    const parentWidth = historyBucketMs[parent], childWidth = historyBucketMs['5m']
    const merged = new Map<string, StoredFeatureHistoryRow>()
    for (let start = parentStart; start < parentStart + parentWidth; start += childWidth) {
      const bucket = tiers['5m'].get(start)
      if (!bucket) continue
      for (const [key, row] of bucket) {
        const target = merged.get(key) ?? emptyStoredHistoryRow(parentStart, row.featureId, row.componentId, row.version)
        mergeStoredHistoryRow(target, row)
        merged.set(key, target)
      }
    }
    if (merged.size) tiers[parent].set(parentStart, merged)
    else tiers[parent].delete(parentStart)
  }

  const addGap = (gap: FeatureHistoryGap, nowMs: number) => {
    const startMs = Date.parse(gap.start), endMs = Date.parse(gap.end)
    const existing = coverage.gaps.find(item => item.resolution === gap.resolution && item.reason === gap.reason
      && Date.parse(item.start) <= endMs && Date.parse(item.end) >= startMs)
    if (existing) {
      const nextStart = new Date(Math.min(Date.parse(existing.start), startMs)).toISOString()
      const nextEnd = new Date(Math.max(Date.parse(existing.end), endMs)).toISOString()
      if (nextStart === existing.start && nextEnd === existing.end) return false
      existing.start = nextStart
      existing.end = nextEnd
    } else {
      coverage.gaps.push({ ...gap })
      coverage.gaps = boundGaps(coverage.gaps)
    }
    dirty = true
    updatedAt = new Date(nowMs).toISOString()
    return true
  }
  const subtractGap = (reason: FeatureHistoryGap['reason'], startMs: number, endMs: number, nowMs: number) => {
    const next: FeatureHistoryGap[] = []
    let changed = false
    for (const gap of coverage.gaps) {
      if (gap.reason !== reason) { next.push(gap); continue }
      const gapStart = Date.parse(gap.start), gapEnd = Date.parse(gap.end)
      if (gapEnd <= startMs || gapStart >= endMs) { next.push(gap); continue }
      changed = true
      if (gapStart < startMs) next.push({ ...gap, end: new Date(startMs).toISOString() })
      if (gapEnd > endMs) next.push({ ...gap, start: new Date(endMs).toISOString() })
    }
    if (!changed) return false
    coverage.gaps = boundGaps(next)
    dirty = true
    updatedAt = new Date(nowMs).toISOString()
    return true
  }
  const setCardinalityGap = (bucketStart: number, limited: boolean, nowMs: number) => {
    const startMs = bucketStart, endMs = bucketStart + historyBucketMs['5m']
    if (limited) {
      addGap({ resolution: '5m', start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(), reason: 'cardinality-limit' }, nowMs)
      return
    }
    subtractGap('cardinality-limit', startMs, endMs, nowMs)
  }
  const foldBucket = (bucket: BucketRows, bucketStart: number) => {
    const folded = emptyStoredHistoryRow(bucketStart, 'unknown', 'unknown', 'unknown')
    for (const row of bucket.values()) mergeStoredHistoryRow(folded, row)
    bucket.clear()
    bucket.set(historyDimensionKey('unknown', 'unknown', 'unknown'), folded)
  }

  const compareAscii = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
  const weakIdentity = (identity: string) => identity.startsWith('operationId\u0000') || identity.startsWith('traceId\u0000')
  const validateBaseBuckets = (buckets: ReadonlyMap<number, ReadonlyMap<string, StoredFeatureHistoryRow>>) => {
    for (const [bucketStart, incoming] of buckets) {
      if (!Number.isSafeInteger(bucketStart) || bucketStart % historyBucketMs['5m'] !== 0) {
        throw new Error('invalid 5m history bucket alignment')
      }
      for (const row of incoming.values()) {
        if (row.observed === 0) continue
        if (row.bucketStart !== bucketStart) throw new Error('history row bucket does not match replacement bucket')
        if (!row.featureId.trim() || !row.componentId.trim() || !row.version.trim()) continue
        try {
          checkedStoredHistoryRow(row)
        } catch (error) {
          throw new Error(`invalid history row for bucket ${bucketStart}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  const prepareIndexedRanges = (bucketStarts: Iterable<number>, nowMs: number) => {
    const retentionStart = bucketCeil(cutoffFor('1d', nowMs))
    const incoming: StoredHistoryInterval[] = []
    for (const bucketStart of bucketStarts) {
      if (!Number.isSafeInteger(bucketStart) || bucketStart % historyBucketMs['5m'] !== 0) {
        throw new Error('invalid 5m history bucket alignment')
      }
      if (bucketStart >= retentionStart) incoming.push({ start: bucketStart, end: bucketStart + historyBucketMs['5m'] })
    }
    return mergeRanges([
      ...indexedRanges
        .filter(range => range.end > retentionStart)
        .map(range => ({ start: Math.max(range.start, retentionStart), end: range.end })),
      ...incoming,
    ])
  }
  const prepareRoots = (next: ReadonlyMap<string, StoredRoot>, nowMs: number): {
    roots: Map<string, StoredRoot>
    evictedThrough: number | undefined
  } => {
    const retentionStart = bucketCeil(cutoffFor('1d', nowMs))
    const seen = new Set<string>()
    const groupsByKey = new Map<string, Array<readonly [string, StoredRoot]>>()
    for (const [identity, root] of next) {
      if (!identity || root.identity !== identity) throw new Error('invalid history pending root identity')
      const checked = checkedPendingRoot(root, seen)
      if (checked.bucketStart < retentionStart) continue
      const groupKey = checked.rootKey ?? identity
      const entries = groupsByKey.get(groupKey) ?? []
      entries.push([identity, checked] as const)
      groupsByKey.set(groupKey, entries)
    }
    let nextEvictedThrough = rootsEvictedThrough !== undefined && rootsEvictedThrough >= retentionStart
      ? rootsEvictedThrough : undefined
    const noteEvictedBucket = (bucketStart: number) => {
      if (nextEvictedThrough === undefined || bucketStart > nextEvictedThrough) {
        nextEvictedThrough = bucketStart
      }
    }
    const compareEntryEviction = (left: readonly [string, StoredRoot], right: readonly [string, StoredRoot]) =>
      (weakIdentity(left[0]) ? 0 : 1) - (weakIdentity(right[0]) ? 0 : 1)
      || compareAscii(left[0], right[0])
    interface RootGroup {
      key: string
      pending: boolean
      bucketStart: number
      entries: Array<readonly [string, StoredRoot]>
    }
    const groups: RootGroup[] = []
    for (const [storedKey, rawEntries] of groupsByKey) {
      let surviving = rawEntries
      if (rawEntries.length > maxPendingRoots) {
        const orderedEntries = [...rawEntries].sort(compareEntryEviction)
        const cut = orderedEntries.length - maxPendingRoots
        for (const [, dropped] of orderedEntries.slice(0, cut)) noteEvictedBucket(dropped.bucketStart)
        surviving = orderedEntries.slice(cut)
      }
      const canonicalKey = surviving.some(([id]) => id === storedKey)
        ? storedKey
        : [...surviving].sort((left, right) =>
          (weakIdentity(left[0]) ? 1 : 0) - (weakIdentity(right[0]) ? 1 : 0) || compareAscii(left[0], right[0]))[0]![0]
      const normalizedEntries = surviving.map(([id, root]) =>
        root.rootKey === undefined || root.rootKey === canonicalKey
          ? [id, root] as const
          : [id, { ...root, rootKey: canonicalKey }] as const)
      let minBucket = Number.POSITIVE_INFINITY
      let anyPending = false
      for (const [, root] of normalizedEntries) {
        if (root.bucketStart < minBucket) minBucket = root.bucketStart
        if (root.pending) anyPending = true
      }
      groups.push({ key: canonicalKey, pending: anyPending, bucketStart: minBucket, entries: normalizedEntries })
    }
    const compareGroupEviction = (left: RootGroup, right: RootGroup) =>
      left.bucketStart - right.bucketStart || compareAscii(left.key, right.key)
    const pendingGroups = groups.filter(group => group.pending).sort(compareGroupEviction)
    const settledGroups = groups.filter(group => !group.pending).sort(compareGroupEviction)
    let remaining = maxPendingRoots
    const keptEntries: Array<readonly [string, StoredRoot]> = []
    const takeNewestGroups = (ordered: RootGroup[]): boolean => {
      let cutoff = ordered.length
      for (let index = ordered.length - 1; index >= 0; index--) {
        const group = ordered[index]!
        if (group.entries.length > remaining) break
        remaining -= group.entries.length
        cutoff = index
      }
      for (let index = 0; index < cutoff; index++) {
        for (const [, root] of ordered[index]!.entries) noteEvictedBucket(root.bucketStart)
      }
      for (let index = cutoff; index < ordered.length; index++) keptEntries.push(...ordered[index]!.entries)
      return cutoff > 0
    }
    const evictedAnyPending = takeNewestGroups(pendingGroups)
    if (evictedAnyPending) {
      for (const group of settledGroups) {
        for (const [, root] of group.entries) noteEvictedBucket(root.bucketStart)
      }
    } else {
      takeNewestGroups(settledGroups)
    }
    return {
      roots: new Map(keptEntries.sort(([left], [right]) => compareAscii(left, right))),
      evictedThrough: nextEvictedThrough,
    }
  }
  const applyIndexedRanges = (next: StoredHistoryInterval[], nowMs: number) => {
    if (next.length === indexedRanges.length && next.every((range, index) => {
      const current = indexedRanges[index]!
      return current.start === range.start && current.end === range.end
    })) return false
    indexedRanges = next
    dirty = true
    updatedAt = new Date(nowMs).toISOString()
    return true
  }
  const applyRoots = (prepared: { roots: Map<string, StoredRoot>; evictedThrough: number | undefined }, nowMs: number) => {
    const sameRoots = prepared.roots.size === roots.size && [...prepared.roots].every(([identity, root]) => {
      const current = roots.get(identity)
      return current !== undefined && rootEqual(current, root)
    })
    if (sameRoots && prepared.evictedThrough === rootsEvictedThrough) return false
    roots = prepared.roots
    rootsEvictedThrough = prepared.evictedThrough
    dirty = true
    updatedAt = new Date(nowMs).toISOString()
    return true
  }
  const applyBaseBuckets = (buckets: ReadonlyMap<number, ReadonlyMap<string, StoredFeatureHistoryRow>>, nowMs: number,
    preserveLimit?: ReadonlySet<number>) => {
    const base = tiers['5m']
    const baseCutoff = bucketCeil(cutoffFor('1d', nowMs))
    const hourCutoff = cutoffFor('1h', nowMs)
    const dayCutoff = cutoffFor('1d', nowMs)
    const affectedHours = new Set<number>(), affectedDays = new Set<number>()
    const skippedBuckets = new Set<number>()
    let changed = false
    for (const [bucketStart, incoming] of buckets) {
      if (bucketStart < baseCutoff) continue
      const next: BucketRows = new Map()
      for (const [key, row] of incoming) {
        if (row.observed === 0) continue
        if (!row.featureId.trim() || !row.componentId.trim() || !row.version.trim()) continue
        next.set(key, row)
      }
      let limited = preserveLimit?.has(bucketStart) ?? false
      if (next.size > maxRowsPerBucket) { foldBucket(next, bucketStart); limited = true }
      const previous = base.get(bucketStart)
      const previousSize = previous?.size ?? 0
      if (baseRowCount - previousSize + next.size > maxBaseHistoryRows) {
        foldBucket(next, bucketStart)
        limited = true
        if (baseRowCount - previousSize + next.size > maxBaseHistoryRows) {
          setCardinalityGap(bucketStart, true, nowMs)
          skippedBuckets.add(bucketStart)
          continue
        }
      }
      setCardinalityGap(bucketStart, limited, nowMs)
      if (mapEqual(previous, next)) continue
      if (next.size) base.set(bucketStart, next)
      else base.delete(bucketStart)
      baseRowCount += next.size - previousSize
      affectedHours.add(Math.floor(bucketStart / historyBucketMs['1h']) * historyBucketMs['1h'])
      affectedDays.add(Math.floor(bucketStart / historyBucketMs['1d']) * historyBucketMs['1d'])
      dirty = true
      changed = true
    }
    for (const hourStart of affectedHours) {
      if (hourStart >= hourCutoff) rebuildBucket('1h', hourStart)
    }
    for (const dayStart of affectedDays) {
      if (dayStart >= dayCutoff) rebuildBucket('1d', dayStart)
    }
    return { changed, skippedBuckets }
  }

  return {
    get file() { return file },
    snapshot,
    get coverage() { return { ...coverage, gaps: coverage.gaps.map(gap => ({ ...gap })) } },
    get pendingRoots() {
      return new Map([...roots].filter(([, root]) => root.pending).map(([identity, root]) => [identity, root.bucketStart] as const))
    },
    get roots() { return new Map([...roots].map(([identity, root]) => [identity, { ...root }] as const)) },
    baseRows(bucketStart: number) {
      const bucket = tiers['5m'].get(bucketStart)
      if (!bucket) return new Map<string, StoredFeatureHistoryRow>()
      return new Map([...bucket].map(([key, row]) => [key, {
        ...row, durationCounts: row.durationCounts.map(([index, count]) => [index, count] as [number, number]),
      }] as const))
    },
    hasCardinalityLimit(bucketStart: number) {
      return coverage.gaps.some(gap => gap.reason === 'cardinality-limit'
        && Date.parse(gap.start) <= bucketStart && Date.parse(gap.end) >= bucketStart + historyBucketMs['5m'])
    },
    canPersistBucket(bucketStart: number, nowMs: number) {
      return bucketStart >= bucketCeil(cutoffFor('1d', nowMs))
    },
    get indexedRanges() { return indexedRanges.map(range => ({ ...range })) },
    get rootsEvictedThrough() { return rootsEvictedThrough },
    isIndexedBucket(bucketStart: number) {
      return indexedRanges.some(range => range.start <= bucketStart && range.end > bucketStart)
    },
    hasBaseRows(bucketStart: number) {
      return (tiers['5m'].get(bucketStart)?.size ?? 0) > 0
    },
    get dirty() { return dirty },
    markClean() { dirty = false },

    markIndexed(bucketStarts: Iterable<number>, nowMs: number) {
      return applyIndexedRanges(prepareIndexedRanges(bucketStarts, nowMs), nowMs)
    },

    setRoots(next: ReadonlyMap<string, StoredRoot>, nowMs: number) {
      return applyRoots(prepareRoots(next, nowMs), nowMs)
    },

    commitProjection(input: {
      buckets?: ReadonlyMap<number, ReadonlyMap<string, StoredFeatureHistoryRow>>
      preserveLimit?: ReadonlySet<number>
      roots?: ReadonlyMap<string, StoredRoot>
      indexed?: Iterable<number>
    }, nowMs: number) {
      if (input.buckets?.size) validateBaseBuckets(input.buckets)
      const nextRoots = input.roots ? prepareRoots(input.roots, nowMs) : undefined
      const nextIndexed = input.indexed ? prepareIndexedRanges(input.indexed, nowMs) : undefined
      let bucketsReplaced = 0
      let skippedBuckets = new Set<number>()
      if (input.buckets?.size) {
        const applied = applyBaseBuckets(input.buckets, nowMs, input.preserveLimit)
        skippedBuckets = applied.skippedBuckets
        bucketsReplaced = applied.changed ? Math.max(0, input.buckets.size - skippedBuckets.size) : 0
      }
      if (skippedBuckets.size === 0) {
        if (nextRoots) applyRoots(nextRoots, nowMs)
        if (nextIndexed) applyIndexedRanges(nextIndexed, nowMs)
      } else {
        if (input.roots) {
          const skippedGroups = new Set<string>()
          for (const [identity, root] of roots) {
            if (skippedBuckets.has(root.bucketStart)) skippedGroups.add(root.rootKey ?? identity)
          }
          const reconciled = new Map<string, StoredRoot>()
          for (const [identity, root] of roots) {
            if (skippedGroups.has(root.rootKey ?? identity)) reconciled.set(identity, root)
          }
          for (const [identity, root] of input.roots) {
            if (skippedBuckets.has(root.bucketStart) || reconciled.has(identity)) continue
            reconciled.set(identity, root)
          }
          applyRoots(prepareRoots(reconciled, nowMs), nowMs)
        }
        if (input.indexed) {
          const appliedIndexed = [...input.indexed].filter(bucketStart => !skippedBuckets.has(bucketStart))
          applyIndexedRanges(prepareIndexedRanges(appliedIndexed, nowMs), nowMs)
        }
      }
      return { bucketsReplaced }
    },

    setPendingGaps(ranges: readonly { start: number; end: number }[], nowMs: number) {
      const pending = new Map<string, FeatureHistoryGap>()
      for (const range of ranges) {
        if (!(range.start < range.end)) continue
        const gap: FeatureHistoryGap = {
          resolution: '5m', start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString(), reason: 'backfill-pending',
        }
        const existing = [...pending.values()].find(item => Date.parse(item.start) <= range.end && Date.parse(item.end) >= range.start)
        if (existing) {
          existing.start = new Date(Math.min(Date.parse(existing.start), range.start)).toISOString()
          existing.end = new Date(Math.max(Date.parse(existing.end), range.end)).toISOString()
          continue
        }
        pending.set(`${gap.start}\u0000${gap.end}`, gap)
      }
      const next = boundGaps([
        ...coverage.gaps.filter(gap => gap.reason !== 'backfill-pending'),
        ...pending.values(),
      ])
      const same = next.length === coverage.gaps.length && next.every((gap, index) => {
        const current = coverage.gaps[index]!
        return current.resolution === gap.resolution && current.start === gap.start && current.end === gap.end && current.reason === gap.reason
      })
      if (same) return false
      coverage.gaps = next
      dirty = true
      updatedAt = new Date(nowMs).toISOString()
      return true
    },

    replaceBaseBuckets(buckets: ReadonlyMap<number, ReadonlyMap<string, StoredFeatureHistoryRow>>, nowMs: number,
      preserveLimit?: ReadonlySet<number>) {
      validateBaseBuckets(buckets)
      return applyBaseBuckets(buckets, nowMs, preserveLimit).changed
    },

    prune(nowMs: number) {
      let changed = false
      const cutoffs: Record<FeatureHistoryResolution, number> = {
        '5m': cutoffFor('1d', nowMs),
        '1h': cutoffFor('1h', nowMs),
        '1d': cutoffFor('1d', nowMs),
      }
      for (const resolution of featureHistoryResolutions) {
        const cutoff = cutoffs[resolution]
        for (const bucketStart of [...tiers[resolution].keys()]) {
          if (bucketStart < cutoff) {
            if (resolution === '5m') baseRowCount -= tiers['5m'].get(bucketStart)?.size ?? 0
            tiers[resolution].delete(bucketStart)
            changed = true
          }
        }
      }
      if (changed) dirty = true
      const indexCutoff = bucketCeil(cutoffs['5m'])
      const prunedIndex = mergeRanges(indexedRanges
        .filter(range => range.end > indexCutoff)
        .map(range => ({ start: Math.max(range.start, indexCutoff), end: range.end })))
      if (prunedIndex.length !== indexedRanges.length || prunedIndex.some((range, index) => {
        const current = indexedRanges[index]!
        return current.start !== range.start || current.end !== range.end
      })) {
        indexedRanges = prunedIndex
        dirty = true
      }
      let rootsChanged = false
      for (const [identity, root] of roots) {
        if (root.bucketStart < indexCutoff) {
          roots.delete(identity)
          rootsChanged = true
        }
      }
      if (rootsChanged) dirty = true
      if (rootsEvictedThrough !== undefined && rootsEvictedThrough < indexCutoff) {
        rootsEvictedThrough = undefined
        dirty = true
      }
      return changed
    },

    updateCoverage(next: { rawOldestAt?: string | null; rawNewestAt?: string | null; refreshedAt?: string | null; rawBoundaryLostAt?: string | null }, nowMs: number) {
      let changed = false
      let contentChanged = false
      for (const key of ['rawOldestAt', 'rawNewestAt', 'refreshedAt', 'rawBoundaryLostAt'] as const) {
        if (next[key] !== undefined && coverage[key] !== next[key]) {
          coverage[key] = next[key] ?? null
          changed = true
          if (key !== 'refreshedAt') contentChanged = true
        }
      }
      if (contentChanged) {
        updatedAt = new Date(nowMs).toISOString()
        dirty = true
      }
      return changed
    },

    recordGap(gap: FeatureHistoryGap, nowMs: number) {
      addGap(gap, nowMs)
    },

    clearGaps(bucketStarts: ReadonlySet<number>, nowMs: number) {
      if (!bucketStarts.size) return
      const readFailureReasons: ReadonlySet<string> = new Set(['read-budget', 'busy', 'observation-unavailable'])
      const width = historyBucketMs['5m']
      const next: FeatureHistoryGap[] = []
      let changed = false
      for (const gap of coverage.gaps) {
        if (!readFailureReasons.has(gap.reason)) { next.push(gap); continue }
        const startMs = Date.parse(gap.start), endMs = Date.parse(gap.end)
        let runStart: number | undefined
        let anyCleared = false
        for (let at = startMs; at < endMs; at += width) {
          if (bucketStarts.has(at)) {
            anyCleared = true
            if (runStart !== undefined) {
              next.push({ ...gap, start: new Date(runStart).toISOString(), end: new Date(at).toISOString() })
              runStart = undefined
            }
          } else if (runStart === undefined) {
            runStart = at
          }
        }
        if (!anyCleared) {
          next.push(gap)
        } else {
          changed = true
          if (runStart !== undefined) {
            next.push({ ...gap, start: new Date(runStart).toISOString(), end: new Date(endMs).toISOString() })
          }
        }
      }
      if (changed) {
        coverage.gaps = boundGaps(next)
        dirty = true
        updatedAt = new Date(nowMs).toISOString()
      }
    },

    queryHistory(options: HistoryQueryOptions): FeatureHistoryResult {
      const width = historyBucketMs[options.resolution]
      const startMs = Math.floor(options.sinceMs / width) * width
      const endMs = Math.ceil(options.untilMs / width) * width
      const retentionCutoff = cutoffFor(options.resolution, options.nowMs)
      const rows: FeatureHistoryRow[] = []
      for (const [bucketStart, bucket] of tiers[options.resolution]) {
        if (bucketStart < startMs || bucketStart >= endMs || bucketStart < retentionCutoff) continue
        for (const row of bucket.values()) {
          if (options.featureId && row.featureId !== options.featureId) continue
          if (options.componentId && row.componentId !== options.componentId) continue
          if (options.version && row.version !== options.version) continue
          const metrics = featureHistoryRowMetrics(row)
          rows.push({
            start: new Date(bucketStart).toISOString(),
            end: new Date(bucketStart + width).toISOString(),
            featureId: row.featureId,
            componentId: row.componentId,
            version: row.version,
            ...metrics,
            evidence: featureHistoryEvidenceFor(bucketStart, bucketStart + width, options.rawOldestMs),
          })
        }
      }
      rows.sort((left, right) => left.start.localeCompare(right.start)
        || left.featureId.localeCompare(right.featureId) || left.componentId.localeCompare(right.componentId) || left.version.localeCompare(right.version))
      const evidence = historyEvidenceWindow(options.rawOldestMs, options.rawNewestAt)
      const gaps = gapsForWindow(coverage.gaps, startMs, endMs)
      return {
        resolution: options.resolution,
        bucketWidthMs: width,
        windowStart: new Date(startMs).toISOString(),
        windowEnd: new Date(endMs).toISOString(),
        generatedAt: new Date(options.nowMs).toISOString(),
        scope: {
          ...(options.featureId ? { featureId: options.featureId } : {}),
          ...(options.componentId ? { componentId: options.componentId } : {}),
          ...(options.version ? { version: options.version } : {}),
        },
        rows,
        evidence,
        completeness: historyCompleteness(gaps),
      }
    },

    queryVersionQuality(options: VersionQualityQueryOptions): FeatureVersionQualityResult {
      const width = historyBucketMs[options.resolution]
      const startMs = Math.floor(options.sinceMs / width) * width
      const endMs = Math.ceil(options.untilMs / width) * width
      const retentionCutoff = cutoffFor(options.resolution, options.nowMs)
      const merged = new Map<string, { row: StoredFeatureHistoryRow; firstMs: number; lastMs: number }>()
      for (const [bucketStart, bucket] of tiers[options.resolution]) {
        if (bucketStart < startMs || bucketStart >= endMs || bucketStart < retentionCutoff) continue
        for (const [key, row] of bucket) {
          if (options.featureId && row.featureId !== options.featureId) continue
          if (options.componentId && row.componentId !== options.componentId) continue
          const existing = merged.get(key)
          if (existing) {
            mergeStoredHistoryRow(existing.row, row)
            existing.firstMs = Math.min(existing.firstMs, bucketStart)
            existing.lastMs = Math.max(existing.lastMs, bucketStart + width)
          } else {
            merged.set(key, { row: { ...row, durationCounts: row.durationCounts.map(([index, count]) => [index, count]) }, firstMs: bucketStart, lastMs: bucketStart + width })
          }
        }
      }
      const versions: FeatureVersionQualityRow[] = [...merged.values()].map(({ row, firstMs, lastMs }) =>
        featureVersionQualityRow(row, new Date(firstMs).toISOString(), new Date(lastMs).toISOString(),
          featureHistoryEvidenceFor(firstMs, lastMs, options.rawOldestMs)))
        .sort((left, right) => left.featureId.localeCompare(right.featureId)
          || left.componentId.localeCompare(right.componentId) || left.version.localeCompare(right.version))
      const evidence = historyEvidenceWindow(options.rawOldestMs, options.rawNewestAt)
      const gaps = gapsForWindow(coverage.gaps, startMs, endMs)
      return {
        resolution: options.resolution,
        bucketWidthMs: width,
        windowStart: new Date(startMs).toISOString(),
        windowEnd: new Date(endMs).toISOString(),
        generatedAt: new Date(options.nowMs).toISOString(),
        scope: {
          ...(options.featureId ? { featureId: options.featureId } : {}),
          ...(options.componentId ? { componentId: options.componentId } : {}),
        },
        versions,
        evidence,
        completeness: historyCompleteness(gaps),
      }
    },

    queryVersionComparison(options: VersionComparisonQueryOptions): VersionQualityComparisonResult {
      const quality = this.queryVersionQuality(options)
      const rowsByDimension = new Map<string, { featureId: string; componentId: string; baseline?: VersionQualitySample; candidate?: VersionQualitySample }>()
      for (const row of quality.versions) {
        if (row.version !== options.baselineVersion && row.version !== options.candidateVersion) continue
        const key = `${row.featureId}\u0000${row.componentId}`
        const group = rowsByDimension.get(key) ?? { featureId: row.featureId, componentId: row.componentId }
        const sample: VersionQualitySample = {
          version: row.version, observed: row.observed, confirmed: row.confirmed, outcomes: row.outcomes,
          completionRate: row.completionRate, confirmationRate: row.confirmationRate, durationMs: row.durationMs,
        }
        if (row.version === options.baselineVersion) group.baseline = sample
        if (row.version === options.candidateVersion) group.candidate = sample
        rowsByDimension.set(key, group)
      }
      const rows: VersionQualityComparisonRow[] = [...rowsByDimension.values()].map(group => {
        const { baseline, candidate } = group
        const warnings: VersionQualityComparisonRow['warnings'] = []
        if (!baseline) warnings.push('baseline-missing')
        else {
          if (baseline.observed < versionQualityThresholds.minSample) warnings.push('baseline-sample-insufficient')
          if (baseline.confirmationRate !== null && baseline.confirmationRate < versionQualityThresholds.confirmationRate) warnings.push('baseline-confirmation-low')
        }
        if (!candidate) warnings.push('candidate-missing')
        else {
          if (candidate.observed < versionQualityThresholds.minSample) warnings.push('candidate-sample-insufficient')
          if (candidate.confirmationRate !== null && candidate.confirmationRate < versionQualityThresholds.confirmationRate) warnings.push('candidate-confirmation-low')
        }
        const newInCandidate = !baseline && Boolean(candidate)
        if (newInCandidate) warnings.push('new-in-candidate')
        const comparable = baseline !== undefined && candidate !== undefined
          && baseline.observed >= versionQualityThresholds.minSample && candidate.observed >= versionQualityThresholds.minSample
          && (baseline.confirmationRate === null || baseline.confirmationRate >= versionQualityThresholds.confirmationRate)
          && (candidate.confirmationRate === null || candidate.confirmationRate >= versionQualityThresholds.confirmationRate)
        const evidence = featureHistoryEvidenceFor(Math.floor(Date.parse(quality.windowStart) / historyBucketMs[options.resolution]) * historyBucketMs[options.resolution],
          Math.ceil(Date.parse(quality.windowEnd) / historyBucketMs[options.resolution]) * historyBucketMs[options.resolution], options.rawOldestMs)
        const baselineP95 = baseline?.durationMs?.p95
        const candidateP95 = candidate?.durationMs?.p95
        const completionRateDelta = baseline && candidate && baseline.completionRate !== null && candidate.completionRate !== null
          ? candidate.completionRate - baseline.completionRate : null
        const confirmationRateDelta = baseline && candidate && baseline.confirmationRate !== null && candidate.confirmationRate !== null
          ? candidate.confirmationRate - baseline.confirmationRate : null
        return {
          featureId: group.featureId,
          componentId: group.componentId,
          baseline: baseline ?? null,
          candidate: candidate ?? null,
          completionRateDelta,
          confirmationRateDelta,
          durationP95DeltaMs: baselineP95 !== undefined && candidateP95 !== undefined ? candidateP95 - baselineP95 : null,
          durationP95Ratio: baselineP95 !== undefined && candidateP95 !== undefined && baselineP95 > 0 ? candidateP95 / baselineP95 : null,
          comparable,
          warnings,
          newInCandidate,
          evidence,
        }
      }).sort((left, right) => left.featureId.localeCompare(right.featureId) || left.componentId.localeCompare(right.componentId))
      return {
        windowStart: quality.windowStart,
        windowEnd: quality.windowEnd,
        generatedAt: quality.generatedAt,
        baselineVersion: options.baselineVersion,
        candidateVersion: options.candidateVersion,
        scope: quality.scope,
        thresholds: versionQualityThresholds,
        rows,
        evidence: quality.evidence,
        completeness: quality.completeness,
      }
    },

    async save() {
      if (!file || !dirty) return
      updatedAt = new Date().toISOString()
      await atomicWrite(file, `${JSON.stringify(snapshot())}\n`)
      dirty = false
    },
  }
}

export type FeatureHistoryStore = ReturnType<typeof createFeatureHistoryStore>

export async function openFeatureHistoryStore(file: string, nowMs = Date.now()): Promise<FeatureHistoryStore> {
  let initial: StoredFeatureHistoryState
  try {
    const text = await readFile(file, 'utf8')
    initial = checkedHistoryState(JSON.parse(text))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    initial = emptyState(nowMs)
  }
  return createFeatureHistoryStore(initial, file)
}

export function historyResolutionForWindow(sinceMs: number, untilMs: number, nowMs: number): FeatureHistoryResolution | undefined {
  const width = untilMs - sinceMs
  if (width <= 0) return undefined
  for (const resolution of featureHistoryResolutions) {
    if (sinceMs < nowMs - featureHistoryRetentionMs[resolution]) continue
    const bucketWidth = historyBucketMs[resolution]
    if (Math.ceil(width / bucketWidth) > featureHistoryMaxBuckets) continue
    return resolution
  }
  return undefined
}

export function historyWindowFits(resolution: FeatureHistoryResolution, sinceMs: number, untilMs: number, nowMs: number) {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs >= untilMs) return false
  if (sinceMs < nowMs - featureHistoryRetentionMs[resolution]) return false
  return Math.ceil((untilMs - sinceMs) / historyBucketMs[resolution]) <= featureHistoryMaxBuckets
}

function historyEvidenceWindow(rawOldestMs: number | null, rawNewestAt: string | null): FeatureHistoryEvidenceWindow {
  const oldest = iso(rawOldestMs)
  return { rawOldestAt: oldest, rawNewestAt, historyOnlyBefore: oldest }
}

function gapsForWindow(gaps: readonly FeatureHistoryGap[], startMs: number, endMs: number) {
  return gaps.filter(gap => Date.parse(gap.start) < endMs && Date.parse(gap.end) > startMs)
    .map(gap => ({ ...gap }))
}

function historyCompleteness(gaps: readonly FeatureHistoryGap[]): FeatureHistoryCompleteness {
  return {
    status: 'projected-history',
    reason: gaps.length
      ? `历史统计来自持久化低基数投影；所选窗口有 ${gaps.length} 段投影未覆盖，已保留原统计并标明缺口。`
      : '历史统计来自持久化低基数投影；原始记录被淘汰后仍保留聚合，但详细证据仅覆盖原始证据保留窗口。',
    gaps: gaps.map(gap => ({ ...gap })),
  }
}
