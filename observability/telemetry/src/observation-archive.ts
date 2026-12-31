// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { createHash } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { ObservationArchiveState, TelemetryMetricFact, TelemetryReadWindow, TelemetryRecord } from '../contracts/evidence.js'
import { metricMinuteMs, serverMetricMinutes, telemetryMetricFact } from './metric-facts.js'
import { clientRequestIdPattern, exactTraceArchives, matchesClientRequest, telemetryRecordIdentity } from '../contracts/evidence.js'
import { ChunkTraceIndex } from './trace-index.js'
import { checkObservationReadBudget, isImportantTelemetryRecord, OBSERVATION_READ_MAX_BYTES, telemetryRecordBytes, telemetryRecords } from './record-contract.js'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export const DEFAULT_OBSERVATION_ARCHIVE_MAX_BYTES = 2 * 1024 * 1024 * 1024
export const DEFAULT_OBSERVATION_ARCHIVE_RETENTION_HOURS = 72
export const DEFAULT_OBSERVATION_ARCHIVE_ERRORS_RETENTION_HOURS = 168
const DEFAULT_FLUSH_INTERVAL_MS = 5 * 60 * 1000
const DEFAULT_FLUSH_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024
const SERVER_METRIC_INDEX_BYTES = 12 * 1024 * 1024
const SERVER_METRIC_INDEX_CHUNKS = 64
const IMPORTANT_INDEX_KEYS = 20_000
const IMPORTANT_INDEX_CHUNKS = 64

const CHUNK_FILE_RE = /^(\d+)-(\d+)-(\d+)-([a-f0-9]{12})\.jsonl\.gz$/
const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/
const HOUR_DIR_RE = /^\d{2}$/

type ArchiveStream = 'all' | 'errors'

export function archiveStreamsFor(window: TelemetryReadWindow): readonly ArchiveStream[] {
  if (window.traceId || window.requestId) return exactTraceArchives
  if (window.status === 'error') return ['errors']
  return window.since !== undefined || window.until !== undefined ? ['all'] : []
}

interface ChunkSummary {
  readonly traceIndex: ChunkTraceIndex
  readonly hasErrors: boolean
  readonly nodeIds: ReadonlySet<string>
}

function createChunkSummaryBuilder(expectedCount: number, existingTraceIndex?: ChunkTraceIndex) {
  const traceIndex = existingTraceIndex ?? new ChunkTraceIndex(expectedCount)
  const nodeIds = new Set<string>()
  let hasErrors = false
  return {
    add(record: TelemetryRecord) {
      if (!existingTraceIndex) {
        traceIndex.add(record.traceId)
        for (const id of [record.operationId, record.attributes?.['request.id']]) {
          if (typeof id === 'string' && clientRequestIdPattern.test(id)) traceIndex.add(id.replaceAll('-', ''))
        }
      }
      nodeIds.add(record.nodeId)
      if (record.status === 'error') hasErrors = true
    },
    finish(): ChunkSummary {
      return { traceIndex, hasErrors, nodeIds }
    },
  }
}

interface ChunkMeta {
  summary?: ChunkSummary
  lookup?: ChunkTraceIndex
  lookupFile: string
  stream: ArchiveStream
  file: string
  minMs: number
  maxMs: number
  count: number
  compressedBytes: number
}

export interface ObservationArchiveOptions {
  dataFile: string
  maxBytes?: number
  retentionHours?: number
  errorsRetentionHours?: number
  flushIntervalMs?: number
  flushBytes?: number
  maxBufferedBytes?: number
  now?: () => number
  observe?: () => ObserveService
}

export function parseObservationArchiveEnv(env: NodeJS.ProcessEnv = process.env): { maxBytes?: number; retentionHours?: number } {
  const result: { maxBytes?: number; retentionHours?: number } = {}
  const rawMaxBytes = env.ICODE_TELEMETRY_ARCHIVE_MAX_BYTES?.trim()
  if (rawMaxBytes) {
    if (!/^\d+$/.test(rawMaxBytes)) throw new Error('invalid ICODE_TELEMETRY_ARCHIVE_MAX_BYTES')
    const parsed = Number(rawMaxBytes)
    if (!Number.isSafeInteger(parsed) || parsed < 1024) throw new Error('invalid ICODE_TELEMETRY_ARCHIVE_MAX_BYTES')
    result.maxBytes = parsed
  }
  const rawRetentionHours = env.ICODE_TELEMETRY_ARCHIVE_RETENTION_HOURS?.trim()
  if (rawRetentionHours) {
    const parsed = Number(rawRetentionHours)
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('invalid ICODE_TELEMETRY_ARCHIVE_RETENTION_HOURS')
    result.retentionHours = parsed
  }
  return result
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === code)
}

function utcDayAndHour(ms: number): { day: string; hour: string } {
  const iso = new Date(ms).toISOString()
  return { day: iso.slice(0, 10), hour: iso.slice(11, 13) }
}

let tempCounter = 0

async function atomicWriteBytes(file: string, buffer: Buffer): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}-${++tempCounter}.tmp`
  const handle = await open(temp, 'w', 0o600)
  const signal = AbortSignal.timeout(5_000)
  try {
    let offset = 0
    while (offset < buffer.length) {
      signal.throwIfAborted()
      const { bytesWritten } = await handle.writev([buffer.subarray(offset)])
      if (!bytesWritten) throw new Error('observation archive write made no progress')
      offset += bytesWritten
    }
    await handle.sync()
    signal.throwIfAborted()
  } catch (error) {
    await handle.close()
    try { await unlink(temp) } catch (cleanupError) {
      if (!isErrno(cleanupError, 'ENOENT')) throw new AggregateError([error, cleanupError], 'observation archive atomic write and cleanup failed')
    }
    throw error
  }
  await handle.close()
  await rename(temp, file)
}

async function listDirectoryOrEmpty(dir: string): Promise<string[]> {
  try { return await readdir(dir) }
  catch (error) { if (isErrno(error, 'ENOENT')) return []; throw error }
}

async function removeEmptyDir(dir: string): Promise<void> {
  try { await rmdir(dir) }
  catch (error) { if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTEMPTY') && !isErrno(error, 'EEXIST')) throw error }
}

export async function openObservationArchive(options: ObservationArchiveOptions) {
  const rootDir = `${options.dataFile}.telemetry-archive`
  const maxBytes = options.maxBytes ?? DEFAULT_OBSERVATION_ARCHIVE_MAX_BYTES
  const retentionHours = options.retentionHours ?? DEFAULT_OBSERVATION_ARCHIVE_RETENTION_HOURS
  const errorsRetentionHours = Math.max(retentionHours, options.errorsRetentionHours ?? DEFAULT_OBSERVATION_ARCHIVE_ERRORS_RETENTION_HOURS)
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
  const flushBytes = options.flushBytes ?? DEFAULT_FLUSH_BYTES
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
  const now = options.now ?? Date.now
  const observe = options.observe

  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024) throw new Error('invalid observation archive maxBytes')
  if (!Number.isFinite(retentionHours) || retentionHours <= 0) throw new Error('invalid observation archive retentionHours')
  if (!Number.isFinite(errorsRetentionHours) || errorsRetentionHours <= 0) throw new Error('invalid observation archive errorsRetentionHours')
  if (!Number.isFinite(flushIntervalMs) || flushIntervalMs <= 0) throw new Error('invalid observation archive flushIntervalMs')
  if (!Number.isSafeInteger(flushBytes) || flushBytes < 1) throw new Error('invalid observation archive flushBytes')
  if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes < flushBytes) throw new Error('invalid observation archive maxBufferedBytes')

  const allRetentionMs = retentionHours * 60 * 60 * 1000
  const errorsRetentionMs = errorsRetentionHours * 60 * 60 * 1000

  let chunks: ChunkMeta[] = []
  const metricIndex = new Map<string, ReturnType<typeof serverMetricMinutes> & { fingerprint: string }>()
  let metricIndexBytes = 0
  let allBuffer: TelemetryRecord[] = []
  let errorBuffer: TelemetryRecord[] = []
  let bufferedBytes = 0
  let archivedRecords = 0
  let droppedRecords = 0
  let prunedChunks = 0
  let prunedBytes = 0
  let flushFailures = 0
  let readFailures = 0
  let lastFlushedAt: string | null = null
  let lastError: string | null = null
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let backgroundFlush: Promise<void> | undefined

  let pending = Promise.resolve()
  const serialized = async <T>(work: () => Promise<T>): Promise<T> => {
    const previous = pending
    let release!: () => void
    pending = new Promise<void>(resolve => { release = resolve })
    await previous
    try { return await work() } finally { release() }
  }

  const discardMetricIndex = (file: string) => {
    const entry = metricIndex.get(file)
    if (entry) { metricIndexBytes -= entry.bytes; metricIndex.delete(file) }
  }

  const fingerprint = async (file: string) => {
    const info = await stat(file, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  }

  const indexMetrics = (file: string, identity: string, records: Iterable<TelemetryRecord>) => {
    const indexed = serverMetricMinutes(records)
    const entry = { ...indexed, bytes: indexed.bytes + indexed.minutes.size * 160 + 128, fingerprint: identity }
    discardMetricIndex(file)
    if (entry.bytes <= SERVER_METRIC_INDEX_BYTES) {
      while (metricIndex.size >= SERVER_METRIC_INDEX_CHUNKS || metricIndexBytes + entry.bytes > SERVER_METRIC_INDEX_BYTES) {
        discardMetricIndex(metricIndex.keys().next().value!)
      }
      metricIndex.set(file, entry)
      metricIndexBytes += entry.bytes
    }
    return entry
  }

  const readChunkRecords = async (file: string, deadline?: AbortSignal) => {
    const ioTimeout = AbortSignal.timeout(5_000)
    const compressed = await readFile(file, { signal: deadline ? AbortSignal.any([deadline, ioTimeout]) : ioTimeout })
    const raw = await gunzipAsync(compressed, { maxOutputLength: 32 * 1024 * 1024 })
    deadline?.throwIfAborted()
    return (function* () {
      let offset = 0
      while (offset < raw.length) {
        const nl = raw.indexOf(0x0a, offset)
        const end = nl === -1 ? raw.length : nl
        if (end > offset) {
          const parsed = JSON.parse(raw.toString('utf8', offset, end)) as TelemetryRecord
          yield telemetryRecords([parsed], parsed.nodeId, 'any-instant')[0]!
        }
        if (nl === -1) break
        offset = nl + 1
      }
    })()
  }

  const selectChunks = (stream: ArchiveStream, sinceMs?: number, untilMs?: number) => chunks
    .filter(chunk => chunk.stream === stream && (sinceMs === undefined || chunk.maxMs >= sinceMs) && (untilMs === undefined || chunk.minMs < untilMs))
    .sort((a, b) => b.maxMs - a.maxMs || b.minMs - a.minMs || b.file.localeCompare(a.file))

  const recordReadFailure = (error: unknown) => {
    readFailures++
    lastError = error instanceof Error ? error.message : String(error)
    observe?.().event('control.observation.archive_read_failed', { readFailures, reason: lastError })
  }

  const importantIndex = new Map<string, { fingerprint: string; keys: Set<string> }>()
  let importantKeys = 0
  const discardImportantIndex = (file: string) => {
    const cached = importantIndex.get(file)
    if (cached) { importantKeys -= cached.keys.size; importantIndex.delete(file) }
  }
  const importantKey = (record: TelemetryRecord) => createHash('sha256').update(JSON.stringify(record)).digest('hex')
  const readImportantKeys = async (chunk: ChunkMeta) => {
    const identity = await fingerprint(chunk.file)
    const cached = importantIndex.get(chunk.file)
    if (cached?.fingerprint === identity) return cached.keys
    discardImportantIndex(chunk.file)
    const keys = new Set<string>()
    for (const item of await readChunkRecords(chunk.file)) {
      if (isImportantTelemetryRecord(item)) keys.add(importantKey(item))
    }
    if (identity !== await fingerprint(chunk.file)) throw new Error('observation archive changed during handoff')
    if (keys.size <= IMPORTANT_INDEX_KEYS) {
      while (importantKeys + keys.size > IMPORTANT_INDEX_KEYS || importantIndex.size >= IMPORTANT_INDEX_CHUNKS) {
        discardImportantIndex(importantIndex.keys().next().value!)
      }
      importantIndex.set(chunk.file, { fingerprint: identity, keys })
      importantKeys += keys.size
    }
    return keys
  }

  const indexFile = (stream: ArchiveStream, dir: string) => join(rootDir, 'lookup', stream,
    (stream === 'all' ? basename(dirname(dir)) + '-' : '') + basename(dir) + '.idx')
  const dirtyLookups = new Set<string>()
  const publishLookups = async () => {
    if (!dirtyLookups.size) return
    const groups = new Map<string, Record<string, string>>()
    for (const { lookupFile, lookup, file } of chunks) {
      if (!lookup || !dirtyLookups.has(lookupFile)) continue
      const entries = groups.get(lookupFile) ?? {}
      const name = basename(file)
      entries[name] = lookup.encode(name).toString('base64')
      groups.set(lookupFile, entries)
    }
    for (const file of dirtyLookups) {
      const entries = groups.get(file)
      if (entries) await atomicWriteBytes(file, Buffer.from(JSON.stringify(entries)))
      else {
        try { await unlink(file) }
        catch (error) { if (!isErrno(error, 'ENOENT')) throw error }
      }
      dirtyLookups.delete(file)
    }
  }

  const scanStream = async (stream: ArchiveStream): Promise<ChunkMeta[]> => {
    const found: ChunkMeta[] = []
    const streamDir = join(rootDir, stream)
    const lookupDir = join(rootDir, 'lookup', stream)
    const indexes = new Set(await listDirectoryOrEmpty(lookupDir))
    for (const name of indexes) {
      if (name.endsWith('.tmp')) await unlink(join(lookupDir, name))
    }
    for (const day of await listDirectoryOrEmpty(streamDir)) {
      if (!DAY_DIR_RE.test(day)) continue
      const dayDir = join(streamDir, day)
      const buckets = stream === 'all'
        ? (await listDirectoryOrEmpty(dayDir)).filter(hour => HOUR_DIR_RE.test(hour)).map(hour => join(dayDir, hour))
        : [dayDir]
      for (const bucketDir of buckets) {
        const lookupFile = indexFile(stream, bucketDir)
        let entries: Record<string, unknown> | undefined
        if (indexes.has(basename(lookupFile))) {
          try {
            const parsed = JSON.parse(await readFile(lookupFile, 'utf8'))
            if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('Invalid archive lookup bucket')
            entries = parsed
          } catch (error) { recordReadFailure(error) }
        }
        for (const name of await listDirectoryOrEmpty(bucketDir)) {
          const file = join(bucketDir, name)
          if (name.endsWith('.tmp')) {
            await unlink(file)
            continue
          }
          const match = name.match(CHUNK_FILE_RE)
          if (!match) continue
          const minMs = Number(match[1])
          const maxMs = Number(match[2])
          const count = Number(match[3])
          if (!Number.isSafeInteger(minMs) || !Number.isSafeInteger(maxMs) || minMs > maxMs || !Number.isSafeInteger(count) || count < 1) continue
          const info = await stat(file)
          const chunk: ChunkMeta = { stream, file, lookupFile, minMs, maxMs, count, compressedBytes: info.size }
          const encoded = entries?.[name]
          if (encoded !== undefined) {
            try {
              if (typeof encoded !== 'string') throw new Error('Invalid archive lookup entry')
              chunk.lookup = ChunkTraceIndex.decode(name, count, Buffer.from(encoded, 'base64'))
            } catch (error) {
              recordReadFailure(error)
            }
          }
          found.push(chunk)
        }
      }
    }
    return found
  }

  const removeChunk = async (chunk: ChunkMeta): Promise<void> => {
    try { await unlink(chunk.file) }
    catch (error) { if (!isErrno(error, 'ENOENT')) throw error }
    dirtyLookups.add(chunk.lookupFile)
    discardMetricIndex(chunk.file)
    discardImportantIndex(chunk.file)
    prunedChunks++
    prunedBytes += chunk.compressedBytes
    const parent = dirname(chunk.file)
    await removeEmptyDir(parent)
    if (chunk.stream === 'all') await removeEmptyDir(dirname(parent))
  }

  const pruneLocked = async (): Promise<void> => {
    const currentMs = now()
    const allCutoff = currentMs - allRetentionMs
    const errorsCutoff = currentMs - errorsRetentionMs
    const remaining: ChunkMeta[] = []
    for (const chunk of chunks) {
      const cutoff = chunk.stream === 'errors' ? errorsCutoff : allCutoff
      if (chunk.maxMs < cutoff) {
        await removeChunk(chunk)
      } else {
        remaining.push(chunk)
      }
    }
    let totalBytes = remaining.reduce((sum, chunk) => sum + chunk.compressedBytes, 0)
    if (totalBytes > maxBytes) {
      const order = (a: ChunkMeta, b: ChunkMeta) => a.maxMs - b.maxMs || a.minMs - b.minMs || a.file.localeCompare(b.file)
      const allSorted = remaining.filter(chunk => chunk.stream === 'all').sort(order)
      const errorsSorted = remaining.filter(chunk => chunk.stream === 'errors').sort(order)
      const removed = new Set<string>()
      for (const candidate of [...allSorted, ...errorsSorted]) {
        if (totalBytes <= maxBytes) break
        await removeChunk(candidate)
        removed.add(candidate.file)
        totalBytes -= candidate.compressedBytes
      }
      chunks = remaining.filter(chunk => !removed.has(chunk.file))
    } else {
      chunks = remaining
    }
    await publishLookups()
  }

  const writeStreamGroups = async (stream: ArchiveStream, records: TelemetryRecord[]): Promise<void> => {
    if (!records.length) return
    const groups = new Map<string, { dir: string; items: Array<{ record: TelemetryRecord; ms: number }> }>()
    for (const record of records) {
      const ms = Date.parse(record.startedAt)
      if (!Number.isFinite(ms)) throw new Error('invalid telemetry record timestamp')
      const { day, hour } = utcDayAndHour(ms)
      const key = stream === 'all' ? `${day}/${hour}` : day
      const dir = stream === 'all' ? join(rootDir, 'all', day, hour) : join(rootDir, 'errors', day)
      const group = groups.get(key)
      if (group) group.items.push({ record, ms })
      else groups.set(key, { dir, items: [{ record, ms }] })
    }
    for (const { dir, items } of groups.values()) {
      items.sort((a, b) => a.ms - b.ms)
      const minMs = items[0]!.ms
      const maxMs = items[items.length - 1]!.ms
      const jsonl = `${items.map(item => JSON.stringify(item.record)).join('\n')}\n`
      const digest = createHash('sha256').update(jsonl).digest('hex').slice(0, 12)
      const file = join(dir, `${minMs}-${maxMs}-${items.length}-${digest}.jsonl.gz`)
      const compressed = await gzipAsync(Buffer.from(jsonl, 'utf8'))
      await atomicWriteBytes(file, compressed)
      const existing = chunks.findIndex(chunk => chunk.file === file)
      const summaryBuilder = createChunkSummaryBuilder(items.length)
      for (const item of items) summaryBuilder.add(item.record)
      const summary = summaryBuilder.finish()
      const meta: ChunkMeta = { stream, file, minMs, maxMs, count: items.length, compressedBytes: compressed.length,
        summary, lookup: summary.traceIndex, lookupFile: indexFile(stream, dir) }
      if (existing >= 0) chunks[existing] = meta
      else chunks.push(meta)
      dirtyLookups.add(meta.lookupFile)
      if (stream === 'all') {
        archivedRecords += items.length
        indexMetrics(file, await fingerprint(file), items.map(item => item.record))
      }
    }
  }

  const flushLocked = async (rethrow: boolean): Promise<void> => {
    if (timer) { clearTimeout(timer); timer = undefined }
    const nextAll = allBuffer
    const nextErrors = errorBuffer
    if (!nextAll.length && !nextErrors.length) {
      await pruneLocked()
      return
    }
    allBuffer = []
    errorBuffer = []
    bufferedBytes = 0
    try {
      await writeStreamGroups('all', nextAll)
      await writeStreamGroups('errors', nextErrors)
      await pruneLocked()
      lastFlushedAt = new Date(now()).toISOString()
      lastError = null
    } catch (error) {
      flushFailures++
      lastError = error instanceof Error ? error.message : String(error)
      observe?.().event('control.observation.archive_flush_failed', { flushFailures, reason: lastError })
      if (rethrow) throw error
    }
  }

  const triggerBackgroundFlush = () => {
    if (backgroundFlush || closed) return
    backgroundFlush = serialized(() => flushLocked(false))
      .finally(() => { backgroundFlush = undefined })
  }

  const scheduleTimer = () => {
    if (timer || closed) return
    timer = setTimeout(() => {
      timer = undefined
      triggerBackgroundFlush()
    }, flushIntervalMs)
    timer.unref?.()
  }

  chunks = [...await scanStream('all'), ...await scanStream('errors')]
  await pruneLocked()

  const unindexed = chunks.filter(chunk => !chunk.lookup).sort((a, b) => a.lookupFile.localeCompare(b.lookupFile) || a.maxMs - b.maxMs)
  const buildNextIndex = async () => {
    const chunk = unindexed.at(-1)
    if (!chunk || closed) return
    try {
      await serialized(async () => {
        if (closed || !chunks.includes(chunk)) return
        if (!chunk.summary) {
          const builder = createChunkSummaryBuilder(chunk.count)
          for (const record of await readChunkRecords(chunk.file)) builder.add(record)
          chunk.summary = builder.finish()
        }
        chunk.lookup = chunk.summary.traceIndex
        dirtyLookups.add(chunk.lookupFile)
        if (unindexed.at(-2)?.lookupFile !== chunk.lookupFile) await publishLookups()
      })
    } catch (error) { recordReadFailure(error) }
    finally { unindexed.pop() }
    if (!closed && unindexed.length) setImmediate(buildNextIndex).unref()
  }
  if (unindexed.length) setImmediate(buildNextIndex).unref()

  const snapshotState = (): ObservationArchiveState => {
    let compressedBytes = 0
    let chunkCount = 0
    let errorChunkCount = 0
    let oldestMs = Number.POSITIVE_INFINITY
    let allOldestMs = Number.POSITIVE_INFINITY
    let newestMs = Number.NEGATIVE_INFINITY
    for (const chunk of chunks) {
      compressedBytes += chunk.compressedBytes
      if (chunk.stream === 'errors') errorChunkCount++
      else {
        chunkCount++
        if (chunk.minMs < allOldestMs) allOldestMs = chunk.minMs
      }
      if (chunk.minMs < oldestMs) oldestMs = chunk.minMs
      if (chunk.maxMs > newestMs) newestMs = chunk.maxMs
    }
    return {
      enabled: true,
      maxBytes,
      retentionHours,
      errorsRetentionHours,
      compressedBytes,
      chunkCount,
      errorChunkCount,
      bufferedRecords: allBuffer.length,
      bufferedBytes,
      archivedRecords,
      droppedRecords,
      prunedChunks,
      prunedBytes,
      flushFailures,
      readFailures,
      oldestAt: Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : null,
      allOldestAt: Number.isFinite(allOldestMs) ? new Date(allOldestMs).toISOString() : null,
      newestAt: Number.isFinite(newestMs) ? new Date(newestMs).toISOString() : null,
      lastFlushedAt,
      lastError,
    }
  }

  return {
    get state(): ObservationArchiveState { return snapshotState() },
    pendingLookupChunks(window: TelemetryReadWindow): number {
      if (closed || !unindexed.length || !(window.traceId || window.requestId)) return 0
      const since = window.since === undefined ? -Infinity : Date.parse(window.since)
      const until = window.until === undefined ? Infinity : Date.parse(window.until)
      const retained = new Set(chunks)
      let pendingChunks = 0
      for (const chunk of unindexed) {
        if (!chunk.lookup && !chunk.summary && chunk.maxMs >= since && chunk.minMs < until && retained.has(chunk)) pendingChunks++
      }
      return pendingChunks
    },
    enqueue(records: readonly TelemetryRecord[]) {
      if (!records.length || closed) return
      const important: TelemetryRecord[] = []
      let batchBytes = 0
      for (const record of records) {
        const size = telemetryRecordBytes(record) + 1
        batchBytes += size
        if (isImportantTelemetryRecord(record)) {
          important.push(record)
          batchBytes += size
        }
      }
      if (bufferedBytes + batchBytes > maxBufferedBytes) {
        droppedRecords += records.length
        observe?.().event('control.observation.archive_dropped', { reason: 'buffer-full', records: records.length, bufferedBytes, maxBufferedBytes })
        triggerBackgroundFlush()
        return
      }
      allBuffer.push(...records)
      if (important.length) errorBuffer.push(...important)
      bufferedBytes += batchBytes
      if (bufferedBytes >= flushBytes) triggerBackgroundFlush()
      else scheduleTimer()
    },
    async flush(): Promise<void> {
      await serialized(() => flushLocked(true))
    },
    async confirmImportant(records: readonly TelemetryRecord[]) {
      if (!records.length) return { archivedImportant: 0, expiredImportant: 0 }
      return serialized(async () => {
        const targets = new Map(records.map(r => [telemetryRecordIdentity(r), r]))
        const currentMs = now()
        if (!Number.isFinite(currentMs)) throw new Error('invalid archive retention clock')
        const expired = [...targets.values()].filter(r => Date.parse(r.startedAt) < currentMs - errorsRetentionMs)
        for (const record of expired) targets.delete(telemetryRecordIdentity(record))
        if (errorBuffer.some(r => targets.has(telemetryRecordIdentity(r)))) await flushLocked(true)
        const required = [...targets.values()].map(record => ({
          key: importantKey(telemetryRecords([record], record.nodeId, 'any-instant')[0]!),
          at: Date.parse(record.startedAt), trace: record.traceId,
        }))
        try {
          let covered = new Set(required.map(item => item.key))
          for (const stream of ['all', 'errors'] as const) {
            const found = new Set(required.filter(item => stream === 'all' && item.at < currentMs - allRetentionMs).map(item => item.key))
            if (found.size === covered.size) continue
            for (const chunk of chunks) {
              if (chunk.stream !== stream) continue
              const candidates = required.filter(item => covered.has(item.key) && !found.has(item.key)
                && item.at >= chunk.minMs && item.at <= chunk.maxMs && (!chunk.lookup || chunk.lookup.mayContain(item.trace)))
              if (!candidates.length) continue
              const keys = await readImportantKeys(chunk)
              for (const item of candidates) if (keys.has(item.key)) found.add(item.key)
              if (found.size === covered.size) break
            }
            covered = found
            if (!covered.size) break
          }
          return { archivedImportant: covered.size, expiredImportant: expired.length }
        } catch (error) { recordReadFailure(error); throw error }
      })
    },
    async close(): Promise<void> {
      closed = true
      if (timer) { clearTimeout(timer); timer = undefined }
      await serialized(() => flushLocked(true))
    },
    async readServerMetrics(sinceMs: number, untilMs: number): Promise<TelemetryMetricFact[]> {
      return serialized(async () => {
        const selected = new Map<string, TelemetryMetricFact>()
        const add = (fact: TelemetryMetricFact) => {
          if (fact.startedAtMs >= sinceMs && fact.startedAtMs < untilMs && !selected.has(fact.key)) selected.set(fact.key, fact)
        }
        for (const record of allBuffer) if (record.nodeId === 'server') add(telemetryMetricFact(record))
        try {
          for (const { file } of selectChunks('all', sinceMs, untilMs)) {
            const identity = await fingerprint(file)
            let indexed = metricIndex.get(file)
            if (indexed?.fingerprint === identity) {
              metricIndex.delete(file)
              metricIndex.set(file, indexed)
            } else {
              const records = await readChunkRecords(file)
              if (identity !== await fingerprint(file)) throw new Error('observation archive changed during metrics read')
              indexed = indexMetrics(file, identity, records)
            }
            for (const [minute, facts] of indexed.minutes) {
              if (minute < untilMs && minute + metricMinuteMs > sinceMs) for (const fact of facts) add(fact)
            }
          }
        } catch (error) { recordReadFailure(error); throw error }
        return [...selected.values()]
      })
    },
    async readWindow(
      window: TelemetryReadWindow,
      predicate: (record: TelemetryRecord) => boolean = () => true,
      limit?: number,
    ): Promise<TelemetryRecord[]> {
      const lookupId = window.traceId ?? window.requestId?.replaceAll('-', '')
      const deadline = AbortSignal.timeout(lookupId ? 8_000 : 15_000)
      return serialized(async () => {
        deadline?.throwIfAborted()
        const sinceMs = window.since !== undefined ? Date.parse(window.since) : undefined
        const untilMs = window.until !== undefined ? Date.parse(window.until) : undefined
        const nodeSet = window.nodeIds?.length ? new Set(window.nodeIds) : undefined
        const streams = archiveStreamsFor(window)
        const matchesFilter = (record: TelemetryRecord, ms: number): boolean => {
          if (window.traceId && record.traceId !== window.traceId) return false
          if (window.requestId && !matchesClientRequest(record, window.requestId)) return false
          if (sinceMs !== undefined && ms < sinceMs) return false
          if (untilMs !== undefined && ms >= untilMs) return false
          if (window.status !== undefined && record.status !== window.status) return false
          if (nodeSet && !nodeSet.has(record.nodeId)) return false
          return predicate(record)
        }

        const seen = new Set<string>()
        const matched: Array<{ record: TelemetryRecord; ms: number; order: number }> = []
        const maxBytes = limit !== undefined && window.maxBytes !== undefined && Number.isFinite(window.maxBytes) && window.maxBytes > 0
          ? Math.min(window.maxBytes, OBSERVATION_READ_MAX_BYTES)
          : undefined
        const trimHighWater = maxBytes !== undefined
          ? (maxBytes <= OBSERVATION_READ_MAX_BYTES - 2 * 1024 * 1024 ? maxBytes + 1_536 * 1024 : maxBytes)
          : undefined
        let retainedBytes = 0
        let order = 0
        let minKeptMs = Number.NEGATIVE_INFINITY
        let budgetFull = false
        let trimmedByCount = false
        let trimmedByBytes = false
        const trimToLimit = () => {
          if (limit === undefined) return
          if (limit <= 0) {
            if (matched.length > 0) trimmedByCount = true
            matched.length = 0
            seen.clear()
            retainedBytes = 0
            minKeptMs = Number.POSITIVE_INFINITY
            budgetFull = true
            return
          }
          const overCount = matched.length > limit
          const overBytes = maxBytes !== undefined && retainedBytes > maxBytes
          if (!overCount && !overBytes) {
            if (matched.length === limit) {
              matched.sort((a, b) => b.ms - a.ms || b.order - a.order)
              minKeptMs = matched[limit - 1]!.ms
              budgetFull = true
            }
            return
          }
          matched.sort((a, b) => b.ms - a.ms || b.order - a.order)
          if (matched.length > limit) {
            trimmedByCount = true
            for (const item of matched.splice(limit)) {
              seen.delete(telemetryRecordIdentity(item.record))
              retainedBytes -= telemetryRecordBytes(item.record)
            }
          }
          if (maxBytes !== undefined && retainedBytes > maxBytes) {
            trimmedByBytes = true
            while (matched.length > 1 && retainedBytes > maxBytes) {
              const evicted = matched.pop()!
              seen.delete(telemetryRecordIdentity(evicted.record))
              retainedBytes -= telemetryRecordBytes(evicted.record)
            }
          }
          minKeptMs = matched.length > 0 ? matched[matched.length - 1]!.ms : Number.POSITIVE_INFINITY
          budgetFull = matched.length >= limit || trimmedByBytes
        }
        const addMatch = (record: TelemetryRecord) => {
          const ms = Date.parse(record.startedAt)
          if (!Number.isFinite(ms) || !matchesFilter(record, ms)) return
          if (budgetFull && ms < minKeptMs) {
            if (matched.length >= (limit ?? 0)) trimmedByCount = true
            return
          }
          const key = telemetryRecordIdentity(record)
          if (seen.has(key)) return
          retainedBytes += telemetryRecordBytes(record)
          seen.add(key)
          matched.push({ record, ms, order: order++ })
          if (trimHighWater !== undefined && retainedBytes > trimHighWater) {
            trimToLimit()
          } else if (limit !== undefined && matched.length > limit && retainedBytes > 8 * 1024 * 1024) {
            trimToLimit()
          }
          checkObservationReadBudget(matched.length, retainedBytes, limit)
        }

        for (const stream of streams) {
          for (const record of stream === 'errors' ? errorBuffer : allBuffer) addMatch(record)
        }

        const chunkMayMatch = (chunk: ChunkMeta): boolean => {
          const { summary } = chunk
          const lookup = chunk.lookup ?? summary?.traceIndex
          if (lookupId && lookup && !lookup.mayContain(lookupId)) return false
          if (!summary) return true
          if (window.status === 'error' && !summary.hasErrors) return false
          if (nodeSet) {
            let hasNode = false
            for (const id of nodeSet) {
              if (summary.nodeIds.has(id)) { hasNode = true; break }
            }
            if (!hasNode) return false
          }
          return true
        }

        const candidates = chunks
          .filter(chunk => streams.includes(chunk.stream))
          .filter(chunkMayMatch)
          .filter(chunk => (sinceMs === undefined || chunk.maxMs >= sinceMs) && (untilMs === undefined || chunk.minMs < untilMs))
          .sort((a, b) => b.maxMs - a.maxMs || b.minMs - a.minMs || b.file.localeCompare(a.file))

        trimToLimit()

        try {
          for (const chunk of candidates) {
            if (budgetFull && chunk.maxMs < minKeptMs) {
              if (!trimmedByBytes && matched.length >= (limit ?? 0)) trimmedByCount = true
              break
            }
            deadline?.throwIfAborted()
            const summaryBuilder = chunk.summary ? undefined : createChunkSummaryBuilder(chunk.count, chunk.lookup)
            for (const record of await readChunkRecords(chunk.file, deadline)) {
              summaryBuilder?.add(record)
              addMatch(record)
            }
            if (summaryBuilder) chunk.summary = summaryBuilder.finish()
            trimToLimit()
          }
        } catch (error) {
          if (!(error instanceof HttpError)) recordReadFailure(error)
          throw error
        }

        trimToLimit()
        if (trimmedByBytes) window.onTruncated?.('byte-budget')
        if (trimmedByCount) window.onTruncated?.('count-limit')
        matched.sort((a, b) => a.ms - b.ms || a.order - b.order)
        if (limit !== undefined && matched.length > limit) {
          return matched.slice(matched.length - limit).map(item => item.record)
        }
        return matched.map(item => item.record)
      })
    },
  }
}
