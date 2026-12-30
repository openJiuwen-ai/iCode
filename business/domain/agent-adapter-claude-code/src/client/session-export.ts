// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash, randomUUID, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionExportMetadata, SessionExportPage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { isClaudeSessionUuid } from './native-sessions.js'
import { isClaudeUserPromptEntry } from './session-snapshot.js'

export const claudeSessionExportCapabilities = {
  contractVersion: 1,
  modes: ['full-stream'],
  since: false,
  nativeImport: true,
  format: 'claude-session-jsonl',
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

interface JsonlExportValidator {
  remainder: string
  sessionId?: string
  userTurns: number
  assistantMessageIds: Set<string>
  anonymousAssistantCount: number
  lineCount: number
}

function createValidator(): JsonlExportValidator {
  return {
    remainder: '',
    userTurns: 0,
    assistantMessageIds: new Set(),
    anonymousAssistantCount: 0,
    lineCount: 0,
  }
}

function feedValidator(state: JsonlExportValidator, text: string, final: boolean): void {
  const combined = state.remainder + text
  const parts = combined.split('\n')
  state.remainder = final ? '' : (parts.pop() ?? '')
  for (const rawLine of parts) {
    const line = rawLine.trim()
    if (!line) continue
    state.lineCount += 1
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      throw new Error('unsupported-format: invalid Claude session JSONL line')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('unsupported-format: invalid Claude session JSONL entry')
    }
    const rec = parsed as Record<string, unknown>
    if (typeof rec.sessionId === 'string' && isClaudeSessionUuid(rec.sessionId)) {
      state.sessionId = rec.sessionId
    }
    if (rec.type === 'user' && isClaudeUserPromptEntry(rec)) {
      state.userTurns += 1
    } else if (rec.type === 'assistant') {
      const msg = rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
        ? rec.message as Record<string, unknown>
        : undefined
      const msgId = typeof msg?.id === 'string' && msg.id ? msg.id : undefined
      if (msgId) state.assistantMessageIds.add(msgId)
      else state.anonymousAssistantCount += 1
    }
  }
  if (final && state.remainder.trim()) {
    const rest = state.remainder.trim()
    state.remainder = ''
    feedValidator(state, rest + '\n', false)
  }
}

async function locateClaudeExportFile(projectsRoot: string, sessionId: string): Promise<string | undefined> {
  let dirs
  try {
    dirs = await readdir(projectsRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let scanned = 0
  for (const dir of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    if (dir.name.startsWith('.')) continue
    if (dir.isSymbolicLink() || !dir.isDirectory()) continue
    if (++scanned > 500) break
    const candidate = join(projectsRoot, dir.name, `${sessionId}.jsonl`)
    try {
      const info = await lstat(candidate)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error('permission-denied: unsafe Claude session file')
      }
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
  return undefined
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

const defaultScheduler: ExportScheduler = {
  now: () => Date.now(),
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

export class ClaudeSessionExports {
  private readonly readings = new Map<string, Reading>()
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
    if (errors.length) throw new AggregateError(errors, 'Claude session export cleanup failed')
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
    if (this.expiryFailure) {
      throw new Error('Claude session export expiry cleanup failed', { cause: this.expiryFailure })
    }
  }

  private active(id: string, item: Reading): void {
    if (this.stopped || item.retired || this.readings.get(id) !== item || item.expires <= this.clock.now()) {
      throw new Error('source-checkpoint-unavailable: export handle expired or was closed')
    }
  }

  async call(
    owner: string,
    projectsRoot: string,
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
      return claudeSessionExportCapabilities
    }

    if (command.action === 'session.export.open') {
      if (command.mode !== 'full-stream') {
        throw new Error('unsupported-capability: only the declared full-stream export mode is available')
      }
      const expected = command.expectedOwner as { adapterId?: unknown; instanceId?: unknown; environment?: unknown } | undefined
      if (
        !expected
        || Object.keys(expected).sort().join(',') !== 'adapterId,environment,instanceId'
        || expected.adapterId !== 'claude-code'
        || expected.environment !== 'local'
        || typeof expected.instanceId !== 'string'
        || !expected.instanceId
        || !nativeOwner
        || expected.adapterId !== nativeOwner.adapterId
        || expected.instanceId !== nativeOwner.instanceId
        || expected.environment !== nativeOwner.environment
      ) {
        throw new Error('source-owner-changed: selected Claude Code instance differs from the captured source')
      }
      const sessionId = command.sessionId
      if (
        !isClaudeSessionUuid(sessionId)
        || (command.expectedCheckpoint !== undefined
          && (typeof command.expectedCheckpoint !== 'string' || !command.expectedCheckpoint || command.expectedCheckpoint.length > 256))
      ) {
        throw new Error('Invalid session export identity')
      }
      if (this.readings.size >= claudeSessionExportCapabilities.maxOpenExports) {
        throw new Error('capacity-exceeded: too many session exports')
      }
      let rootInfo
      try {
        rootInfo = await lstat(projectsRoot)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('source-session-unavailable: Claude session file not found')
        }
        throw error
      }
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
        throw new Error('permission-denied: symbolic Claude projects root')
      }
      const canonicalRoot = await realpath(projectsRoot)
      await assertOwnedPathPermissions(canonicalRoot)

      const sessionPath = await locateClaudeExportFile(canonicalRoot, sessionId)
      if (!sessionPath) {
        throw new Error('source-session-unavailable: Claude session file not found')
      }
      await assertOwnedPathPermissions(dirname(sessionPath))
      const file = await open(sessionPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await file.stat()
        if (!info.isFile()) throw new Error('permission-denied: unsafe Claude session file')
        const source = await lstat(sessionPath)
        if (
          source.isSymbolicLink()
          || source.dev !== info.dev
          || source.ino !== info.ino
          || source.size !== info.size
          || source.mtimeMs !== info.mtimeMs
          || source.ctimeMs !== info.ctimeMs
        ) {
          throw new Error('source-checkpoint-unavailable: session path differs from its open file')
        }
        await assertOwnedPathPermissions(sessionPath)
        if (info.size < 1 || info.size > claudeSessionExportCapabilities.maxSourceBytes) {
          throw new Error('capacity-exceeded: session export byte budget')
        }
        if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
        if (this.readings.size >= claudeSessionExportCapabilities.maxOpenExports) {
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
          expires: this.clock.now() + claudeSessionExportCapabilities.handleLifetimeMs,
          hash: createHash('sha256'),
          validator: createValidator(),
          decoder: new TextDecoder('utf-8', { fatal: true }),
          busy: false,
        })
        this.scheduleExpiry()
        return {
          handle,
          mode: 'full-stream' as const,
          maxChunkBytes: claudeSessionExportCapabilities.maxChunkBytes,
        }
      } catch (error) {
        await file.close()
        throw error
      }
    }

    const id = command.handle
    if (typeof id !== 'string') throw new Error('Invalid session export handle')
    const reading = this.readings.get(id)
    if (!reading && command.action === 'session.export.close') return { closed: true }
    if (!reading || reading.owner !== owner) {
      throw new Error('source-checkpoint-unavailable: export handle expired or belongs to another caller')
    }
    if (command.action === 'session.export.close') {
      try {
        await this.retire(id, reading)
      } finally {
        this.scheduleExpiry()
      }
      return { closed: true }
    }

    this.active(id, reading)
    if (reading.busy) throw new Error('Session export read already in progress')
    if (!Number.isSafeInteger(command.offset) || (command.offset as number) < 0) {
      throw new Error('Invalid session export offset')
    }
    if (reading.last?.offset === command.offset) return reading.last
    if (reading.offset !== command.offset || !reading.file) {
      throw new Error('Invalid session export offset')
    }

    reading.busy = true
    try {
      const buffer = Buffer.alloc(Math.min(claudeSessionExportCapabilities.maxChunkBytes, reading.size - reading.offset))
      const { bytesRead } = await reading.file.read(buffer, 0, buffer.length, reading.offset)
      this.active(id, reading)
      if (bytesRead !== buffer.length) {
        throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
      }
      const done = reading.offset + bytesRead === reading.size
      feedValidator(reading.validator, reading.decoder.decode(buffer, { stream: !done }), done)
      reading.hash.update(buffer)
      const page: SessionExportPage = {
        offset: reading.offset,
        nextOffset: reading.offset + bytesRead,
        data: buffer.toString('base64'),
        done,
      }

      if (done) {
        const info = await reading.file.stat()
        this.active(id, reading)
        if (info.size !== reading.size || info.mtimeMs !== reading.mtime) {
          throw new Error('source-checkpoint-unavailable: saved snapshot was modified in place')
        }
        if (reading.validator.lineCount < 1) {
          throw new Error('unsupported-format: empty Claude session JSONL')
        }
        if (
          reading.validator.sessionId
          && reading.validator.sessionId.toLowerCase() !== reading.sessionId.toLowerCase()
        ) {
          throw new Error('unsupported-format: Claude session JSONL sessionId mismatch')
        }
        const digest = reading.hash.digest('hex')
        const checkpoint = digest.slice(0, 32)
        if (reading.expectedCheckpoint && reading.expectedCheckpoint !== checkpoint) {
          throw new Error('source-checkpoint-unavailable: Claude session checkpoint changed')
        }
        const turnCounter = reading.validator.userTurns > 0
          ? reading.validator.userTurns
          : (reading.validator.assistantMessageIds.size + reading.validator.anonymousAssistantCount)
        const metadata: SessionExportMetadata = {
          format: 'claude-session-jsonl',
          schemaVersion: 1,
          sessionId: reading.sessionId,
          checkpoint,
          sha256: digest,
          bytes: reading.size,
          turnCounter,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        }
        page.metadata = metadata
        await this.closeFile(reading)
      }

      this.active(id, reading)
      reading.offset = page.nextOffset
      reading.last = page
      reading.expires = this.clock.now() + claudeSessionExportCapabilities.handleLifetimeMs
      return page
    } catch (error) {
      try {
        await this.retire(id, reading)
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Claude session export read and cleanup failed')
      }
      throw error
    } finally {
      reading.busy = false
      this.scheduleExpiry()
    }
  }
}
