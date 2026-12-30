// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { openAsBlob } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, copyFile, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { UNIT_STATES } from '../contract.js'
import type {
  CollectionConfig, ConsentState, EnqueueRequest, QueueCounts, StorageState, UnitChannel, UnitRow, UnitState, WorkBinding,
} from '../contract.js'


export interface StoreLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface StoreOptions {
  dataDir: string
  logger: StoreLogger
  maxUnits?: number
  clientVersion: string
}

export const unitIdFor = (idempotencyKey: string) => createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)
const payloadSha = (payload: string) => createHash('sha256').update(payload).digest('hex')
const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

const CONSENT_FILE = 'state/consent.json'
const COLLECTION_FILE = 'state/collection.json'
const SEQUENCES_FILE = 'state/sequences.json'
const UNITS_DIR: Record<UnitChannel, string> = { session: 'queue/units/session', evidence: 'queue/units/evidence' }
const PAYLOADS_DIR = 'queue/payloads'
const BLOBS_DIR = 'staging/blobs'

function checkedConsent(value: unknown): ConsentState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('consent state must be an object')
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') throw new Error('consent state must carry a boolean enabled flag')
  if (record.decidedAt !== undefined && typeof record.decidedAt !== 'string') throw new Error('consent state decidedAt must be a string')
  if (record.noticeAcknowledgedAt !== undefined && typeof record.noticeAcknowledgedAt !== 'string') throw new Error('consent state noticeAcknowledgedAt must be a string')
  const binding = record.binding
  if (binding !== undefined) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw new Error('consent binding must be an object')
    const frozen = binding as Record<string, unknown>
    if (typeof frozen.clientVersion !== 'string' || !Array.isArray(frozen.components)) throw new Error('consent binding must carry clientVersion and components')
  }
  return {
    enabled: record.enabled,
    ...(record.decidedAt === undefined ? {} : { decidedAt: record.decidedAt }),
    ...(record.noticeAcknowledgedAt === undefined ? {} : { noticeAcknowledgedAt: record.noticeAcknowledgedAt }),
    bindingState: binding === undefined ? 'unbound' : 'bound',
    ...(binding === undefined ? {} : { binding: binding as WorkBinding }),
  }
}

function checkedCollection(value: unknown): CollectionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('collection config must be an object')
  const record = value as Record<string, unknown>
  if (record.sessionsRoot !== undefined && (typeof record.sessionsRoot !== 'string' || !record.sessionsRoot)) throw new Error('collection config sessionsRoot must be a non-empty string')
  if (record.icodeConfigRoot !== undefined && (typeof record.icodeConfigRoot !== 'string' || !record.icodeConfigRoot)) throw new Error('collection config icodeConfigRoot must be a non-empty string')
  if (record.codexSessionsRoot !== undefined && (typeof record.codexSessionsRoot !== 'string' || !record.codexSessionsRoot)) throw new Error('collection config codexSessionsRoot must be a non-empty string')
  if (record.codexConfigRoot !== undefined && (typeof record.codexConfigRoot !== 'string' || !record.codexConfigRoot)) throw new Error('collection config codexConfigRoot must be a non-empty string')
  if (record.autoCollectSince !== undefined && (typeof record.autoCollectSince !== 'string' || !Number.isFinite(Date.parse(record.autoCollectSince)))) {
    throw new Error('collection config autoCollectSince must be a valid ISO timestamp')
  }
  return {
    ...(record.sessionsRoot === undefined ? {} : { sessionsRoot: record.sessionsRoot as string }),
    ...(record.icodeConfigRoot === undefined ? {} : { icodeConfigRoot: record.icodeConfigRoot as string }),
    ...(record.codexSessionsRoot === undefined ? {} : { codexSessionsRoot: record.codexSessionsRoot as string }),
    ...(record.codexConfigRoot === undefined ? {} : { codexConfigRoot: record.codexConfigRoot as string }),
    ...(record.autoCollectSince === undefined ? {} : { autoCollectSince: record.autoCollectSince as string }),
  }
}

function checkedUnit(value: unknown, file: string): UnitRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file}: unit metadata must be an object`)
  const record = value as Record<string, unknown>
  for (const field of ['unitId', 'kind', 'state', 'idempotencyKey', 'createdAt'] as const) {
    if (typeof record[field] !== 'string' || !record[field]) throw new Error(`${file}: unit metadata has no ${field}`)
  }
  if (!UNIT_STATES.includes(record.state as UnitState)) throw new Error(`${file}: unit metadata has an unknown state: ${String(record.state)}`)
  for (const field of ['sequence', 'payloadBytes', 'attempts'] as const) {
    if (typeof record[field] !== 'number' || !Number.isFinite(record[field])) throw new Error(`${file}: unit metadata has no numeric ${field}`)
  }
  if (typeof record.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.payloadSha256)) throw new Error(`${file}: unit metadata has no payload address`)
  if (!Array.isArray(record.blobRefs) || record.blobRefs.some(ref => typeof ref !== 'string' || !/^[a-f0-9]{64}$/.test(ref))) throw new Error(`${file}: unit metadata blobRefs must be content addresses`)
  if (record.nextAttemptAt !== undefined && (typeof record.nextAttemptAt !== 'string' || !record.nextAttemptAt)) throw new Error(`${file}: unit metadata nextAttemptAt must be a non-empty string`)
  if (record.channel !== undefined && record.channel !== 'session' && record.channel !== 'evidence') throw new Error(`${file}: unit metadata has an unknown channel: ${String(record.channel)}`)
  return record as unknown as UnitRow
}

export class LocalStore {
  readonly dataDir: string
  private readonly unitsDir: Record<UnitChannel, string>
  private readonly payloadsDir: string
  private readonly blobsDir: string
  private readonly logger: StoreLogger
  private readonly maxUnits: number
  private readonly clientVersion: string
  private units = new Map<string, UnitRow>()
  private sequences = new Map<string, number>()
  private consent: ConsentState = { enabled: true, bindingState: 'unbound' }
  private collection: CollectionConfig = {}
  private storage: StorageState = 'ok'
  private corruption: string | undefined
  private overflow = 0
  private lastSuccessAt: string | undefined
  private lastError: string | undefined
  private backoff: { until: string; reason: string; attempt: number } | undefined

  constructor(options: StoreOptions) {
    this.dataDir = options.dataDir
    this.unitsDir = { session: join(options.dataDir, UNITS_DIR.session), evidence: join(options.dataDir, UNITS_DIR.evidence) }
    this.payloadsDir = join(options.dataDir, PAYLOADS_DIR)
    this.blobsDir = join(options.dataDir, BLOBS_DIR)
    this.logger = options.logger
    this.maxUnits = options.maxUnits ?? 5_000
    this.clientVersion = options.clientVersion
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(this.unitsDir.session, { recursive: true }),
      mkdir(this.unitsDir.evidence, { recursive: true }),
      mkdir(this.payloadsDir, { recursive: true }),
      mkdir(this.blobsDir, { recursive: true }),
    ])
    const [consent, collection, sequences, sessionNames, evidenceNames] = await Promise.all([
      this.read(CONSENT_FILE),
      this.read(COLLECTION_FILE),
      this.read(SEQUENCES_FILE),
      readdir(this.unitsDir.session),
      readdir(this.unitsDir.evidence),
    ])
    if (consent !== undefined) {
      try { this.consent = checkedConsent(JSON.parse(consent)) }
      catch (error) {
        this.consent = { enabled: false, bindingState: 'unbound' }
        this.corrupt(CONSENT_FILE, error)
      }
    }
    if (collection !== undefined) {
      try { this.collection = checkedCollection(JSON.parse(collection)) } catch (error) { this.corrupt(COLLECTION_FILE, error) }
    }
    if (sequences !== undefined) {
      try {
        const parsed = JSON.parse(sequences) as Record<string, unknown>
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(`sequence watermark for ${key} must be a non-negative integer`)
          this.sequences.set(key, value)
        }
      } catch (error) { this.corrupt(SEQUENCES_FILE, error) }
    }
    const recovered: string[] = []
    const channelEntries: Array<{ channel: UnitChannel; name: string }> = [
      ...sessionNames.filter(name => name.endsWith('.json')).map(name => ({ channel: 'session' as const, name })),
      ...evidenceNames.filter(name => name.endsWith('.json')).map(name => ({ channel: 'evidence' as const, name })),
    ]
    const READ_BATCH = 32
    for (let offset = 0; offset < channelEntries.length; offset += READ_BATCH) {
      const slice = channelEntries.slice(offset, offset + READ_BATCH)
      const loaded = await Promise.all(slice.map(async entry => ({
        ...entry,
        contents: await this.read(join(UNITS_DIR[entry.channel], entry.name)),
      })))
      for (const { channel, name, contents } of loaded) {
        if (contents === undefined) continue
        try {
          const unit = checkedUnit(JSON.parse(contents), name)
          if (unit.channel !== undefined && unit.channel !== channel) {
            throw new Error(`unit channel ${unit.channel} does not match its namespace ${channel}`)
          }
          unit.channel = channel
          if (unit.state === 'sending') {
            unit.state = 'prepared'
            recovered.push(unit.unitId)
            await this.persistUnit(unit)
          }
          this.units.set(unit.unitId, unit)
          const key = unit.sessionId ?? ''
          this.sequences.set(key, Math.max(this.sequences.get(key) ?? 0, unit.sequence))
        } catch (error) { this.corrupt(join(UNITS_DIR[channel], name), error) }
      }
    }
    if (recovered.length) this.logger.warn('data.queue.recovered', { units: recovered.length, from: 'sending' })
    if (this.corruption) this.logger.error('data.store.corrupt', { corruption: this.corruption, units: this.units.size })
  }

  private async read(relative: string): Promise<string | undefined> {
    try { return await readFile(join(this.dataDir, relative), 'utf8') } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
  }

  private corrupt(file: string, error: unknown): void {
    this.storage = 'corrupt'
    this.corruption = `${file}: ${error instanceof SyntaxError ? 'invalid JSON' : error instanceof Error ? error.message : String(error)}`
  }

  private assertWritable(): void {
    if (this.storage === 'corrupt') throw new Error(`local queue storage is corrupt: ${this.corruption}`)
  }

  private queueWrites: Promise<unknown> = Promise.resolve()

  private serializeQueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queueWrites.then(work, work)
    this.queueWrites = result.then(() => undefined, () => undefined)
    return result
  }

  private async atomic(relative: string, contents: string): Promise<void> {
    const file = join(this.dataDir, relative)
    await mkdir(dirname(file), { recursive: true })
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temporary, contents, { mode: 0o600, flush: true })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private persistUnit(unit: UnitRow): Promise<void> {
    const channel = unit.channel ?? 'session'
    return this.atomic(`${UNITS_DIR[channel]}/${unit.unitId}.json`, JSON.stringify(unit))
  }

  private persistSequences(): Promise<void> {
    return this.atomic(SEQUENCES_FILE, JSON.stringify(Object.fromEntries(this.sequences)))
  }

  state(): { storage: StorageState; corruption?: string; overflow: number; lastSuccessAt?: string; lastError?: string; backoff?: { until: string; reason: string; attempt: number } } {
    return {
      storage: this.storage,
      ...(this.corruption === undefined ? {} : { corruption: this.corruption }),
      overflow: this.overflow,
      ...(this.lastSuccessAt === undefined ? {} : { lastSuccessAt: this.lastSuccessAt }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
      ...(this.backoff === undefined ? {} : { backoff: this.backoff }),
    }
  }

  consentState(): ConsentState {
    return this.consent
  }

  collectionConfig(): CollectionConfig {
    return { ...this.collection }
  }

  autoCollectSinceMs(): number | undefined {
    const raw = this.collection.autoCollectSince
    if (raw === undefined) return undefined
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  async ensureAutoCollectSince(at: string = new Date().toISOString()): Promise<string> {
    this.assertWritable()
    if (this.collection.autoCollectSince !== undefined) return this.collection.autoCollectSince
    this.collection = checkedCollection({ ...this.collection, autoCollectSince: at })
    await this.atomic(COLLECTION_FILE, JSON.stringify(this.collection))
    return this.collection.autoCollectSince!
  }

  async setCollection(next: CollectionConfig): Promise<CollectionConfig> {
    this.assertWritable()
    const autoCollectSince = next.autoCollectSince
      ?? this.collection.autoCollectSince
      ?? (next.sessionsRoot !== undefined || next.codexSessionsRoot !== undefined ? new Date().toISOString() : undefined)
    this.collection = checkedCollection({
      ...next,
      ...(autoCollectSince === undefined ? {} : { autoCollectSince }),
    })
    await this.atomic(COLLECTION_FILE, JSON.stringify(this.collection))
    return this.collectionConfig()
  }

  async setConsent(enabled: boolean, at: string, binding: WorkBinding): Promise<ConsentState> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      const next: ConsentState = {
        enabled, decidedAt: at, noticeAcknowledgedAt: this.consent.noticeAcknowledgedAt ?? at,
        bindingState: 'bound', binding: this.consent.binding ?? binding,
      }
      if (!enabled) this.consent = next
      if (enabled && this.collection.autoCollectSince === undefined) await this.ensureAutoCollectSince(at)
      await this.atomic(CONSENT_FILE, JSON.stringify(next))
      this.consent = next
      return next
    })
  }

  async acknowledgeConsentNotice(at: string, binding: WorkBinding): Promise<ConsentState> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      const next: ConsentState = {
        ...this.consent, noticeAcknowledgedAt: this.consent.noticeAcknowledgedAt ?? at,
        bindingState: 'bound', binding: this.consent.binding ?? binding,
      }
      await this.atomic(CONSENT_FILE, JSON.stringify(next))
      this.consent = next
      return next
    })
  }

  counts(channel?: UnitChannel): QueueCounts {
    const counts: QueueCounts = { prepared: 0, sending: 0, acknowledged: 0, failed: 0, conflict: 0, dropped: 0, pendingBytes: 0 }
    for (const unit of this.units.values()) {
      if (channel !== undefined && (unit.channel ?? 'session') !== channel) continue
      counts[unit.state] += 1
      if (unit.state !== 'acknowledged' && unit.state !== 'dropped') counts.pendingBytes += unit.payloadBytes
    }
    return counts
  }

  channelCounts(): Record<UnitChannel, QueueCounts> {
    return { session: this.counts('session'), evidence: this.counts('evidence') }
  }

  list(state?: UnitState, limit = 50, channel?: UnitChannel): UnitRow[] {
    const rows = [...this.units.values()].filter(unit =>
      (state === undefined || unit.state === state) && (channel === undefined || (unit.channel ?? 'session') === channel))
    return rows.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.unitId.localeCompare(right.unitId)).slice(0, limit)
  }

  has(unitId: string): boolean {
    return this.units.has(unitId)
  }

  unit(unitId: string): UnitRow | undefined {
    return this.units.get(unitId)
  }

  sequenceWatermark(sessionId: string | undefined): number {
    return this.sequences.get(sessionId ?? '') ?? 0
  }

  payloadPath(sha256: string): string {
    return join(this.payloadsDir, sha256)
  }

  blobPath(sha256: string): string {
    return join(this.blobsDir, sha256)
  }

  async readPayload(sha256: string): Promise<string> {
    return readFile(this.payloadPath(sha256), 'utf8')
  }

  async readBlob(sha256: string): Promise<Buffer> {
    return readFile(this.blobPath(sha256))
  }

  async blobUploadBody(sha256: string): Promise<Buffer | Blob> {
    const size = await this.blobSize(sha256)
    if (size === undefined) throw new Error('Local blob is missing')
    return size > 1024 * 1024 ? await openAsBlob(this.blobPath(sha256), { type: 'application/octet-stream' }) : await this.readBlob(sha256)
  }

  async blobSize(sha256: string): Promise<number | undefined> {
    try { return (await stat(this.blobPath(sha256))).size } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
  }

  async enqueue(requests: EnqueueRequest[]): Promise<{ accepted: UnitRow[]; rejected: { idempotencyKey: string; reason: string }[]; skipped: string[] }> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      const accepted: UnitRow[] = []
      const rejected: { idempotencyKey: string; reason: string }[] = []
      const skipped: string[] = []
      let sequencesDirty = false
      for (const request of requests) {
        const unitId = unitIdFor(request.idempotencyKey)
        if (this.units.has(unitId)) {
          skipped.push(request.idempotencyKey)
          continue
        }
        if (this.units.size >= this.maxUnits) {
          this.overflow += 1
          rejected.push({ idempotencyKey: request.idempotencyKey, reason: `queue bound ${this.maxUnits} reached` })
          continue
        }
        for (const blob of request.blobs ?? []) {
          try {
            await writeFile(this.blobPath(blob.sha256), blob.bytes, { mode: 0o600, flag: 'wx', flush: true })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
        }
        for (const blob of request.fileBlobs ?? []) {
          if (!/^[a-f0-9]{64}$/.test(blob.sha256) || !Number.isSafeInteger(blob.sizeBytes) || blob.sizeBytes < 1 || blob.sizeBytes > 512 * 1024 * 1024) throw new Error('Invalid file-backed blob')
          const target = this.blobPath(blob.sha256)
          if (blob.path !== target) {
            const temporary = `${target}.${randomUUID()}.capture.tmp`
            try { await copyFile(blob.path, temporary); const file = await open(temporary, 'r+'); try { await file.sync() } finally { await file.close() }; await rename(temporary, target) }
            finally { await rm(temporary, { force: true }) }
          }
          if ((await stat(target)).size !== blob.sizeBytes) throw new Error('File-backed blob size mismatch')
        }
        const sha = payloadSha(request.payload)
        try {
          await writeFile(this.payloadPath(sha), request.payload, { mode: 0o600, flag: 'wx', flush: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const sessionKey = request.sessionId ?? ''
        const sequence = (this.sequences.get(sessionKey) ?? 0) + 1
        this.sequences.set(sessionKey, sequence)
        sequencesDirty = true
        const unit: UnitRow = {
          unitId, kind: request.kind, channel: request.channel ?? 'session',
          state: 'prepared', idempotencyKey: request.idempotencyKey, sequence,
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
          payloadBytes: Buffer.byteLength(request.payload), payloadSha256: sha,
          blobRefs: [...(request.blobs ?? []).map(blob => blob.sha256), ...(request.fileBlobs ?? []).map(blob => blob.sha256)],
          attempts: 0, createdAt: request.createdAt,
        }
        await this.persistUnit(unit)
        this.units.set(unit.unitId, unit)
        accepted.push(unit)
      }
      if (sequencesDirty) await this.persistSequences()
      if (rejected.length) this.logger.warn('data.queue.overflow', { rejected: rejected.length, bound: this.maxUnits, overflow: this.overflow })
      return { accepted, rejected, skipped }
    })
  }

  async claim(limit: number, channel?: UnitChannel, getPendingReports?: () => Promise<ReadonlyMap<string, ReadonlySet<string>>>): Promise<UnitRow[]> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      const now = Date.now()
      const claimed: UnitRow[] = []
      let pendingReports: ReadonlyMap<string, ReadonlySet<string>> | undefined
      for (const unit of this.list('prepared', this.maxUnits, channel)) {
        if (claimed.length >= limit) break
        if (unit.nextAttemptAt !== undefined && !(Date.parse(unit.nextAttemptAt) <= now)) continue
        if (getPendingReports && unit.sessionId && (unit.kind === 'session' || unit.kind === 'event_batch' || unit.kind === 'session-archive')) {
          pendingReports ??= await getPendingReports()
          const pending = pendingReports.get(unit.sessionId)
          if (pending) {
            const payload = JSON.parse(await this.readPayload(unit.payloadSha256))
            const source = unit.kind === 'event_batch' ? payload.payloadSource : payload.snapshot?.source
            if (source && pending.has(`${source.streamId}:${source.sourceRevision}`)) continue
          }
        }
        claimed.push(unit)
      }
      for (const unit of claimed) {
        unit.state = 'sending'
        unit.attempts += 1
        await this.persistUnit(unit)
      }
      return claimed
    })
  }

  async acknowledge(unitIds: string[]): Promise<void> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      for (const id of unitIds) {
        const unit = this.units.get(id)
        if (!unit) continue
        unit.state = 'acknowledged'
        delete unit.lastError
        delete unit.nextAttemptAt
        await this.persistUnit(unit)
      }
    })
  }

  async release(unitIds: string[], reason: string, nextAttemptAt?: string): Promise<void> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      for (const id of unitIds) {
        const unit = this.units.get(id)
        if (!unit) continue
        unit.state = 'prepared'
        unit.lastError = reason
        if (nextAttemptAt === undefined) delete unit.nextAttemptAt
        else unit.nextAttemptAt = nextAttemptAt
        await this.persistUnit(unit)
      }
    })
  }

  async fail(unitIds: string[], state: 'failed' | 'conflict', reason: string): Promise<void> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      for (const id of unitIds) {
        const unit = this.units.get(id)
        if (!unit) continue
        unit.state = state
        unit.lastError = reason
        await this.persistUnit(unit)
      }
    })
  }

  async retry(unitIds: string[] | undefined): Promise<number> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      const targets = unitIds ?? this.list().filter(unit => ['failed', 'conflict', 'dropped'].includes(unit.state)).map(unit => unit.unitId)
      let retried = 0
      for (const id of targets) {
        const unit = this.units.get(id)
        if (!unit || !['failed', 'conflict', 'dropped'].includes(unit.state)) continue
        unit.state = 'prepared'
        unit.attempts = 0
        delete unit.nextAttemptAt
        await this.persistUnit(unit)
        retried += 1
      }
      return retried
    })
  }

  async discard(unitIds: string[], reason: string): Promise<number> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      let discarded = 0
      for (const id of unitIds) {
        const unit = this.units.get(id)
        if (!unit) continue
        unit.state = 'dropped'
        unit.droppedReason = reason
        await this.persistUnit(unit)
        discarded += 1
      }
      return discarded
    })
  }

  async collect(limit = 200): Promise<{ units: number; payloads: number; blobs: number }> {
    return this.serializeQueueWrite(async () => {
      this.assertWritable()
      const done = this.list('acknowledged', limit)
      let payloads = 0
      let blobs = 0
      for (const unit of done) {
        await rm(join(this.unitsDir[unit.channel ?? 'session'], `${unit.unitId}.json`), { force: true })
        this.units.delete(unit.unitId)
        const retained = [...this.units.values()]
        if (!retained.some(item => item.payloadSha256 === unit.payloadSha256)) {
          await rm(this.payloadPath(unit.payloadSha256), { force: true })
          payloads += 1
        }
        for (const ref of unit.blobRefs) {
          if (retained.some(item => item.blobRefs.includes(ref))) continue
          await rm(this.blobPath(ref), { force: true })
          blobs += 1
        }
      }
      return { units: done.length, payloads, blobs }
    })
  }

  recordSuccess(at: string): void {
    this.lastSuccessAt = at
    delete this.lastError
    delete this.backoff
  }

  recordError(message: string, backoff?: { until: string; reason: string; attempt: number }): void {
    this.lastError = message
    this.backoff = backoff
  }

  clearError(messages: readonly string[]): void {
    if (this.lastError === undefined || !messages.includes(this.lastError)) return
    delete this.lastError
    delete this.backoff
  }

  binding(hubOriginDigest: string | undefined, components: Array<{ componentId: string; version: string }>): WorkBinding {
    return { ...(hubOriginDigest === undefined ? {} : { hubOriginDigest }), clientVersion: this.clientVersion, components }
  }
}
