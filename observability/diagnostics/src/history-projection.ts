// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import { controlBrowserObservationNodeId, telemetryRecordIdentity, type ObservationRecordReader, type TelemetryRecord } from '../../telemetry/contracts/evidence.js'
import type { FeatureCatalog } from './feature-analysis.js'
import {
  analyzeGroupedBusinessInstances, businessIdentityTokens, businessInstances,
  type BusinessAnalysis, type BusinessInstance,
} from './feature-analysis.js'
import {
  addHistoryContribution, emptyStoredHistoryRow, featureHistoryDimensionOf, historyBucketMs, historyBucketStart,
  historyDimensionKey, historyDurationValue, historyRowsForContributions, removeHistoryContribution,
  type FeatureHistoryContribution, type StoredFeatureHistoryRow,
} from './history.js'
import { openFeatureHistoryStore, type FeatureHistoryStore, type StoredRoot } from './history-store.js'
import {
  alignDown, alignUp, boundWorkQueue, classifyReadFailure, insertWorkInterval, resolveOwnedBuckets, takeBackgroundWork,
  type ReadFailureReason, type WorkInterval,
} from './history-plan.js'
import type {
  FeatureHistoryProjectionHealth, FeatureHistoryResolution, FeatureHistoryResult,
  FeatureVersionQualityResult, VersionQualityComparisonResult,
} from '../contracts/history.js'
import { featureHistoryRetentionMs } from '../contracts/history.js'

const baseWidthMs = historyBucketMs['5m']
const defaultLiveWindowMs = 60 * 60 * 1000
const defaultMarginMs = 30 * 60 * 1000
const defaultChunkMs = 60 * 60 * 1000
const defaultTimerMs = 60 * 1000
const defaultMinRefreshIntervalMs = 60_000
const maxUnavailableReadAttempts = 3
const defaultStartupWindowMs = 60 * 60 * 1000
const defaultBackfillSliceMs = 2 * 60 * 60 * 1000
const defaultBackgroundSliceMs = 6 * 60 * 60 * 1000
const maxDirtyIntervals = 64

const defaultMaxPassRecords = 40_000
const defaultMaxPassBytes = 24 * 1024 * 1024
const lifecycleEventNames: ReadonlySet<string> = new Set(['operation.started', 'operation.completed', 'operation.failed'])
const yieldEventLoop = () => new Promise<void>(resolve => setImmediate(resolve))

interface CatalogFilterIndex {
  readonly operations: ReadonlySet<string>
  readonly roots: ReadonlySet<string>
  readonly checkpoints: ReadonlySet<string>
  readonly components: ReadonlySet<string>
  readonly attributeKeys: ReadonlySet<string>
}

interface IntervalReadOutcome {
  interval: Interval
  failed: ReadFailureReason[]
  budgetStopped: boolean
  startedFresh: boolean
  maxCoveredEnd: number
}

interface Interval extends WorkInterval {}

export interface BusinessConclusionState {
  bucketStart: number
  pending: boolean
  evidenceEndedAt?: number
  concludedAt?: number
  startedAt?: number
  outcome?: BusinessAnalysis['status']
  featureId?: string
  componentId?: string
  version?: string
}

export type BusinessJoinResult =
  | { ok: true; state: BusinessConclusionState }
  | { ok: false; reason: 'stale-for-legacy-watermark'; bucketStart: number; watermark: number }

const settledOutcome = (outcome: BusinessAnalysis['status'] | undefined) =>
  outcome === 'completed' || outcome === 'failed' || outcome === 'recovered'

const hasConclusionMetadata = (state: BusinessConclusionState) =>
  state.outcome !== undefined && state.startedAt !== undefined
  && state.featureId !== undefined && state.componentId !== undefined && state.version !== undefined

const conclusionRank = (state: BusinessConclusionState) =>
  !hasConclusionMetadata(state) ? 0 : settledOutcome(state.outcome) ? 2 : 1

const outcomeTieOrder: Record<BusinessAnalysis['status'], number> = {
  pending: 0,
  unmatched: 1,
  failed: 2,
  recovered: 3,
  completed: 4,
}

const compareAscii = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

const compareConclusions = (left: BusinessConclusionState, right: BusinessConclusionState): number => {
  const rankDelta = conclusionRank(left) - conclusionRank(right)
  if (rankDelta !== 0) return rankDelta
  const leftConcluded = left.concludedAt ?? left.evidenceEndedAt ?? Number.NEGATIVE_INFINITY
  const rightConcluded = right.concludedAt ?? right.evidenceEndedAt ?? Number.NEGATIVE_INFINITY
  if (leftConcluded !== rightConcluded) return leftConcluded - rightConcluded
  const endDelta = (left.evidenceEndedAt ?? Number.NEGATIVE_INFINITY) - (right.evidenceEndedAt ?? Number.NEGATIVE_INFINITY)
  if (endDelta !== 0) return endDelta
  const outcomeDelta = outcomeTieOrder[left.outcome!] - outcomeTieOrder[right.outcome!]
  if (outcomeDelta !== 0) return outcomeDelta
  return compareAscii(left.featureId!, right.featureId!)
    || compareAscii(left.componentId!, right.componentId!)
    || compareAscii(left.version!, right.version!)
}

export function joinBusinessState(left: BusinessConclusionState, right: BusinessConclusionState): BusinessJoinResult {
  const leftMeta = hasConclusionMetadata(left)
  const rightMeta = hasConclusionMetadata(right)
  const bucketStart = Math.min(left.bucketStart, right.bucketStart)
  const startedAt = left.startedAt === undefined ? right.startedAt
    : right.startedAt === undefined ? left.startedAt
      : Math.min(left.startedAt, right.startedAt)
  if (!leftMeta && !rightMeta) {
    const evidenceEndedAt = left.evidenceEndedAt === undefined ? right.evidenceEndedAt
      : right.evidenceEndedAt === undefined ? left.evidenceEndedAt
        : Math.max(left.evidenceEndedAt, right.evidenceEndedAt)
    return {
      ok: true,
      state: {
        bucketStart,
        pending: left.pending && right.pending,
        ...(evidenceEndedAt === undefined ? {} : { evidenceEndedAt }),
      },
    }
  }
  if (!leftMeta && left.evidenceEndedAt !== undefined) {
    const rightEnd = right.evidenceEndedAt ?? Number.NEGATIVE_INFINITY
    if (rightEnd < left.evidenceEndedAt) {
      return { ok: false, reason: 'stale-for-legacy-watermark', bucketStart: left.bucketStart, watermark: left.evidenceEndedAt }
    }
  }
  if (!rightMeta && right.evidenceEndedAt !== undefined) {
    const leftEnd = left.evidenceEndedAt ?? Number.NEGATIVE_INFINITY
    if (leftEnd < right.evidenceEndedAt) {
      return { ok: false, reason: 'stale-for-legacy-watermark', bucketStart: right.bucketStart, watermark: right.evidenceEndedAt }
    }
  }
  const winner = !leftMeta ? right : !rightMeta ? left : compareConclusions(left, right) >= 0 ? left : right
  return {
    ok: true,
    state: {
      bucketStart,
      pending: !settledOutcome(winner.outcome),
      ...(winner.evidenceEndedAt === undefined ? {} : { evidenceEndedAt: winner.evidenceEndedAt }),
      ...(winner.concludedAt === undefined ? {} : { concludedAt: winner.concludedAt }),
      ...(startedAt === undefined ? {} : { startedAt }),
      outcome: winner.outcome!,
      featureId: winner.featureId!,
      componentId: winner.componentId!,
      version: winner.version!,
    },
  }
}

function joinBusinessStates(states: readonly BusinessConclusionState[]): BusinessJoinResult {
  const ordered = [
    ...states.filter(hasConclusionMetadata),
    ...states.filter(state => !hasConclusionMetadata(state)),
  ]
  let current: BusinessConclusionState = { ...ordered[0]! }
  for (const next of ordered.slice(1)) {
    const joined = joinBusinessState(current, next)
    if (!joined.ok) return joined
    current = joined.state
  }
  return { ok: true, state: current }
}

interface TrackedBusiness extends BusinessConclusionState {
  rootKey: string
  aliases: Set<string>
  initialGroupKeys: Set<string>
}

export interface HistoryRawCoverage {
  oldestAt: string | null
  newestAt: string | null
  available?: boolean
}

export type { FeatureHistoryProjectionHealth }

export interface FeatureHistoryProjectionOptions {
  file: string
  observation: ObservationRecordReader
  catalog: FeatureCatalog
  now: () => number
  visibleNodeIds: () => readonly string[]
  rawCoverage: () => HistoryRawCoverage | Promise<HistoryRawCoverage>
  observe?: Pick<ObserveService, 'event'>
  liveWindowMs?: number
  marginMs?: number
  chunkMs?: number
  timerMs?: number
  minRefreshIntervalMs?: number
  startupWindowMs?: number
  backfillSliceMs?: number
  backgroundSliceMs?: number
  maxPassRecords?: number
  maxPassBytes?: number
}

export interface FeatureHistoryQuery {
  resolution: FeatureHistoryResolution
  sinceMs: number
  untilMs: number
  featureId?: string
  componentId?: string
  version?: string
  nowMs: number
}

export interface VersionQualityQuery {
  resolution: FeatureHistoryResolution
  sinceMs: number
  untilMs: number
  featureId?: string
  componentId?: string
  nowMs: number
}

export interface VersionComparisonQuery extends VersionQualityQuery {
  baselineVersion: string
  candidateVersion: string
}

export interface FeatureHistoryReadOptions {
  refresh?: boolean
}

const iso = (ms: number) => new Date(ms).toISOString()
const identityKey = (kind: string, id: string) => `${kind}\u0000${id}`
const operationKey = (componentId: string, name: string) => `${componentId}\u0000${name}`
const visibleObservationNode = (nodeId: string, visible: ReadonlySet<string>) =>
  nodeId === 'server' || nodeId !== controlBrowserObservationNodeId && visible.has(nodeId)
const retentionFloorFor = (nowMs: number) =>
  alignDown(nowMs - featureHistoryRetentionMs['1d'] - historyBucketMs['1d'])

function buildCatalogFilterIndex(catalog: FeatureCatalog): CatalogFilterIndex {
  const operations = new Set<string>()
  const roots = new Set<string>()
  const checkpoints = new Set<string>()
  const components = new Set<string>()
  const attributeKeys = new Set<string>(['name'])
  for (const feature of catalog.features) {
    for (const path of feature.paths) {
      path.operations.forEach((operation, index) => {
        const key = operationKey(operation.componentId, operation.name)
        operations.add(key)
        components.add(operation.componentId)
        if (index === 0) roots.add(key)
        if (operation.parent) {
          operations.add(operationKey(operation.parent.componentId, operation.parent.name))
          components.add(operation.parent.componentId)
        }
        for (const checkpoint of operation.checkpoints) {
          checkpoints.add(operationKey(operation.componentId, checkpoint.event))
          if (checkpoint.attributes) {
            for (const attrKey of Object.keys(checkpoint.attributes)) attributeKeys.add(attrKey)
          }
        }
      })
    }
  }
  return { operations, roots, checkpoints, components, attributeKeys }
}

function isProjectionRelevantRecord(
  record: TelemetryRecord,
  index: CatalogFilterIndex,
  rootsByIdentity: ReadonlyMap<string, StoredRoot>,
): boolean {
  if (record.kind === 'snapshot') return false
  if (record.status === 'error') return true
  if (record.rolloutId || record.transactionId) return true
  const tokens = businessIdentityTokens(record)
  for (const identity of tokens) {
    if (identity.kind !== 'operationId' && identity.kind !== 'traceId') return true
    if (rootsByIdentity.size > 0 && rootsByIdentity.has(identityKey(identity.kind, identity.id))) return true
  }
  const opKey = operationKey(record.componentId, record.name)
  if (index.operations.has(opKey)) return true
  if (lifecycleEventNames.has(record.name)) {
    const opName = record.attributes?.name
    if (typeof opName === 'string' && opName) {
      if (index.operations.has(operationKey(record.componentId, opName))) return true
    } else if (index.components.has(record.componentId)) {
      return true
    }
  } else if (index.checkpoints.has(opKey)) {
    return true
  }
  if (rootsByIdentity.size > 0 && rootsByIdentity.has(identityKey('traceId', record.traceId))) return true
  return false
}

function isCatalogRootRecord(record: TelemetryRecord, roots: ReadonlySet<string>): boolean {
  if (record.kind === 'span') return roots.has(operationKey(record.componentId, record.name))
  if (record.kind === 'event' && lifecycleEventNames.has(record.name) && typeof record.attributes?.name === 'string') {
    return roots.has(operationKey(record.componentId, record.attributes.name))
  }
  return false
}

function isRelevantBusinessInstance(
  instance: BusinessInstance,
  roots: ReadonlySet<string>,
  rootsByIdentity: ReadonlyMap<string, StoredRoot>,
): boolean {
  for (const record of instance.records) {
    if (isCatalogRootRecord(record, roots)) return true
    if (rootsByIdentity.size > 0) {
      for (const identity of businessIdentityTokens(record)) {
        if (rootsByIdentity.has(identityKey(identity.kind, identity.id))) return true
      }
    }
  }
  return false
}

function compactRecordForProjection(record: TelemetryRecord, allowedAttributes: ReadonlySet<string>): TelemetryRecord {
  let attributes: TelemetryRecord['attributes']
  if (record.attributes) {
    for (const [key, value] of Object.entries(record.attributes)) {
      if (!allowedAttributes.has(key)) continue
      attributes ??= {}
      attributes[key] = value
    }
    for (const identity of businessIdentityTokens(record)) {
      const value = record.attributes[identity.kind]
      if (value === undefined) continue
      attributes ??= {}
      attributes[identity.kind] = value
    }
  }
  return {
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
    ...(record.operationId !== undefined ? { operationId: record.operationId } : {}),
    ...(record.transactionId !== undefined ? { transactionId: record.transactionId } : {}),
    ...(record.rolloutId !== undefined ? { rolloutId: record.rolloutId } : {}),
    traceId: record.traceId,
    spanId: record.spanId,
    ...(record.parentSpanId !== undefined ? { parentSpanId: record.parentSpanId } : {}),
    name: record.name,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    status: record.status,
    nodeId: record.nodeId,
    componentId: record.componentId,
    version: record.version,
    ...(attributes ? { attributes } : {}),
  }
}

function estimateCompactRecordBytes(record: TelemetryRecord): number {
  let bytes = 200
    + record.traceId.length + record.spanId.length + record.name.length
    + record.startedAt.length + record.endedAt.length
    + record.nodeId.length + record.componentId.length + record.version.length
    + (record.operationId?.length ?? 0)
    + (record.transactionId?.length ?? 0)
    + (record.rolloutId?.length ?? 0)
    + (record.parentSpanId?.length ?? 0)
  if (record.attributes) {
    for (const [key, value] of Object.entries(record.attributes)) {
      bytes += key.length + (typeof value === 'string' ? value.length : 12) + 16
    }
  }
  return bytes
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const ordered = intervals.filter(interval => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.start < interval.end)
    .map(interval => ({ start: alignDown(interval.start), end: alignUp(interval.end) }))
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: Interval[] = []
  for (const interval of ordered) {
    const last = merged.at(-1)
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end)
    else merged.push(interval)
  }
  return merged
}

function mergeRawRanges(ranges: readonly Interval[]): Interval[] {
  const ordered = ranges.filter(range => Number.isFinite(range.start) && Number.isFinite(range.end) && range.start < range.end)
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: Interval[] = []
  for (const range of ordered) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ start: range.start, end: range.end })
  }
  return merged
}

export async function openFeatureHistoryProjection(options: FeatureHistoryProjectionOptions): Promise<FeatureHistoryProjection> {
  const nowMs = options.now()
  let store: FeatureHistoryStore | undefined
  let storageError: Error | undefined
  try {
    store = await openFeatureHistoryStore(options.file, nowMs)
  } catch (error) {
    storageError = error instanceof Error ? error : new Error(String(error))
  }
  return new FeatureHistoryProjection(options, store, storageError)
}

export class FeatureHistoryProjection {
  private readonly liveWindowMs: number
  private readonly marginMs: number
  private readonly chunkMs: number
  private readonly timerMs: number
  private readonly minRefreshIntervalMs: number
  private readonly startupWindowMs: number
  private readonly backfillSliceMs: number
  private readonly backgroundSliceMs: number
  private readonly settlementWindowMs: number
  private readonly maxPassRecords: number
  private readonly maxPassBytes: number
  private readonly catalogIndex: CatalogFilterIndex
  private backfillRemaining: Interval | undefined
  private dirty: Interval[] = []
  private revisitAfterDirty: Interval[] = []
  private pending = false
  private startupPending = true
  private timer: ReturnType<typeof setTimeout> | undefined
  private debounce: ReturnType<typeof setTimeout> | undefined
  private queue: Promise<void> = Promise.resolve()
  private running: Promise<void> | undefined
  private lastRefreshAtMs = 0
  private closed = false
  private lastError: Error | undefined
  private evidenceUnavailable = false
  private latestReadAtMs = 0
  private unavailableFailures = new Map<number, number>()
  private foldedFragments = new Map<string, number>()
  private unownedRescheduleGuard = new Map<number, number>()

  constructor(
    private readonly options: FeatureHistoryProjectionOptions,
    private readonly store: FeatureHistoryStore | undefined,
    private readonly storageError: Error | undefined,
  ) {
    this.maxPassRecords = Math.max(1, Math.floor(options.maxPassRecords ?? defaultMaxPassRecords))
    this.maxPassBytes = Math.max(1024, Math.floor(options.maxPassBytes ?? defaultMaxPassBytes))
    this.catalogIndex = buildCatalogFilterIndex(options.catalog)
    this.liveWindowMs = options.liveWindowMs ?? defaultLiveWindowMs
    this.marginMs = options.marginMs ?? defaultMarginMs
    this.chunkMs = Math.max(options.chunkMs ?? defaultChunkMs, baseWidthMs)
    this.timerMs = options.timerMs ?? defaultTimerMs
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? defaultMinRefreshIntervalMs
    this.startupWindowMs = options.startupWindowMs ?? defaultStartupWindowMs
    this.backfillSliceMs = Math.max(options.backfillSliceMs ?? defaultBackfillSliceMs, baseWidthMs)
    this.backgroundSliceMs = Math.max(
      options.backgroundSliceMs ?? defaultBackgroundSliceMs, this.backfillSliceMs, baseWidthMs,
    )
    this.settlementWindowMs = Math.max(baseWidthMs, this.backgroundSliceMs - baseWidthMs - 5 * this.marginMs)
    this.lastRefreshAtMs = store?.coverage.refreshedAt ? Date.parse(store.coverage.refreshedAt) : 0
  }

  get available() { return Boolean(this.store) && !this.storageError }

  health(): FeatureHistoryProjectionHealth {
    if (!this.store || this.storageError) {
      return {
        available: false, refreshedAt: null, rawOldestAt: null, rawNewestAt: null, gaps: [],
        unavailableReason: this.storageError?.message ?? 'history store unavailable',
      }
    }
    const coverage = this.store.coverage
    return {
      available: true,
      refreshedAt: coverage.refreshedAt,
      rawOldestAt: coverage.rawOldestAt,
      rawNewestAt: coverage.rawNewestAt,
      gaps: coverage.gaps.map(gap => ({ ...gap })),
    }
  }

  notify(records: readonly TelemetryRecord[]) {
    if (!this.store || this.closed) return
    const nowMs = this.options.now()
    const liveStart = alignDown(nowMs - this.liveWindowMs)
    const floor = retentionFloorFor(nowMs)
    const ceiling = alignUp(nowMs + 1) + this.marginMs
    const roots = this.store.roots
    const visible = new Set(this.options.visibleNodeIds())
    const enqueue = (start: number, end: number) => {
      const clamped = { start: Math.max(alignDown(start), floor), end: Math.min(alignUp(end), ceiling) }
      if (clamped.start >= clamped.end) return
      this.dirty = insertWorkInterval(this.dirty, clamped, maxDirtyIntervals)
    }
    let changed = false
    for (const record of records) {
      if (record.kind === 'snapshot') continue
      if (!visibleObservationNode(record.nodeId, visible) || !isProjectionRelevantRecord(record, this.catalogIndex, roots)) continue
      const at = Date.parse(record.startedAt)
      if (!Number.isFinite(at)) continue
      const bucketStart = alignDown(at)
      this.pending = true
      changed = true
      for (let clearBucket = alignDown(bucketStart - this.marginMs); clearBucket < bucketStart + baseWidthMs + this.marginMs; clearBucket += baseWidthMs) {
        this.unownedRescheduleGuard.delete(clearBucket)
      }
      if (bucketStart < liveStart + this.marginMs) {
        enqueue(bucketStart - this.marginMs, bucketStart + baseWidthMs + this.marginMs)
      }
      const effectiveBudget = Math.floor(this.backgroundSliceMs / baseWidthMs) * baseWidthMs
      for (const identity of businessIdentityTokens(record)) {
        const key = identityKey(identity.kind, identity.id)
        const root = roots.get(key)
        if (root === undefined) continue
        this.foldedFragments.delete(root.rootKey ?? key)
        this.unownedRescheduleGuard.delete(root.bucketStart)
        if (root.bucketStart >= liveStart && bucketStart >= liveStart) continue
        const end = Math.min(Math.max(root.bucketStart, bucketStart) + baseWidthMs, ceiling)
        if (end > root.bucketStart && end - root.bucketStart + 3 * this.marginMs <= effectiveBudget) {
          enqueue(root.bucketStart, end)
        }
      }
    }
    if (!changed) return
    this.armDebounce()
  }

  start() {
    if (!this.store || this.closed || this.timer) return
    this.armTimer()
    void this.refresh().catch(error => this.recordFailure(error))
  }

  private armTimer(delayMs = this.timerMs) {
    if (this.closed || !this.store) return
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.closed) return
      const next = () => { if (!this.closed && !this.timer) this.armTimer() }
      this.refresh().catch(error => this.recordFailure(error)).finally(next)
    }, delayMs)
    this.timer.unref()
  }

  async close() {
    this.closed = true
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = undefined }
    await this.queue
    if (this.store) await this.store.save()
  }

  private armDebounce(delayMs = 50) {
    if (this.closed || this.debounce) return
    this.debounce = setTimeout(() => {
      this.debounce = undefined
      if (this.closed) return
      void this.refresh().catch(error => this.recordFailure(error))
    }, delayMs)
    this.debounce.unref()
  }

  private recordFailure(error: unknown) {
    this.lastError = error instanceof Error ? error : new Error(String(error))
    this.options.observe?.event('control.feature-history.projection_failed', { reason: this.lastError.name })
  }

  refresh(options: { force?: boolean } = {}): Promise<void> {
    if (!this.store || this.storageError) {
      return Promise.reject(new HttpError(503, 'feature history storage unavailable'))
    }
    if (this.closed) return Promise.resolve()
    if (this.running) return this.running
    const run = this.queue.then(() => this.refreshSerialized(options), () => this.refreshSerialized(options))
    this.queue = run.then(() => undefined, error => { this.recordFailure(error) })
    this.running = run
    const release = () => { if (this.running === run) this.running = undefined }
    void run.then(release, release)
    return run
  }

  private async refreshSerialized(options: { force?: boolean }) {
    const store = this.store
    if (!store) throw new HttpError(503, 'feature history storage unavailable')
    if (this.closed) return
    const nowMs = this.options.now()
    if (!options.force && nowMs - this.lastRefreshAtMs < this.minRefreshIntervalMs) {
      if ((this.pending || this.backfillRemaining || this.dirty.length > 0 || this.revisitAfterDirty.length > 0) && !this.debounce) {
        this.armDebounce(this.minRefreshIntervalMs - (nowMs - this.lastRefreshAtMs))
      }
      if (this.timer) this.armTimer(this.timerMs)
      return
    }
    const hadActivity = this.pending || this.startupPending || Boolean(this.backfillRemaining) || this.dirty.length > 0 || this.revisitAfterDirty.length > 0
    const intervals: Interval[] = []
    const coverage = await this.options.rawCoverage()
    if (coverage.available === false) {
      if (!this.evidenceUnavailable) {
        this.evidenceUnavailable = true
        this.options.observe?.event('control.feature-history.evidence_unavailable', { refreshedAt: iso(nowMs) })
      }
      return
    }
    if (this.evidenceUnavailable) {
      this.evidenceUnavailable = false
      this.options.observe?.event('control.feature-history.evidence_available', { refreshedAt: iso(nowMs) })
    }
    const rawOldestMs = coverage.oldestAt ? Date.parse(coverage.oldestAt) : Number.NaN
    const knownRawOldestMs = Number.isFinite(rawOldestMs) ? rawOldestMs : null
    const knownRawOldestBucket = knownRawOldestMs === null ? null : Math.ceil(knownRawOldestMs / baseWidthMs) * baseWidthMs
    const liveStart = alignDown(nowMs - this.liveWindowMs)
    const liveEnd = alignUp(nowMs + 1)
    const horizonEnd = liveEnd + this.marginMs
    const storedBoundaryLostRaw = store.coverage.rawBoundaryLostAt
    const storedBoundaryLostMs = storedBoundaryLostRaw ? Date.parse(storedBoundaryLostRaw) : Number.NaN
    let boundaryLostAt: number | null = Number.isFinite(storedBoundaryLostMs) ? storedBoundaryLostMs : null
    if (boundaryLostAt === null && knownRawOldestMs === null && store.coverage.rawOldestAt !== null) boundaryLostAt = nowMs
    if (boundaryLostAt !== null && knownRawOldestMs !== null && knownRawOldestMs >= boundaryLostAt) boundaryLostAt = null
    const boundaryLostActive = boundaryLostAt !== null
    const liveOnlyUnknownBoundary = knownRawOldestBucket === null && !boundaryLostActive
    const ownershipFloor = boundaryLostAt !== null
      ? Math.max(knownRawOldestBucket ?? Number.NEGATIVE_INFINITY, alignUp(boundaryLostAt))
      : knownRawOldestBucket
    const ownsBucket = (bucketStart: number) => {
      if (ownershipFloor !== null && bucketStart < ownershipFloor) return false
      if (liveOnlyUnknownBoundary && bucketStart < liveStart) return false
      return true
    }
    const previousLiveEnd = alignUp(this.lastRefreshAtMs + 1)
    const liveTail = store.coverage.gaps.find(gap => gap.reason === 'backfill-pending'
      && Date.parse(gap.end) === previousLiveEnd && Date.parse(gap.start) > liveStart)
    intervals.push({ start: liveTail ? Date.parse(liveTail.start) : liveStart, end: liveEnd })
    const pendingStartup = this.startupPending
    const pendingBackfill = this.backfillRemaining
    const pendingDirty = this.dirty
    const pendingRevisit = this.revisitAfterDirty
    let consumedBackfill: Interval | undefined
    let backfillTargetEnd = liveStart
    this.dirty = []
    this.revisitAfterDirty = []
    try {
      let backfillRange: Interval | undefined
      if (pendingStartup) {
        this.startupPending = false
        if (boundaryLostActive) {
          this.backfillRemaining = pendingBackfill
        } else {
          const lastRefreshMs = store.coverage.refreshedAt ? Date.parse(store.coverage.refreshedAt) : Number.NaN
          const fallbackStart = alignDown(nowMs - Math.max(this.startupWindowMs, this.liveWindowMs))
          let reconcileStart = fallbackStart
          if (knownRawOldestMs !== null) {
            reconcileStart = Number.isFinite(lastRefreshMs)
              ? Math.max(knownRawOldestMs, lastRefreshMs - this.marginMs - baseWidthMs)
              : knownRawOldestMs
          }
          let start = alignDown(reconcileStart)
          const persistedBackfillStarts = store.coverage.gaps
            .filter(gap => gap.reason === 'backfill-pending')
            .map(gap => Date.parse(gap.start))
            .filter(value => Number.isFinite(value))
          if (persistedBackfillStarts.length) start = Math.min(start, alignDown(Math.min(...persistedBackfillStarts)))
          if (knownRawOldestBucket !== null) start = Math.max(start, knownRawOldestBucket)
          start = Math.max(start, retentionFloorFor(nowMs))
          if (start < liveStart) {
            backfillRange = { start, end: liveStart }
            this.backfillRemaining = undefined
          } else {
            this.backfillRemaining = undefined
          }
        }
      } else if (pendingBackfill) {
        if (boundaryLostActive) {
          this.backfillRemaining = pendingBackfill
        } else {
          const remaining = pendingBackfill
          const start = Math.max(alignDown(remaining.start), retentionFloorFor(nowMs), knownRawOldestBucket ?? Number.NEGATIVE_INFINITY)
          if (start < remaining.end) backfillRange = { start, end: remaining.end }
          else this.backfillRemaining = undefined
        }
      }
      const unresolvedFloor = boundaryLostActive ? alignUp(boundaryLostAt!) : undefined
      const deferredDirty: Interval[] = []
      const queuedDirty: Interval[] = []
      for (const interval of pendingDirty) {
        const defer = boundaryLostActive ? interval.end <= unresolvedFloor! : liveOnlyUnknownBoundary && interval.end <= liveStart
        if (defer) deferredDirty.push(interval)
        else queuedDirty.push(interval)
      }
      if (queuedDirty.length === 0 && pendingRevisit.length > 0) {
        for (const interval of pendingRevisit) {
          const defer = boundaryLostActive ? interval.end <= unresolvedFloor! : liveOnlyUnknownBoundary && interval.end <= liveStart
          if (defer) deferredDirty.push(interval)
          else queuedDirty.push(interval)
        }
      } else {
        this.revisitAfterDirty = [...pendingRevisit]
      }
      const dirtyWork = takeBackgroundWork(mergeIntervals(queuedDirty), this.backgroundSliceMs,
        { marginMs: this.marginMs, bucketWidthMs: baseWidthMs })
      intervals.push(...dirtyWork.intervals)
      const deferredFromPlan = dirtyWork.deferred
      if (backfillRange && this.revisitAfterDirty.length === 0) {
        const sliceMs = Math.min(this.backfillSliceMs, this.backgroundSliceMs - dirtyWork.readSpanMs - 3 * this.marginMs)
        if (sliceMs >= baseWidthMs) {
          const sliceEnd = Math.min(backfillRange.end, backfillRange.start + sliceMs)
          const slice = { start: backfillRange.start, end: sliceEnd }
          intervals.push(slice)
          consumedBackfill = slice
          backfillTargetEnd = backfillRange.end
          this.backfillRemaining = sliceEnd < backfillRange.end ? { start: sliceEnd, end: backfillRange.end } : undefined
        } else {
          this.backfillRemaining = backfillRange
        }
      } else if (backfillRange) {
        this.backfillRemaining = backfillRange
      }
      this.pending = false
      const visible = new Set(this.options.visibleNodeIds())
      const merged = mergeIntervals(intervals)
        .map(interval => ({ start: interval.start, end: Math.min(interval.end, horizonEnd) }))
        .filter(interval => interval.start < interval.end)
      const roots = store.roots
      const { records, coverage: readCoverage, outcomes: intervalReads } =
        await this.readPassWithinBudget(merged, visible, horizonEnd, roots)
      const covered = mergeRawRanges(readCoverage)
      const ownedBuckets = resolveOwnedBuckets({
        intervals: merged, covered, marginMs: this.marginMs, bucketWidthMs: baseWidthMs, accept: ownsBucket,
      })
      const settledBuckets = new Set<number>()
      const advancePast = (start: number): number => {
        let cursor = alignDown(start)
        while (settledBuckets.has(cursor)) cursor += baseWidthMs
        return cursor
      }
      const foldReschedule: Interval[] = []
      const revisitReschedule: Interval[] = []
      type UnownedReschedulePlan =
        | { own: number; ended: number; kind: 'legacy'; dirtyRange: Interval }
        | { own: number; ended: number; kind: 'unindexed-ancestor'; ancestor: number; dirtyRange: Interval; revisitRange: Interval }
        | { own: number; ended: number; kind: 'direct'; dirtyRange: Interval }
      const unownedPlans: UnownedReschedulePlan[] = []
      let nextFoldedFragments: Map<string, number> | undefined
      let nextUnownedRescheduleGuard: Map<number, number> | undefined
      const failureInfo: Array<{ interval: Interval; hasBusy: boolean; hasUnavailable: boolean; retryableUnavailable: boolean }> = []
      if (!this.closed) {
        for (const { interval, failed, budgetStopped, startedFresh, maxCoveredEnd } of intervalReads) {
          let until = interval.end
          if (budgetStopped) {
            until = Math.max(interval.start, Math.min(interval.end, alignDown(maxCoveredEnd - this.marginMs)))
            if (startedFresh && until === interval.start && failed.every(reason => reason === 'read-budget')) {
              until = Math.min(interval.end, interval.start + baseWidthMs)
              failed.push('read-budget')
            }
            if (until < interval.end) {
              if (consumedBackfill && until < consumedBackfill.end && interval.end > consumedBackfill.start) {
                this.backfillRemaining = { start: Math.max(until, consumedBackfill.start), end: backfillTargetEnd }
                if (until < consumedBackfill.start) deferredFromPlan.push({ start: until, end: consumedBackfill.start })
                if (interval.end > backfillTargetEnd) deferredFromPlan.push({ start: backfillTargetEnd, end: interval.end })
              } else {
                deferredFromPlan.push({ start: until, end: interval.end })
              }
            }
          }
          if (!failed.length) continue
          const reason: ReadFailureReason = failed.includes('observation-unavailable') ? 'observation-unavailable'
            : failed.includes('busy') ? 'busy' : 'read-budget'
          const unavailableBuckets: number[] = []
          for (let bucketStart = interval.start; bucketStart < until; bucketStart += baseWidthMs) {
            if (!ownsBucket(bucketStart)) continue
            if (ownedBuckets.has(bucketStart)) continue
            store.recordGap({ resolution: '5m', start: iso(bucketStart), end: iso(bucketStart + baseWidthMs), reason }, nowMs)
            if (reason === 'observation-unavailable') unavailableBuckets.push(bucketStart)
          }
          if (reason === 'observation-unavailable') {
            for (const bucketStart of unavailableBuckets) {
              this.unavailableFailures.set(bucketStart, (this.unavailableFailures.get(bucketStart) ?? 0) + 1)
            }
          }
          failureInfo.push({
            interval,
            hasBusy: failed.includes('busy'),
            hasUnavailable: failed.includes('observation-unavailable'),
            retryableUnavailable: reason === 'observation-unavailable' && unavailableBuckets.length > 0
              && unavailableBuckets.some(bucketStart => (this.unavailableFailures.get(bucketStart) ?? 0) < maxUnavailableReadAttempts),
          })
        }
        store.clearGaps(ownedBuckets, nowMs)
        for (const bucketStart of ownedBuckets) this.unavailableFailures.delete(bucketStart)
      }
      let bucketsReplaced = 0
      let scheduledDirty = false
      if (!records.length) {
        const emptyBuckets = [...ownedBuckets]
        for (const bucketStart of emptyBuckets) settledBuckets.add(bucketStart)
        const confirmable = new Set(emptyBuckets.filter(bucketStart => store.isIndexedBucket(bucketStart) || !store.hasBaseRows(bucketStart)))
        if (confirmable.size) store.markIndexed(confirmable, nowMs)
      } else {
        const instances = businessInstances(records).filter(instance =>
          isRelevantBusinessInstance(instance, this.catalogIndex.roots, roots))
        const analyses = analyzeGroupedBusinessInstances(instances, this.options.catalog)
        const recordedGaps = store.coverage.gaps
        const permanentlyGapped = (bucketStart: number) => recordedGaps.some(gap =>
          (gap.reason === 'read-budget'
            || (gap.reason === 'observation-unavailable' && (this.unavailableFailures.get(bucketStart) ?? 0) >= maxUnavailableReadAttempts))
          && Date.parse(gap.start) <= bucketStart && Date.parse(gap.end) >= bucketStart + baseWidthMs)
        const aliasesOf = (analysis: BusinessAnalysis): string[] => analysis.identityAliases?.length
          ? analysis.identityAliases.map(identity => identityKey(identity.kind, identity.id))
          : [identityKey(analysis.identityKind, analysis.businessId)]
        const effectiveBackgroundBudgetMs = Math.floor(this.backgroundSliceMs / baseWidthMs) * baseWidthMs
        const logicalRange = (start: number, end: number): Interval => ({ start: alignDown(start), end: Math.min(alignUp(end), horizonEnd) })
        const fitsBackgroundBudget = (range: Interval) =>
          range.start < range.end && range.end - range.start + 3 * this.marginMs <= effectiveBackgroundBudgetMs
        const queueFoldRange = (range: Interval) => {
          if (range.start < horizonEnd && range.start < range.end) foldReschedule.push(range)
        }
        const queueRevisitRange = (range: Interval) => {
          if (range.start < horizonEnd && range.start < range.end) revisitReschedule.push(range)
        }
        const foldRangeFor = (rootBucket: number, evidenceEnd: number): Interval =>
          logicalRange(rootBucket, Math.max(rootBucket + baseWidthMs, evidenceEnd + 1))
        const scheduleFold = (rootBucket: number, evidenceEnd: number): boolean => {
          if (permanentlyGapped(rootBucket) || !ownsBucket(rootBucket)) return false
          const range = foldRangeFor(rootBucket, evidenceEnd)
          if (range.start >= horizonEnd || !fitsBackgroundBudget(range)) return false
          queueFoldRange(range)
          return true
        }
        const contributionOf = (state: BusinessConclusionState): FeatureHistoryContribution | undefined => {
          if (!hasConclusionMetadata(state)) return undefined
          const endMs = settledOutcome(state.outcome)
            ? (state.concludedAt ?? state.evidenceEndedAt)
            : state.evidenceEndedAt
          if (endMs === undefined) return undefined
          const durationMs = historyDurationValue(endMs - state.startedAt!)
          return {
            bucketStart: state.bucketStart, featureId: state.featureId!,
            componentId: state.componentId!, version: state.version!,
            outcome: state.outcome!, durationMs,
          }
        }
        const sameContribution = (left?: FeatureHistoryContribution, right?: FeatureHistoryContribution) =>
          left === undefined || right === undefined ? left === right
            : left.bucketStart === right.bucketStart && left.featureId === right.featureId
              && left.componentId === right.componentId && left.version === right.version
              && left.outcome === right.outcome && left.durationMs === right.durationMs
        const stateOf = (business: TrackedBusiness): BusinessConclusionState => ({
          bucketStart: business.bucketStart,
          pending: business.pending,
          ...(business.evidenceEndedAt === undefined ? {} : { evidenceEndedAt: business.evidenceEndedAt }),
          ...(business.concludedAt === undefined ? {} : { concludedAt: business.concludedAt }),
          ...(business.startedAt === undefined ? {} : { startedAt: business.startedAt }),
          ...(business.outcome === undefined ? {} : {
            outcome: business.outcome, featureId: business.featureId, componentId: business.componentId, version: business.version,
          }),
        })
        const sameBusinessState = (left: BusinessConclusionState, right: BusinessConclusionState) =>
          left.bucketStart === right.bucketStart && left.pending === right.pending
          && left.evidenceEndedAt === right.evidenceEndedAt && left.concludedAt === right.concludedAt
          && left.startedAt === right.startedAt && left.outcome === right.outcome && left.featureId === right.featureId
          && left.componentId === right.componentId && left.version === right.version
        const applyState = (target: TrackedBusiness, next: BusinessConclusionState) => {
          target.bucketStart = next.bucketStart
          target.pending = next.pending
          target.evidenceEndedAt = next.evidenceEndedAt
          target.concludedAt = next.concludedAt
          target.startedAt = next.startedAt
          target.outcome = next.outcome
          target.featureId = next.featureId
          target.componentId = next.componentId
          target.version = next.version
        }
        const concludedAtOf = (analysis: BusinessAnalysis, fallbackEnd: number): number | undefined => {
          if (!settledOutcome(analysis.status)) return undefined
          if (analysis.concludedAt) {
            const parsed = Date.parse(analysis.concludedAt)
            if (Number.isFinite(parsed)) return parsed
          }
          let latest = Number.NEGATIVE_INFINITY
          for (const checkpoint of analysis.reachedCheckpoints) {
            const at = Date.parse(checkpoint.at)
            if (Number.isFinite(at) && at > latest) latest = at
          }
          return Number.isFinite(latest) ? latest : fallbackEnd
        }
        const businesses = new Map<string, TrackedBusiness>()
        const aliasOwner = new Map<string, string>()
        const initialContributionByRootKey = new Map<string, FeatureHistoryContribution | undefined>()
        const initialBucketByRootKey = new Map<string, number>()
        const groupedStored = new Map<string, Array<{ key: string; root: StoredRoot }>>()
        for (const [key, root] of store.roots) {
          const rootKey = root.rootKey ?? key
          const group = groupedStored.get(rootKey) ?? []
          group.push({ key, root })
          groupedStored.set(rootKey, group)
        }
        for (const [storedRootKey, entries] of groupedStored) {
          const joined = joinBusinessStates(entries.map(({ root }) => ({
            bucketStart: root.bucketStart, pending: root.pending,
            ...(root.evidenceEndedAt === undefined ? {} : { evidenceEndedAt: root.evidenceEndedAt }),
            ...(root.concludedAt === undefined ? {} : { concludedAt: root.concludedAt }),
            ...(root.startedAt === undefined ? {} : { startedAt: root.startedAt }),
            ...(root.outcome === undefined ? {} : {
              outcome: root.outcome, featureId: root.featureId, componentId: root.componentId, version: root.version,
            }),
          })))
          const seed: BusinessConclusionState = joined.ok ? joined.state : {
            bucketStart: Math.min(...entries.map(entry => entry.root.bucketStart)),
            pending: entries.every(entry => entry.root.pending),
            ...(entries.some(entry => entry.root.evidenceEndedAt !== undefined)
              ? { evidenceEndedAt: Math.max(...entries.map(entry => entry.root.evidenceEndedAt ?? Number.NEGATIVE_INFINITY)) } : {}),
          }
          const aliases = new Set(entries.map(entry => entry.key))
          const rootKey = aliases.has(storedRootKey) ? storedRootKey : [...aliases].sort(compareAscii)[0]!
          const business: TrackedBusiness = { rootKey, aliases, ...seed, initialGroupKeys: new Set([rootKey]) }
          businesses.set(rootKey, business)
          for (const alias of aliases) aliasOwner.set(alias, rootKey)
          initialContributionByRootKey.set(rootKey, contributionOf(business))
          initialBucketByRootKey.set(rootKey, business.bucketStart)
        }
        const ownBucketOf = (analysis: BusinessAnalysis) => {
          const startedAtMs = Date.parse(analysis.startedAt)
          const own = Number.isFinite(startedAtMs) ? historyBucketStart(startedAtMs, '5m') : undefined
          const rawEnd = Date.parse(analysis.endedAt)
          const endedAtMs = Number.isFinite(rawEnd) ? rawEnd : Number.isFinite(startedAtMs) ? startedAtMs : Number.NEGATIVE_INFINITY
          return { startedAtMs, own, endedAtMs }
        }
        const knownFor = (aliases: readonly string[]): TrackedBusiness[] => {
          const keys = new Set<string>()
          for (const alias of aliases) {
            const owner = aliasOwner.get(alias)
            if (owner !== undefined) keys.add(owner)
          }
          return [...keys].map(key => businesses.get(key)).filter((business): business is TrackedBusiness => business !== undefined)
        }

        const deferredBuckets = new Set<number>()
        const unindexedRowBuckets = new Set([...ownedBuckets].filter(bucketStart =>
          !store.isIndexedBucket(bucketStart) && store.hasBaseRows(bucketStart)))
        const settlementClosureOf = (bucketStart: number): Interval => ({
          start: bucketStart - this.marginMs,
          end: Math.min(bucketStart + baseWidthMs + this.marginMs + this.settlementWindowMs, horizonEnd),
        })
        const settlementClosureRange = (bucketStart: number): Interval =>
          logicalRange(bucketStart, bucketStart + baseWidthMs + this.settlementWindowMs)
        const canScheduleSettlementClosure = (bucketStart: number) =>
          !permanentlyGapped(bucketStart) && ownsBucket(bucketStart) && fitsBackgroundBudget(settlementClosureRange(bucketStart))
        const closureCovered = (bucketStart: number) => {
          const closure = settlementClosureOf(bucketStart)
          return covered.some(range => range.start <= closure.start && range.end >= closure.end)
        }
        for (const bucketStart of unindexedRowBuckets) {
          if (closureCovered(bucketStart)) continue
          deferredBuckets.add(bucketStart)
          if (canScheduleSettlementClosure(bucketStart)) queueFoldRange(settlementClosureRange(bucketStart))
          else settledBuckets.add(bucketStart)
        }
        for (const analysis of analyses) {
          if (analysis.rootObserved === false || !settledOutcome(analysis.status)) continue
          const { own, endedAtMs } = ownBucketOf(analysis)
          if (own === undefined || !deferredBuckets.has(own) || !Number.isFinite(endedAtMs)) continue
          const conclusionEnd = concludedAtOf(analysis, endedAtMs) ?? endedAtMs
          const closureEnd = settlementClosureOf(own).end
          if (conclusionEnd >= closureEnd) {
            const terminalBucket = historyBucketStart(conclusionEnd, '5m')
            if (terminalBucket !== undefined && ownsBucket(terminalBucket)) {
              queueRevisitRange(logicalRange(terminalBucket, terminalBucket + baseWidthMs))
            }
          }
        }
        const maxObservedEndByLegacyRoot = new Map<string, number>()
        for (const analysis of analyses) {
          if (analysis.rootObserved === false) continue
          const { startedAtMs, own, endedAtMs } = ownBucketOf(analysis)
          if (own === undefined || !Number.isFinite(startedAtMs) || !featureHistoryDimensionOf(analysis)) continue
          const rawEnded = Number.isFinite(endedAtMs) ? endedAtMs : startedAtMs
          const concludedAt = concludedAtOf(analysis, rawEnded)
          const observedEnd = settledOutcome(analysis.status) && concludedAt !== undefined ? concludedAt : rawEnded
          for (const business of knownFor(aliasesOf(analysis))) {
            if (hasConclusionMetadata(business) || business.evidenceEndedAt === undefined) continue
            const previous = maxObservedEndByLegacyRoot.get(business.rootKey) ?? Number.NEGATIVE_INFINITY
            if (observedEnd > previous) maxObservedEndByLegacyRoot.set(business.rootKey, observedEnd)
          }
        }
        for (const [rootKey, maxEnd] of maxObservedEndByLegacyRoot) {
          const business = businesses.get(rootKey)!
          if (maxEnd >= business.evidenceEndedAt!) continue
          if (ownedBuckets.has(business.bucketStart)) deferredBuckets.add(business.bucketStart)
          if (!scheduleFold(business.bucketStart, business.evidenceEndedAt!) && ownedBuckets.has(business.bucketStart)) {
            settledBuckets.add(business.bucketStart)
          }
        }
        const preliminaryRebuilds = new Set([...ownedBuckets].filter(bucketStart => !deferredBuckets.has(bucketStart)))
        const foldReachMs = effectiveBackgroundBudgetMs - 3 * this.marginMs - baseWidthMs
        const unindexedWithRows: number[] = []
        if (foldReachMs > 0) {
          const reachStart = Math.max(alignDown(liveEnd - foldReachMs), retentionFloorFor(nowMs))
          for (let bucketStart = reachStart; bucketStart < liveEnd; bucketStart += baseWidthMs) {
            if (!ownsBucket(bucketStart)) continue
            if (store.isIndexedBucket(bucketStart) || !store.hasBaseRows(bucketStart)) continue
            if (preliminaryRebuilds.has(bucketStart)) continue
            if (!canScheduleSettlementClosure(bucketStart)) continue
            unindexedWithRows.push(bucketStart)
          }
        }
        const unindexedRootCandidate = (own: number, evidenceEnd: number): number | undefined => {
          if (foldReachMs <= 0) return undefined
          const from = Math.max(alignDown(Math.max(evidenceEnd, own) - foldReachMs), retentionFloorFor(nowMs))
          return unindexedWithRows.find(bucketStart => bucketStart >= from && bucketStart < own)
        }
        for (const analysis of analyses) {
          if (analysis.rootObserved === false || !featureHistoryDimensionOf(analysis)) continue
          const { own, endedAtMs } = ownBucketOf(analysis)
          if (own === undefined || !ownedBuckets.has(own) || deferredBuckets.has(own)) continue
          if (knownFor(aliasesOf(analysis)).length > 0) continue
          if (!store.canPersistBucket(own, nowMs)) continue
          const candidate = unindexedRootCandidate(own, endedAtMs)
          if (candidate === undefined) continue
          deferredBuckets.add(own)
          queueFoldRange(settlementClosureRange(candidate))
          queueRevisitRange(logicalRange(own, own + baseWidthMs))
        }
        const isUnindexedLegacyBucket = (bucketStart: number) =>
          !store.isIndexedBucket(bucketStart) && store.hasBaseRows(bucketStart)
        const rebuildBuckets = new Set([...ownedBuckets].filter(bucketStart => !deferredBuckets.has(bucketStart)))
        const canWriteBucket = (bucketStart: number) => ownsBucket(bucketStart) && !deferredBuckets.has(bucketStart)
          && store.isIndexedBucket(bucketStart)
          && store.canPersistBucket(bucketStart, nowMs)
        const bucketWritable = (bucketStart: number) => rebuildBuckets.has(bucketStart) || canWriteBucket(bucketStart)

        nextFoldedFragments = new Map(this.foldedFragments)
        const seenBusinesses = new Set<string>()
        const unownedCandidates = new Map<number, number>()
        const recordUnownedCandidate = (own: number, ended: number, respectEvictionGuard = true) => {
          if (own >= liveEnd) return
          if (rebuildBuckets.has(own) || deferredBuckets.has(own)) return
          if (!ownsBucket(own) || !store.canPersistBucket(own, nowMs) || permanentlyGapped(own)) return
          if (respectEvictionGuard && store.isIndexedBucket(own)) {
            const evictedThrough = store.rootsEvictedThrough
            if (evictedThrough !== undefined && store.hasBaseRows(own) && own <= evictedThrough) return
            const guard = this.unownedRescheduleGuard.get(own)
            if (guard !== undefined && ended <= guard) return
          }
          const previous = unownedCandidates.get(own)
          if (previous === undefined || ended > previous) unownedCandidates.set(own, ended)
        }
        const bindAliases = (target: TrackedBusiness, aliases: readonly string[]) => {
          for (const alias of aliases) {
            if (aliasOwner.has(alias)) continue
            target.aliases.add(alias)
            aliasOwner.set(alias, target.rootKey)
          }
        }
        const canCommitTransition = (ordered: readonly TrackedBusiness[], proposed: BusinessConclusionState) => {
          if (ordered.length === 1 && sameBusinessState(stateOf(ordered[0]!), proposed)) {
            return { ok: true as const }
          }
          const newContribution = contributionOf(proposed)
          const initialKeys = new Set<string>()
          for (const business of ordered) {
            for (const key of business.initialGroupKeys) initialKeys.add(key)
          }
          const blockedLegacyBuckets = new Set<number>()
          const blockedUnindexedRowBuckets = new Set<number>()
          const blockedUnindexedEmptyBuckets = new Set<number>()
          const blockedDeferredBuckets = new Set<number>()
          let permanentlyBlocked = false
          const classifyUnwritable = (bucketStart: number) => {
            if (deferredBuckets.has(bucketStart)) {
              blockedDeferredBuckets.add(bucketStart)
            } else if (!ownsBucket(bucketStart) || !store.canPersistBucket(bucketStart, nowMs) || permanentlyGapped(bucketStart)) {
              permanentlyBlocked = true
            } else if (!store.isIndexedBucket(bucketStart)) {
              if (store.hasBaseRows(bucketStart)) blockedUnindexedRowBuckets.add(bucketStart)
              else blockedUnindexedEmptyBuckets.add(bucketStart)
            } else {
              permanentlyBlocked = true
            }
          }
          let matchedCancel = false
          for (const key of initialKeys) {
            const oldContrib = initialContributionByRootKey.get(key)
            const oldBucket = initialBucketByRootKey.get(key)!
            if (oldContrib === undefined) {
              if (!rebuildBuckets.has(oldBucket)) blockedLegacyBuckets.add(oldBucket)
              continue
            }
            if (!matchedCancel && newContribution && sameContribution(oldContrib, newContribution)) {
              matchedCancel = true
              continue
            }
            if (!bucketWritable(oldContrib.bucketStart)) classifyUnwritable(oldContrib.bucketStart)
          }
          if (newContribution && !matchedCancel && !bucketWritable(newContribution.bucketStart)) {
            classifyUnwritable(newContribution.bucketStart)
          }
          if (blockedLegacyBuckets.size === 0 && blockedUnindexedRowBuckets.size === 0
            && blockedUnindexedEmptyBuckets.size === 0 && blockedDeferredBuckets.size === 0 && !permanentlyBlocked) {
            return { ok: true as const }
          }
          return {
            ok: false as const,
            blockedLegacyBuckets: [...blockedLegacyBuckets],
            blockedUnindexedRowBuckets: [...blockedUnindexedRowBuckets],
            blockedUnindexedEmptyBuckets: [...blockedUnindexedEmptyBuckets],
            blockedDeferredBuckets: [...blockedDeferredBuckets],
            permanentlyBlocked,
          }
        }
        const commitUpdate = (
          matched: readonly TrackedBusiness[],
          candidate: BusinessConclusionState | undefined,
          aliases: readonly string[],
          own: number,
          evidenceEnd: number,
        ): TrackedBusiness | undefined => {
          const ordered = [...matched].sort((left, right) => left.bucketStart - right.bucketStart
            || compareAscii(left.rootKey, right.rootKey))
          const canonical = ordered[0]!
          const states = candidate ? [...ordered.map(stateOf), candidate] : ordered.map(stateOf)
          const joined = joinBusinessStates(states)
          if (!joined.ok) {
            if (scheduleFold(joined.bucketStart, Math.max(joined.watermark, evidenceEnd)) && own < joined.bucketStart && ownsBucket(own)) {
              queueRevisitRange(logicalRange(own, own + baseWidthMs))
            }
            return undefined
          }
          const check = canCommitTransition(ordered, joined.state)
          if (!check.ok) {
            const targetEnd = Math.max(evidenceEnd, joined.state.evidenceEndedAt ?? evidenceEnd)
            let scheduledBlockers = false
            let allBlockersSchedulable = true
            let allCoveredByDirectFold = check.blockedDeferredBuckets.length === 0
              && check.blockedUnindexedRowBuckets.length === 0
            const queuedDirectRanges: Interval[] = []
            for (const bucketStart of check.blockedLegacyBuckets) {
              if (!ownsBucket(bucketStart) || !store.canPersistBucket(bucketStart, nowMs) || permanentlyGapped(bucketStart)) {
                allBlockersSchedulable = false
                allCoveredByDirectFold = false
                continue
              }
              if (isUnindexedLegacyBucket(bucketStart)) {
                allCoveredByDirectFold = false
                if (canScheduleSettlementClosure(bucketStart)) {
                  queueFoldRange(settlementClosureRange(bucketStart))
                  scheduledBlockers = true
                } else {
                  allBlockersSchedulable = false
                }
                continue
              }
              const combined = foldRangeFor(Math.min(own, bucketStart), Math.max(bucketStart + baseWidthMs - 1, targetEnd))
              const single = logicalRange(bucketStart, bucketStart + baseWidthMs)
              const range = fitsBackgroundBudget(combined) ? combined : fitsBackgroundBudget(single) ? single : undefined
              if (range) {
                queueFoldRange(range)
                queuedDirectRanges.push(range)
                scheduledBlockers = true
              } else {
                allBlockersSchedulable = false
                allCoveredByDirectFold = false
              }
            }
            for (const bucketStart of check.blockedUnindexedRowBuckets) {
              if (canScheduleSettlementClosure(bucketStart)) {
                queueFoldRange(settlementClosureRange(bucketStart))
                scheduledBlockers = true
              } else {
                allBlockersSchedulable = false
              }
            }
            for (const bucketStart of check.blockedUnindexedEmptyBuckets) {
              const single = logicalRange(bucketStart, bucketStart + baseWidthMs)
              const preferred = targetEnd < bucketStart + baseWidthMs + this.marginMs ? single : foldRangeFor(bucketStart, targetEnd)
              const range = fitsBackgroundBudget(preferred) ? preferred : fitsBackgroundBudget(single) ? single : undefined
              if (range) {
                queueFoldRange(range)
                queuedDirectRanges.push(range)
                scheduledBlockers = true
              } else {
                allBlockersSchedulable = false
              }
            }
            const targetEndBucket = alignDown(targetEnd)
            const coveredByDirectQueues = allCoveredByDirectFold
              && queuedDirectRanges.some(range => range.start <= own && range.end > own)
              && (targetEndBucket >= liveStart
                || queuedDirectRanges.some(range => range.start <= targetEndBucket && targetEnd < range.end + this.marginMs))
            if (!check.permanentlyBlocked
              && (check.blockedDeferredBuckets.length > 0 || scheduledBlockers)
              && allBlockersSchedulable && !coveredByDirectQueues) {
              if (ownsBucket(own)) queueRevisitRange(logicalRange(own, own + baseWidthMs))
              if (targetEndBucket > own && targetEndBucket < liveStart && ownsBucket(targetEndBucket)) {
                queueRevisitRange(logicalRange(targetEndBucket, targetEndBucket + baseWidthMs))
              }
            }
            return undefined
          }
          for (const other of ordered.slice(1)) {
            for (const alias of other.aliases) {
              canonical.aliases.add(alias)
              aliasOwner.set(alias, canonical.rootKey)
            }
            for (const initialKey of other.initialGroupKeys) canonical.initialGroupKeys.add(initialKey)
            const otherFolded = nextFoldedFragments!.get(other.rootKey)
            if (otherFolded !== undefined) {
              const currentFolded = nextFoldedFragments!.get(canonical.rootKey) ?? Number.NEGATIVE_INFINITY
              nextFoldedFragments!.set(canonical.rootKey, Math.max(currentFolded, otherFolded))
              nextFoldedFragments!.delete(other.rootKey)
            }
            businesses.delete(other.rootKey)
            seenBusinesses.delete(other.rootKey)
          }
          bindAliases(canonical, aliases)
          applyState(canonical, joined.state)
          seenBusinesses.add(canonical.rootKey)
          return canonical
        }
        for (const analysis of analyses) {
          const aliases = aliasesOf(analysis)
          const { startedAtMs, own, endedAtMs } = ownBucketOf(analysis)
          const matched = knownFor(aliases)
          for (const business of matched) seenBusinesses.add(business.rootKey)
          if (analysis.rootObserved === false) {
            if (own === undefined || !matched.length) continue
            const business = commitUpdate(matched, undefined, aliases, own, endedAtMs)
            if (!business || !Number.isFinite(endedAtMs)) continue
            const folded = business.evidenceEndedAt ?? Number.NEGATIVE_INFINITY
            const alreadyFoldedEnd = nextFoldedFragments.get(business.rootKey) ?? Number.NEGATIVE_INFINITY
            const needsFold = endedAtMs > alreadyFoldedEnd
              && (endedAtMs > folded || (business.pending && endedAtMs >= folded))
            if (needsFold) {
              const targetEnd = Math.max(endedAtMs, folded)
              const range = foldRangeFor(business.bucketStart, targetEnd)
              const alreadyCovered = covered.some(span => span.start <= range.start && span.end >= range.end)
              if (!alreadyCovered && scheduleFold(business.bucketStart, targetEnd)) {
                nextFoldedFragments.set(business.rootKey, Math.max(alreadyFoldedEnd, endedAtMs))
              }
            }
            continue
          }
          if (own === undefined || !Number.isFinite(startedAtMs)) continue
          const settled = settledOutcome(analysis.status)
          const dimension = featureHistoryDimensionOf(analysis)
          if (!dimension) {
            if (matched.length > 0) commitUpdate(matched, undefined, aliases, own, endedAtMs)
            else if (!store.isIndexedBucket(own)) {
              recordUnownedCandidate(own, Number.isFinite(endedAtMs) ? endedAtMs : startedAtMs)
            }
            continue
          }
          const ended = Number.isFinite(endedAtMs) ? endedAtMs : startedAtMs
          const concludedAt = concludedAtOf(analysis, ended)
          const conclusionEnd = settled && concludedAt !== undefined ? concludedAt : ended
          if (!matched.length) {
            if (!rebuildBuckets.has(own) || !store.canPersistBucket(own, nowMs)) {
              recordUnownedCandidate(own, conclusionEnd)
              continue
            }
            let rootKey = [...aliases].sort(compareAscii)[0] ?? identityKey(analysis.identityKind, analysis.businessId)
            if (businesses.has(rootKey)) {
              let suffix = 1
              while (businesses.has(`${rootKey}\u0000#${suffix}`)) suffix++
              rootKey = `${rootKey}\u0000#${suffix}`
            }
            const business: TrackedBusiness = {
              rootKey, aliases: new Set(aliases), bucketStart: own, pending: !settled,
              startedAt: startedAtMs, evidenceEndedAt: conclusionEnd,
              ...(concludedAt === undefined ? {} : { concludedAt }),
              outcome: analysis.status, ...dimension,
              initialGroupKeys: new Set(),
            }
            businesses.set(rootKey, business)
            for (const alias of aliases) aliasOwner.set(alias, rootKey)
            seenBusinesses.add(rootKey)
            if (settled && ended > conclusionEnd) {
              const previousFolded = nextFoldedFragments.get(rootKey) ?? Number.NEGATIVE_INFINITY
              nextFoldedFragments.set(rootKey, Math.max(previousFolded, ended))
            }
            continue
          }
          if (!settled && !ownedBuckets.has(own)) {
            const earliestMatched = Math.min(...matched.map(business => business.bucketStart))
            if (matched.length > 1) commitUpdate(matched, undefined, aliases, own, ended)
            else bindAliases(matched[0]!, aliases)
            if (own < earliestMatched) recordUnownedCandidate(own, ended, false)
            continue
          }
          const candidate: BusinessConclusionState = {
            bucketStart: own, pending: !settled, startedAt: startedAtMs, evidenceEndedAt: conclusionEnd,
            ...(concludedAt === undefined ? {} : { concludedAt }),
            outcome: analysis.status, ...dimension,
          }
          const committedBusiness = commitUpdate(matched, candidate, aliases, own, conclusionEnd)
          if (committedBusiness && settled && ended > conclusionEnd) {
            const previousFolded = nextFoldedFragments.get(committedBusiness.rootKey) ?? Number.NEGATIVE_INFINITY
            nextFoldedFragments.set(committedBusiness.rootKey, Math.max(previousFolded, ended))
          }
        }

        const replacements = new Map<number, Map<string, StoredFeatureHistoryRow>>()
        for (const bucketStart of rebuildBuckets) replacements.set(bucketStart, new Map())
        const rebuiltContributions: FeatureHistoryContribution[] = []
        for (const business of businesses.values()) {
          const contribution = contributionOf(business)
          if (!contribution || !rebuildBuckets.has(contribution.bucketStart)) continue
          if (!seenBusinesses.has(business.rootKey)) continue
          rebuiltContributions.push(contribution)
        }
        for (const [bucketStart, bucket] of historyRowsForContributions(rebuiltContributions)) {
          if (rebuildBuckets.has(bucketStart)) replacements.set(bucketStart, bucket)
        }
        const unknownDimension = historyDimensionKey('unknown', 'unknown', 'unknown')
        const deltaBuckets = new Map<number, { rows: Map<string, StoredFeatureHistoryRow>; folded: boolean }>()
        const deltaBucket = (bucketStart: number) => {
          let delta = deltaBuckets.get(bucketStart)
          if (!delta) {
            const rows = store.baseRows(bucketStart)
            delta = { rows, folded: rows.size === 1 && rows.has(unknownDimension) && store.hasCardinalityLimit(bucketStart) }
            deltaBuckets.set(bucketStart, delta)
          }
          return delta
        }
        const subtractContribution = (contribution: FeatureHistoryContribution) => {
          if (rebuildBuckets.has(contribution.bucketStart) || !canWriteBucket(contribution.bucketStart)) return
          const delta = deltaBucket(contribution.bucketStart)
          const key = delta.folded ? unknownDimension : historyDimensionKey(contribution.featureId, contribution.componentId, contribution.version)
          const row = delta.rows.get(key)
          if (!row) return
          if (!removeHistoryContribution(row, contribution.outcome, contribution.durationMs)) return
          if (row.observed === 0) delta.rows.delete(key)
          else delta.rows.set(key, row)
        }
        const addContribution = (contribution: FeatureHistoryContribution) => {
          if (rebuildBuckets.has(contribution.bucketStart) || !canWriteBucket(contribution.bucketStart)) return
          const delta = deltaBucket(contribution.bucketStart)
          const key = delta.folded ? unknownDimension : historyDimensionKey(contribution.featureId, contribution.componentId, contribution.version)
          const row = delta.rows.get(key) ?? emptyStoredHistoryRow(contribution.bucketStart,
            delta.folded ? 'unknown' : contribution.featureId, delta.folded ? 'unknown' : contribution.componentId, delta.folded ? 'unknown' : contribution.version)
          addHistoryContribution(row, contribution.outcome, contribution.durationMs)
          delta.rows.set(key, row)
        }
        for (const business of businesses.values()) {
          const oldContributions = [...business.initialGroupKeys]
            .map(key => initialContributionByRootKey.get(key))
            .filter((contribution): contribution is FeatureHistoryContribution => contribution !== undefined)
          const newContribution = contributionOf(business)
          const matchIndex = newContribution
            ? oldContributions.findIndex(old => sameContribution(old, newContribution))
            : -1
          for (let index = 0; index < oldContributions.length; index++) {
            if (index === matchIndex) continue
            subtractContribution(oldContributions[index]!)
          }
          if (newContribution && matchIndex === -1) addContribution(newContribution)
        }
        const preserveLimit = new Set<number>()
        for (const [bucketStart, delta] of deltaBuckets) {
          replacements.set(bucketStart, delta.rows)
          if (delta.folded && delta.rows.size > 0) preserveLimit.add(bucketStart)
        }
        const nextRoots = new Map<string, StoredRoot>()
        for (const business of businesses.values()) {
          if (knownRawOldestBucket !== null && business.bucketStart < knownRawOldestBucket) continue
          if (rebuildBuckets.has(business.bucketStart) && !seenBusinesses.has(business.rootKey)) continue
          const hasMeta = hasConclusionMetadata(business)
          for (const alias of business.aliases) {
            nextRoots.set(alias, {
              identity: alias, bucketStart: business.bucketStart, pending: business.pending,
              ...(business.evidenceEndedAt === undefined ? {} : { evidenceEndedAt: business.evidenceEndedAt }),
              ...(business.concludedAt === undefined ? {} : { concludedAt: business.concludedAt }),
              rootKey: business.rootKey,
              ...(hasMeta ? {
                startedAt: business.startedAt!, outcome: business.outcome!,
                featureId: business.featureId!, componentId: business.componentId!, version: business.version!,
              } : {}),
            })
          }
        }
        const committed = store.commitProjection({
          ...(replacements.size ? { buckets: replacements, preserveLimit } : {}),
          roots: nextRoots,
          ...(rebuildBuckets.size ? { indexed: rebuildBuckets } : {}),
        }, nowMs)
        bucketsReplaced = committed.bucketsReplaced
        for (const bucketStart of rebuildBuckets) settledBuckets.add(bucketStart)
        nextUnownedRescheduleGuard = new Map(this.unownedRescheduleGuard)
        const persistedRoots = store.roots
        let evictedAnyRoot = false
        for (const [alias, root] of nextRoots) {
          if (!store.canPersistBucket(root.bucketStart, nowMs) || persistedRoots.has(alias)) continue
          evictedAnyRoot = true
          const watermark = Math.max(root.bucketStart + baseWidthMs, root.evidenceEndedAt ?? root.bucketStart)
          const previous = nextUnownedRescheduleGuard.get(root.bucketStart) ?? Number.NEGATIVE_INFINITY
          nextUnownedRescheduleGuard.set(root.bucketStart, Math.max(previous, watermark))
        }
        if (evictedAnyRoot) {
          const rebuiltMaxEnd = new Map<number, number>()
          for (const analysis of analyses) {
            if (analysis.rootObserved === false) continue
            const { startedAtMs, own, endedAtMs } = ownBucketOf(analysis)
            if (own === undefined || !Number.isFinite(startedAtMs)) continue
            const rawEnded = Number.isFinite(endedAtMs) ? endedAtMs : startedAtMs
            const concludedAt = concludedAtOf(analysis, rawEnded)
            const observedEnd = settledOutcome(analysis.status) && concludedAt !== undefined ? concludedAt : rawEnded
            const endBucket = alignDown(Math.max(own, observedEnd))
            for (const bucketStart of rebuildBuckets) {
              if (bucketStart < own || bucketStart > endBucket) continue
              const previous = rebuiltMaxEnd.get(bucketStart) ?? Number.NEGATIVE_INFINITY
              if (observedEnd > previous) rebuiltMaxEnd.set(bucketStart, observedEnd)
            }
          }
          for (const bucketStart of rebuildBuckets) {
            const observed = rebuiltMaxEnd.get(bucketStart)
            if (observed === undefined) {
              nextUnownedRescheduleGuard.delete(bucketStart)
              continue
            }
            const floor = bucketStart + baseWidthMs
            const previous = nextUnownedRescheduleGuard.get(bucketStart) ?? Number.NEGATIVE_INFINITY
            nextUnownedRescheduleGuard.set(bucketStart, Math.max(previous, floor, observed))
          }
        } else {
          for (const bucketStart of rebuildBuckets) nextUnownedRescheduleGuard.delete(bucketStart)
        }
        for (const [own, ended] of [...unownedCandidates].sort(([left], [right]) => left - right)) {
          if (isUnindexedLegacyBucket(own)) {
            if (canScheduleSettlementClosure(own)) {
              unownedPlans.push({ own, ended, kind: 'legacy', dirtyRange: settlementClosureRange(own) })
            }
            continue
          }
          const ancestor = unindexedRootCandidate(own, ended)
          if (ancestor !== undefined) {
            unownedPlans.push({
              own, ended, kind: 'unindexed-ancestor', ancestor,
              dirtyRange: settlementClosureRange(ancestor),
              revisitRange: logicalRange(own, own + baseWidthMs),
            })
            continue
          }
          const singleBucket = logicalRange(own, own + baseWidthMs)
          const preferred = ended < own + baseWidthMs + this.marginMs ? singleBucket : foldRangeFor(own, ended)
          const dirtyRange = fitsBackgroundBudget(preferred) ? preferred
            : fitsBackgroundBudget(singleBucket) ? singleBucket : undefined
          if (dirtyRange) unownedPlans.push({ own, ended, kind: 'direct', dirtyRange })
        }
      }
      if (this.closed) {
        await store.save()
        return
      }
      const overlapsBackfill = (interval: Interval) => consumedBackfill !== undefined
        && interval.start < consumedBackfill.end && interval.end > consumedBackfill.start
      const retryableIntervals = failureInfo
        .filter(info => info.hasBusy || (info.hasUnavailable && info.retryableUnavailable))
        .map(info => info.interval)
      if (consumedBackfill && retryableIntervals.some(overlapsBackfill)) {
        this.backfillRemaining = { start: advancePast(consumedBackfill.start), end: backfillTargetEnd }
      }
      for (const interval of retryableIntervals) {
        if (overlapsBackfill(interval)) {
          if (consumedBackfill && interval.start < consumedBackfill.start) {
            const start = advancePast(interval.start)
            const end = Math.min(consumedBackfill.start, liveStart)
            if (start < end) this.dirty = insertWorkInterval(this.dirty, { start, end }, maxDirtyIntervals)
          }
          continue
        }
        const start = advancePast(interval.start)
        if (start >= interval.end || start >= liveStart) continue
        this.dirty = insertWorkInterval(this.dirty, { start, end: interval.end }, maxDirtyIntervals)
      }
      const advanceQueued = (interval: Interval): Interval | undefined => {
        const start = advancePast(interval.start)
        return start < interval.end ? { start, end: interval.end } : undefined
      }
      if (this.backfillRemaining) this.backfillRemaining = advanceQueued(this.backfillRemaining)
      const concurrentDirty = this.dirty
      this.dirty = deferredFromPlan.flatMap(interval => {
        const next = advanceQueued(interval)
        return next ? [next] : []
      })
      for (const interval of concurrentDirty) this.dirty = insertWorkInterval(this.dirty, interval, maxDirtyIntervals)
      for (const range of foldReschedule) {
        const start = Math.max(alignDown(range.start), retentionFloorFor(nowMs))
        const end = Math.min(alignUp(range.end), horizonEnd)
        if (start >= end) continue
        this.dirty = insertWorkInterval(this.dirty, { start, end }, maxDirtyIntervals)
        scheduledDirty = true
      }
      for (const range of revisitReschedule) {
        const start = Math.max(alignDown(range.start), retentionFloorFor(nowMs))
        const end = Math.min(alignUp(range.end), horizonEnd)
        if (start >= end) continue
        this.revisitAfterDirty = insertWorkInterval(this.revisitAfterDirty, { start, end }, maxDirtyIntervals)
        scheduledDirty = true
      }
      for (const interval of deferredDirty) this.dirty = insertWorkInterval(this.dirty, interval, maxDirtyIntervals)
      if (unownedPlans.length > 0) {
        const coveredByPendingQueue = (bucketStart: number) =>
          (this.backfillRemaining !== undefined && this.backfillRemaining.start <= bucketStart && this.backfillRemaining.end > bucketStart)
          || this.dirty.some(interval => interval.start <= bucketStart && interval.end > bucketStart)
          || this.revisitAfterDirty.some(interval => interval.start <= bucketStart && interval.end > bucketStart)
        const clampToRetention = (range: Interval): Interval | undefined => {
          const start = Math.max(alignDown(range.start), retentionFloorFor(nowMs))
          const end = Math.min(alignUp(range.end), horizonEnd)
          return start < end ? { start, end } : undefined
        }
        for (const plan of unownedPlans) {
          const endBucket = alignDown(plan.ended)
          const endCovered = plan.ended < plan.own + baseWidthMs + this.marginMs
            || endBucket >= liveStart
            || coveredByPendingQueue(endBucket)
          if (coveredByPendingQueue(plan.own) && endCovered) continue
          if (plan.kind === 'unindexed-ancestor') {
            if (!coveredByPendingQueue(plan.ancestor)) {
              const clamped = clampToRetention(plan.dirtyRange)
              if (clamped) {
                this.dirty = insertWorkInterval(this.dirty, clamped, maxDirtyIntervals)
                scheduledDirty = true
              }
            }
            const revisit = clampToRetention(plan.revisitRange)
            if (revisit) {
              this.revisitAfterDirty = insertWorkInterval(this.revisitAfterDirty, revisit, maxDirtyIntervals)
              scheduledDirty = true
            }
            continue
          }
          const clamped = clampToRetention(plan.dirtyRange)
          if (clamped) {
            this.dirty = insertWorkInterval(this.dirty, clamped, maxDirtyIntervals)
            scheduledDirty = true
          }
        }
      }
      if (this.dirty.length > maxDirtyIntervals) this.dirty = mergeIntervals(this.dirty)
      if (this.revisitAfterDirty.length > 0) scheduledDirty = true
      store.prune(nowMs)
      store.setPendingGaps(mergeIntervals([
        ...(this.backfillRemaining ? [this.backfillRemaining] : []),
        ...this.dirty,
        ...this.revisitAfterDirty,
      ]), nowMs)
      const readNewestAt = this.latestReadAtMs > 0 ? iso(this.latestReadAtMs) : null
      const previousNewestAt = store.coverage.rawNewestAt
      const newestAt = [coverage.newestAt, readNewestAt, previousNewestAt]
        .filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value!)))
        .sort((left, right) => Date.parse(left) - Date.parse(right)).at(-1) ?? null
      store.updateCoverage({
        rawOldestAt: boundaryLostActive ? null : coverage.oldestAt,
        rawNewestAt: newestAt,
        refreshedAt: iso(nowMs),
        rawBoundaryLostAt: boundaryLostActive ? iso(boundaryLostAt!) : null,
      }, nowMs)
      await store.save()
      if (nextFoldedFragments) {
        const activeRootKeys = new Set<string>()
        for (const [identity, root] of store.roots) activeRootKeys.add(root.rootKey ?? identity)
        for (const key of [...nextFoldedFragments.keys()]) {
          if (!activeRootKeys.has(key)) nextFoldedFragments.delete(key)
        }
        this.foldedFragments = nextFoldedFragments
      }
      if (nextUnownedRescheduleGuard) {
        const floor = retentionFloorFor(nowMs)
        for (const bucketStart of [...nextUnownedRescheduleGuard.keys()]) {
          if (bucketStart < floor) nextUnownedRescheduleGuard.delete(bucketStart)
        }
        this.unownedRescheduleGuard = nextUnownedRescheduleGuard
      }
      this.lastRefreshAtMs = nowMs
      this.lastError = undefined
      if (scheduledDirty) {
        this.pending = true
      }
      if (hadActivity || bucketsReplaced > 0) {
        this.options.observe?.event('control.feature-history.projected', {
          buckets: bucketsReplaced,
          gaps: store.coverage.gaps.length,
          refreshedAt: iso(nowMs),
        })
      }
    } catch (error) {
      this.startupPending = this.startupPending || pendingStartup
      this.backfillRemaining = pendingBackfill
      this.dirty = boundWorkQueue(mergeIntervals([...pendingDirty, ...this.dirty]), maxDirtyIntervals)
      this.revisitAfterDirty = boundWorkQueue(mergeIntervals([...pendingRevisit, ...this.revisitAfterDirty]), maxDirtyIntervals)
      throw error
    }
  }
  private readRaw(
    sinceMs: number,
    untilMs: number,
    visible: ReadonlySet<string>,
    rootsByIdentity: ReadonlyMap<string, StoredRoot>,
  ): Promise<readonly TelemetryRecord[]> {
    let chunkMaxStartedAtMs = 0
    return this.options.observation.readWindow(
      { since: iso(Math.max(0, sinceMs)), until: iso(untilMs) },
      record => {
        if (record.kind === 'snapshot' || !visibleObservationNode(record.nodeId, visible)) return false
        const startedAt = Date.parse(record.startedAt)
        if (Number.isFinite(startedAt) && startedAt > chunkMaxStartedAtMs) chunkMaxStartedAtMs = startedAt
        return isProjectionRelevantRecord(record, this.catalogIndex, rootsByIdentity)
      },
    ).then(records => {
      if (chunkMaxStartedAtMs > this.latestReadAtMs) this.latestReadAtMs = chunkMaxStartedAtMs
      const seen = new Set<string>()
      const unique: TelemetryRecord[] = []
      for (const record of records) {
        const key = telemetryRecordIdentity(record)
        if (seen.has(key)) continue
        seen.add(key)
        const startedAt = Date.parse(record.startedAt)
        if (Number.isFinite(startedAt) && startedAt > this.latestReadAtMs) this.latestReadAtMs = startedAt
        unique.push(compactRecordForProjection(record, this.catalogIndex.attributeKeys))
      }
      return unique
    })
  }

  private async readPassWithinBudget(
    pass: readonly Interval[],
    visible: ReadonlySet<string>,
    maxEndMs: number,
    rootsByIdentity: ReadonlyMap<string, StoredRoot>,
  ) {
    const seen = new Set<string>()
    const records: TelemetryRecord[] = []
    let retainedBytes = 0
    const coverage: Interval[] = []
    const outcomes: IntervalReadOutcome[] = []
    let passBudgetExhausted = false
    let subdivisionsLeft = 32

    for (const interval of pass) {
      if (this.closed) break
      const startedFresh = records.length === 0
      const failed: ReadFailureReason[] = []
      let maxCoveredEnd = interval.start
      if (passBudgetExhausted) {
        outcomes.push({ interval, failed, budgetStopped: true, startedFresh: false, maxCoveredEnd })
        continue
      }
      const rangeStart = interval.start - 2 * this.marginMs
      const rangeEnd = Math.min(interval.end + this.marginMs, maxEndMs)
      const chunks: Interval[] = []
      const walk = (current: Interval) => {
        if (current.end - current.start > this.chunkMs) {
          const split = current.start + Math.max(baseWidthMs, Math.floor((current.end - current.start) / 2 / baseWidthMs) * baseWidthMs)
          walk({ start: current.start, end: split }); walk({ start: split, end: current.end })
        } else chunks.push(current)
      }
      walk({ start: rangeStart, end: rangeEnd })
      const readChunk = async (chunk: Interval, loaded?: readonly TelemetryRecord[]): Promise<void> => {
        if (this.closed || passBudgetExhausted) return
        try {
          const found = loaded ?? await this.readRaw(chunk.start, chunk.end, visible, rootsByIdentity)
          const additions: Array<{ key: string; record: TelemetryRecord }> = []
          const chunkSeen = new Set<string>()
          let addedBytes = 0
          for (const record of found) {
            const key = telemetryRecordIdentity(record)
            if (seen.has(key) || chunkSeen.has(key)) continue
            chunkSeen.add(key)
            additions.push({ key, record })
            addedBytes += estimateCompactRecordBytes(record)
          }
          if (records.length + additions.length > this.maxPassRecords || retainedBytes + addedBytes > this.maxPassBytes) {
            if (chunk.end - chunk.start > baseWidthMs) {
              const split = chunk.start + Math.max(baseWidthMs, Math.floor((chunk.end - chunk.start) / 2 / baseWidthMs) * baseWidthMs)
              if (split > chunk.start && split < chunk.end) {
                const left: TelemetryRecord[] = []
                const right: TelemetryRecord[] = []
                for (const item of found) {
                  const at = Date.parse(item.startedAt)
                  if (!Number.isFinite(at)) throw new Error('Invalid history record start time')
                  const target = at < split ? left : right
                  target.push(item)
                }
                await readChunk({ start: chunk.start, end: split }, left)
                if (!this.closed && !passBudgetExhausted) await readChunk({ start: split, end: chunk.end }, right)
                return
              }
            }
            if (records.length === 0) failed.push('read-budget')
            else passBudgetExhausted = true
            return
          }
          for (const entry of additions) {
            seen.add(entry.key)
            records.push(entry.record)
          }
          retainedBytes += addedBytes
          coverage.push({ start: chunk.start, end: chunk.end })
          if (chunk.end > maxCoveredEnd) maxCoveredEnd = chunk.end
        } catch (caught) {
          const reason = classifyReadFailure(caught)
          const width = chunk.end - chunk.start
          const dense = width <= baseWidthMs
          if (!loaded && reason === 'read-budget' && (!dense || width >= 60_000 && subdivisionsLeft > 0)) {
            if (dense) subdivisionsLeft--
            const split = chunk.start + (dense ? Math.floor(width / 2) : Math.max(baseWidthMs, Math.floor(width / 2 / baseWidthMs) * baseWidthMs))
            if (split > chunk.start && split < chunk.end) {
              const before = failed.length
              await readChunk({ start: chunk.start, end: split })
              if (!this.closed && !passBudgetExhausted && (!dense || failed.length === before)) {
                await yieldEventLoop()
                await readChunk({ start: split, end: chunk.end })
              }
              return
            }
          }
          failed.push(reason)
        }
      }
      for (let index = 0; index < chunks.length; index++) {
        if (this.closed || passBudgetExhausted) break
        if (index > 0) await yieldEventLoop()
        await readChunk(chunks[index]!)
      }
      outcomes.push({ interval, failed, budgetStopped: passBudgetExhausted, startedFresh, maxCoveredEnd })
    }
    return { records, coverage, outcomes }
  }
  private ensureStore(): FeatureHistoryStore {
    if (!this.store || this.storageError) throw new HttpError(503, 'feature history storage unavailable')
    return this.store
  }

  private storedEvidence(store: FeatureHistoryStore) {
    const coverage = store.coverage
    return {
      rawOldestMs: coverage.rawOldestAt ? Date.parse(coverage.rawOldestAt) : null,
      rawNewestAt: coverage.rawNewestAt,
    }
  }

  private async prepareRead(options?: FeatureHistoryReadOptions) {
    if (options?.refresh === false) return
    await this.refresh({ force: this.pending || this.startupPending })
  }

  async query(query: FeatureHistoryQuery, options?: FeatureHistoryReadOptions): Promise<FeatureHistoryResult> {
    await this.prepareRead(options)
    const store = this.ensureStore()
    const { rawOldestMs, rawNewestAt } = this.storedEvidence(store)
    return store.queryHistory({ ...query, rawOldestMs, rawNewestAt })
  }

  async versionQuality(query: VersionQualityQuery, options?: FeatureHistoryReadOptions): Promise<FeatureVersionQualityResult> {
    await this.prepareRead(options)
    const store = this.ensureStore()
    const { rawOldestMs, rawNewestAt } = this.storedEvidence(store)
    return store.queryVersionQuality({ ...query, rawOldestMs, rawNewestAt })
  }

  async versionComparison(query: VersionComparisonQuery, options?: FeatureHistoryReadOptions): Promise<VersionQualityComparisonResult> {
    await this.prepareRead(options)
    const store = this.ensureStore()
    const { rawOldestMs, rawNewestAt } = this.storedEvidence(store)
    return store.queryVersionComparison({ ...query, rawOldestMs, rawNewestAt })
  }

  get internalStore() { return this.store }
  get failure() { return this.lastError }
}
