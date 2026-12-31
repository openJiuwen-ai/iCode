// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import { matchesClientRequest, telemetryRecordIdentity } from '../contracts/evidence.js'
import type { ObservationArchiveState, ObservationEvidence, TelemetryReadWindow, TelemetryRecord } from '../contracts/evidence.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { archiveStreamsFor, openObservationArchive, parseObservationArchiveEnv, type ObservationArchiveOptions } from './observation-archive.js'
import { openObservationFiles } from './observation-files.js'
import { checkObservationReadBudget, OBSERVATION_READ_MAX_BYTES, telemetryRecordBytes } from './record-contract.js'
import { telemetryMetricFact } from './metric-facts.js'

const DEFAULT_MAX_QUEUED_RECORDS = 20_000
const DEFAULT_MAX_QUEUED_BYTES = 24 * 1024 * 1024
const DEFAULT_FLUSH_INTERVAL_MS = 2_000
const DEFAULT_FLUSH_THRESHOLD_BYTES = 2 * 1024 * 1024
const DEFAULT_DRAIN_BATCH_RECORDS = 1_024
const DEFAULT_DRAIN_BATCH_BYTES = 1 * 1024 * 1024
const DEFAULT_BACKGROUND_DRAIN_COOLDOWN_MS = 500
const yieldEventLoop = () => new Promise<void>(resolve => setImmediate(resolve))

export async function createObservationStore(options: {
  dataFile: string; version?: 1 | 2; legacy: { present: boolean; value: unknown };
  startup: ObserveService; waitForBusiness(): Promise<void>; observe(): ObserveService;
  now?: () => number;
  archive?: Omit<ObservationArchiveOptions, 'dataFile' | 'observe' | 'now'>;
  maxQueuedRecords?: number;
  maxQueuedBytes?: number;
  flushIntervalMs?: number;
  flushThresholdBytes?: number;
  drainBatchRecords?: number;
  drainBatchBytes?: number;
  backgroundDrainCooldownMs?: number;
}) {
  const { dataFile, version, startup, waitForBusiness, observe } = options
  const maxQueuedRecords = options.maxQueuedRecords ?? DEFAULT_MAX_QUEUED_RECORDS
  const maxQueuedBytes = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
  const flushThresholdBytes = options.flushThresholdBytes ?? DEFAULT_FLUSH_THRESHOLD_BYTES
  const drainBatchRecords = options.drainBatchRecords ?? DEFAULT_DRAIN_BATCH_RECORDS
  const drainBatchBytes = options.drainBatchBytes ?? DEFAULT_DRAIN_BATCH_BYTES
  const backgroundDrainCooldownMs = options.backgroundDrainCooldownMs ?? Math.min(DEFAULT_BACKGROUND_DRAIN_COOLDOWN_MS, flushIntervalMs)
  const flushThresholdRecords = drainBatchRecords * 2
  const envArchive = parseObservationArchiveEnv()
  const archive = await openObservationArchive({
    dataFile,
    ...envArchive,
    ...options.archive,
    now: options.now,
    observe,
  })
  const storageCounters = { startedAt: new Date().toISOString(), lastReceivedAt: null as string | null, lastSavedAt: null as string | null,
    restoreFailures: 0, readFailures: 0, saveFailures: 0, cleanupFailures: 0, evidenceGap: false, evidenceGapSince: null as string | null, queued: 0, queuedBytes: 0, dropped: 0, evicted: 0, evictedImportant: 0, duplicates: 0 }
  const observationStorage: typeof storageCounters & { archivedImportant?: number; expiredImportant?: number } = storageCounters
  let files: Awaited<ReturnType<typeof openObservationFiles>> | undefined
  let restoreError: unknown
  let evidenceGapLastAt: string | null = null
  type GapWindow = { firstAt: string | null; lastAt: string | null }
  const pendingAcknowledgements = new Set<GapWindow>()
  const nowMs = options.now ?? Date.now
  const markGap = async () => {
    const at = nowMs()
    observationStorage.evidenceGap = true
    const timestamp = new Date(at).toISOString()
    observationStorage.evidenceGapSince ??= timestamp
    if (!evidenceGapLastAt || timestamp > evidenceGapLastAt) evidenceGapLastAt = timestamp
    for (const subsequent of pendingAcknowledgements) {
      subsequent.firstAt ??= timestamp
      if (!subsequent.lastAt || timestamp > subsequent.lastAt) subsequent.lastAt = timestamp
    }
    if (!files) return
    try { await files.markEvidenceGap(at) }
    catch { observe().event('control.observation.gap_persist_failed', { evidenceGap: true }) }
  }
  try {
    files = await openObservationFiles(dataFile, version, options.legacy)
    observationStorage.duplicates = files.duplicateCount
    observationStorage.cleanupFailures = files.startupCleanupFailures
    const restoredGap = files.evidenceGap
    if (restoredGap && restoredGap.acknowledgedAt === undefined) {
      observationStorage.evidenceGap = true
      observationStorage.evidenceGapSince = restoredGap.firstAt
      evidenceGapLastAt = restoredGap.lastAt
    }
    if (files.startupCleanupFailures > 0) await markGap()
    startup.event('control.observation.restored', { source: files.source, records: files.count })
  } catch (error) {
    restoreError = error
    observationStorage.restoreFailures++
    await markGap()
    startup.event('control.observation.restore_failed', { records: 0, evidenceGap: true })
  }
  type ObservationWrite = { records: TelemetryRecord[]; bytes: number }
  const pendingWrites: ObservationWrite[] = []
  let flushingWrites: ObservationWrite[] = []
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let draining: Promise<void> | undefined
  let flushImmediately = false
  let drainAllQueued = false
  let nextBackgroundDrainAt = 0

  const clearFlushTimer = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
  }

  const armFlushTimer = (delayMs = flushIntervalMs, drainAll = true) => {
    if (draining || flushTimer !== undefined || !pendingWrites.length) return
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      startDrain(drainAll)
    }, Math.max(0, delayMs))
    flushTimer.unref()
  }

  const takeDrainBatch = (): ObservationWrite[] => {
    let count = 0
    let records = 0
    let bytes = 0
    while (count < pendingWrites.length) {
      const next = pendingWrites[count]!
      if (count > 0 && (records + next.records.length > drainBatchRecords || bytes + next.bytes > drainBatchBytes)) {
        break
      }
      count++
      records += next.records.length
      bytes += next.bytes
      if (records >= drainBatchRecords || bytes >= drainBatchBytes) {
        break
      }
    }
    return pendingWrites.splice(0, count)
  }

  const drain = async () => {
    try {
      while (pendingWrites.length) {
        await waitForBusiness()
        if (!pendingWrites.length) break
        const taken = takeDrainBatch()
        flushingWrites = taken
        let batchBytes = 0
        let batchRecordCount = 0
        const batch: ObservationWrite[] = []
        for (const write of taken) {
          if (files?.contains(write.records)) {
            observationStorage.duplicates += write.records.length
            observationStorage.queued -= write.records.length
            observationStorage.queuedBytes -= write.bytes
            continue
          }
          batch.push(write)
          batchRecordCount += write.records.length
          batchBytes += write.bytes
        }
        if (!batch.length) {
          flushingWrites = []
          if (pendingWrites.length) await yieldEventLoop()
          continue
        }
        const records = batch.flatMap(write => write.records)
        try {
          if (!files) throw new Error('observation storage is unavailable', { cause: restoreError })
          const queuedForHandoff = new Set<TelemetryRecord>()
          const result = await files.append(records, async (previous, arrivals) => {
            if (arrivals.length) {
              for (const record of arrivals) queuedForHandoff.add(record)
              archive.enqueue(arrivals)
            }
            return archive.confirmImportant(previous.concat(arrivals))
          })
          if (result.accepted.length) archive.enqueue(queuedForHandoff.size
            ? result.accepted.filter(record => !queuedForHandoff.has(record)) : result.accepted)
          observationStorage.duplicates += result.duplicates
          observationStorage.evicted += result.evicted
          observationStorage.evictedImportant += result.evictedImportant
          if (result.archivedImportant) observationStorage.archivedImportant = (observationStorage.archivedImportant ?? 0) + result.archivedImportant
          if (result.expiredImportant) observationStorage.expiredImportant = (observationStorage.expiredImportant ?? 0) + result.expiredImportant
          observationStorage.cleanupFailures += result.cleanupFailures
          if (result.evictedImportant > result.archivedImportant + result.expiredImportant || result.cleanupFailures) await markGap()
          if (result.cleanupFailures) observe().event('control.observation.cleanup_failed', { failures: result.cleanupFailures })
          observationStorage.lastSavedAt = new Date().toISOString()
        } catch {
          observationStorage.saveFailures += batch.length
          observationStorage.dropped += records.length
          await markGap()
          observe().event('control.observation.failed', { records: records.length, reason: 'storage', evidenceGap: true })
        } finally {
          flushingWrites = []
          observationStorage.queued -= batchRecordCount
          observationStorage.queuedBytes -= batchBytes
        }
        if (pendingWrites.length) {
          if (!flushImmediately) {
            if (backgroundDrainCooldownMs > 0) {
              nextBackgroundDrainAt = Date.now() + backgroundDrainCooldownMs
              break
            }
            if (!drainAllQueued && observationStorage.queuedBytes < flushThresholdBytes && observationStorage.queued < flushThresholdRecords) {
              break
            }
          }
          await yieldEventLoop()
        }
      }
    } finally {
      draining = undefined
      flushImmediately = false
      drainAllQueued = false
      if (pendingWrites.length) {
        const highWater = observationStorage.queuedBytes >= flushThresholdBytes || observationStorage.queued >= flushThresholdRecords
        const cooldownRemaining = Math.max(0, nextBackgroundDrainAt - Date.now())
        if (highWater && cooldownRemaining === 0) startDrain(false)
        else if (highWater) armFlushTimer(cooldownRemaining, false)
        else armFlushTimer(Math.max(flushIntervalMs, cooldownRemaining), true)
      }
    }
  }

  const startDrain = (drainAll = false) => {
    clearFlushTimer()
    if (drainAll) drainAllQueued = true
    if (!draining && pendingWrites.length) {
      draining = drain()
    }
  }

  const checkCapacity = (estimatedBytes = 0) => {
    if (!files) return
    const boundedEstimate = Number.isFinite(estimatedBytes) && estimatedBytes > 0 ? estimatedBytes : 0
    if (observationStorage.queued >= maxQueuedRecords || observationStorage.queuedBytes + boundedEstimate > maxQueuedBytes) {
      observationStorage.dropped++
      void markGap()
      observe().event('control.observation.rejected', { reason: 'queue-full', records: 0, queued: observationStorage.queued, queuedBytes: observationStorage.queuedBytes })
      throw new HttpError(503, 'observation write queue is full')
    }
  }

  const append = async (records: TelemetryRecord[]) => {
    if (records.length) observationStorage.lastReceivedAt = new Date().toISOString()
    if (!files) {
      observationStorage.saveFailures++
      observationStorage.dropped += records.length
      await markGap()
      observe().event('control.observation.failed', { records: records.length, reason: 'storage', evidenceGap: true })
      throw new Error('observation storage is unavailable', { cause: restoreError })
    }
    const bytes = records.reduce((size, record) => size + telemetryRecordBytes(record), 0)
    if (observationStorage.queued + records.length > maxQueuedRecords || observationStorage.queuedBytes + bytes > maxQueuedBytes) {
      observationStorage.dropped += records.length
      await markGap()
      observe().event('control.observation.rejected', { reason: 'queue-full', records: records.length, queued: observationStorage.queued, queuedBytes: observationStorage.queuedBytes })
      throw new HttpError(503, 'observation write queue is full')
    }
    if (!records.length) return
    observationStorage.queued += records.length
    observationStorage.queuedBytes += bytes
    pendingWrites.push({ records, bytes })
    if (observationStorage.queuedBytes >= flushThresholdBytes || observationStorage.queued >= flushThresholdRecords) {
      const cooldownRemaining = Math.max(0, nextBackgroundDrainAt - Date.now())
      if (cooldownRemaining === 0) startDrain(false)
      else armFlushTimer(cooldownRemaining, false)
    } else {
      armFlushTimer()
    }
    observe().event('control.observation.accepted', { records: records.length, stored: files.count, queued: observationStorage.queued })
  }

  const flush = async () => {
    while (pendingWrites.length || flushingWrites.length || draining) {
      flushImmediately = true
      clearFlushTimer()
      if (!draining && pendingWrites.length) draining = drain()
      if (draining) await draining
      else break
    }
  }

  const readRecords = async (predicate?: (record: TelemetryRecord) => boolean, limit?: number) => {
    try {
      if (!files) throw new Error('observation storage is unavailable', { cause: restoreError })
      if (!flushingWrites.length && !pendingWrites.length) {
        return await files.readRecords(predicate, limit)
      }
      const bufferedBefore = [...flushingWrites, ...pendingWrites].flatMap(write => write.records)
      const persisted = await files.readRecords(predicate)
      const bufferedAfter = [...flushingWrites, ...pendingWrites].flatMap(write => write.records)
      const merged: TelemetryRecord[] = []
      const seen = new Set<string>()
      const add = (record: TelemetryRecord, alreadyFiltered: boolean) => {
        if (!alreadyFiltered && predicate && !predicate(record)) return
        const key = telemetryRecordIdentity(record)
        if (seen.has(key)) return
        seen.add(key)
        merged.push(record)
      }
      for (const record of persisted) add(record, true)
      for (const record of bufferedBefore) add(record, false)
      for (const record of bufferedAfter) add(record, false)
      if (limit !== undefined && merged.length > limit) {
        return merged.slice(merged.length - limit)
      }
      return merged
    } catch (error) {
      observationStorage.readFailures++
      await markGap()
      observe().event('control.observation.read_failed', { evidenceGap: true })
      throw error
    }
  }
  let activeWindows = 0
  const readWindowRecords = async (
    window: TelemetryReadWindow,
    predicate: (record: TelemetryRecord) => boolean = () => true,
    limit?: number,
    visitHotRecord?: (record: TelemetryRecord) => void,
  ): Promise<TelemetryRecord[]> => {
    const sinceMs = window.since !== undefined ? Date.parse(window.since) : undefined
    const untilMs = window.until !== undefined ? Date.parse(window.until) : undefined
    const nodeSet = window.nodeIds?.length ? new Set(window.nodeIds) : undefined
    const hotPredicate = (record: TelemetryRecord) => {
      if (window.traceId !== undefined && record.traceId !== window.traceId) return false
      if (window.requestId !== undefined && !matchesClientRequest(record, window.requestId)) return false
      if (window.status !== undefined && record.status !== window.status) return false
      if (nodeSet && !nodeSet.has(record.nodeId)) return false
      if (sinceMs !== undefined || untilMs !== undefined) {
        const ms = Date.parse(record.startedAt)
        if (!Number.isFinite(ms)) return false
        if (sinceMs !== undefined && ms < sinceMs) return false
        if (untilMs !== undefined && ms >= untilMs) return false
      }
      return predicate(record)
    }
    const visitAndFilter = (record: TelemetryRecord) => {
      visitHotRecord?.(record)
      return hotPredicate(record)
    }
    const maxBytes = limit !== undefined && window.maxBytes !== undefined && Number.isFinite(window.maxBytes) && window.maxBytes > 0
      ? Math.min(window.maxBytes, OBSERVATION_READ_MAX_BYTES)
      : undefined
    const trimHighWater = maxBytes !== undefined
      ? (maxBytes <= OBSERVATION_READ_MAX_BYTES - 2 * 1024 * 1024 ? maxBytes + 1_536 * 1024 : maxBytes)
      : undefined
    const trimByCountAndBytes = (items: readonly TelemetryRecord[]): TelemetryRecord[] => {
      const merged: Array<{ record: TelemetryRecord; ms: number; order: number }> = []
      const seen = new Set<string>()
      let order = 0
      let bytes = 0
      let minKeptMs = Number.NEGATIVE_INFINITY
      let budgetFull = false
      let trimmedByCount = false
      let trimmedByBytes = false
      const trimMerged = () => {
        if (limit === undefined) return
        if (limit <= 0) {
          if (merged.length > 0) trimmedByCount = true
          merged.length = 0
          bytes = 0
          minKeptMs = Number.POSITIVE_INFINITY
          budgetFull = true
          return
        }
        const overCount = merged.length > limit
        const overBytes = maxBytes !== undefined && bytes > maxBytes
        if (!overCount && !overBytes) {
          if (merged.length === limit) {
            merged.sort((a, b) => b.ms - a.ms || b.order - a.order)
            minKeptMs = merged[limit - 1]!.ms
            budgetFull = true
          }
          return
        }
        merged.sort((a, b) => b.ms - a.ms || b.order - a.order)
        if (merged.length > limit) {
          trimmedByCount = true
          for (const item of merged.splice(limit)) {
            bytes -= telemetryRecordBytes(item.record)
          }
        }
        if (maxBytes !== undefined && bytes > maxBytes) {
          trimmedByBytes = true
          while (merged.length > 1 && bytes > maxBytes) {
            const evicted = merged.pop()!
            bytes -= telemetryRecordBytes(evicted.record)
          }
        }
        minKeptMs = merged.length > 0 ? merged[merged.length - 1]!.ms : Number.POSITIVE_INFINITY
        budgetFull = merged.length >= limit || trimmedByBytes
      }
      const addMerged = (record: TelemetryRecord) => {
        const key = telemetryRecordIdentity(record)
        if (seen.has(key)) return
        const ms = Date.parse(record.startedAt)
        const normalizedMs = Number.isFinite(ms) ? ms : 0
        if (budgetFull && normalizedMs < minKeptMs) {
          if (merged.length >= (limit ?? 0)) trimmedByCount = true
          return
        }
        bytes += telemetryRecordBytes(record)
        seen.add(key)
        merged.push({ record, ms: normalizedMs, order: order++ })
        if (trimHighWater !== undefined && bytes > trimHighWater) {
          trimMerged()
        } else if (limit !== undefined && merged.length > limit && (merged.length >= limit * 2 || bytes > 8 * 1024 * 1024)) {
          trimMerged()
        }
        checkObservationReadBudget(merged.length, bytes, limit)
      }
      for (const record of items) addMerged(record)
      trimMerged()
      if (trimmedByBytes) window.onTruncated?.('byte-budget')
      if (trimmedByCount) window.onTruncated?.('count-limit')
      merged.sort((a, b) => a.ms - b.ms || a.order - b.order)
      return merged.map(item => item.record)
    }
    if (!archiveStreamsFor(window).length) {
      if (maxBytes === undefined) return readRecords(visitAndFilter, limit)
      const hotOnly = await readRecords(visitAndFilter)
      return trimByCountAndBytes(hotOnly)
    }
    const [archived, hot] = await Promise.all([
      archive.readWindow(window, predicate, limit),
      readRecords(visitAndFilter),
    ])
    return trimByCountAndBytes(archived.concat(hot))
  }
  return {
    get version() { return files ? 2 as const : version },
    get count() { return files ? Math.min(10_000, files.count + observationStorage.queued) : 0 },
    get evidenceGapSince() { return observationStorage.evidenceGapSince },
    get evidenceGapLastAt() { return evidenceGapLastAt },
    async acknowledgeEvidenceGap(): Promise<string | null> {
      if (!files) return null
      const subsequent: GapWindow = { firstAt: null, lastAt: null }
      pendingAcknowledgements.add(subsequent)
      try {
        const acknowledged = await files.acknowledgeEvidenceGap(nowMs())
        if (!acknowledged) return null
        observationStorage.evidenceGap = subsequent.firstAt !== null
        observationStorage.evidenceGapSince = subsequent.firstAt
        evidenceGapLastAt = subsequent.lastAt
        return acknowledged.acknowledgedAt ?? null
      } finally {
        pendingAcknowledgements.delete(subsequent)
      }
    },
    get archiveState(): ObservationArchiveState { return archive.state },
    pendingLookupChunks: archive.pendingLookupChunks,
    readRecords,
    async readWindow(...args: Parameters<typeof readWindowRecords>) {
      if (activeWindows >= 3) throw new HttpError(429, '观测查询繁忙，请稍后重试')
      activeWindows++
      try { return await readWindowRecords(...args) }
      finally { activeWindows-- }
    },
    async readServerMetrics(sinceMs: number, untilMs: number) {
      const hot: ReturnType<typeof telemetryMetricFact>[] = []
      let latestHotMs: number | undefined
      const [archived] = await Promise.all([
        archive.readServerMetrics(sinceMs, untilMs),
        readRecords(record => {
          if (record.nodeId === 'server') {
            const at = Date.parse(record.startedAt)
            latestHotMs = at
            if (sinceMs <= at && at < untilMs) hot.push(telemetryMetricFact(record))
          }
          return false
        }),
      ])
      const seen = new Set(archived.map(fact => fact.key))
      for (const fact of hot) if (!seen.has(fact.key)) {
        seen.add(fact.key)
        archived.push(fact)
      }
      return { facts: archived, latestHotMs }
    },
    async readEvidence(predicate?: (record: TelemetryRecord) => boolean): Promise<ObservationEvidence> {
      try { return { available: true, records: await readRecords(predicate) } }
      catch { return { available: false, reason: 'storage-unavailable', records: [] } }
    },
    checkCapacity,
    flush,
    flushArchive: () => archive.flush(),
    async close() {
      await flush()
      await archive.close()
    },
    get idle() { return draining ?? Promise.resolve() }, state: observationStorage, append,
  }
}
