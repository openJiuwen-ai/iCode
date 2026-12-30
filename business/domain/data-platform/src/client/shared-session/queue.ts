// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { acquireProcessLock, normalizeLockKey } from '@icode-teams/plugin-sdk/host/async-control'
import { SESSION_BLOCK_BYTES, SESSION_PAGE_CHILDREN, SESSION_TREE_DEPTH, SharedSessionError, type SessionObjectRef, type SessionManifestPage, type SessionStorageContext, type SessionStorageScope, type SharedSnapshotRef, type SessionSourceIdentity, type SessionExportDescriptor } from '@icode-teams/internal-session-ui/session-sharing'
export interface SessionPartition { subject: string; serviceBindingId: string; instanceId: string }
export interface LocalSourceFile { path: string; stamp: string; size: number; mtimeMs: number }
export interface ExportResult { descriptor: SessionExportDescriptor; sha256: string; sizeBytes: number; local?: true; projection?: Record<string, unknown>; earliest?: string }
export interface LocalSessionSourceIdentity extends SessionSourceIdentity { nativeOwner: SessionOwner; localSourceKey?: string }
export interface CaptureRequest extends SessionStorageContext { captureKey?: string; explicitProjectId?: string; reporting?: true; reportProjection?: 'icode'; localFile?: LocalSourceFile; identity: LocalSessionSourceIdentity; continuedFrom?: SharedSnapshotRef; expectedCheckpoint?: string; refresh?: boolean; captureOperation?: { id: string; fingerprint: string } }
interface SourceState { streamId: string; identity: LocalSessionSourceIdentity; sourceRevision: number; checkpoint?: string; pending?: string; epoch?: number; dirty?: boolean; fileStamp?: string; snapshot?: SourceSnapshot }
export interface SourceSnapshot { sourceRevision: number; root: SessionObjectRef; descriptor: SessionExportDescriptor; logicalBytes: number; objects: SessionObjectRef[]; sha256?: string; sizeBytes?: number; projection?: Record<string, unknown>; earliest?: string; file?: LocalSourceFile; cachedAt?: number }
export interface CaptureJob extends CaptureRequest {
  title?: string
  id: string; streamId: string; sourceRevision: number; root: SessionObjectRef; descriptor: SessionExportDescriptor
  logicalBytes: number; objects: SessionObjectRef[]; verified: string[]; publicationId?: string; snapshotRef?: SharedSnapshotRef; lastError?: string
  attempts?: number; nextAttemptAt?: number
}
export interface DrainOptions { respectBackoff?: boolean; now?: number; deadline?: number }
export interface DrainResult { completed: number; remaining: number; readyRemaining: number; nextAttemptAt?: number }
const NON_RETRYABLE_STATUSES = new Set([400, 403, 404, 409])
const NON_RETRYABLE_BACKOFF_MS = [60_000, 300_000, 900_000, 1_800_000] as const
const TRANSIENT_BASE_BACKOFF_MS = 5_000
const TRANSIENT_MAX_BACKOFF_MS = 300_000

export function drainRetryDelayMs(error: unknown, attempts: number): number {
  const count = Math.max(1, attempts)
  const numericStatus = error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : undefined
  const message = error instanceof Error ? error.message : String(error)
  const messageMatch = /^business request failed \((\d{3})\)/.exec(message)
  const status = numericStatus ?? (messageMatch ? Number(messageMatch[1]) : undefined)
  if (status !== undefined && NON_RETRYABLE_STATUSES.has(status)) {
    return NON_RETRYABLE_BACKOFF_MS[Math.min(count - 1, NON_RETRYABLE_BACKOFF_MS.length - 1)]!
  }
  return Math.min(TRANSIENT_MAX_BACKOFF_MS, TRANSIENT_BASE_BACKOFF_MS * 2 ** Math.min(count - 1, 6))
}
interface CaptureStage { request: CaptureRequest; handle: string; offset: number; chunks: SessionObjectRef[]; tail?: SessionObjectRef; result?: ExportResult; epoch?: number; lastError?: string }
export interface StagedExportPage { bytes: Uint8Array; done: boolean; result?: ExportResult }
export interface StagedExporter { open(): Promise<{ handle: string }>; read(handle: string, offset: number): Promise<StagedExportPage>; close(handle: string): Promise<void> }
export interface CaptureInspectContext {
  chunks: SessionObjectRef[]
  readObject: (object: SessionObjectRef) => Promise<Uint8Array>
  sha256: string
  sizeBytes: number
  localFile?: LocalSourceFile
  result: ExportResult
  request: CaptureRequest
}
export interface CaptureInspectOutcome {
  title?: string
  nativeSessionId?: string
  projection?: Record<string, unknown>
  earliest?: string
}
export type CaptureInspector = (context: CaptureInspectContext) => Promise<CaptureInspectOutcome | void>
interface CaptureOperation { fingerprint: string; scope: SessionStorageScope; state: 'reserved' | 'opening' | 'capturing' | 'completed' | 'aborted'; receipt?: unknown }
function validCaptureReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const receipt = value as Record<string, unknown>
  if (receipt.outcome === 'unchanged') return typeof receipt.checkpoint === 'string' && !!receipt.checkpoint
  return receipt.outcome === 'captured' && typeof receipt.id === 'string' && !!receipt.id && typeof receipt.streamId === 'string' && !!receipt.streamId && Number.isSafeInteger(receipt.sourceRevision) && Number(receipt.sourceRevision) > 0
}
interface QueueState { subscriptions: Record<string, { request: CaptureRequest; pending: boolean; checkpoint?: string; sourceRevision?: number; capturedJobId?: string }>; captures: Record<string, CaptureStage>; schema: 1; partition: SessionPartition; sources: Record<string, SourceState>; jobs: CaptureJob[]; pins?: Record<string, SessionObjectRef[]>; operations?: Record<string, CaptureOperation>; nextStream?: string; nextCapture?: string; turnEnd?: Record<string, number> }
export interface QueueLimits { entries: number; logicalBytes: number; diskBytes: number }
export const DEFAULT_SESSION_QUEUE_LIMITS: QueueLimits = { entries: 64, logicalBytes: 1024 * 1024 * 1024, diskBytes: 1024 * 1024 * 1024 }
const TURN_END_TTL_MS = 10 * 60_000
const turnPriority = (state: QueueState, sessionId: string): number => { const at = state.turnEnd?.[sessionId]; return at !== undefined && Date.now() - at < TURN_END_TTL_MS ? at : 0 }
const STATE_BYTES = 4 * 1024 * 1024
const SNAPSHOT_CACHE_ENTRIES = 8
const SNAPSHOT_CACHE_BYTES = 1024 * 1024
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const sourceIdentityKey = (identity: LocalSessionSourceIdentity, _scope?: SessionStorageScope) => {
  const parts: unknown[] = identity.localSourceKey ? [identity.instanceId, identity.adapterId, identity.localSourceKey] : [identity.instanceId, identity.adapterId, identity.nativeOwner, identity.nativeSessionId]
  return hash(JSON.stringify(parts))
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const capacity = () => new SharedSessionError('capacity-exceeded', 'session queue quota exhausted', 429)
export function parsePersistedQueueState(text: string, expectedPartition?: SessionPartition): QueueState {
  const value = JSON.parse(text) as QueueState
  if (value.schema !== 1 || !value.partition || typeof value.partition !== 'object'
    || (expectedPartition !== undefined && JSON.stringify(value.partition) !== JSON.stringify(expectedPartition))
    || !Array.isArray(value.jobs) || !value.sources || typeof value.sources !== 'object'
    || !value.captures || typeof value.captures !== 'object' || !value.subscriptions || typeof value.subscriptions !== 'object') {
    throw new Error('invalid persisted session queue')
  }
  if (value.operations !== undefined && (!value.operations || typeof value.operations !== 'object' || Array.isArray(value.operations) || Object.entries(value.operations).some(([id, operation]) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) || !operation || !/^[a-f0-9]{64}$/.test(operation.fingerprint) || !operation.scope || typeof operation.scope !== 'object' || !['reserved', 'opening', 'capturing', 'completed', 'aborted'].includes(operation.state) || operation.state === 'completed' && !validCaptureReceipt(operation.receipt)))) throw new Error('invalid persisted session capture operations')
  for (const job of value.jobs) {
    if (!job.id || !Array.isArray(job.objects) || !Array.isArray(job.verified) || !Number.isSafeInteger(job.sourceRevision)) throw new Error('invalid persisted capture manifest')
    if (job.attempts !== undefined && (!Number.isSafeInteger(job.attempts) || job.attempts < 1)) throw new Error('invalid persisted capture manifest')
    if (job.nextAttemptAt !== undefined && (!Number.isSafeInteger(job.nextAttemptAt) || job.nextAttemptAt < 0)) throw new Error('invalid persisted capture manifest')
  }
  value.jobs = value.jobs.filter(job => job.scope?.kind !== 'project-session')
  return value
}

export function inspectQueuePendingWork(state: QueueState, reportConsent?: boolean, now = Date.now()): { pending: boolean; nextAttemptAt?: number } {
  let nextAttemptAt: number | undefined
  for (const job of state.jobs) {
    if (job.reporting && reportConsent !== true) continue
    if (typeof job.nextAttemptAt === 'number' && job.nextAttemptAt > now) {
      nextAttemptAt = nextAttemptAt === undefined ? job.nextAttemptAt : Math.min(nextAttemptAt, job.nextAttemptAt)
      continue
    }
    return { pending: true }
  }
  if (Object.values(state.captures).some(stage => !stage.request.reporting || reportConsent === true)) return { pending: true }
  if (Object.values(state.subscriptions).some(entry => entry.pending && (!entry.request.reporting || reportConsent === true))) return { pending: true }
  return { pending: false, ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }) }
}

export class SharedSessionQueue {
  readonly directory: string
  constructor(dataDir: string, readonly partition: SessionPartition, private readonly limits: QueueLimits = DEFAULT_SESSION_QUEUE_LIMITS) {
    if (!partition.subject || !/^sha256:[a-f0-9]{64}$/.test(partition.serviceBindingId) || !partition.instanceId) throw new Error('session queue partition requires full account, service and instance identity')
    this.directory = join(dataDir, 'shared-session', hash(JSON.stringify(partition)))
  }
  private async read(): Promise<QueueState> {
    let text: string
    try { text = await readFile(join(this.directory, 'state.json'), 'utf8') } catch (error) { if (!missing(error)) throw error; return { schema: 1, partition: this.partition, sources: {}, subscriptions: {}, captures: {}, jobs: [] } }
    return parsePersistedQueueState(text, this.partition)
  }
  private pruneSnapshots(state: QueueState): void {
    const cached = Object.entries(state.sources).filter(([, source]) => source.snapshot).sort(([, left], [, right]) => (left.snapshot!.cachedAt ?? 0) - (right.snapshot!.cachedAt ?? 0))
    let bytes = cached.reduce((sum, [, source]) => sum + Buffer.byteLength(JSON.stringify(source.snapshot)), 0)
    for (let index = 0; index < cached.length - 1 && (cached.length - index > SNAPSHOT_CACHE_ENTRIES || bytes > SNAPSHOT_CACHE_BYTES); index++) {
      bytes -= Buffer.byteLength(JSON.stringify(cached[index]![1].snapshot)); delete cached[index]![1].snapshot
    }
  }
  private async save(state: QueueState): Promise<void> {
    this.pruneSnapshots(state)
    const contents = JSON.stringify(state)
    if (Buffer.byteLength(contents) > STATE_BYTES) throw capacity()
    const target = join(this.directory, 'state.json'); const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, contents, { mode: 0o600, flag: 'wx', flush: true })
      await rename(temporary, target)
    } catch (error) {
      try { await unlink(temporary) } catch (cleanup) { if (!missing(cleanup)) throw new AggregateError([error, cleanup], 'queue atomic write and cleanup failed') }
      throw error
    }
  }
  async locked<T>(body: (state: QueueState) => Promise<T>): Promise<T> {
    await mkdir(join(this.directory, 'objects'), { recursive: true, mode: 0o700 })
    const release = await acquireProcessLock(join(this.directory, 'queue.lock'))
    try {
      for (const name of await readdir(this.directory)) if (/^state\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) await unlink(join(this.directory, name))
      const state = await this.read(); return await body(state)
    } finally { release() }
  }
  private async reclaim(state: QueueState): Promise<number> {
    const refs = new Set([...(Object.values(state.pins ?? {}).flatMap(refs => refs.map(ref => ref.sha256))), ...Object.values(state.sources).flatMap(source => source.snapshot?.objects.map(object => object.sha256) ?? []), ...state.jobs.flatMap(job => job.objects.map(object => object.sha256)), ...Object.values(state.captures).flatMap(capture => [...capture.chunks, ...(capture.tail ? [capture.tail] : [])].map(object => object.sha256))]); let disk = 0
    for (const name of await readdir(join(this.directory, 'objects'))) {
      const file = join(this.directory, 'objects', name)
      if (!refs.has(name)) { await unlink(file); continue }
      disk += (await stat(file)).size
    }
    for (const digest of refs) await stat(join(this.directory, 'objects', digest))
    return disk
  }
  async status(): Promise<unknown> {
    return this.locked(async state => ({ partition: this.partition, jobs: state.jobs.map(job => ({ id: job.id, scope: job.scope, bindingId: job.bindingId, scopeRevision: job.scopeRevision, streamId: job.streamId, sourceRevision: job.sourceRevision, objects: job.objects.length, verified: job.verified.length, publicationId: job.publicationId, snapshotRef: job.snapshotRef, lastError: job.lastError, ...(job.attempts !== undefined ? { attempts: job.attempts } : {}), ...(job.nextAttemptAt !== undefined ? { nextAttemptAt: job.nextAttemptAt } : {}) })), sources: Object.fromEntries(Object.entries(state.sources).map(([key, value]) => [key, { streamId: value.streamId, identity: value.identity, sourceRevision: value.sourceRevision, checkpoint: value.checkpoint, pending: value.pending, dirty: value.dirty }])), subscriptions: Object.values(state.subscriptions).map(entry => ({ scope: entry.request.scope, bindingId: entry.request.bindingId, scopeRevision: entry.request.scopeRevision, streamId: state.sources[sourceIdentityKey(entry.request.identity)]?.streamId, pending: entry.pending })), captures: Object.fromEntries(Object.entries(state.captures).map(([key, stage]) => [key, { ...stage, streamId: state.sources[sourceIdentityKey(stage.request.identity)]?.streamId }])), logicalBytes: state.jobs.reduce((sum, job) => sum + job.logicalBytes, 0), diskBytes: await this.reclaim(state) }))
  }
  async reserveOperation(id: string, fingerprint: string, scope: SessionStorageScope): Promise<CaptureOperation> {
    return this.locked(async state => {
      const operations = state.operations ??= {}
      const previous = Object.hasOwn(operations, id) ? operations[id] : undefined
      if (previous) {
        if (previous.fingerprint !== fingerprint || JSON.stringify(previous.scope) !== JSON.stringify(scope)) throw new Error('capture-operation-conflict')
        return structuredClone(previous)
      }
      if (Object.keys(operations).length >= 4096) throw capacity()
      const operation: CaptureOperation = { fingerprint, scope, state: 'reserved' }
      operations[id] = operation; await this.save(state); return structuredClone(operation)
    })
  }
  async operation(id: string): Promise<CaptureOperation | null> {
    return this.locked(async state => structuredClone(state.operations && Object.hasOwn(state.operations, id) ? state.operations[id] : null))
  }
  async abandonOpening(id: string, scope: SessionStorageScope): Promise<unknown> {
    return this.locked(async state => {
      const operation = state.operations && Object.hasOwn(state.operations, id) ? state.operations[id] : undefined
      if (!operation || JSON.stringify(operation.scope) !== JSON.stringify(scope)) throw new Error('capture-operation-not-found')
      if (operation.state === 'aborted') return { state: 'aborted' }
      if (operation.state !== 'opening') throw new Error('capture-operation-not-uncertain')
      operation.state = 'aborted'; await this.save(state); return { state: 'aborted' }
    })
  }
  async source(identity: LocalSessionSourceIdentity, scope?: SessionStorageScope, preferredStreamId?: string): Promise<{ streamId: string; identity: LocalSessionSourceIdentity; checkpoint?: string }> {
    return this.locked(async state => {
      const key = sourceIdentityKey(identity, scope)
      const existing = state.sources[key] ?? Object.values(state.sources).find(source => sourceIdentityKey(source.identity) === key)
      if (!existing && preferredStreamId !== undefined && Object.values(state.sources).some(entry => entry.streamId === preferredStreamId)) {
        throw new Error('source streamId is already assigned to another session')
      }
      const source = state.sources[key] ??= existing ?? { streamId: preferredStreamId ?? randomUUID(), identity, sourceRevision: 0 }
      for (const [alias, value] of Object.entries(state.sources)) if (alias !== key && value.streamId === source.streamId) delete state.sources[alias]
      if (identity.localSourceKey && !identity.nativeOwner.instanceId.startsWith('session-root:')) source.identity.nativeOwner = identity.nativeOwner
      await this.save(state)
      return { streamId: source.streamId, identity: source.identity, ...(source.checkpoint ? { checkpoint: source.checkpoint } : {}) }
    })
  }
  async captureStep(request: CaptureRequest, exporter: StagedExporter, maxPages = 16, inspect?: CaptureInspector, fixedDigest?: string): Promise<unknown> {
    return this.locked(async state => {
      let disk = await this.reclaim(state)
      const sourceKey = sourceIdentityKey(request.identity, request.scope); const key = hash(JSON.stringify({ sourceKey, bindingId: request.bindingId, scopeRevision: request.scopeRevision })); const source = state.sources[sourceKey]
      if (!source) throw new Error('source stream must be persisted before capture')
      const operation = request.captureOperation ? state.operations?.[request.captureOperation.id] : undefined
      if (request.captureOperation && (!operation || operation.fingerprint !== request.captureOperation.fingerprint)) throw new Error('capture-operation-conflict')
      if (operation?.state === 'completed') return operation.receipt
      if (operation?.state === 'opening' || operation?.state === 'aborted') throw new Error('capture-operation-requires-reconciliation')
      const subscriptionRequest = { ...request }
      delete subscriptionRequest.captureOperation
      delete subscriptionRequest.expectedCheckpoint
      delete subscriptionRequest.refresh
      delete subscriptionRequest.captureKey
      delete subscriptionRequest.explicitProjectId
      const subscription = state.subscriptions[key] ??= { request: subscriptionRequest, pending: true }
      subscription.request = subscriptionRequest
      const stages = Object.entries(state.captures).filter(([, capture]) => sourceIdentityKey(capture.request.identity) === sourceKey)
      const activeStage = stages.find(([, capture]) => capture.request.bindingId === request.bindingId && capture.request.scopeRevision === request.scopeRevision) ?? stages[0]
      const stageKey = activeStage?.[0] ?? sourceKey
      let stage: CaptureStage | undefined = activeStage?.[1]
      if (fixedDigest && stage) throw new Error('source capture already in progress')
      if (stage?.request.localFile && request.localFile && stage.request.localFile.stamp !== request.localFile.stamp && !stage.request.captureOperation && !request.captureOperation && !stage.result) {
        delete state.captures[stageKey]; delete state.captures[key]; stage = undefined
      }
      if (stage && JSON.stringify(stage.request) !== JSON.stringify(request)) { await this.save(state); return { outcome: 'capturing', streamId: source.streamId, offset: stage.offset } }
      if (!stage && operation?.state === 'capturing') throw new Error('capture-operation-requires-reconciliation')
      if (!stage && source.snapshot && (fixedDigest ? source.snapshot.sha256 === fixedDigest : request.localFile ? source.fileStamp === request.localFile.stamp : !request.refresh && !source.dirty || request.expectedCheckpoint === source.checkpoint)) {
        const cached = source.snapshot
        cached.cachedAt = Date.now()
        if (request.localFile && !request.reporting && !cached.descriptor.native) throw new Error('unsupported-format: report-only source has no complete native import contract')
        if (request.expectedCheckpoint !== undefined && request.expectedCheckpoint !== cached.descriptor.checkpoint) throw new Error('source-checkpoint-unavailable')
        const existing = state.jobs.find(job => job.bindingId === request.bindingId && job.scopeRevision === request.scopeRevision && job.streamId === source.streamId && job.sourceRevision === cached.sourceRevision)
        const meta = cached.projection?.meta as Record<string, unknown> | undefined
        const job: CaptureJob = existing ?? { ...request, ...cached, ...(request.reportProjection === 'icode' && cached.sha256 ? { captureKey: hash(cached.sha256) } : {}), title: String(meta?.custom_title || meta?.title || '').trim().slice(0, 256), identity: source.identity, streamId: source.streamId, id: randomUUID(), verified: [] }
        if (!existing && !(subscription.capturedJobId && subscription.sourceRevision === cached.sourceRevision)) {
          if (state.jobs.length >= this.limits.entries) throw capacity()
          state.jobs.push(job)
        }
        if (!subscription.capturedJobId || subscription.sourceRevision !== cached.sourceRevision) subscription.capturedJobId = job.id
        subscription.checkpoint = cached.descriptor.checkpoint; subscription.sourceRevision = cached.sourceRevision; subscription.pending = false
        const receipt = { outcome: 'captured', id: subscription.capturedJobId ?? job.id, streamId: job.streamId, sourceRevision: job.sourceRevision, reused: true }
        if (operation) { operation.state = 'completed'; operation.receipt = receipt }
        await this.save(state); return receipt
      }
      if (!stage) {
        if (state.jobs.length + Object.keys(state.captures).length >= this.limits.entries) { source.pending = 'capacity-exceeded'; await this.save(state); throw capacity() }
        if (operation) { operation.state = 'opening'; await this.save(state) }
        const opened = await exporter.open()
        stage = { request, handle: opened.handle, offset: 0, chunks: [], epoch: source.epoch ?? 0 }; state.captures[stageKey] = stage; subscription.pending = false; source.pending = 'capturing'; if (operation) operation.state = 'capturing'; if (!fixedDigest) await this.save(state)
      }
      const queuedBytes = state.jobs.reduce((n, job) => n + job.logicalBytes, 0) + Object.entries(state.captures).filter(([id]) => id !== stageKey && id !== key).reduce((n, [, capture]) => n + capture.offset, 0)
      const persistObject = async (bytes: Uint8Array, kind: 'chunk' | 'page'): Promise<SessionObjectRef> => {
        if (!bytes.length || bytes.length > SESSION_BLOCK_BYTES) throw new Error('invalid bounded export bytes')
        const ref: SessionObjectRef = { sha256: hash(bytes), sizeBytes: bytes.length, kind }
        const file = join(this.directory, 'objects', ref.sha256)
        let exists = false
        try { if ((await stat(file)).size !== bytes.length) throw new Error('local object length mismatch'); exists = true } catch (error) { if (!missing(error)) throw error }
        if (!exists) {
          if (disk + bytes.length + 2 * STATE_BYTES > this.limits.diskBytes) throw capacity()
          const temporary = `${file}.${randomUUID()}.tmp`; const handle = await open(temporary, 'wx', 0o600)
          try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
          await rename(temporary, file); disk += bytes.length
        }
        return ref
      }
      try {
        for (let i = 0; i < maxPages; i++) {
          const page = stage.result ? { bytes: new Uint8Array(), done: true, result: stage.result } : await exporter.read(stage.handle, stage.offset)
          if (queuedBytes + stage.offset + page.bytes.length > this.limits.logicalBytes) throw capacity()
          if (page.bytes.length > SESSION_BLOCK_BYTES) throw new Error('export page exceeds bounded block size')
          if (page.bytes.length || page.done && stage.tail) {
            const previous = stage.tail ? await this.readObject(stage.tail) : new Uint8Array()
            const bytes = Buffer.concat([previous, page.bytes])
            const additions: SessionObjectRef[] = []; let at = 0
            while (bytes.length - at >= SESSION_BLOCK_BYTES) {
              additions.push(await persistObject(bytes.subarray(at, at + SESSION_BLOCK_BYTES), 'chunk')); at += SESSION_BLOCK_BYTES
            }
            const tail = at < bytes.length ? await persistObject(bytes.subarray(at), 'chunk') : undefined
            if (page.done && tail) additions.push(tail)
            stage.chunks.push(...additions)
            stage.tail = page.done ? undefined : tail
          }
          stage.offset += page.bytes.length
          if (page.done) stage.result = page.result
          if (!fixedDigest) await this.save(state)
          if (!page.done) { if (!page.bytes.length) throw new Error('export cursor did not advance'); continue }
          const result = page.result
          if (!result || result.sizeBytes !== stage.offset || result.descriptor.complete !== true) throw new Error('export completion unavailable')
          const total = createHash('sha256')
          for (const child of stage.chunks) {
            const bytes = await this.readObject(child)
            total.update(bytes)
          }
          const actualDigest = total.digest('hex')
          const inspected = inspect ? await inspect({
            chunks: stage.chunks,
            readObject: object => this.readObject(object),
            sha256: actualDigest,
            sizeBytes: stage.offset,
            ...(request.localFile ? { localFile: request.localFile } : {}),
            result,
            request,
          }) : undefined
          if (inspected?.projection !== undefined) result.projection = inspected.projection
          if (inspected?.earliest !== undefined) result.earliest = inspected.earliest
          if (actualDigest !== result.sha256) throw new Error('export digest mismatch')
          if (source.snapshot?.sha256 === result.sha256 && JSON.stringify(source.snapshot.descriptor) === JSON.stringify(result.descriptor) && subscription.sourceRevision === source.sourceRevision) {
            await exporter.close(stage.handle)
            const receipt = { outcome: 'unchanged', checkpoint: source.checkpoint }
            delete state.captures[stageKey]; delete state.captures[key]; source.dirty = (stage.epoch ?? 0) !== (source.epoch ?? 0); source.pending = undefined; if (operation) { operation.state = 'completed'; operation.receipt = receipt }; await this.save(state); await this.reclaim(state)
            return receipt
          }
          const objects = [...new Map(stage.chunks.map(child => [child.sha256, child])).values()]
          let frontier = stage.chunks; let level = 0; let logicalBytes = stage.offset
          do {
            if (level >= SESSION_TREE_DEPTH) throw new Error('manifest depth exceeded')
            const parents: SessionObjectRef[] = []
            for (let start = 0; start < frontier.length; start += SESSION_PAGE_CHILDREN) {
              const manifest: SessionManifestPage = { schema: 'shared-session.page.v1', level, children: frontier.slice(start, start + SESSION_PAGE_CHILDREN) }
              const bytes = Buffer.from(JSON.stringify(manifest)); logicalBytes += bytes.length
              if (queuedBytes + logicalBytes > this.limits.logicalBytes) throw capacity()
              const parent = await persistObject(bytes, 'page'); parents.push(parent)
              if (!objects.some(object => object.sha256 === parent.sha256)) objects.push(parent)
            }
            frontier = parents; level++
          } while (frontier.length > 1)
          const meta = result.projection?.meta as Record<string, unknown> | undefined
          const resolvedTitle = (inspected?.title ?? String(meta?.custom_title || meta?.title || '')).trim().slice(0, 256)
          const resolvedNativeSessionId = inspected?.nativeSessionId
            ?? (typeof meta?.session_id === 'string' && meta.session_id ? meta.session_id : undefined)
            ?? result.descriptor.native?.sessionId
          const job: CaptureJob = { ...request, ...(request.reportProjection === 'icode' ? { captureKey: hash(result.sha256) } : {}), title: resolvedTitle, identity: { ...source.identity, ...(resolvedNativeSessionId ? { nativeSessionId: resolvedNativeSessionId } : {}) }, id: randomUUID(), streamId: source.streamId, sourceRevision: source.snapshot?.sha256 === result.sha256 && JSON.stringify(source.snapshot.descriptor) === JSON.stringify(result.descriptor) ? source.sourceRevision : source.sourceRevision + 1, descriptor: result.descriptor, root: frontier[0]!, logicalBytes, objects, verified: [] }
          const committed = structuredClone(state); delete committed.captures[stageKey]; delete committed.captures[key]; committed.jobs.push(job)
          committed.sources[sourceKey]!.identity = job.identity
          committed.sources[sourceKey]!.fileStamp = request.localFile?.stamp
          committed.sources[sourceKey]!.snapshot = { sourceRevision: job.sourceRevision, root: job.root, descriptor: job.descriptor, logicalBytes: job.logicalBytes, objects: job.objects, sha256: result.sha256, sizeBytes: result.sizeBytes, projection: result.projection, earliest: result.earliest, file: stage.request.localFile, cachedAt: Date.now() }
          committed.sources[sourceKey]!.dirty = (stage.epoch ?? 0) !== (source.epoch ?? 0)
          committed.sources[sourceKey]!.sourceRevision = job.sourceRevision; committed.sources[sourceKey]!.checkpoint = result.descriptor.checkpoint; committed.sources[sourceKey]!.pending = undefined
          committed.subscriptions[key]!.request.identity = job.identity
          committed.subscriptions[key]!.checkpoint = result.descriptor.checkpoint
          committed.subscriptions[key]!.capturedJobId = job.id
          committed.subscriptions[key]!.sourceRevision = job.sourceRevision
          await exporter.close(stage.handle)
          const receipt = { outcome: 'captured', id: job.id, streamId: job.streamId, sourceRevision: job.sourceRevision }
          if (request.captureOperation) { const fixed = committed.operations![request.captureOperation.id]!; fixed.state = 'completed'; fixed.receipt = receipt }
          await this.save(committed)
          return receipt
        }
        return { outcome: 'capturing', streamId: source.streamId, offset: stage.offset }
      } catch (error) {
        if (fixedDigest) throw error
        stage.lastError = error instanceof Error ? error.message : String(error); source.pending = error instanceof SharedSessionError ? error.code : 'capture-failed'; await this.save(state)
        throw error
      }
    })
  }
  async snapshot(identity: LocalSessionSourceIdentity, pin?: string, project?: (bytes: AsyncIterable<Uint8Array>) => Promise<{ projection: Record<string, unknown>; earliest?: string }>): Promise<(SourceSnapshot & { streamId: string }) | undefined> {
    return this.locked(async state => {
      const source = state.sources[sourceIdentityKey(identity)]
      const snapshot = source?.snapshot
      if (!snapshot) return undefined
      const needsProjection = project !== undefined && snapshot.projection === undefined
      if (needsProjection) {
        const { projection, earliest } = await project(this.stream(snapshot.root))
        snapshot.projection = projection
        snapshot.earliest = earliest
      }
      if (pin) (state.pins ??= {})[pin] = snapshot.objects
      if (pin || needsProjection) await this.save(state)
      return structuredClone({ ...snapshot, streamId: source.streamId })
    })
  }
  async unpin(pin: string) { await this.locked(async state => { delete state.pins?.[pin]; await this.save(state) }) }
  async changed(sessionId: string): Promise<void> {
    await this.locked(async state => {
      for (const source of Object.values(state.sources)) if (source.identity.nativeSessionId === sessionId) { source.dirty = true; source.epoch = (source.epoch ?? 0) + 1 }
      for (const subscription of Object.values(state.subscriptions)) if (subscription.request.identity.nativeSessionId === sessionId) { subscription.pending = true; delete subscription.request.refresh }
      const marks = (state.turnEnd ??= {}); marks[sessionId] = Date.now()
      const entries = Object.entries(marks).sort(([, left], [, right]) => left - right)
      for (const [stale] of entries.slice(0, Math.max(0, entries.length - 64))) delete marks[stale]
      await this.save(state)
    })
  }
  async hasPendingWork(reportConsent?: boolean, now = Date.now()): Promise<boolean> {
    return inspectQueuePendingWork(await this.read(), reportConsent, now).pending
  }
  async pendingCaptures(): Promise<CaptureRequest[]> { return this.locked(async state => {
    const active = new Set(Object.values(state.captures).map(stage => sourceIdentityKey(stage.request.identity)))
    const keys = [...new Set([...Object.keys(state.captures), ...Object.entries(state.subscriptions).filter(([, entry]) => entry.pending && !active.has(sourceIdentityKey(entry.request.identity))).map(([key]) => key)])].sort()
    const request = (key: string) => state.captures[key]?.request ?? state.subscriptions[key]!.request
    const marked: string[] = [], rest: string[] = []
    for (const key of keys) (turnPriority(state, request(key).identity.nativeSessionId) > 0 ? marked : rest).push(key)
    marked.sort((left, right) => turnPriority(state, request(right).identity.nativeSessionId) - turnPriority(state, request(left).identity.nativeSessionId))
    const at = state.nextCapture ? rest.findIndex(key => key >= state.nextCapture!) : 0
    const rotated = [...rest.slice(Math.max(0, at)), ...rest.slice(0, Math.max(0, at))]
    const ordered = [...marked, ...rotated].slice(0, 2)
    const nextCapture = rotated.length ? rest[(rest.indexOf(rotated.at(-1)!) + 1) % rest.length] : undefined
    if (nextCapture !== state.nextCapture) {
      state.nextCapture = nextCapture
      await this.save(state)
    }
    return ordered.map(request)
  }) }
  async abortCapture(identity: LocalSessionSourceIdentity, close: (handle: string) => Promise<void>, scope?: SessionStorageScope): Promise<unknown> {
    return this.locked(async state => {
      const stages = Object.entries(state.captures).filter(([, stage]) => (identity.localSourceKey ? sourceIdentityKey(stage.request.identity) === sourceIdentityKey(identity) : stage.request.identity.instanceId === identity.instanceId && stage.request.identity.nativeSessionId === identity.nativeSessionId && JSON.stringify(stage.request.identity.nativeOwner) === JSON.stringify(identity.nativeOwner)) && (scope === undefined || JSON.stringify(stage.request.scope) === JSON.stringify(scope)))
      const sourceKey = stages.length ? sourceIdentityKey(stages[0]![1].request.identity) : sourceIdentityKey(identity)
      if (!stages.length) throw new Error('capture-not-found')
      const cleanupErrors: string[] = []
      for (const [key, stage] of stages) {
        try { if (!stage.request.localFile) await close(stage.handle) } catch (error) { cleanupErrors.push(error instanceof Error ? error.message : String(error)) }
        delete state.captures[key]; for (const subscription of Object.values(state.subscriptions)) if (sourceIdentityKey(subscription.request.identity) === sourceKey) subscription.pending = false
        if (stage.request.captureOperation) { const operation = state.operations?.[stage.request.captureOperation.id]; if (operation) operation.state = 'aborted' }
      }
      state.sources[sourceKey]!.pending = 'capture-aborted'; await this.save(state); await this.reclaim(state)
      return { outcome: 'discarded', ...(cleanupErrors.length ? { cleanupError: cleanupErrors.join('; ') } : {}) }
    })
  }
  async *stream(root: SessionObjectRef, depth = 0): AsyncGenerator<Uint8Array> {
    if (depth > SESSION_TREE_DEPTH) throw new Error('Invalid snapshot depth')
    const bytes = await this.readObject(root)
    if (root.kind === 'chunk') { yield bytes; return }
    const page = JSON.parse(Buffer.from(bytes).toString('utf8')) as SessionManifestPage
    for (const child of page.children) yield* this.stream(child, depth + 1)
  }
  async readObject(object: SessionObjectRef): Promise<Uint8Array> {
    if (!/^[a-f0-9]{64}$/.test(object.sha256) || object.sizeBytes > SESSION_BLOCK_BYTES) throw new Error('invalid local object reference')
    const bytes = await readFile(join(this.directory, 'objects', object.sha256))
    if (bytes.length !== object.sizeBytes || hash(bytes) !== object.sha256) throw new Error('local object digest mismatch')
    return bytes
  }

  async drain(visit: (job: CaptureJob, byteBudget: number, save: () => Promise<void>) => Promise<boolean>, byteBudget = 16 * SESSION_BLOCK_BYTES, options?: DrainOptions): Promise<DrainResult> {
    return this.locked(async state => {
      const now = options?.now ?? Date.now()
      const respectBackoff = options?.respectBackoff === true
      const streams = [...new Set(state.jobs.map(job => job.streamId))].sort()
      const jobOf = (streamId: string) => state.jobs.find(candidate => candidate.streamId === streamId)!
      const isReady = (job: CaptureJob) => job.nextAttemptAt === undefined || job.nextAttemptAt <= now
      const priority = (streamId: string) => turnPriority(state, jobOf(streamId).identity.nativeSessionId)
      const orderStreams = (list: string[]) => {
        const marked = list.filter(streamId => priority(streamId) > 0).sort((left, right) => priority(right) - priority(left))
        const rest = list.filter(streamId => priority(streamId) === 0)
        const start = state.nextStream ? rest.findIndex(id => id >= state.nextStream!) : 0
        return { ordered: [...marked, ...rest.slice(Math.max(0, start)), ...rest.slice(0, Math.max(0, start))], rest }
      }
      const readyStreams = streams.filter(streamId => isReady(jobOf(streamId)))
      const deferredStreams = streams.filter(streamId => !isReady(jobOf(streamId)))
      const { ordered: orderedReady, rest: readyRest } = orderStreams(readyStreams)
      const ordered = respectBackoff ? orderedReady : [...orderedReady, ...orderStreams(deferredStreams).ordered]
      const selected = ordered.slice(0, 2)
      let completed = 0
      for (const streamId of selected) {
        const job = jobOf(streamId)
        const ring = readyRest.includes(streamId) ? readyRest : streams
        state.nextStream = ring.length ? ring[(ring.indexOf(streamId) + 1) % ring.length] : undefined
        try {
          const done = await visit(job, byteBudget, () => this.save(state))
          job.lastError = undefined
          job.attempts = undefined
          job.nextAttemptAt = undefined
          if (done) {
            state.jobs.splice(state.jobs.indexOf(job), 1); completed++
            if (!state.jobs.some(candidate => candidate.identity.nativeSessionId === job.identity.nativeSessionId)) delete state.turnEnd?.[job.identity.nativeSessionId]
          }
        } catch (error) {
          const attempts = (job.attempts ?? 0) + 1
          const failedAt = options?.now ?? Date.now()
          job.lastError = error instanceof Error ? error.message : String(error)
          job.attempts = attempts
          job.nextAttemptAt = failedAt + drainRetryDelayMs(error, attempts)
        }
        await this.save(state)
      }
      if (selected.length > 0) await this.reclaim(state)
      const afterNow = options?.now ?? Date.now()
      const readyRemaining = state.jobs.filter(job => job.nextAttemptAt === undefined || job.nextAttemptAt <= afterNow).length
      let nextAttemptAt: number | undefined
      for (const job of state.jobs) {
        if (job.nextAttemptAt !== undefined && job.nextAttemptAt > afterNow) {
          nextAttemptAt = nextAttemptAt === undefined ? job.nextAttemptAt : Math.min(nextAttemptAt, job.nextAttemptAt)
        }
      }
      return { completed, remaining: state.jobs.length, readyRemaining, ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}) }
    })
  }
}
const sessionInstanceIdCache = new Map<string, string>()

function parseSessionInstanceId(id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('invalid session instance identity')
  return id
}

export async function sessionInstanceId(dataDir: string): Promise<string> {
  const directory = join(dataDir, 'shared-session')
  const file = join(directory, 'instance')
  const cacheKey = normalizeLockKey(file)
  const cached = sessionInstanceIdCache.get(cacheKey)
  if (cached !== undefined) return cached
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const release = await acquireProcessLock(join(directory, 'instance.lock'))
  try {
    const existing = sessionInstanceIdCache.get(cacheKey)
    if (existing !== undefined) return existing
    try {
      const id = parseSessionInstanceId(await readFile(file, 'utf8'))
      sessionInstanceIdCache.set(cacheKey, id)
      return id
    } catch (error) {
      if (!missing(error)) throw error
      const created = randomUUID()
      try {
        await writeFile(file, created, { mode: 0o600, flag: 'wx', flush: true })
        sessionInstanceIdCache.set(cacheKey, created)
        return created
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException)?.code !== 'EEXIST') throw writeError
        const id = parseSessionInstanceId(await readFile(file, 'utf8'))
        sessionInstanceIdCache.set(cacheKey, id)
        return id
      }
    }
  } finally {
    release()
  }
}
