// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionExportMetadata, SessionExportPage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import type { OpenCodeNativeSessions } from './native-sessions.js'
import { countOpenCodeTurns, OPENCODE_SESSION_MAX_BYTES, unwrapOpenCodeExportPayload } from './session-snapshot.js'
import { isOpenCodeSessionId } from './work-launch.js'

export const openCodeSessionExportCapabilities = {
  contractVersion: 1,
  modes: ['full-stream'],
  since: false,
  nativeImport: true,
  format: 'opencode-session-json',
  schemaVersion: 1,
  schemaVersions: [1],
  maxChunkBytes: 262144,
  maxSourceBytes: OPENCODE_SESSION_MAX_BYTES,
  maxOpenExports: 4,
  handleLifetimeMs: 300000,
  completeness: 'saved-native-state',
  history: 'current-saved-branch',
  finality: 'saved-checkpoint-only',
} as const

interface CachedReading {
  owner: string
  sessionId: string
  bytes?: Buffer
  size: number
  sha256: string
  checkpoint: string
  turnCounter: number
  offset: number
  expires: number
  last?: SessionExportPage
  retired?: true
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

export class OpenCodeSessionExports {
  private readonly readings = new Map<string, CachedReading>()
  private stopped = false
  private cancelExpiry?: () => void

  constructor(private readonly clock: ExportScheduler = defaultScheduler) {}

  async close(): Promise<void> {
    this.stopped = true
    this.cancelExpiry?.()
    this.cancelExpiry = undefined
    for (const [id, item] of this.readings) {
      item.retired = true
      item.bytes = undefined
      this.readings.delete(id)
    }
  }

  private retire(id: string, item: CachedReading): void {
    item.retired = true
    item.bytes = undefined
    if (this.readings.get(id) === item) this.readings.delete(id)
  }

  private scheduleExpiry(): void {
    this.cancelExpiry?.()
    this.cancelExpiry = undefined
    if (this.stopped) return
    const expires = Math.min(...[...this.readings.values()].filter(item => !item.retired).map(item => item.expires))
    if (Number.isFinite(expires)) {
      this.cancelExpiry = this.clock.schedule(() => {
        this.cancelExpiry = undefined
        this.reap()
      }, Math.max(1, expires - this.clock.now()))
    }
  }

  private reap(): void {
    for (const [id, item] of this.readings) {
      if (item.retired || item.expires <= this.clock.now()) {
        this.retire(id, item)
      }
    }
    this.scheduleExpiry()
  }

  private active(id: string, item: CachedReading): void {
    if (this.stopped || item.retired || this.readings.get(id) !== item || item.expires <= this.clock.now()) {
      throw new Error('source-checkpoint-unavailable: export handle expired or was closed')
    }
  }

  async call(
    owner: string,
    command: Record<string, unknown>,
    options?: {
      nativeOwner?: SessionOwner
      getService?: () => OpenCodeNativeSessions
    },
  ) {
    if (this.stopped) {
      if (command.action === 'session.export.close' && !this.readings.size) return { closed: true }
      throw new Error('source-checkpoint-unavailable: session exporter is stopping')
    }
    this.reap()

    const fields = command.action === 'session.export.capabilities' ? ['action']
      : command.action === 'session.export.open' ? ['action', 'sessionId', 'mode', 'expectedCheckpoint', 'expectedOwner']
      : command.action === 'session.export.read' ? ['action', 'handle', 'offset']
      : command.action === 'session.export.close' ? ['action', 'handle'] : []
    if (!fields.length || Object.keys(command).some(key => !fields.includes(key))) {
      throw new Error('Invalid session export command')
    }

    if (command.action === 'session.export.capabilities') {
      return openCodeSessionExportCapabilities
    }

    if (command.action === 'session.export.open') {
      if (command.mode !== 'full-stream') {
        throw new Error('unsupported-capability: only the declared full-stream export mode is available')
      }
      const expected = command.expectedOwner as { adapterId?: unknown; instanceId?: unknown; environment?: unknown } | undefined
      const nativeOwner = options?.nativeOwner
      if (
        !expected
        || Object.keys(expected).sort().join(',') !== 'adapterId,environment,instanceId'
        || expected.adapterId !== 'opencode'
        || expected.environment !== 'local'
        || typeof expected.instanceId !== 'string'
        || !expected.instanceId
        || !nativeOwner
        || expected.adapterId !== nativeOwner.adapterId
        || expected.instanceId !== nativeOwner.instanceId
        || expected.environment !== nativeOwner.environment
      ) {
        throw new Error('source-owner-changed: selected OpenCode instance differs from the captured source')
      }
      const sessionId = command.sessionId
      if (
        !isOpenCodeSessionId(sessionId)
        || (command.expectedCheckpoint !== undefined
          && (typeof command.expectedCheckpoint !== 'string' || !command.expectedCheckpoint || command.expectedCheckpoint.length > 256))
      ) {
        throw new Error('Invalid session export identity')
      }
      if (this.readings.size >= openCodeSessionExportCapabilities.maxOpenExports) {
        throw new Error('capacity-exceeded: too many session exports')
      }
      const service = options?.getService?.()
      if (!service) {
        throw new Error('OpenCode native server is unavailable for session export')
      }

      let rawExport: unknown
      try {
        rawExport = await service.httpJson(`/api/experimental/session/${encodeURIComponent(sessionId)}/export`, {
          maxResponseBytes: openCodeSessionExportCapabilities.maxSourceBytes,
        })
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          throw new Error('source-session-unavailable: OpenCode session not found')
        }
        throw error
      }

      const unwrapped = unwrapOpenCodeExportPayload(rawExport)
      if (unwrapped.info.id !== sessionId) {
        throw new Error('unsupported-format: OpenCode export info.id mismatch')
      }
      const canonicalBytes = Buffer.from(JSON.stringify({ info: unwrapped.info, messages: unwrapped.messages }), 'utf8')
      if (canonicalBytes.byteLength < 1 || canonicalBytes.byteLength > openCodeSessionExportCapabilities.maxSourceBytes) {
        throw new Error('capacity-exceeded: session export byte budget')
      }
      const sha256 = createHash('sha256').update(canonicalBytes).digest('hex')
      const checkpoint = sha256.slice(0, 32)
      if (command.expectedCheckpoint && command.expectedCheckpoint !== checkpoint) {
        throw new Error('source-checkpoint-unavailable: OpenCode session checkpoint changed')
      }
      if (this.stopped) throw new Error('source-checkpoint-unavailable: session exporter is stopping')
      if (this.readings.size >= openCodeSessionExportCapabilities.maxOpenExports) {
        throw new Error('capacity-exceeded: too many session exports')
      }

      const handle = randomUUID()
      this.readings.set(handle, {
        owner,
        sessionId,
        bytes: canonicalBytes,
        size: canonicalBytes.byteLength,
        sha256,
        checkpoint,
        turnCounter: countOpenCodeTurns(unwrapped.messages),
        offset: 0,
        expires: this.clock.now() + openCodeSessionExportCapabilities.handleLifetimeMs,
      })
      this.scheduleExpiry()
      return {
        handle,
        mode: 'full-stream' as const,
        maxChunkBytes: openCodeSessionExportCapabilities.maxChunkBytes,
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
      this.retire(id, reading)
      this.scheduleExpiry()
      return { closed: true }
    }

    this.active(id, reading)
    if (!Number.isSafeInteger(command.offset) || (command.offset as number) < 0) {
      throw new Error('Invalid session export offset')
    }
    if (reading.last?.offset === command.offset) return reading.last
    if (reading.offset !== command.offset || !reading.bytes) {
      throw new Error('Invalid session export offset')
    }

    const end = Math.min(reading.size, reading.offset + openCodeSessionExportCapabilities.maxChunkBytes)
    const slice = reading.bytes.subarray(reading.offset, end)
    const done = end === reading.size
    const page: SessionExportPage = {
      offset: reading.offset,
      nextOffset: end,
      data: slice.toString('base64'),
      done,
    }
    if (done) {
      const metadata: SessionExportMetadata = {
        format: 'opencode-session-json',
        schemaVersion: 1,
        sessionId: reading.sessionId,
        checkpoint: reading.checkpoint,
        sha256: reading.sha256,
        bytes: reading.size,
        turnCounter: reading.turnCounter,
        completeness: 'saved-native-state',
        history: 'current-saved-branch',
      }
      page.metadata = metadata
      reading.bytes = undefined
    }
    reading.offset = end
    reading.last = page
    reading.expires = this.clock.now() + openCodeSessionExportCapabilities.handleLifetimeMs
    this.scheduleExpiry()
    return page
  }
}
