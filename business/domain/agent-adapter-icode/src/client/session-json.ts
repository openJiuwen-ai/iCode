// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { SessionSnapshotInspectResult, SessionSnapshotMessage, SessionSnapshotReadMessagesResult, SessionSnapshotVerifyExpected, SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'

type Path = Array<string | number>
type Frame = { kind: 'object' | 'array'; path: Path; phase: 'key' | 'colon' | 'value' | 'comma'; key?: string; count: number; keys: Set<string>; empty: boolean; start: number; byteStart: number }
function fail(message = 'invalid or unsupported iCode session JSON'): never { throw new Error(`unsupported-format: ${message}`) }
const contentTypes = new Set(['text', 'text_reasoning', 'function_call', 'function_result', 'usage', 'error', 'data'])
const usageKeys = ['total_session_tokens', 'total_session_input_tokens', 'total_session_output_tokens', 'total_session_cache_hit_tokens']
const utf8CharBytes = (code: number) => code < 128 ? 1 : code < 2048 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : code >= 0xdc00 && code <= 0xdfff ? 0 : 3
const trimmedMetaTitle = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 256) : undefined
}
const normalizeIcodeTitle = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized ? normalized.slice(0, 256) : undefined
}
const decodeOverflowStringPrefix = (raw: string): string =>
  JSON.parse(raw.replace(/((?:^|[^\\])(?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?$/, '$1') + '"') as string

export class SessionJson {
  constructor(
    private readonly requireCompleteContent = true,
    private readonly messageTailLimit = 0,
    private readonly collectMessageRanges = false,
    private readonly softCompatibility = false,
  ) {}
  private frames: Frame[] = []
  private root = false
  private lex?: { kind: 'string' | 'primitive'; raw: string; overflow: boolean; escaped: boolean; unicode: number; path: Path; key: boolean; start: number }
  readonly values = new Map<string, unknown>()
  readonly ranges = new Map<string, { start: number; end: number; count: number }>()
  readonly messageRanges: Array<{ start: number; end: number; compressed: boolean }> = []
  readonly trajectoryBaseline: { turnCount: number; maxTurnNumber: number; maxStartedSequence: number | null } = { turnCount: 0, maxTurnNumber: 0, maxStartedSequence: null }
  trajectoryBaselineValid = true
  trajectoryError?: string
  private invalidTrajectory(reason: string) { this.trajectoryBaselineValid = false; this.trajectoryError ??= reason }
  readonly messageTail: Array<{ start: number; end: number }> = []
  private messageTailSize = 0
  private offset = 0
  private byteOffset = 0
  private activeMessage?: { compressed: boolean; role?: string; firstText?: string; activeContent?: { type?: string; text?: string } }
  private firstCompressedUserTitle?: string
  private firstLiveUserTitle?: string
  incompatibilityReason?: string
  firstUserTitle(): string | undefined {
    return this.firstCompressedUserTitle ?? this.firstLiveUserTitle
  }
  private unsupported(reason: string) {
    this.incompatibilityReason ??= reason
    if (!this.softCompatibility) fail(reason)
  }
  private range(path: Path, start: number, end: number, count: number) {
    const key = path.join('.')
    if (key === 'meta' || path[0] === 'state' && path.length === 2) this.ranges.set(key, { start, end, count })
    if (this.messageTailLimit && path[0] === 'state' && path[1] === 'messages' && path.length === 3) {
      this.messageTail.push({ start, end }); this.messageTailSize += end - start
      while (this.messageTailSize > this.messageTailLimit || this.messageTail.length > 128) { const removed = this.messageTail.shift()!; this.messageTailSize -= removed.end - removed.start }
    }
  }
  private containers = new Set<string>()
  hasCoreContainers() {
    return ['meta', 'state', 'state.messages', 'state.compressed_msgs'].every(key => this.containers.has(key))
  }
  private path(): Path { const parent = this.frames.at(-1); return parent ? [...parent.path, parent.kind === 'array' ? parent.count : parent.key!] : [] }
  private expectingValue() { const p = this.frames.at(-1); if (p ? p.phase !== 'value' : this.root) fail() }
  private accepted() { const p = this.frames.at(-1); if (p) { p.phase = 'comma'; p.count++; p.empty = false } else this.root = true }
  private scalar(path: Path, value: unknown) {
    const key = path.join('.')
    if (['meta.schema_version', 'meta.session_id', 'meta.kind', 'meta.agent_profile', 'meta.model_profile_id', 'meta.primary_cwd', 'meta.title', 'meta.custom_title', 'meta.generated_title', 'session_checkpoint_id', 'state.turn_counter', 'state.last_words_catalog_pointer_record_count', ...usageKeys.map(k => `state.${k}`)].includes(key)) this.values.set(key, value)
    if (this.activeMessage) {
      const msgDepth = this.activeMessage.compressed ? 5 : 3
      if (path.length === msgDepth + 1 && path.at(-1) === 'role' && typeof value === 'string') {
        this.activeMessage.role = value
      } else if (this.activeMessage.activeContent && path.length === msgDepth + 3) {
        if (path.at(-1) === 'type' && typeof value === 'string') this.activeMessage.activeContent.type = value
        else if (path.at(-1) === 'text') this.activeMessage.activeContent.text = normalizeIcodeTitle(value)
      }
    }
    if (path[0] === 'state' && path[1] === 'chrys_trajectory') {
      if (path.length <= 4) this.invalidTrajectory('chrys_trajectory requires a turn registry')
      if (path.length === 5 && ['turns', 'turn_log'].includes(String(path[2]))) {
        if (path[4] === 'started_sequence') {
          if (!Number.isSafeInteger(value) || (value as number) < 0) this.invalidTrajectory('started_sequence must be a non-negative safe integer when present')
          else this.trajectoryBaseline.maxStartedSequence = Math.max(this.trajectoryBaseline.maxStartedSequence ?? 0, value as number)
        }
        if (path[2] === 'turn_log' && path[4] === 'turn_number') {
          if (!Number.isSafeInteger(value) || Number(value) < 0) this.invalidTrajectory('turn_number must be a non-negative safe integer')
          else this.trajectoryBaseline.maxTurnNumber = Math.max(this.trajectoryBaseline.maxTurnNumber, Number(value))
        }
        if (path[4] === 'turn_id' && (typeof value !== 'string' || !value || value.length > 512)) this.invalidTrajectory('turn_id must be a nonempty bounded string')
      }
    }
    const inMessage = this.requireCompleteContent && path[0] === 'state' && (path[1] === 'messages' || path[1] === 'compressed_msgs')
    if (inMessage && path.at(-1) === 'type' && path.at(-3) === 'messages' && value !== 'message') this.unsupported('invalid native message type')
    if (inMessage && path.at(-1) === 'type' && (path.at(-3) === 'contents' || path.at(-3) === 'inputs' || path.at(-3) === 'outputs' || path.at(-3) === 'items')) {
      if (typeof value !== 'string' || !contentTypes.has(value)) this.unsupported('unsupported required content variant')
    }
    if (inMessage && path.at(-1) === 'uri' && (typeof value !== 'string' || !value.startsWith('data:'))) this.unsupported('external content is not included in the saved snapshot')
    if (this.requireCompleteContent && path[0] === 'state' && path[1] === 'last_words_manifest' && path.at(-1) === 'relative_path' && value !== '') this.unsupported('external context archive attachments are not included in the saved snapshot')
  }
  private endToken(end: number) {
    const token = this.lex!; this.lex = undefined
    if (token.escaped || token.unicode) fail()
    let value: unknown
    if (token.kind === 'primitive') {
      if (!/^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(token.raw)) fail()
      value = JSON.parse(token.raw)
    } else value = token.overflow
      ? token.path.at(-1) === 'uri' && token.raw.startsWith('"data:')
        ? 'data:'
        : this.activeMessage?.activeContent && token.path.at(-1) === 'text' && token.path.length === (this.activeMessage.compressed ? 8 : 6)
          ? decodeOverflowStringPrefix(token.raw)
          : undefined
      : JSON.parse(token.raw + '"')
    if (token.key) {
      const p = this.frames.at(-1)!
      if (typeof value !== 'string' || p.keys.has(value) || p.keys.size >= 100000) fail()
      if (p.path.length === 0 && !['meta', 'state', 'session_checkpoint_id'].includes(value)) this.unsupported('unknown required native state field')
      p.keys.add(value); p.key = value; p.phase = 'colon'
    } else { this.range(token.path, token.start, end, 0); this.scalar(token.path, value); this.accepted() }
  }
  write(text: string) {
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!, t = this.lex
      const charByteStart = this.byteOffset
      if (this.collectMessageRanges) this.byteOffset += utf8CharBytes(c.charCodeAt(0))
      if (t) {
        if (t.kind === 'primitive') {
          if (/[\s,\]}]/.test(c)) { this.endToken(this.offset + i); i--; this.byteOffset = charByteStart; continue }
          if (t.raw.length >= 128) fail()
          t.raw += c; continue
        }
        if (t.unicode) { if (!/[0-9a-fA-F]/.test(c)) fail(); t.unicode-- }
        else if (t.escaped) { if (!/^["\\/bfnrtu]$/.test(c)) fail(); t.escaped = false; if (c === 'u') t.unicode = 4 }
        else if (c === '"') { this.endToken(this.offset + i + 1); continue }
        else if (c === '\\') t.escaped = true
        else if (c.charCodeAt(0) < 32) fail()
        if (t.raw.length < 16384) t.raw += c
        else { t.overflow = true; if (t.key) fail() }
        continue
      }
      if (/\s/.test(c)) { if (!/[ \t\r\n]/.test(c)) fail(); continue }
      const p = this.frames.at(-1)
      if (c === '}' || c === ']') {
        if (!p || p.kind !== (c === '}' ? 'object' : 'array') || !(p.phase === 'comma' || p.empty && p.phase === (p.kind === 'object' ? 'key' : 'value'))) fail()
        if (p.path[0] === 'state' && p.path[1] === 'chrys_trajectory') {
          if (p.path.length <= 3 && p.kind !== (p.path[2] === 'turn_log' ? 'array' : 'object')) this.invalidTrajectory('turns must be an object and turn_log must be an array')
          if (p.path.length === 4 && ['turns', 'turn_log'].includes(String(p.path[2]))) {
            const turn = Number(p.path[3])
            if (p.kind !== 'object' || !/^\d+$/.test(String(p.path[3])) || !Number.isSafeInteger(turn) || turn < 0 || (p.path[2] === 'turns' && !p.keys.has('started_sequence')) || !p.keys.has('turn_id') || (p.path[2] === 'turn_log' && !p.keys.has('turn_number'))) this.invalidTrajectory('turn record requires turn_id and its native turn number; legacy turns also require started_sequence')
            else { this.trajectoryBaseline.turnCount++; this.trajectoryBaseline.maxTurnNumber = Math.max(this.trajectoryBaseline.maxTurnNumber, p.path[2] === 'turns' ? turn : 0) }
          }
        }
        if (this.activeMessage && p.kind === 'object') {
          const msgDepth = this.activeMessage.compressed ? 5 : 3
          if (this.activeMessage.activeContent && p.path.length === msgDepth + 2) {
            if (this.activeMessage.activeContent.type === 'text' && this.activeMessage.activeContent.text && !this.activeMessage.firstText) {
              this.activeMessage.firstText = this.activeMessage.activeContent.text
            }
            this.activeMessage.activeContent = undefined
          } else if (p.path.length === msgDepth) {
            if (this.activeMessage.role === 'user' && this.activeMessage.firstText) {
              if (this.activeMessage.compressed) this.firstCompressedUserTitle = this.activeMessage.firstText
              else this.firstLiveUserTitle = this.activeMessage.firstText
            }
            this.activeMessage = undefined
          }
        }
        if (this.collectMessageRanges && p.kind === 'object') {
          const live = p.path.length === 3 && p.path[0] === 'state' && p.path[1] === 'messages'
          const compressed = p.path.length === 5 && p.path[0] === 'state' && p.path[1] === 'compressed_msgs' && p.path[3] === 'messages'
          if (live || compressed) {
            if (this.messageRanges.length >= 1_000_000) throw new Error('Message index exceeds budget')
            this.messageRanges.push({ start: p.byteStart, end: this.byteOffset, compressed })
          }
        }
        this.range(p.path, p.start, this.offset + i + 1, p.count)
        this.frames.pop(); this.accepted(); continue
      }
      if (c === ',') { if (!p || p.phase !== 'comma') fail(); p.phase = p.kind === 'object' ? 'key' : 'value'; continue }
      if (c === ':') { if (!p || p.kind !== 'object' || p.phase !== 'colon') fail(); p.phase = 'value'; continue }
      if (c === '"') {
        const key = p?.kind === 'object' && p.phase === 'key'
        if (!key) this.expectingValue()
        this.lex = { kind: 'string', raw: '"', overflow: false, escaped: false, unicode: 0, path: this.path(), key, start: this.offset + i }; continue
      }
      this.expectingValue()
      if (c === '{' || c === '[') {
        const path = this.path(), kind = c === '{' ? 'object' : 'array'
        if (path[0] === 'state' && path[1] === 'chrys_trajectory' && path.length === 5
          && ['turns', 'turn_log'].includes(String(path[2])) && ['started_sequence', 'turn_id', 'turn_number'].includes(String(path[4]))) this.invalidTrajectory(`${String(path[4])} must be a scalar`)
        if (!path.length && kind !== 'object' || this.frames.length >= 64) fail()
        const key = path.join('.')
        if (['meta', 'state'].includes(key) && kind !== 'object' || ['state.messages', 'state.compressed_msgs'].includes(key) && kind !== 'array') this.unsupported('invalid native container')
        if (['meta', 'state', 'state.messages', 'state.compressed_msgs'].includes(key)) this.containers.add(key)
        if (kind === 'object') {
          if (!this.activeMessage) {
            if (path.length === 3 && path[0] === 'state' && path[1] === 'messages' && !this.firstLiveUserTitle) {
              this.activeMessage = { compressed: false }
            } else if (path.length === 5 && path[0] === 'state' && path[1] === 'compressed_msgs' && path[3] === 'messages' && !this.firstCompressedUserTitle) {
              this.activeMessage = { compressed: true }
            }
          } else if (!this.activeMessage.firstText && !this.activeMessage.activeContent) {
            const contentDepth = this.activeMessage.compressed ? 7 : 5
            if (path.length === contentDepth && path.at(-2) === 'contents') this.activeMessage.activeContent = {}
          }
        }
        this.frames.push({ kind, path, phase: kind === 'object' ? 'key' : 'value', count: 0, keys: new Set(), empty: true, start: this.offset + i, byteStart: charByteStart }); continue
      }
      this.lex = { kind: 'primitive', raw: c, overflow: false, escaped: false, unicode: 0, path: this.path(), key: false, start: this.offset + i }
    }
    this.offset += text.length
  }
  finishSyntax() {
    if (this.lex?.kind === 'primitive') this.endToken(this.offset)
    if (this.lex || this.frames.length || !this.root) fail('incomplete JSON')
  }
  finish(sessionId: string, expectedCheckpoint?: string) {
    this.finishSyntax()
    if (!this.hasCoreContainers()) fail('native state containers missing')
    const v = this.values, checkpoint = v.get('session_checkpoint_id'), turnCounter = v.get('state.turn_counter')
    if (v.get('meta.schema_version') !== 1 || v.get('meta.kind') !== 'chat' || v.get('meta.session_id') !== sessionId || typeof checkpoint !== 'string' || !checkpoint || checkpoint.length > 256 || !Number.isSafeInteger(turnCounter) || (turnCounter as number) < 0) fail()
    if (expectedCheckpoint !== undefined && checkpoint !== expectedCheckpoint) throw new Error('source-checkpoint-unavailable: the requested saved checkpoint is no longer current')
    return { checkpoint, turnCounter: turnCounter as number }
  }
}

const recordObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unsupported-format: invalid iCode message object')
  return value as Record<string, unknown>
}

export async function inspectIcodeSnapshot(filePath: string): Promise<SessionSnapshotInspectResult> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1) throw new Error('unsupported-format: snapshot is not a non-empty regular file')
    const parser = new SessionJson(true, 0, false, true)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('unsupported-format: truncated iCode snapshot')
      parser.write(decoder.decode(buffer.subarray(0, read.bytesRead), { stream: true }))
      offset += read.bytesRead
    }
    parser.write(decoder.decode())
    parser.finishSyntax()

    const v = parser.values
    const schemaVersion = typeof v.get('meta.schema_version') === 'number' && Number.isSafeInteger(v.get('meta.schema_version')) ? Number(v.get('meta.schema_version')) : 0
    const kind = v.get('meta.kind')
    const sessionId = typeof v.get('meta.session_id') === 'string' ? String(v.get('meta.session_id')) : ''
    const checkpoint = typeof v.get('session_checkpoint_id') === 'string' ? String(v.get('session_checkpoint_id')) : ''
    const cwd = typeof v.get('meta.primary_cwd') === 'string' ? String(v.get('meta.primary_cwd')) : ''
    const rawTurnCounter = v.get('state.turn_counter')
    const turnCounter = Number.isSafeInteger(rawTurnCounter) && Number(rawTurnCounter) >= 0 ? Number(rawTurnCounter) : undefined
    const title = trimmedMetaTitle(v.get('meta.custom_title'))
      ?? trimmedMetaTitle(v.get('meta.generated_title'))
      ?? trimmedMetaTitle(v.get('meta.title'))
      ?? parser.firstUserTitle()

    let reason = parser.incompatibilityReason
    if (!reason && !parser.hasCoreContainers()) reason = 'native state containers missing'
    if (!reason && schemaVersion !== 1) reason = 'unsupported iCode schema_version'
    if (!reason && kind !== 'chat') reason = 'unsupported iCode session kind'
    if (!reason && !sessionId) reason = 'native session_id is missing'
    if (!reason && !checkpoint) reason = 'native session_checkpoint_id is missing'
    if (!reason && turnCounter === undefined) reason = 'native turn_counter is missing'
    if (!reason && !cwd) reason = 'native source directory is missing'
    if (!reason && v.get('state.last_words_catalog_pointer_record_count')) {
      reason = 'external context archive attachments are not present in this snapshot'
    }

    return {
      format: 'icode-session-json',
      schemaVersion,
      sessionId,
      checkpoint,
      cwd,
      ...(title ? { title } : {}),
      ...(turnCounter !== undefined ? { turnCounter } : {}),
      compatible: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    }
  } finally {
    await file.close()
  }
}

export async function verifyIcodeSnapshot(filePath: string, expected: SessionSnapshotVerifyExpected): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 1) throw new Error('unsupported-format: unsupported iCode schemaVersion')
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size !== expected.bytes) throw new Error('digest-mismatch: incomplete materialized snapshot')
    const digest = createHash('sha256')
    const parser = new SessionJson(true, 0, false, false)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('digest-mismatch: truncated iCode snapshot')
      const part = buffer.subarray(0, read.bytesRead)
      digest.update(part)
      parser.write(decoder.decode(part, { stream: true }))
      offset += part.length
    }
    parser.write(decoder.decode())
    const identity = parser.finish(expected.sessionId)
    if (parser.values.get('state.last_words_catalog_pointer_record_count')) {
      throw new Error('unsupported-format: external context archive attachments are not present in this snapshot')
    }
    const actualDigest = digest.digest('hex')
    const primaryCwd = parser.values.get('meta.primary_cwd')
    if (
      actualDigest !== expected.sha256
      || identity.checkpoint !== expected.checkpoint
      || (expected.turnCounter !== undefined && identity.turnCounter !== expected.turnCounter)
      || primaryCwd !== expected.cwd
    ) {
      throw new Error('digest-mismatch: native snapshot metadata or full digest differs')
    }
    return { ok: true }
  } finally {
    await file.close()
  }
}

export async function readIcodeSnapshotMessages(filePath: string, offset: number, limit: number): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid message page')
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('unsupported-format: snapshot is not a regular file')
    const parser = new SessionJson(true, 0, true, false)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    for (let position = 0; position < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - position), position)
      if (!read.bytesRead) throw new Error('unsupported-format: truncated native snapshot')
      parser.write(decoder.decode(buffer.subarray(0, read.bytesRead), { stream: true }))
      position += read.bytesRead
    }
    parser.write(decoder.decode())
    parser.finishSyntax()
    if (!parser.hasCoreContainers()) throw new Error('unsupported-format: native state containers missing')

    const ranges = [...parser.messageRanges].sort((a, b) => Number(b.compressed) - Number(a.compressed) || a.start - b.start)
    const messages: SessionSnapshotMessage[] = []
    let bytes = 0
    for (const range of ranges.slice(offset, offset + limit)) {
      const length = range.end - range.start
      if (length > 1024 * 1024) throw new Error('A message exceeds the reader byte limit')
      if (bytes + length > 1024 * 1024) break
      const msgBuffer = Buffer.alloc(length)
      const read = await file.read(msgBuffer, 0, length, range.start)
      if (read.bytesRead !== length) throw new Error('Truncated message')
      const message = recordObject(JSON.parse(msgBuffer.toString('utf8')))
      const parts = Array.isArray(message.contents) ? message.contents.map(value => {
        const part = recordObject(value)
        const text = typeof part.text === 'string' ? part.text
          : part.type === 'function_call' ? `${String(part.name ?? 'Tool')}(${typeof part.arguments === 'string' ? part.arguments : JSON.stringify(part.arguments ?? {})})`
          : part.type === 'function_result' ? `${String(part.name ?? 'Tool result')}: ${typeof part.result === 'string' ? part.result : JSON.stringify(part.result ?? part.content ?? '')}`
          : `[${String(part.type ?? 'content')}]`
        return { type: String(part.type ?? 'content'), text, ...(typeof part.name === 'string' ? { name: part.name } : {}) }
      }) : undefined
      const content = parts ? parts.map(part => part.text).join('\n') : String(message.content ?? '')
      messages.push({ role: String(message.role ?? 'unknown'), content, ...(parts ? { parts } : {}), compressed: range.compressed })
      bytes += length
    }
    const next = offset + messages.length
    return { messages, total: ranges.length, ...(next < ranges.length ? { next } : {}) }
  } finally {
    await file.close()
  }
}
