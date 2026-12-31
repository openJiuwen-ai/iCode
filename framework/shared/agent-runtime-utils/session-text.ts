// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { SESSION_SNAPSHOT_MAX_BYTES, type SessionSnapshotExtractDomainTurn } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { extractShellWriteTargets, MAX_TOUCHED_FILE_CHARS } from './codex-shell.js'

export { extractShellWriteTargets, MAX_TOUCHED_FILE_CHARS }

export function fileWatermark(stat: Stats): string {
  return [Math.trunc(stat.mtimeMs), stat.size, stat.ctimeMs, stat.dev, stat.ino].join(':')
}

export function cacheSessionHeader<T>(limit: number) {
  const cache = new Map<string, { version: string; value: T }>()
  return async (path: string, version: string, read: () => Promise<T>) => {
    const saved = cache.get(path)
    if (saved?.version === version) return saved.value
    const value = await read()
    if (value !== undefined) {
      if (cache.size >= limit) cache.delete(cache.keys().next().value!)
      cache.set(path, { version, value })
    }
    return value
  }
}

type Json = Record<string, unknown>
type Visible = Omit<SessionSnapshotExtractDomainTurn, 'turnNumber' | 'turnId' | 'createdAt'> & { id?: string; createdAt?: string }
type Row = {
  sessionId?: string
  cwd?: string
  title?: string
  message?: Visible
  touchedFiles?: string[]
  fileCallId?: string
  fileResult?: { id: string; success: boolean }
  branch?: { id: string; parent?: string }
}

interface Position {
  identity: string
  offset: number
  anchor: string
  line: number
  turn: number
  lastId?: string
  branch?: string
  awaitingFiles?: boolean
}

const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
export const objectField = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
export const textField = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined

export function visibleText(content: unknown, exclude?: (text: string) => boolean): string {
  const parts = Array.isArray(content) ? content : [content]
  const texts: string[] = []
  for (const part of parts) {
    const item = objectField(part)
    const text = typeof part === 'string' ? part
      : item && ['text', 'input_text', 'output_text'].includes(String(item.type)) && !item.synthetic && !item.ignored && !item.hidden
        ? textField(item.text) : undefined
    if (text && !exclude?.(text)) texts.push(text)
  }
  return texts.join('\n')
}

export function replyPhase(phase: unknown, reason?: unknown): NonNullable<Visible['phase']> {
  if (phase === 'commentary' || phase === 'progress') return 'progress'
  if (phase === 'final_answer' || phase === 'final') return 'final'
  if (reason === 'tool_use' || reason === 'toolUse' || reason === 'tool_calls' || reason === 'tool-calls') return 'progress'
  if (reason === 'end_turn' || reason === 'stop') return 'final'
  return 'unknown'
}

export function messageDate(value: unknown): string | undefined {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined
}

async function anchor(handle: FileHandle, offset: number): Promise<string> {
  const prefix = Math.min(offset, 4096)
  const suffix = Math.min(offset - prefix, 4096)
  const data = Buffer.alloc(prefix + suffix)
  if ((await handle.read(data, 0, prefix, 0)).bytesRead !== prefix ||
      (suffix && (await handle.read(data, prefix, suffix, offset - suffix)).bytesRead !== suffix)) {
    throw new Error('session-text: changed while reading')
  }
  return hash(data)
}

function parsePosition(cursor: string): Position {
  const pos = JSON.parse(cursor) as Position
  if (!pos || ![pos.line, pos.offset, pos.turn].every(v => Number.isSafeInteger(v) && v >= 0)
      || !/^[0-9a-f]{64}$/.test(pos.identity) || !/^[0-9a-f]{64}$/.test(pos.anchor)) throw new Error('invalid session-text cursor')
  return pos
}

export async function readSessionText(
  filePath: string | undefined,
  input: { sessionId: string; cursor?: string },
  project: (record: Json, line: number) => Row | undefined,
  options: {
    verifyHeader?: boolean
    attachTurnFiles?: boolean
    compression?: {
      matches: (prefix: Buffer) => boolean
      decode: (source: AsyncIterable<Buffer>) => AsyncIterable<Buffer>
    }
  } = {},
): Promise<SessionCaptureTextResult> {
  if (!filePath) throw new Error('session-text: source unavailable')
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) throw new Error('session-text: invalid source size')
    const identity = hash(JSON.stringify([filePath, info.dev, info.ino, info.birthtimeMs, input.sessionId]))
    let compressed = false
    if (options.compression) {
      const prefix = Buffer.alloc(Math.min(4, info.size))
      if ((await file.read(prefix, 0, prefix.length, 0)).bytesRead !== prefix.length) throw new Error('session-text: changed while reading')
      compressed = options.compression.matches(prefix)
    }
    const previous = input.cursor && !compressed ? parsePosition(input.cursor) : undefined
    const append = !!previous && previous.identity === identity && previous.offset > 0 && info.size > previous.offset
      && await anchor(file, previous.offset) === previous.anchor
    const position: Position = append ? { ...previous } : { identity, line: 0, offset: 0, turn: 0, anchor: '' }
    const rows: Array<{ row: Row; line: number }> = []
    const touched = new Set<string>()
    const result: SessionCaptureTextResult = { sessionId: input.sessionId, turns: [], replace: !append, touchedFiles: [], cursor: '' }
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let visibleBytes = 0
    let verified = append
    let rebuild = false
    const consume = (bytes: Buffer) => {
      const text = decoder.decode(bytes).trim()
      if (!text) return
      const record = objectField(JSON.parse(text))
      if (!record) throw new Error('session-text: invalid JSONL record')
      const row = project(record, ++position.line)
      if (!row) return
      if (row.sessionId) {
        if (row.sessionId.toLowerCase() !== input.sessionId.toLowerCase()) throw new Error('session-text: session ID changed')
        verified = true
      }
      if (row.branch) {
        if (append && row.branch.parent && row.branch.parent !== position.branch) rebuild = true
        position.branch = row.branch.id
      }
      if (row.message) visibleBytes += Buffer.byteLength(row.message.content)
      if (visibleBytes > 16 * 1024 * 1024 || rows.length >= 100_000) throw new Error('capacity-exceeded: session-text change set too large')
      rows.push({ row, line: position.line })
    }
    const stream = file.createReadStream({ autoClose: false, start: position.offset, end: info.size - 1, highWaterMark: 128 * 1024 })
    const decoded = compressed ? options.compression!.decode(stream) : stream
    const pieces: Buffer[] = []
    let pending = 0
    let total = 0
    for await (const chunk of decoded as AsyncIterable<Buffer>) {
      total += chunk.length
      if (total > SESSION_SNAPSHOT_MAX_BYTES) throw new Error('capacity-exceeded: session-text decoded size exceeds budget')
      for (let start = 0; start < chunk.length;) {
        const end = chunk.indexOf(10, start)
        const fragment = chunk.subarray(start, end < 0 ? chunk.length : end)
        pending += fragment.length
        if (pending > 16 * 1024 * 1024) throw new Error('capacity-exceeded: JSONL record too large')
        pieces.push(fragment)
        if (end < 0) break
        consume(pieces.length === 1 ? fragment : Buffer.concat(pieces, pending))
        position.offset += pending + 1
        start = end + 1
        pieces.length = 0
        pending = 0
      }
    }
    if (pending) {
      const final = Buffer.concat(pieces, pending)
      let last = final.length - 1
      while (last >= 0 && final[last]! <= 32) last--
      if (compressed || last < 0 || final[last] === 125) {
        consume(final)
        position.offset += pending
      } else result.pending = true
    }
    if (!verified && options.verifyHeader && !result.pending) throw new Error('session-text: missing source header')
    if (compressed) position.offset = info.size
    position.anchor = await anchor(file, position.offset)
    const after = await file.stat()
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error('session-text: changed while reading')
    const messages = new Map<string, number>()
    let branch = position.branch
    if (branch) {
      for (let i = rows.length - 1; i >= 0; i--) {
        const entry = rows[i]!.row.branch
        if (!entry) continue
        if (entry.id === branch) branch = entry.parent
        else rows[i]!.row = {}
      }
    }
    const fileCalls = new Map<string, string[]>()
    const turnFiles = new Map<number, Set<string>>()
    for (const { row, line } of rows) {
      if (row.cwd) result.cwd = row.cwd
      if (row.title) result.title = row.title
      if (row.fileCallId && row.touchedFiles?.length) {
        fileCalls.set(row.fileCallId, row.touchedFiles)
        continue
      }
      let paths = row.touchedFiles
      if (row.fileResult) {
        const pending = fileCalls.get(row.fileResult.id)
        if (!pending && append && previous?.awaitingFiles) rebuild = true
        if (row.fileResult.success) paths = pending
        fileCalls.delete(row.fileResult.id)
      }
      for (const path of paths ?? []) {
        if (path.length > MAX_TOUCHED_FILE_CHARS) continue
        if (touched.size < 200) touched.add(path)
        if (options.attachTurnFiles) {
          const turn = Math.max(1, position.turn)
          const files = turnFiles.get(turn) ?? new Set<string>()
          if (files.size < 200) files.add(path)
          turnFiles.set(turn, files)
        }
      }
      const msg = row.message
      if (!msg?.content.trim()) continue
      const id = msg.id && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(msg.id) ? msg.id : 'line-' + line
      if (append && id === previous?.lastId) rebuild = true
      const existing = messages.get(id)
      if (existing === undefined && msg.role === 'user') position.turn++
      const turnNumber = existing !== undefined ? result.turns[existing]!.turnNumber : Math.max(1, position.turn)
      const message = {
        turnId: id, turnNumber, content: msg.content, role: msg.role,
        ...(msg.role === 'assistant' ? { phase: msg.phase ?? 'unknown' as const } : {}),
        createdAt: msg.createdAt ?? new Date(0).toISOString(),
      }
      if (existing === undefined) {
        messages.set(id, result.turns.length)
        result.turns.push(message)
      } else result.turns[existing] = message
      position.lastId = id
    }
    for (let index = result.turns.length - 1; index >= 0 && turnFiles.size; index--) {
      const turn = result.turns[index]!
      const files = turnFiles.get(turn.turnNumber)
      if (!files) continue
      turn.touchedFiles = [...files]
      turnFiles.delete(turn.turnNumber)
    }
    if (rebuild) return await readSessionText(filePath, { sessionId: input.sessionId }, project, options)
    if (fileCalls.size) position.awaitingFiles = true
    result.cursor = JSON.stringify(position)
    result.touchedFiles = [...touched]
    return result
  } finally {
    await file.close()
  }
}

const intField = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined

export function extractCommandString(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts = value.filter((item): item is string => typeof item === 'string')
  if (parts.length === 0) return ''
  const offset = parts[0] === 'env' || /(?:^|[\\/])env$/i.test(parts[0]!) ? 1 : 0
  if (
    parts.length >= offset + 3
    && /(?:^|[\\/])(?:ba|z|da|a|k)?sh$/i.test(parts[offset]!)
    && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(parts[offset + 1]!)
  ) {
    return parts[offset + 2]!
  }
  return parts.join(' ')
}

export function codexExecCommand(payload: Record<string, unknown>) {
  const rawArgs = textField(payload.arguments) ?? textField(payload.input) ?? ''
  let cmd = ''
  let workdir: string | undefined
  if (rawArgs.trim().startsWith('{')) {
    let parsedArgs: Json | undefined
    try {
      parsedArgs = objectField(JSON.parse(rawArgs))
    } catch {
      parsedArgs = undefined
    }
    if (parsedArgs) {
      cmd = extractCommandString(parsedArgs.cmd ?? parsedArgs.command)
      workdir = textField(parsedArgs.workdir) ?? textField(parsedArgs.cwd)
    }
  } else if (payload.type === 'custom_tool_call') {
    cmd = rawArgs
  }
  return { cmd, workdir }
}

function parseExecOutputExitCode(output: unknown): number | undefined {
  const record = objectField(output)
  if (record) {
    return intField(record.exit_code)
      ?? intField(record.exitCode)
      ?? intField(objectField(record.metadata)?.exit_code) ?? intField(objectField(record.metadata)?.exitCode)
  }
  if (typeof output !== 'string' || !output) return undefined
  const normalized = output.replaceAll('\r\n', '\n')
  const trimmed = normalized.trim()
  if (trimmed.startsWith('{')) {
    let parsed: Json | undefined
    try {
      parsed = objectField(JSON.parse(trimmed))
    } catch {
      parsed = undefined
    }
    if (parsed) return parseExecOutputExitCode(parsed)
  }
  const wrapped = /^Wall time: [\d.]+ seconds\nOutput:\nExit code: (-?\d+)\nWall time: [\d.]+ seconds\nOutput:\n/.exec(normalized)
  if (wrapped) return Number.parseInt(wrapped[1]!, 10)
  const separator = normalized.indexOf('\nOutput:\n')
  const header = separator >= 0 ? normalized.slice(0, separator) : normalized
  const procMatch = /^Process exited with code (-?\d+)\s*$/m.exec(header)
  if (procMatch) return Number.parseInt(procMatch[1]!, 10)
  const exitLineMatch = /^(?:Exit code|exit_code):\s*(-?\d+)\s*$/im.exec(header)
  if (exitLineMatch) return Number.parseInt(exitLineMatch[1]!, 10)
  const bracketMatch = /^\[exit_code:\s*(-?\d+)\]\s*$/m.exec(header)
  if (bracketMatch) return Number.parseInt(bracketMatch[1]!, 10)
  return undefined
}

export function codexExecExitCode(payload: Record<string, unknown>): number | undefined {
  return intField(payload.exit_code) ?? intField(payload.exitCode) ?? parseExecOutputExitCode(payload.output)
}

export function codexTextRow(
  record: Json,
  injected: (text: string) => boolean,
  touched: (name: string, kind: string, payload: Json) => string[],
  patchFiles: (command: string) => string[],
): Row | undefined {
  const commandPaths = (cmd: string, workdir?: string) => [...patchFiles(cmd), ...extractShellWriteTargets(cmd)]
    .map(path => workdir && !isAbsolute(path) ? join(workdir, path) : path)
  const payload = objectField(record.payload)
  if (!payload) return
  if (record.type === 'session_meta') return { sessionId: textField(payload.id ?? payload.session_id), cwd: textField(payload.cwd) }
  if (record.type === 'turn_context') return { cwd: textField(payload.cwd) }
  if (record.type === 'event_msg' && payload.type === 'item_completed') {
    const item = objectField(payload.item)
    if (item?.status === 'failed') return
    if (item?.type === 'FileChange') {
      const changes = objectField(item.changes)
      if (changes) return { touchedFiles: Object.keys(changes) }
    }
    if ((item?.type === 'CommandExecution' || item?.type === 'commandExecution') && codexExecExitCode(item) === 0) {
      return { touchedFiles: commandPaths(extractCommandString(item.command ?? item.cmd), textField(item.workdir ?? item.cwd)) }
    }
    if (item?.type === 'fileChange' && Array.isArray(item.changes)) {
      return { touchedFiles: item.changes.flatMap(change => textField(objectField(change)?.path) ?? []) }
    }
  }
  if (record.type !== 'response_item') return
  const callId = textField(payload.call_id)
  if (callId && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output')) {
    return { fileResult: { id: callId, success: codexExecExitCode(payload) === 0 } }
  }
  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    if (payload.name === 'exec_command' && callId) {
      const { cmd, workdir } = codexExecCommand(payload)
      return { fileCallId: callId, touchedFiles: commandPaths(cmd, workdir) }
    }
    return { touchedFiles: touched(textField(payload.name) ?? '', payload.type, payload) }
  }
  const role = payload.role
  if (payload.type !== 'message' || (role !== 'user' && role !== 'assistant')) return
  const content = visibleText(payload.content, role === 'user' ? injected : undefined)
  return { message: {
    role, content, phase: replyPhase(payload.phase), id: textField(payload.id), createdAt: messageDate(record.timestamp),
  } }
}
