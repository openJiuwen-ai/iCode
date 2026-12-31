// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, readdir, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { atomicRename } from '../../../framework/shared/atomic-file/atomic-file.js'
import type { TelemetryRecord } from '../contracts/evidence.js'
import { isImportantTelemetryRecord, telemetryRecordBytes, telemetryRecords } from './record-contract.js'
import { telemetryRecordIdentity } from '../contracts/evidence.js'

interface Entry { key: string; bytes: number; important: boolean }
interface Segment { sha256: string; entries: Entry[] }
export interface ObservationEvidenceGapRecord { firstAt: string; lastAt: string; acknowledgedAt?: string }
interface Manifest { schemaVersion: 2; importantPolicy?: 2; redactionPolicy?: 2; segments: Segment[]; evidenceGap?: ObservationEvidenceGapRecord }
const MAX_RETAINED_RECORDS = 10_000
const MAX_RETAINED_BYTES = 32 * 1024 * 1024
const MAX_SEGMENT_CACHE_BYTES = 16 * 1024 * 1024
const YIELD_BATCH_SIZE = 256
const GAP_PERSIST_INTERVAL_MS = 60_000
const yieldEventLoop = () => new Promise<void>(resolve => setImmediate(resolve))
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const isoInstant = (value: unknown): value is string =>
  typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value))
const checkedEvidenceGap = (value: unknown): ObservationEvidenceGapRecord | undefined => {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid observation evidence gap record')
  const record = value as Record<string, unknown>
  if (!isoInstant(record.firstAt) || !isoInstant(record.lastAt)) throw new Error('invalid observation evidence gap record')
  if (Date.parse(record.lastAt) < Date.parse(record.firstAt)) throw new Error('invalid observation evidence gap record')
  if (record.acknowledgedAt !== undefined) {
    if (!isoInstant(record.acknowledgedAt) || Date.parse(record.acknowledgedAt) < Date.parse(record.lastAt)) {
      throw new Error('invalid observation evidence gap record')
    }
  }
  return {
    firstAt: new Date(record.firstAt).toISOString(),
    lastAt: new Date(record.lastAt).toISOString(),
    ...(record.acknowledgedAt === undefined ? {} : { acknowledgedAt: new Date(record.acknowledgedAt).toISOString() }),
  }
}
const keyCache = new WeakMap<TelemetryRecord, string>()
const entryCache = new WeakMap<TelemetryRecord, Entry>()
const recordKey = (record: TelemetryRecord): string => {
  const cached = keyCache.get(record)
  if (cached !== undefined) return cached
  const key = hash(telemetryRecordIdentity(record))
  keyCache.set(record, key)
  return key
}
const entry = (record: TelemetryRecord): Entry => {
  const cached = entryCache.get(record)
  if (cached) return cached
  const computed: Entry = {
    key: recordKey(record),
    bytes: telemetryRecordBytes(record),
    important: isImportantTelemetryRecord(record),
  }
  entryCache.set(record, computed)
  return computed
}
async function atomic(file: string, bytes: string | Buffer) {
  await mkdir(dirname(file), { recursive: true })
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes) : bytes
  const handle = await open(`${file}.tmp`, 'w', 0o600)
  const budgetMs = 1000
  const deadline = Date.now() + budgetMs, signal = AbortSignal.timeout(budgetMs)
  try {
    let offset = 0
    while (offset < buffer.length) {
      signal.throwIfAborted()
      const { bytesWritten } = await handle.writev([buffer.subarray(offset)])
      if (!bytesWritten) throw new Error('observation snapshot write made no progress')
      offset += bytesWritten
    }
    await handle.sync(); signal.throwIfAborted()
  } finally { await handle.close() }
  await atomicRename(`${file}.tmp`, file, { timeoutMs: Math.max(0, deadline - Date.now()) })
}
export async function openObservationFiles(file: string, version: 1 | 2 | undefined, legacy: { present: boolean; value: unknown }) {
  const indexFile = `${file}.telemetry-index.json`, directory = `${file}.telemetry-segments`
  let manifest: Manifest = { schemaVersion: 2, segments: [] }
  let tail: { sha256: string; records: TelemetryRecord[] } | undefined
  let duplicateCount = 0
  let migrationSource: 'disk' | 'legacy' = 'disk'
  let recordKeys = new Set<string>()
  const encodedSegments = new WeakMap<Segment, string>()
  const segmentCache = new Map<string, { fingerprint: string; records: readonly TelemetryRecord[]; bytes: number }>()
  let cachedSegmentBytes = 0
  const evictSegmentCache = (sha256: string) => {
    const existing = segmentCache.get(sha256)
    if (!existing) return
    segmentCache.delete(sha256)
    cachedSegmentBytes -= existing.bytes
  }
  const cacheSegment = (sha256: string, fingerprint: string, records: readonly TelemetryRecord[], bytes: number) => {
    if (bytes > MAX_SEGMENT_CACHE_BYTES) return
    evictSegmentCache(sha256)
    segmentCache.set(sha256, { fingerprint, records, bytes })
    cachedSegmentBytes += bytes
    while (cachedSegmentBytes > MAX_SEGMENT_CACHE_BYTES) {
      const oldest = segmentCache.keys().next().value
      if (oldest === undefined) break
      evictSegmentCache(oldest)
    }
  }
  const path = (digest: string) => {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid observation segment identity')
    return join(directory, `${digest}.json`)
  }
  const checkHash = async (segment: Segment) => {
    const digest = createHash('sha256')
    try { for await (const bytes of createReadStream(path(segment.sha256), { signal: AbortSignal.timeout(1000) })) digest.update(bytes) }
    catch (error) { throw new Error('committed observation segment is unavailable', { cause: error }) }
    if (digest.digest('hex') !== segment.sha256) throw new Error('observation segment integrity check failed')
  }
  const selectFromSegment = (segment: Segment, records: readonly TelemetryRecord[], verifyImportant: boolean) => {
    const wanted = new Map(segment.entries.map(item => [item.key, item]))
    const selected = records.filter(record => wanted.has(recordKey(record)))
    if (selected.length !== wanted.size || selected.some(record => { const actual = entry(record), expected = wanted.get(actual.key)!; return actual.bytes !== expected.bytes || (verifyImportant && actual.important !== expected.important) })) {
      throw new Error('observation segment index differs from records')
    }
    return selected
  }
  const decode = async (segment: Segment, verifyImportant = true) => {
    const filePath = path(segment.sha256)
    const info = await stat(filePath)
    if (info.size > 1024 * 1024) throw new Error('observation segment exceeds budget')
    const fingerprint = `${info.size}:${info.mtimeMs}`
    const cached = verifyImportant ? segmentCache.get(segment.sha256) : undefined
    if (cached && cached.fingerprint === fingerprint) {
      segmentCache.delete(segment.sha256)
      segmentCache.set(segment.sha256, cached)
      return cached.records.length === segment.entries.length ? [...cached.records] : selectFromSegment(segment, cached.records, true)
    }
    const bytes = await readFile(filePath, { signal: AbortSignal.timeout(1000) })
    if (hash(bytes) !== segment.sha256) throw new Error('observation segment integrity check failed')
    const value = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(value) || value.length > 256) throw new Error('invalid observation segment')
    const records = value.map(record => telemetryRecords([record], record.nodeId, 'any-instant')[0]!)
    const selected = selectFromSegment(segment, records, verifyImportant)
    if (verifyImportant) cacheSegment(segment.sha256, fingerprint, records, info.size)
    return selected
  }
  const migrateSegment = async (segment: Segment): Promise<TelemetryRecord[]> => {
    const filePath = path(segment.sha256)
    const info = await stat(filePath)
    if (info.size > 1024 * 1024) throw new Error('observation segment exceeds budget')
    const bytes = await readFile(filePath, { signal: AbortSignal.timeout(1000) })
    if (hash(bytes) !== segment.sha256) throw new Error('observation segment integrity check failed')
    const value = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(value) || value.length > 256) throw new Error('invalid observation segment')
    const wanted = new Map(segment.entries.map(item => [item.key, item]))
    const matchedRaw: Array<Record<string, unknown>> = []
    for (const raw of value) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid observation segment')
      const candidate = raw as TelemetryRecord
      const key = hash(telemetryRecordIdentity(candidate))
      const expected = wanted.get(key)
      if (!expected) continue
      if (telemetryRecordBytes(candidate) !== expected.bytes) throw new Error('observation segment index differs from records')
      matchedRaw.push(raw as Record<string, unknown>)
    }
    if (matchedRaw.length !== wanted.size) throw new Error('observation segment index differs from records')
    return matchedRaw.map(record => telemetryRecords([record], String(record.nodeId), 'any-instant')[0]!)
  }
  const writeSegment = async (records: TelemetryRecord[]): Promise<Segment> => {
    const bytes = Buffer.from(JSON.stringify(records)), sha256 = hash(bytes)
    try { await stat(path(sha256)); await checkHash({ sha256, entries: [] }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await atomic(path(sha256), bytes) }
    return { sha256, entries: records.map(entry) }
  }
  const splitRecords = (records: TelemetryRecord[]) => {
    const chunks: TelemetryRecord[][] = []; let chunk: TelemetryRecord[] = [], bytes = 2
    for (const record of records) {
      const size = entry(record).bytes + 1
      if (size + 2 > 1024 * 1024) throw new Error('observation record exceeds segment budget')
      if (chunk.length && (chunk.length === 256 || bytes + size > 1024 * 1024)) { chunks.push(chunk); chunk = []; bytes = 2 }
      chunk.push(record); bytes += size
    }
    if (chunk.length) chunks.push(chunk)
    return chunks
  }
  const writeManifest = async (segments: Segment[], evidenceGap: ObservationEvidenceGapRecord | undefined = manifest.evidenceGap): Promise<Manifest> => {
    const encoded = segments.map(segment => {
      const cached = encodedSegments.get(segment)
      if (cached !== undefined) return cached
      const bytes = JSON.stringify(segment)
      encodedSegments.set(segment, bytes)
      return bytes
    })
    const gap = evidenceGap === undefined ? '' : `,"evidenceGap":${JSON.stringify(evidenceGap)}`
    await atomic(indexFile, `{"schemaVersion":2,"importantPolicy":2,"redactionPolicy":2${gap},"segments":[${encoded.join(',')}]}`)
    return { schemaVersion: 2, importantPolicy: 2, redactionPolicy: 2, ...(evidenceGap === undefined ? {} : { evidenceGap }), segments }
  }
  try {
    if ((await stat(indexFile)).size > 4 * 1024 * 1024) throw new Error('observation index exceeds budget')
    const bytes = await readFile(indexFile, { encoding: 'utf8', signal: AbortSignal.timeout(1000) })
    if (Buffer.byteLength(bytes) > 4 * 1024 * 1024) throw new Error('observation index exceeds budget')
    const parsed = JSON.parse(bytes) as Manifest
    if (parsed.schemaVersion !== 2 || !Array.isArray(parsed.segments)) throw new Error('invalid observation index')
    const evidenceGap = checkedEvidenceGap(parsed.evidenceGap)
    const keys = new Set<string>()
    let total = 0
    for (const segment of parsed.segments) {
      if (!Array.isArray(segment.entries) || !segment.entries.length || segment.entries.length > 256) throw new Error('invalid observation segment index')
      for (const item of segment.entries) {
        if (!/^[a-f0-9]{64}$/.test(item.key) || keys.has(item.key) || !Number.isSafeInteger(item.bytes) || item.bytes < 1 || typeof item.important !== 'boolean') throw new Error('invalid observation record index')
        keys.add(item.key); total += item.bytes + 1
      }
      await checkHash(segment)
    }
    if (keys.size > MAX_RETAINED_RECORDS || total + 1 > MAX_RETAINED_BYTES) throw new Error('observation index exceeds retention budget')
    if (parsed.redactionPolicy !== 2) {
      const upgraded: Segment[] = []
      const upgradedKeys = new Set<string>()
      let upgradedTotal = 0
      for (const segment of parsed.segments) {
        const redacted: TelemetryRecord[] = []
        for (const record of await migrateSegment(segment)) {
          const meta = entry(record)
          if (upgradedKeys.has(meta.key)) continue
          upgradedKeys.add(meta.key)
          upgradedTotal += meta.bytes + 1
          redacted.push(record)
        }
        if (!redacted.length) continue
        for (const chunk of splitRecords(redacted)) upgraded.push(await writeSegment(chunk))
      }
      if (upgradedKeys.size > MAX_RETAINED_RECORDS || upgradedTotal + 1 > MAX_RETAINED_BYTES) throw new Error('observation index exceeds retention budget')
      manifest = await writeManifest(upgraded, evidenceGap)
      recordKeys = upgradedKeys
    } else if (parsed.importantPolicy !== 2) {
      const upgraded: Segment[] = []
      for (const segment of parsed.segments) {
        const records = await decode(segment, false)
        const entriesByKey = new Map(records.map(record => { const meta = entry(record); return [meta.key, meta] as const }))
        upgraded.push({ sha256: segment.sha256, entries: segment.entries.map(item => entriesByKey.get(item.key)!) })
      }
      manifest = await writeManifest(upgraded, evidenceGap)
      recordKeys = keys
    } else {
      manifest = { ...parsed, ...(evidenceGap === undefined ? {} : { evidenceGap }) }; recordKeys = keys
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || version === 2) throw error
    let source: unknown
    try {
      if ((await stat(`${file}.telemetry.json`)).size > MAX_RETAINED_BYTES) throw new Error('observation store exceeds 32 MiB')
      source = JSON.parse(await readFile(`${file}.telemetry.json`, { encoding: 'utf8', signal: AbortSignal.timeout(1000) }))
    } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code !== 'ENOENT' || version === 1) throw missing
      source = legacy.present ? legacy.value : []
    }
    if (!Array.isArray(source) || source.length > MAX_RETAINED_RECORDS) throw new Error('invalid observation store')
    const seen = new Set<string>(), records: TelemetryRecord[] = []
    for (const raw of source) {
      const record = telemetryRecords([raw], raw.nodeId, 'any-instant')[0]!, key = recordKey(record)
      if (seen.has(key)) { duplicateCount++; continue }
      seen.add(key); records.push(record)
    }
    if (records.reduce((size, record) => size + entry(record).bytes + 1, 1) > MAX_RETAINED_BYTES) throw new Error('observation store exceeds 32 MiB')
    if (legacy.present && version === undefined) migrationSource = 'legacy'
    const segments: Segment[] = []
    for (const chunk of splitRecords(records)) segments.push(await writeSegment(chunk))
    manifest = await writeManifest(segments)
    recordKeys = seen
  }
  const cleanSegments = async () => {
    const referenced = new Set(manifest.segments.map(segment => `${segment.sha256}.json`))
    let failures = 0, names: string[]
    try { names = await readdir(directory) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !manifest.segments.length) return 0; return 1 }
    for (const name of names) if (/^[a-f0-9]{64}\.json(?:\.tmp)?$/.test(name) && !referenced.has(name)) {
      if (name.endsWith('.json')) evictSegmentCache(name.slice(0, -5))
      try { await unlink(join(directory, name)) } catch { failures++ }
    }
    return failures
  }
  const startupCleanupFailures = await cleanSegments()
  let pending = Promise.resolve()
  const serialized = async <T>(work: () => Promise<T>): Promise<T> => {
    const previous = pending; let release!: () => void; pending = new Promise<void>(resolve => { release = resolve })
    await previous
    try { return await work() } finally { release() }
  }
  return {
    get count() { return manifest.segments.reduce((sum, segment) => sum + segment.entries.length, 0) },
    get evidenceGap() { return manifest.evidenceGap },
    duplicateCount, startupCleanupFailures, source: migrationSource,
    contains(records: TelemetryRecord[]) { return records.every(record => recordKeys.has(recordKey(record))) },
    async markEvidenceGap(atMs: number) { return serialized(async () => {
      if (!Number.isFinite(atMs)) throw new Error('invalid observation evidence gap time')
      const at = new Date(atMs).toISOString()
      const existing = manifest.evidenceGap
      if (existing && existing.acknowledgedAt === undefined) {
        const next: ObservationEvidenceGapRecord = { ...existing, lastAt: at < existing.lastAt ? existing.lastAt : at }
        if (Math.floor(atMs / GAP_PERSIST_INTERVAL_MS) <= Math.floor(Date.parse(existing.lastAt) / GAP_PERSIST_INTERVAL_MS)) {
          manifest = { ...manifest, evidenceGap: next }
          return
        }
        manifest = await writeManifest(manifest.segments, next)
        return
      }
      manifest = await writeManifest(manifest.segments, { firstAt: at, lastAt: at })
    }) },
    async acknowledgeEvidenceGap(atMs: number) { return serialized(async () => {
      if (!Number.isFinite(atMs)) throw new Error('invalid observation evidence gap time')
      const existing = manifest.evidenceGap
      if (!existing || existing.acknowledgedAt !== undefined) return undefined
      const at = new Date(atMs).toISOString()
      const acknowledged: ObservationEvidenceGapRecord = { ...existing, acknowledgedAt: at < existing.lastAt ? existing.lastAt : at }
      manifest = await writeManifest(manifest.segments, acknowledged)
      return acknowledged
    }) },
    async readRecords(predicate: (record: TelemetryRecord) => boolean = () => true, limit?: number) { return serialized(async () => {
      const records: TelemetryRecord[] = []
      for (let index = 0; index < manifest.segments.length; index++) {
        if (index > 0 && index % 8 === 0) await yieldEventLoop()
        for (const record of await decode(manifest.segments[index]!)) if (predicate(record)) { records.push(record); if (limit !== undefined && records.length > limit) records.shift() }
      }
      return records
    }) },
    async append(incoming: TelemetryRecord[], verifyArchive?: (evicted: TelemetryRecord[], arrivals: TelemetryRecord[]) => Promise<{ archivedImportant: number; expiredImportant: number }>) { return serialized(async () => {
      const added = new Map<string, TelemetryRecord>(); let duplicates = 0
      for (let index = 0; index < incoming.length; index++) {
        if (index > 0 && index % YIELD_BATCH_SIZE === 0) await yieldEventLoop()
        const record = incoming[index]!
        const key = recordKey(record)
        if (recordKeys.has(key) || added.has(key)) duplicates++
        else added.set(key, record)
      }
      const unique = [...added.values()]
      if (!unique.length) return { duplicates, evicted: 0, evictedImportant: 0, archivedImportant: 0, expiredImportant: 0, cleanupFailures: 0, accepted: [] as TelemetryRecord[] }
      const previous = manifest.segments, last = previous.at(-1)
      const records = [...(last ? tail?.sha256 === last.sha256 ? tail.records : await decode(last) : []), ...unique]
      const tailEntries: Entry[] = new Array(records.length)
      for (let index = 0; index < records.length; index++) {
        if (index > 0 && index % YIELD_BATCH_SIZE === 0) await yieldEventLoop()
        tailEntries[index] = entry(records[index]!)
      }
      const candidates = [...(last ? previous.slice(0, -1) : []).flatMap(segment => segment.entries), ...tailEntries]
      let retainedCount = candidates.length
      let retainedBytes = candidates.reduce((bytes, item) => bytes + item.bytes + 1, 1)
      let evictedImportant = 0
      const removed = new Set<string>()
      for (const important of [false, true]) {
        for (const item of candidates) {
          if (retainedCount <= MAX_RETAINED_RECORDS && retainedBytes <= MAX_RETAINED_BYTES) break
          if (item.important !== important) continue
          removed.add(item.key)
          retainedCount--
          retainedBytes -= item.bytes + 1
          if (important) evictedImportant++
        }
      }
      const evicted = removed.size
      let archivedImportant = 0
      let expiredImportant = 0
      if (evictedImportant && verifyArchive) {
        const displaced = (record: TelemetryRecord) => removed.has(recordKey(record)) && entry(record).important
        const evidence: TelemetryRecord[] = []
        for (const segment of previous) {
          if (!segment.entries.some(item => item.important && removed.has(item.key))) continue
          for (const record of await decode(segment)) if (displaced(record)) evidence.push(record)
        }
        const arrivals = unique.filter(displaced)
        if (evidence.length + arrivals.length !== evictedImportant) throw new Error('important observation eviction count mismatch')
        const receipt = await verifyArchive(evidence, arrivals)
        archivedImportant = receipt.archivedImportant
        expiredImportant = receipt.expiredImportant
        if (![archivedImportant, expiredImportant].every(n => Number.isSafeInteger(n) && n >= 0)
          || archivedImportant + expiredImportant > evictedImportant) throw new Error('invalid observation archive receipt')
      }
      if (evicted === added.size && [...removed].every(key => added.has(key))) return { duplicates, evicted, evictedImportant, archivedImportant, expiredImportant, cleanupFailures: 0, accepted: unique }
      const retainedTail = records.filter(record => !removed.has(recordKey(record)))
      const chunks = splitRecords(retainedTail)
      const segments = last ? previous.slice(0, -1) : []
      for (let index = 0; index < chunks.length; index++) {
        if (index > 0) await yieldEventLoop()
        segments.push(await writeSegment(chunks[index]!))
      }
      let next: Segment[] = []
      for (const segment of segments) {
        if (!removed.size || !segment.entries.some(item => removed.has(item.key))) next.push(segment)
        else {
          const entries = segment.entries.filter(item => !removed.has(item.key))
          if (entries.length) next.push({ sha256: segment.sha256, entries })
        }
      }
      if (next.length > 80) {
        const compacted: Segment[] = []; let chunk: TelemetryRecord[] = [], bytes = 2
        for (let segIndex = 0; segIndex < next.length; segIndex++) {
          if (segIndex > 0) await yieldEventLoop()
          for (const record of await decode(next[segIndex]!)) {
            const size = entry(record).bytes + 1
            if (chunk.length && (chunk.length === 256 || bytes + size > 1024 * 1024)) {
              compacted.push(await writeSegment(chunk))
              chunk = []; bytes = 2
              await yieldEventLoop()
            }
            chunk.push(record); bytes += size
          }
        }
        if (chunk.length) compacted.push(await writeSegment(chunk))
        next = compacted
      }
      manifest = await writeManifest(next)
      for (const key of removed) recordKeys.delete(key)
      for (const key of added.keys()) if (!removed.has(key)) recordKeys.add(key)
      const final = next.at(-1)
      tail = final && chunks.length && final.sha256 === segments.at(-1)?.sha256 ? { sha256: final.sha256, records: chunks.at(-1)! } : undefined
      const cleanupFailures = await cleanSegments()
      return { duplicates, evicted, evictedImportant, archivedImportant, expiredImportant, cleanupFailures, accepted: unique }
    }) },
  }
}
