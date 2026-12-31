// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import { lstat, realpath, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID, type Hash } from 'node:crypto'
import { SessionJson } from './session-json.js'
import { openSessionExportFile } from './session-export-file.js'
import { SESSION_EXPORT_LIMITS, type SessionExportPage, type SessionExportMetadata } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'

const limits = {
  ...SESSION_EXPORT_LIMITS,
  nativeImport: false,
  format: 'icode-session-json',
} as const

interface Reading {
  owner: string; sessionId: string; expectedCheckpoint?: string; file?: FileHandle
  size: number; mtime: number; offset: number; expires: number; hash: Hash; parser: SessionJson; decoder: TextDecoder
  last?: SessionExportPage; busy: boolean
  expectedPrepared?: SessionExportMetadata
  retired?: true; closing?: Promise<void>; fileClosing?: Promise<void>
}
interface ExportScheduler { now(): number; schedule(callback: () => void, delayMs: number): () => void }
const scheduler: ExportScheduler = {
  now: () => Date.now(),
  schedule(callback, delayMs) { const timer = setTimeout(callback, delayMs); timer.unref(); return () => clearTimeout(timer) },
}
export class ChrysSessionExports {
  private readings = new Map<string, Reading>()
  private stopped = false
  private cancelExpiry?: () => void
  private expiryFailure?: unknown
  constructor(private readonly clock: ExportScheduler = scheduler) {}
  async close() {
    this.stopped = true; this.cancelExpiry?.(); this.cancelExpiry = undefined
    const results = await Promise.allSettled([...this.readings].map(([id, item]) => this.retire(id, item)))
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (this.expiryFailure && !errors.includes(this.expiryFailure)) errors.push(this.expiryFailure)
    if (errors.length) throw new AggregateError(errors, 'Session export cleanup failed')
  }
  private closeFile(item: Reading): Promise<void> {
    item.fileClosing ??= item.file ? item.file.close().then(() => { item.file = undefined }) : Promise.resolve()
    return item.fileClosing
  }
  private retire(id: string, item: Reading): Promise<void> {
    item.retired = true
    item.closing ??= this.closeFile(item).then(() => { if (this.readings.get(id) === item) this.readings.delete(id) })
    return item.closing
  }
  private scheduleExpiry() {
    this.cancelExpiry?.(); this.cancelExpiry = undefined
    if (this.stopped) return
    const expires = Math.min(...[...this.readings.values()].filter(item => !item.retired).map(item => item.expires))
    if (Number.isFinite(expires)) this.cancelExpiry = this.clock.schedule(() => {
      this.cancelExpiry = undefined
      void this.reap().catch(error => { this.expiryFailure = error })
    }, Math.max(1, expires - this.clock.now()))
  }
  private async reap() {
    try { await Promise.all([...this.readings].filter(([, item]) => item.retired || item.expires <= this.clock.now()).map(([id, item]) => this.retire(id, item))) }
    finally { this.scheduleExpiry() }
    if (this.expiryFailure) throw new Error('Session export expiry cleanup failed', { cause: this.expiryFailure })
  }
  private active(id: string, item: Reading) {
    if (this.stopped || item.retired || this.readings.get(id) !== item || item.expires <= this.clock.now()) throw new Error('source-checkpoint-unavailable: export handle expired or was closed')
  }
  async admitPrepared(owner: string, file: FileHandle, expected: SessionExportMetadata, snapshotPath: string) {
    if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
    await this.reap()
    const info = await file.stat()
    if (!owner || !info.isFile()
      || expected.format !== 'icode-session-json' || expected.schemaVersion !== 1 || expected.completeness !== 'saved-native-state' || expected.history !== 'current-saved-branch'
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(expected.sessionId) || !expected.checkpoint || expected.checkpoint.length > 256
      || !/^[a-f0-9]{64}$/.test(expected.sha256) || !Number.isSafeInteger(expected.bytes) || expected.bytes < 1 || expected.bytes > limits.maxSourceBytes || info.size !== expected.bytes
      || !Number.isSafeInteger(expected.turnCounter) || expected.turnCounter < 0) throw new Error('unsafe-path: invalid prepared native snapshot')
    const source = await lstat(snapshotPath)
    if (!source.isFile() || source.isSymbolicLink() || source.dev !== info.dev || source.ino !== info.ino || source.size !== info.size || source.mtimeMs !== info.mtimeMs || source.ctimeMs !== info.ctimeMs) throw new Error('unsafe-path: prepared snapshot path differs from its open file')
    await assertOwnedPathPermissions(snapshotPath, true)
    if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
    if (this.readings.size >= limits.maxOpenExports) throw new Error('capacity-exceeded: too many session exports')
    const handle = randomUUID()
    this.readings.set(handle, { owner, sessionId: expected.sessionId, expectedCheckpoint: expected.checkpoint, file, size: info.size, mtime: info.mtimeMs, offset: 0, expires: this.clock.now() + limits.handleLifetimeMs, hash: createHash('sha256'), parser: new SessionJson(), decoder: new TextDecoder('utf-8', { fatal: true }), busy: false, expectedPrepared: { ...expected } })
    this.scheduleExpiry()
    return { handle, mode: 'full-stream' as const, maxChunkBytes: limits.maxChunkBytes }
  }
  async call(owner: string, root: string, command: Record<string, unknown>, nativeOwner?: { adapterId: string; instanceId: string; environment: string }) {
    if (this.stopped) { if (command.action === 'session.export.close' && !this.readings.size && !this.expiryFailure) return { closed: true }; throw new Error('source-checkpoint-unavailable: session exporter is stopping') }
    await this.reap()
    const fields = command.action === 'session.export.capabilities' ? ['action'] : command.action === 'session.export.open' ? ['action', 'sessionId', 'mode', 'expectedCheckpoint', 'expectedOwner'] : command.action === 'session.export.read' ? ['action', 'handle', 'offset'] : command.action === 'session.export.close' ? ['action', 'handle'] : []
    if (!fields.length || Object.keys(command).some(key => !fields.includes(key))) throw new Error('Invalid session export command')
    if (command.action === 'session.export.capabilities') return limits
    if (command.action === 'session.export.open') {
      if (command.mode !== 'full-stream') throw new Error('unsupported-capability: only the declared full-stream export mode is available')
      const expected = command.expectedOwner as { adapterId?: unknown; instanceId?: unknown; environment?: unknown } | undefined
      if (!expected || Object.keys(expected).sort().join(',') !== 'adapterId,environment,instanceId' || expected.adapterId !== 'chrys' || expected.environment !== 'local' || typeof expected.instanceId !== 'string' || !expected.instanceId || !nativeOwner || ['adapterId', 'instanceId', 'environment'].some(key => expected[key as keyof typeof expected] !== nativeOwner[key as keyof typeof nativeOwner])) throw new Error('source-owner-changed: selected iCode instance differs from the captured source')
      const sessionId = command.sessionId
      if (typeof sessionId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId) || command.expectedCheckpoint !== undefined && (typeof command.expectedCheckpoint !== 'string' || !command.expectedCheckpoint || command.expectedCheckpoint.length > 256)) throw new Error('Invalid session export identity')
      if (this.readings.size >= limits.maxOpenExports) throw new Error('capacity-exceeded: too many session exports')
      if ((await lstat(root)).isSymbolicLink()) throw new Error('permission-denied: symbolic session root')
      const canonical = await realpath(root)
      const directory = join(canonical, sessionId.replaceAll('-', '').slice(0, 12))
      for (const path of [canonical, directory]) {
        const info = await lstat(path)
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('permission-denied: unsafe session directory')
        await assertOwnedPathPermissions(path)
      }
      const file = await openSessionExportFile(join(directory, 'session.json'))
      try {
        const info = await file.stat()
        if (!info.isFile()) throw new Error('permission-denied: unsafe session file')
        const path = join(directory, 'session.json'), source = await lstat(path)
        if (source.isSymbolicLink() || source.dev !== info.dev || source.ino !== info.ino || source.size !== info.size || source.mtimeMs !== info.mtimeMs || source.ctimeMs !== info.ctimeMs) throw new Error('source-checkpoint-unavailable: session path differs from its open file')
        await assertOwnedPathPermissions(path)
        if (info.size > limits.maxSourceBytes) throw new Error('capacity-exceeded: session export byte budget')
        if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
        if (this.readings.size >= limits.maxOpenExports) throw new Error('capacity-exceeded: too many session exports')
        const handle = randomUUID()
        this.readings.set(handle, { owner, sessionId, expectedCheckpoint: command.expectedCheckpoint as string | undefined, file, size: info.size, mtime: info.mtimeMs, offset: 0, expires: this.clock.now() + limits.handleLifetimeMs, hash: createHash('sha256'), parser: new SessionJson(), decoder: new TextDecoder('utf-8', { fatal: true }), busy: false })
        this.scheduleExpiry()
        return { handle, mode: 'full-stream', maxChunkBytes: limits.maxChunkBytes }
      } catch (error) { await file.close(); throw error }
    }
    const id = command.handle
    if (typeof id !== 'string') throw new Error('Invalid session export handle')
    const r = this.readings.get(id)
    if (!r && command.action === 'session.export.close') return { closed: true }
    if (!r || r.owner !== owner) throw new Error('source-checkpoint-unavailable: export handle expired or belongs to another caller')
    if (command.action === 'session.export.close') { try { await this.retire(id, r) } finally { this.scheduleExpiry() }; return { closed: true } }
    this.active(id, r)
    if (r.busy) throw new Error('Session export read already in progress')
    if (!Number.isSafeInteger(command.offset) || (command.offset as number) < 0) throw new Error('Invalid session export offset')
    if (r.last?.offset === command.offset) return r.last
    if (r.offset !== command.offset || !r.file) throw new Error('Invalid session export offset')
    r.busy = true
    try {
      const buffer = Buffer.alloc(Math.min(limits.maxChunkBytes, r.size - r.offset))
      const { bytesRead } = await r.file.read(buffer, 0, buffer.length, r.offset)
      this.active(id, r)
      if (bytesRead !== buffer.length) throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
      const done = r.offset + bytesRead === r.size
      r.parser.write(r.decoder.decode(buffer, { stream: !done })); r.hash.update(buffer)
      const page: SessionExportPage = { offset: r.offset, nextOffset: r.offset + bytesRead, data: buffer.toString('base64'), done }
      if (done) {
        const info = await r.file.stat()
        this.active(id, r)
        if (info.size !== r.size || info.mtimeMs !== r.mtime) throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
        const identity = r.parser.finish(r.sessionId, r.expectedCheckpoint)
        const digest = r.hash.digest('hex')
        if (r.expectedPrepared && (digest !== r.expectedPrepared.sha256 || identity.turnCounter !== r.expectedPrepared.turnCounter || r.size !== r.expectedPrepared.bytes)) throw new Error('source-checkpoint-unavailable: prepared native baseline differs from its import job')
        page.metadata = { format: 'icode-session-json', schemaVersion: 1, sessionId: r.sessionId, ...identity, sha256: digest, bytes: r.size, completeness: 'saved-native-state', history: 'current-saved-branch' }
        await this.closeFile(r)
      }
      this.active(id, r)
      r.offset = page.nextOffset; r.last = page; r.expires = this.clock.now() + limits.handleLifetimeMs; return page
    } catch (error) {
      try { await this.retire(id, r) } catch (cleanup) { throw new AggregateError([error, cleanup], 'Session export read and cleanup failed') }
      throw error
    } finally { r.busy = false; this.scheduleExpiry() }
  }
}
