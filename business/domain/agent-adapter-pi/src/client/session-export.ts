// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionExportMetadata, SessionExportPage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { locatePiSessionFile } from './session-locator.js'

export const piSessionExportCapabilities = {
  contractVersion: 1 as const,
  modes: ['full-stream'] as const,
  since: false,
  nativeImport: false,
  format: 'pi-session-jsonl',
  schemaVersion: 3,
  schemaVersions: [3] as const,
  maxChunkBytes: 262_144,
  maxSourceBytes: 536_870_912,
  maxOpenExports: 4,
  handleLifetimeMs: 300_000,
  completeness: 'saved-native-state' as const,
  history: 'current-saved-branch' as const,
  finality: 'saved-checkpoint-only' as const,
}

interface PiJsonlValidator {
  remainder: string
  headerSeen: boolean
  sessionId?: string
  turnCounter: number
}

function createValidator(): PiJsonlValidator {
  return { remainder: '', headerSeen: false, turnCounter: 0 }
}

function feedValidator(state: PiJsonlValidator, text: string, final: boolean): void {
  const combined = state.remainder + text
  const parts = combined.split('\n')
  state.remainder = final ? '' : (parts.pop() ?? '')
  for (const rawLine of parts) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      throw new Error('unsupported-format: invalid Pi session JSONL line')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('unsupported-format: invalid Pi session JSONL entry')
    }
    const rec = parsed as Record<string, unknown>
    if (!state.headerSeen) {
      state.headerSeen = true
      if (rec.type !== 'session' || rec.version !== 3 || typeof rec.id !== 'string' || !rec.id) {
        throw new Error('unsupported-format: Pi session JSONL v3 header required')
      }
      state.sessionId = rec.id
      continue
    }
    if (rec.type === 'message' && rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)) {
      const msg = rec.message as Record<string, unknown>
      if (msg.role === 'user') state.turnCounter++
    }
  }
  if (final && state.remainder.trim()) {
    const rest = state.remainder.trim()
    state.remainder = ''
    feedValidator(state, `${rest}\n`, false)
  }
}

interface Reading {
  owner: string
  sessionId: string
  expectedCheckpoint?: string
  file?: FileHandle
  size: number
  mtime: number
  offset: number
  expires: number
  hash: Hash
  validator: PiJsonlValidator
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

const defaultScheduler: ExportScheduler = {
  now: () => Date.now(),
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

export class PiSessionExports {
  private readings = new Map<string, Reading>()
  private stopped = false
  private cancelExpiry?: () => void
  private expiryFailure?: unknown

  constructor(private readonly clock: ExportScheduler = defaultScheduler) {}

  async close(): Promise<void> {
    this.stopped = true
    this.cancelExpiry?.()
    this.cancelExpiry = undefined
    const results = await Promise.allSettled([...this.readings].map(([id, item]) => this.retire(id, item)))
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (this.expiryFailure && !errors.includes(this.expiryFailure)) errors.push(this.expiryFailure)
    if (errors.length) throw new AggregateError(errors, 'Pi session export cleanup failed')
  }

  private closeFile(item: Reading): Promise<void> {
    item.fileClosing ??= item.file ? item.file.close().then(() => { item.file = undefined }) : Promise.resolve()
    return item.fileClosing
  }

  private retire(id: string, item: Reading): Promise<void> {
    item.retired = true
    item.closing ??= this.closeFile(item).then(() => {
      if (this.readings.get(id) === item) this.readings.delete(id)
    })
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
      await Promise.all(
        [...this.readings]
          .filter(([, item]) => item.retired || item.expires <= this.clock.now())
          .map(([id, item]) => this.retire(id, item)),
      )
    } finally {
      this.scheduleExpiry()
    }
    if (this.expiryFailure) throw new Error('Pi session export expiry cleanup failed', { cause: this.expiryFailure })
  }

  private active(id: string, item: Reading): void {
    if (this.stopped || item.retired || this.readings.get(id) !== item || item.expires <= this.clock.now()) {
      throw new Error('source-checkpoint-unavailable: export handle expired or was closed')
    }
  }

  async call(
    owner: string,
    sessionsRoot: string,
    command: Record<string, unknown>,
    nativeOwner?: SessionOwner,
  ): Promise<unknown> {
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
      if (!nativeOwner) throw new Error('source-owner-changed: Pi native owner is required')
      return {
        ...piSessionExportCapabilities,
        source: { nativeOwner, sessionsRoot },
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
        || expected.adapterId !== 'pi'
        || expected.environment !== 'local'
        || typeof expected.instanceId !== 'string'
        || !expected.instanceId
        || !nativeOwner
        || expected.adapterId !== nativeOwner.adapterId
        || expected.instanceId !== nativeOwner.instanceId
        || expected.environment !== nativeOwner.environment
      ) {
        throw new Error('source-owner-changed: selected Pi instance differs from the captured source')
      }
      const sessionId = command.sessionId
      if (
        typeof sessionId !== 'string'
        || !sessionId
        || sessionId.length > 256
        || (command.expectedCheckpoint !== undefined && (typeof command.expectedCheckpoint !== 'string' || !command.expectedCheckpoint || command.expectedCheckpoint.length > 256))
      ) {
        throw new Error('Invalid session export identity')
      }
      if (this.readings.size >= piSessionExportCapabilities.maxOpenExports) {
        throw new Error('capacity-exceeded: too many session exports')
      }
      if ((await lstat(sessionsRoot)).isSymbolicLink()) {
        throw new Error('permission-denied: symbolic Pi session root')
      }
      const canonical = await realpath(sessionsRoot)
      await assertOwnedPathPermissions(canonical)
      const sessionPath = await locatePiSessionFile(canonical, sessionId)
      if (!sessionPath) {
        throw new Error('source-session-unavailable: Pi session file not found')
      }
      await assertOwnedPathPermissions(dirname(sessionPath))
      const file = await open(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await file.stat()
        if (!info.isFile()) throw new Error('permission-denied: unsafe Pi session file')
        const source = await lstat(sessionPath)
        if (
          source.isSymbolicLink()
          || source.dev !== info.dev
          || source.ino !== info.ino
          || source.size !== info.size
          || source.mtimeMs !== info.mtimeMs
          || source.ctimeMs !== info.ctimeMs
        ) {
          throw new Error('source-checkpoint-unavailable: Pi session path differs from its open file')
        }
        await assertOwnedPathPermissions(sessionPath)
        if (info.size < 1 || info.size > piSessionExportCapabilities.maxSourceBytes) {
          throw new Error('capacity-exceeded: session export byte budget')
        }
        if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
        if (this.readings.size >= piSessionExportCapabilities.maxOpenExports) {
          throw new Error('capacity-exceeded: too many session exports')
        }
        const handle = randomUUID()
        this.readings.set(handle, {
          owner,
          sessionId,
          expectedCheckpoint: command.expectedCheckpoint as string | undefined,
          file,
          size: info.size,
          mtime: info.mtimeMs,
          offset: 0,
          expires: this.clock.now() + piSessionExportCapabilities.handleLifetimeMs,
          hash: createHash('sha256'),
          validator: createValidator(),
          decoder: new TextDecoder('utf-8', { fatal: true }),
          busy: false,
        })
        this.scheduleExpiry()
        return { handle, mode: 'full-stream', maxChunkBytes: piSessionExportCapabilities.maxChunkBytes }
      } catch (error) {
        await file.close()
        throw error
      }
    }

    const id = command.handle
    if (typeof id !== 'string') throw new Error('Invalid session export handle')
    const r = this.readings.get(id)
    if (!r && command.action === 'session.export.close') return { closed: true }
    if (!r || r.owner !== owner) {
      throw new Error('source-checkpoint-unavailable: export handle expired or belongs to another caller')
    }
    if (command.action === 'session.export.close') {
      try {
        await this.retire(id, r)
      } finally {
        this.scheduleExpiry()
      }
      return { closed: true }
    }

    this.active(id, r)
    if (r.busy) throw new Error('Session export read already in progress')
    if (!Number.isSafeInteger(command.offset) || (command.offset as number) < 0) {
      throw new Error('Invalid session export offset')
    }
    if (r.last?.offset === command.offset) return r.last
    if (r.offset !== command.offset || !r.file) throw new Error('Invalid session export offset')

    r.busy = true
    try {
      const buffer = Buffer.alloc(Math.min(piSessionExportCapabilities.maxChunkBytes, r.size - r.offset))
      const { bytesRead } = await r.file.read(buffer, 0, buffer.length, r.offset)
      this.active(id, r)
      if (bytesRead !== buffer.length) {
        throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
      }
      const done = r.offset + bytesRead === r.size
      feedValidator(r.validator, r.decoder.decode(buffer, { stream: !done }), done)
      r.hash.update(buffer)
      const page: SessionExportPage = {
        offset: r.offset,
        nextOffset: r.offset + bytesRead,
        data: buffer.toString('base64'),
        done,
      }
      if (done) {
        const info = await r.file.stat()
        this.active(id, r)
        if (info.size !== r.size || info.mtimeMs !== r.mtime) {
          throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
        }
        if (!r.validator.sessionId || r.validator.sessionId.toLowerCase() !== r.sessionId.toLowerCase()) {
          throw new Error('unsupported-format: Pi session header id mismatch')
        }
        const digest = r.hash.digest('hex')
        const checkpoint = digest.slice(0, 32)
        if (r.expectedCheckpoint && r.expectedCheckpoint !== checkpoint) {
          throw new Error('source-checkpoint-unavailable: Pi session checkpoint changed')
        }
        const metadata: SessionExportMetadata = {
          format: 'pi-session-jsonl',
          schemaVersion: 3,
          sessionId: r.sessionId,
          checkpoint,
          sha256: digest,
          bytes: r.size,
          turnCounter: r.validator.turnCounter,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        }
        page.metadata = metadata
        await this.closeFile(r)
      }
      this.active(id, r)
      r.offset = page.nextOffset
      r.last = page
      r.expires = this.clock.now() + piSessionExportCapabilities.handleLifetimeMs
      return page
    } catch (error) {
      try {
        await this.retire(id, r)
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Pi session export read and cleanup failed')
      }
      throw error
    } finally {
      r.busy = false
      this.scheduleExpiry()
    }
  }
}
