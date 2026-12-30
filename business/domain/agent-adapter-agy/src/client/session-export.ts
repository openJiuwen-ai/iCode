// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionExportPage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { AGY_SNAPSHOT_FORMAT } from '../contract.js'
import { isAgyUuid } from './native-sessions.js'
import { lookupAgySessionSummary } from './session-capture.js'

export const agySessionExportCapabilities = {
  contractVersion: 1,
  modes: ['full-stream'],
  since: false,
  nativeImport: false,
  format: AGY_SNAPSHOT_FORMAT,
  schemaVersion: 1,
  schemaVersions: [1],
  maxChunkBytes: 262144,
  maxSourceBytes: 536870912,
  maxOpenExports: 4,
  handleLifetimeMs: 300000,
  completeness: 'saved-native-state',
  history: 'current-saved-branch',
  finality: 'saved-checkpoint-only',
} as const

export const AGY_EXPORT_HEADER_TYPE = 'agy_export_header'

interface JsonlExportValidator {
  remainder: string
  lineCount: number
  bodyLineCount: number
  userTurns: number
}

function createValidator(): JsonlExportValidator {
  return { remainder: '', lineCount: 0, bodyLineCount: 0, userTurns: 0 }
}

function feedValidator(state: JsonlExportValidator, text: string, final: boolean) {
  const combined = state.remainder + text
  const parts = combined.split('\n')
  state.remainder = final ? '' : (parts.pop() ?? '')
  for (const rawLine of parts) {
    const line = rawLine.trim()
    if (!line) continue
    state.lineCount++
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { throw new Error('unsupported-format: invalid AGY transcript JSONL line') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('unsupported-format: invalid AGY transcript JSONL entry')
    }
    const rec = parsed as Record<string, unknown>
    if (rec.type === AGY_EXPORT_HEADER_TYPE && state.lineCount === 1) {
      continue
    }
    state.bodyLineCount++
    if (rec.type === 'USER_INPUT' || rec.source === 'USER_EXPLICIT' || rec.role === 'user') {
      state.userTurns++
    }
  }
  if (final && state.remainder.trim()) {
    const rest = state.remainder.trim()
    state.remainder = ''
    feedValidator(state, rest + '\n', false)
  }
}

interface Reading {
  owner: string
  sessionId: string
  expectedCheckpoint?: string
  file?: FileHandle
  headerBytes: Buffer
  fileSize: number
  totalSize: number
  mtime: number
  offset: number
  expires: number
  hash: Hash
  validator: JsonlExportValidator
  decoder: TextDecoder
  last?: SessionExportPage
  busy: boolean
  retired?: true
  closing?: Promise<void>
  fileClosing?: Promise<void>
}

interface ExportScheduler {
  now(): number
  schedule(callback: () => void, delayMs: number): () => void
}

const scheduler: ExportScheduler = {
  now: () => Date.now(),
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

async function assertRegularDir(path: string, label: string): Promise<void> {
  let info
  try { info = await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`source-session-unavailable: ${label} not found`)
    }
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`permission-denied: symbolic or non-directory ${label}`)
  }
}

export class AgySessionExports {
  private readings = new Map<string, Reading>()
  private stopped = false
  private cancelExpiry?: () => void
  private expiryFailure?: unknown

  constructor(private readonly clock: ExportScheduler = scheduler) {}

  async close(): Promise<void> {
    this.stopped = true
    this.cancelExpiry?.()
    this.cancelExpiry = undefined
    const results = await Promise.allSettled([...this.readings].map(([id, item]) => this.retire(id, item)))
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (this.expiryFailure && !errors.includes(this.expiryFailure)) errors.push(this.expiryFailure)
    if (errors.length) throw new AggregateError(errors, 'Antigravity CLI session export cleanup failed')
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

  private scheduleExpiry(): void {
    this.cancelExpiry?.()
    this.cancelExpiry = undefined
    if (this.stopped) return
    const expires = Math.min(...[...this.readings.values()].filter(item => !item.retired).map(item => item.expires))
    if (Number.isFinite(expires)) {
      this.cancelExpiry = this.clock.schedule(() => {
        this.cancelExpiry = undefined
        void this.reap().catch(error => { this.expiryFailure = error })
      }, Math.max(1, expires - this.clock.now()))
    }
  }

  private async reap(): Promise<void> {
    try {
      await Promise.all([...this.readings].filter(([, item]) => item.retired || item.expires <= this.clock.now()).map(([id, item]) => this.retire(id, item)))
    } finally {
      this.scheduleExpiry()
    }
    if (this.expiryFailure) throw new Error('Antigravity CLI session export expiry cleanup failed', { cause: this.expiryFailure })
  }

  private active(id: string, item: Reading): void {
    if (this.stopped || item.retired || this.readings.get(id) !== item || item.expires <= this.clock.now()) {
      throw new Error('source-checkpoint-unavailable: export handle expired or was closed')
    }
  }

  async call(
    owner: string,
    configRoot: string,
    command: Record<string, unknown>,
    nativeOwner?: SessionOwner,
  ) {
    if (this.stopped) {
      if (command.action === 'session.export.close' && !this.readings.size && !this.expiryFailure) return { closed: true }
      throw new Error('source-checkpoint-unavailable: session exporter is stopping')
    }
    await this.reap()
    const fields = command.action === 'session.export.capabilities' ? ['action']
      : command.action === 'session.export.open' ? ['action', 'sessionId', 'mode', 'expectedCheckpoint', 'expectedOwner']
      : command.action === 'session.export.read' ? ['action', 'handle', 'offset']
      : command.action === 'session.export.close' ? ['action', 'handle'] : []
    if (!fields.length || Object.keys(command).some(key => !fields.includes(key))) {
      throw new Error('Invalid session export command')
    }

    if (command.action === 'session.export.capabilities') {
      const effectiveOwner: SessionOwner = nativeOwner ?? { adapterId: 'agy', instanceId: 'agy', environment: 'local' }
      return {
        ...agySessionExportCapabilities,
        source: { nativeOwner: effectiveOwner },
      }
    }

    if (command.action === 'session.export.open') {
      if (command.mode !== 'full-stream') {
        throw new Error('unsupported-capability: only the declared full-stream export mode is available')
      }
      const expected = command.expectedOwner as { adapterId?: unknown; instanceId?: unknown; environment?: unknown } | undefined
      if (
        !expected
        || Object.keys(expected).sort().join(',') !== 'adapterId,environment,instanceId'
        || expected.adapterId !== 'agy'
        || expected.environment !== 'local'
        || typeof expected.instanceId !== 'string'
        || !expected.instanceId
        || !nativeOwner
        || ['adapterId', 'instanceId', 'environment'].some(key => expected[key as keyof typeof expected] !== nativeOwner[key as keyof typeof nativeOwner])
      ) {
        throw new Error('source-owner-changed: selected Antigravity CLI instance differs from the captured source')
      }
      const sessionId = command.sessionId
      if (!isAgyUuid(sessionId) || (command.expectedCheckpoint !== undefined && (typeof command.expectedCheckpoint !== 'string' || !command.expectedCheckpoint || command.expectedCheckpoint.length > 256))) {
        throw new Error('Invalid session export identity')
      }
      if (this.readings.size >= agySessionExportCapabilities.maxOpenExports) {
        throw new Error('capacity-exceeded: too many session exports')
      }
      await assertRegularDir(configRoot, 'Antigravity CLI config root')
      const canonicalRoot = await realpath(configRoot)
      const brainDir = join(canonicalRoot, 'brain')
      const sessionDir = join(brainDir, sessionId)
      const systemDir = join(sessionDir, '.system_generated')
      const logsDir = join(systemDir, 'logs')
      await assertRegularDir(brainDir, 'Antigravity CLI brain directory')
      await assertRegularDir(sessionDir, 'Antigravity CLI session directory')
      await assertRegularDir(systemDir, 'Antigravity CLI session system directory')
      await assertRegularDir(logsDir, 'Antigravity CLI session logs directory')

      const transcriptPath = join(logsDir, 'transcript_full.jsonl')
      let sourceStat
      try { sourceStat = await lstat(transcriptPath) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('source-session-unavailable: Antigravity CLI transcript_full.jsonl not found')
        }
        throw error
      }
      if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        throw new Error('permission-denied: symbolic or unsafe Antigravity CLI transcript file')
      }

      const file = await open(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await file.stat()
        if (!info.isFile()) throw new Error('permission-denied: unsafe Antigravity CLI transcript file')
        if (sourceStat.dev !== info.dev || sourceStat.ino !== info.ino || sourceStat.size !== info.size || sourceStat.mtimeMs !== info.mtimeMs || sourceStat.ctimeMs !== info.ctimeMs) {
          throw new Error('source-checkpoint-unavailable: transcript path differs from its open file')
        }
        if (info.size < 1 || info.size > agySessionExportCapabilities.maxSourceBytes) {
          throw new Error('capacity-exceeded: session export byte budget')
        }
        if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
        if (this.readings.size >= agySessionExportCapabilities.maxOpenExports) {
          throw new Error('capacity-exceeded: too many session exports')
        }
        const summary = await lookupAgySessionSummary(canonicalRoot, sessionId)
        const headerEnvelope: Record<string, unknown> = {
          type: AGY_EXPORT_HEADER_TYPE,
          schemaVersion: 1,
          sessionId,
          ...(summary?.cwd ? { cwd: summary.cwd } : {}),
          ...(summary?.title ? { title: summary.title } : {}),
          ...(summary?.createdAt ? { createdAt: summary.createdAt } : {}),
          ...(summary && summary.updatedAtMs > 0 ? { updatedAt: new Date(summary.updatedAtMs).toISOString() } : {}),
        }
        const headerBytes = Buffer.from(`${JSON.stringify(headerEnvelope)}\n`, 'utf8')
        const totalSize = headerBytes.length + info.size
        if (totalSize > agySessionExportCapabilities.maxSourceBytes) {
          throw new Error('capacity-exceeded: session export byte budget')
        }
        const handle = randomUUID()
        this.readings.set(handle, {
          owner,
          sessionId,
          expectedCheckpoint: command.expectedCheckpoint as string | undefined,
          file,
          headerBytes,
          fileSize: info.size,
          totalSize,
          mtime: info.mtimeMs,
          offset: 0,
          expires: this.clock.now() + agySessionExportCapabilities.handleLifetimeMs,
          hash: createHash('sha256'),
          validator: createValidator(),
          decoder: new TextDecoder('utf-8', { fatal: true }),
          busy: false,
        })
        this.scheduleExpiry()
        return { handle, mode: 'full-stream' as const, maxChunkBytes: agySessionExportCapabilities.maxChunkBytes }
      } catch (error) {
        await file.close()
        throw error
      }
    }

    const id = command.handle
    if (typeof id !== 'string') throw new Error('Invalid session export handle')
    const r = this.readings.get(id)
    if (!r && command.action === 'session.export.close') return { closed: true }
    if (!r || r.owner !== owner) throw new Error('source-checkpoint-unavailable: export handle expired or belongs to another caller')
    if (command.action === 'session.export.close') {
      try { await this.retire(id, r) } finally { this.scheduleExpiry() }
      return { closed: true }
    }
    this.active(id, r)
    if (r.busy) throw new Error('Session export read already in progress')
    if (!Number.isSafeInteger(command.offset) || (command.offset as number) < 0) throw new Error('Invalid session export offset')
    if (r.last?.offset === command.offset) return r.last
    if (r.offset !== command.offset || !r.file) throw new Error('Invalid session export offset')
    r.busy = true
    try {
      const toRead = Math.min(agySessionExportCapabilities.maxChunkBytes, r.totalSize - r.offset)
      const buffer = Buffer.allocUnsafe(toRead)
      let filled = 0
      if (r.offset < r.headerBytes.length) {
        const headerCount = Math.min(toRead, r.headerBytes.length - r.offset)
        r.headerBytes.copy(buffer, 0, r.offset, r.offset + headerCount)
        filled += headerCount
      }
      if (filled < toRead) {
        const fileOffset = (r.offset + filled) - r.headerBytes.length
        const needFromFile = toRead - filled
        const { bytesRead } = await r.file.read(buffer, filled, needFromFile, fileOffset)
        this.active(id, r)
        if (bytesRead !== needFromFile) throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
        filled += bytesRead
      }
      const done = r.offset + filled === r.totalSize
      feedValidator(r.validator, r.decoder.decode(buffer, { stream: !done }), done)
      r.hash.update(buffer)
      const page: SessionExportPage = { offset: r.offset, nextOffset: r.offset + filled, data: buffer.toString('base64'), done }
      if (done) {
        const info = await r.file.stat()
        this.active(id, r)
        if (info.size !== r.fileSize || info.mtimeMs !== r.mtime) {
          throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
        }
        if (r.validator.bodyLineCount < 1) {
          throw new Error('unsupported-format: Antigravity CLI transcript is empty')
        }
        const digest = r.hash.digest('hex')
        const checkpoint = digest.slice(0, 32)
        if (r.expectedCheckpoint && r.expectedCheckpoint !== checkpoint) {
          throw new Error('source-checkpoint-unavailable: Antigravity CLI transcript checkpoint changed')
        }
        page.metadata = {
          format: AGY_SNAPSHOT_FORMAT,
          schemaVersion: 1,
          sessionId: r.sessionId,
          checkpoint,
          sha256: digest,
          bytes: r.totalSize,
          turnCounter: r.validator.userTurns,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        }
        await this.closeFile(r)
      }
      this.active(id, r)
      r.offset = page.nextOffset
      r.last = page
      r.expires = this.clock.now() + agySessionExportCapabilities.handleLifetimeMs
      return page
    } catch (error) {
      try { await this.retire(id, r) } catch (cleanup) { throw new AggregateError([error, cleanup], 'Antigravity CLI session export read and cleanup failed') }
      throw error
    } finally {
      r.busy = false
      this.scheduleExpiry()
    }
  }
}
