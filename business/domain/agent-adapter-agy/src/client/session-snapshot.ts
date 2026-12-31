// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureTextCommand, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { readSessionText, replyPhase, visibleText } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, isAbsolute, sep } from 'node:path'
import { SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS, SESSION_SNAPSHOT_EXTRACT_MAX_TURNS, SESSION_SNAPSHOT_MAX_BYTES, SESSION_SNAPSHOT_MAX_LIMIT, type SessionSnapshotExtractDomainTurn, type SessionSnapshotExtractEvent, type SessionSnapshotExtractResult, type SessionSnapshotExtractTurn, type SessionSnapshotInspectResult, type SessionSnapshotMessage, type SessionSnapshotMessagePart, type SessionSnapshotReadMessagesResult, type SessionSnapshotVerifyExpected, type SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { AGY_SNAPSHOT_FORMAT } from '../contract.js'
import { isAgyUuid } from './native-sessions.js'
import { lookupAgySessionSummary } from './session-capture.js'
import { AGY_EXPORT_HEADER_TYPE } from './session-export.js'

export const AGY_MAX_DOMAIN_TURN_CONTENT_CHARS = 16 * 1024
const MAX_TURN_TOUCHED_FILES = 200
const MAX_TOUCHED_FILE_CHARS = 512

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const numberField = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

interface AgyExportHeader {
  schemaVersion: 1
  sessionId: string
  cwd?: string
  title?: string
  createdAt?: string
  updatedAt?: string
}

function parseJsonlObject(rawLine: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    throw new Error('unsupported-format: invalid AGY transcript JSONL line')
  }
  if (!isObject(parsed)) throw new Error('unsupported-format: invalid AGY transcript JSONL entry')
  return parsed
}

function parseAgyExportHeader(rec: Record<string, unknown>, lineNumber: number): AgyExportHeader {
  if (lineNumber !== 1) {
    throw new Error('unsupported-format: AGY export header must only appear on line 1')
  }
  if (rec.schemaVersion !== 1) {
    throw new Error('unsupported-format: unsupported AGY export header schemaVersion')
  }
  const sid = stringField(rec.sessionId)
  if (!sid || !isAgyUuid(sid)) {
    throw new Error('invalid-snapshot: AGY export header has invalid sessionId')
  }
  const cwd = stringField(rec.cwd)
  const title = stringField(rec.title)
  const createdAt = stringField(rec.createdAt)
  const updatedAt = stringField(rec.updatedAt)
  return {
    schemaVersion: 1,
    sessionId: sid,
    ...(cwd && isAbsolute(cwd) ? { cwd } : {}),
    ...(title ? { title: title.slice(0, 256) } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

function stripUserRequestEnvelope(text: string): string {
  const trimmed = text.trim()
  const start = '<USER_REQUEST>'
  const end = '</USER_REQUEST>'
  if (!trimmed.startsWith(start)) return trimmed
  const close = trimmed.lastIndexOf(end)
  if (close < start.length) return trimmed
  let tail = trimmed.slice(close + end.length).trim()
  while (tail) {
    const tag = /^<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/.exec(tail)
    if (!tag) return trimmed
    const closing = `</${tag[1]}>`
    const offset = tail.indexOf(closing, tag[0].length)
    if (offset === -1) return trimmed
    tail = tail.slice(offset + closing.length).trim()
  }
  return trimmed.slice(start.length, close).trim()
}

function boundTurnContent(text: string): string {
  return text.length > AGY_MAX_DOMAIN_TURN_CONTENT_CHARS
    ? text.slice(0, AGY_MAX_DOMAIN_TURN_CONTENT_CHARS)
    : text
}

function parseBrainTranscriptPath(filePath: string): { configRoot: string; sessionId: string } | undefined {
  const normalized = filePath.split(/[\\/]/).filter(Boolean)
  const len = normalized.length
  if (len >= 5
    && normalized[len - 1] === 'transcript_full.jsonl'
    && normalized[len - 2] === 'logs'
    && normalized[len - 3] === '.system_generated'
    && normalized[len - 5] === 'brain'
    && isAgyUuid(normalized[len - 4])) {
    const logsDir = dirname(filePath)
    const systemDir = dirname(logsDir)
    const sessionDir = dirname(systemDir)
    const brainDir = dirname(sessionDir)
    const configRoot = dirname(brainDir)
    return { configRoot, sessionId: normalized[len - 4]! }
  }
  return undefined
}

async function streamJsonlFile(
  filePath: string,
  onLine: (rec: Record<string, unknown>, lineNumber: number) => void,
): Promise<{ sha256: string; bytes: number; lineCount: number }> {
  const pathInfo = await lstat(filePath)
  if (pathInfo.isSymbolicLink() || !pathInfo.isFile()) {
    throw new Error('unsupported-format: AGY snapshot must be a regular non-symlink file')
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1) {
      throw new Error('unsupported-format: AGY snapshot is not a non-empty regular file')
    }
    if (info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error(`capacity-exceeded: AGY snapshot exceeds ${SESSION_SNAPSHOT_MAX_BYTES} byte limit`)
    }
    const digest = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    let remainder = ''
    let lineCount = 0
    let totalRead = 0

    const consume = (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return
      lineCount++
      onLine(parseJsonlObject(line), lineCount)
    }

    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('unsupported-format: truncated AGY snapshot')
      const part = buffer.subarray(0, read.bytesRead)
      totalRead += part.length
      if (totalRead > SESSION_SNAPSHOT_MAX_BYTES) {
        throw new Error(`capacity-exceeded: AGY snapshot exceeds ${SESSION_SNAPSHOT_MAX_BYTES} byte limit`)
      }
      digest.update(part)
      remainder += decoder.decode(part, { stream: true })
      let nl: number
      while ((nl = remainder.indexOf('\n')) >= 0) {
        consume(remainder.slice(0, nl))
        remainder = remainder.slice(nl + 1)
      }
      offset += part.length
    }
    remainder += decoder.decode()
    if (remainder.trim()) consume(remainder)
    if (lineCount < 1) throw new Error('unsupported-format: AGY snapshot contains no JSONL records')

    return { sha256: digest.digest('hex'), bytes: totalRead, lineCount }
  } finally {
    await file.close()
  }
}

function classifyRecordRole(rec: Record<string, unknown>): 'user' | 'assistant' | 'system' | 'tool' | 'other' {
  const type = stringField(rec.type)
  const source = stringField(rec.source)
  const role = stringField(rec.role)
  if (type === 'USER_INPUT' || source === 'USER_EXPLICIT' || role === 'user') return 'user'
  if (type === 'PLANNER_RESPONSE' || role === 'assistant') return 'assistant'
  if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM' || role === 'system') return 'system'
  if (type === 'TOOL_RESULT' || role === 'tool') return 'tool'
  if (type === 'GENERIC' && source === 'MODEL') return 'other'
  return 'other'
}

function extractRecordText(rec: Record<string, unknown>): string {
  const raw = rec.content
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    const parts: string[] = []
    for (const entry of raw) {
      if (typeof entry === 'string') parts.push(entry)
      else if (isObject(entry) && typeof entry.text === 'string') parts.push(entry.text)
    }
    return parts.join('\n')
  }
  return ''
}

function extractToolCalls(rec: Record<string, unknown>): Array<{ name: string; args?: Record<string, unknown>; rawArgs: string }> {
  const raw = rec.tool_calls
  if (!Array.isArray(raw)) return []
  const result: Array<{ name: string; args?: Record<string, unknown>; rawArgs: string }> = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const name = stringField(item.name) ?? (isObject(item.function) ? stringField(item.function.name) : undefined) ?? 'tool'
    const argsObj = isObject(item.args)
      ? item.args
      : isObject(item.arguments)
        ? item.arguments
        : undefined
    const rawArgs = argsObj
      ? JSON.stringify(argsObj)
      : typeof item.arguments === 'string'
        ? item.arguments
        : ''
    result.push({ name, ...(argsObj ? { args: argsObj } : {}), rawArgs })
  }
  return result
}

const FILE_PATH_ARG_KEYS = ['Path', 'path', 'TargetFile', 'file_path', 'filePath', 'AbsolutePath', 'absolutePath', 'SourcePath']

function extractTouchedFilesFromToolCalls(toolCalls: ReturnType<typeof extractToolCalls>, target: Set<string>): void {
  for (const call of toolCalls) {
    if (!call.args) continue
    for (const key of FILE_PATH_ARG_KEYS) {
      if (target.size >= MAX_TURN_TOUCHED_FILES) return
      const val = call.args[key]
      if (typeof val === 'string') {
        const cleaned = val.replace(/\0/g, '').trim()
        if (cleaned && cleaned.length <= MAX_TOUCHED_FILE_CHARS && (isAbsolute(cleaned) || cleaned.includes('/') || cleaned.includes(sep))) {
          target.add(cleaned)
        }
      }
    }
  }
}

function extractTokens(rec: Record<string, unknown>): { input: number; output: number; cacheRead: number } {
  const usage = isObject(rec.usage) ? rec.usage : undefined
  const input = numberField(rec.input_tokens) ?? numberField(usage?.input_tokens) ?? numberField(usage?.prompt_tokens) ?? 0
  const output = numberField(rec.output_tokens) ?? numberField(usage?.output_tokens) ?? numberField(usage?.completion_tokens) ?? 0
  const cacheRead = numberField(rec.cache_read_tokens) ?? numberField(usage?.cache_read_tokens) ?? 0
  return { input, output, cacheRead }
}

function extractTimestamp(rec: Record<string, unknown>): string | undefined {
  return stringField(rec.created_at) ?? stringField(rec.timestamp)
}

export async function inspectAgySnapshot(
  filePath: string,
): Promise<SessionSnapshotInspectResult> {
  let header: AgyExportHeader | undefined
  let embeddedSessionId: string | undefined
  let embeddedCwd: string | undefined
  let firstUserTitle: string | undefined
  let userTurns = 0
  let bodyLineCount = 0

  const { sha256 } = await streamJsonlFile(filePath, (rec, lineNumber) => {
    if (rec.type === AGY_EXPORT_HEADER_TYPE) {
      header = parseAgyExportHeader(rec, lineNumber)
      return
    }
    bodyLineCount++
    const sid = stringField(rec.conversation_id) ?? stringField(rec.session_id) ?? stringField(rec.sessionId)
    if (!embeddedSessionId && sid && isAgyUuid(sid)) embeddedSessionId = sid
    const cwd = stringField(rec.cwd) ?? stringField(rec.workspace)
    if (!embeddedCwd && cwd && isAbsolute(cwd)) embeddedCwd = cwd
    const role = classifyRecordRole(rec)
    if (role === 'user') {
      userTurns++
      if (!firstUserTitle) {
        const cleaned = stripUserRequestEnvelope(extractRecordText(rec))
        if (cleaned) firstUserTitle = cleaned.slice(0, 256)
      }
    }
  })

  if (bodyLineCount < 1) {
    throw new Error('unsupported-format: AGY snapshot contains no transcript records')
  }

  const brainPath = parseBrainTranscriptPath(filePath)
  let dbSummary: Awaited<ReturnType<typeof lookupAgySessionSummary>> | undefined
  if (brainPath && (!header?.cwd || !header?.title)) {
    dbSummary = await lookupAgySessionSummary(brainPath.configRoot, brainPath.sessionId)
  }

  const sessionId = header?.sessionId ?? embeddedSessionId ?? brainPath?.sessionId
  if (!sessionId) {
    throw new Error('invalid-snapshot: missing AGY sessionId')
  }
  const cwd = header?.cwd ?? embeddedCwd ?? dbSummary?.cwd ?? ''
  const title = header?.title ?? dbSummary?.title ?? firstUserTitle
  const checkpoint = sha256.slice(0, 32)
  const reason = !cwd ? 'Antigravity CLI transcript source directory is unavailable' : undefined

  return {
    format: AGY_SNAPSHOT_FORMAT,
    schemaVersion: 1,
    sessionId,
    checkpoint,
    cwd,
    ...(title ? { title } : {}),
    turnCounter: userTurns,
    compatible: reason === undefined,
    ...(reason !== undefined ? { reason } : {}),
  }
}

export async function verifyAgySnapshot(
  filePath: string,
  expected: SessionSnapshotVerifyExpected,
): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 1) {
    throw new Error('unsupported-format: unsupported AGY transcript schemaVersion')
  }
  let header: AgyExportHeader | undefined
  let embeddedSessionId: string | undefined
  let embeddedCwd: string | undefined
  let bodyLineCount = 0

  const { sha256, bytes } = await streamJsonlFile(filePath, (rec, lineNumber) => {
    if (rec.type === AGY_EXPORT_HEADER_TYPE) {
      header = parseAgyExportHeader(rec, lineNumber)
      return
    }
    bodyLineCount++
    const sid = stringField(rec.conversation_id) ?? stringField(rec.session_id) ?? stringField(rec.sessionId)
    if (!embeddedSessionId && sid && isAgyUuid(sid)) embeddedSessionId = sid
    const cwd = stringField(rec.cwd) ?? stringField(rec.workspace)
    if (!embeddedCwd && cwd) embeddedCwd = cwd
  })

  if (bodyLineCount < 1) {
    throw new Error('unsupported-format: AGY snapshot contains no transcript records')
  }

  const brainPath = parseBrainTranscriptPath(filePath)
  const actualSessionId = header?.sessionId ?? embeddedSessionId ?? brainPath?.sessionId
  if (!actualSessionId) {
    throw new Error('invalid-snapshot: missing AGY sessionId')
  }
  const actualCwd = header?.cwd ?? embeddedCwd
  const checkpoint = sha256.slice(0, 32)

  if (bytes !== expected.bytes) {
    throw new Error('digest-mismatch: incomplete materialized AGY snapshot')
  }
  if (
    sha256 !== expected.sha256
    || checkpoint !== expected.checkpoint
    || actualSessionId.toLowerCase() !== expected.sessionId.toLowerCase()
    || (expected.cwd && actualCwd && actualCwd !== expected.cwd)
  ) {
    throw new Error('digest-mismatch: AGY native snapshot metadata or full digest differs')
  }
  return { ok: true }
}

export async function readAgySnapshotMessages(
  filePath: string,
  offset: number,
  limit: number,
): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_SNAPSHOT_MAX_LIMIT) {
    throw new Error('Invalid message page')
  }
  const page: SessionSnapshotMessage[] = []
  let total = 0
  let bodyLineCount = 0

  const pushMessage = (msg: SessionSnapshotMessage) => {
    if (total >= offset && page.length < limit) {
      page.push(msg)
    }
    total++
  }

  await streamJsonlFile(filePath, (rec, lineNumber) => {
    if (rec.type === AGY_EXPORT_HEADER_TYPE) {
      parseAgyExportHeader(rec, lineNumber)
      return
    }
    bodyLineCount++
    const role = classifyRecordRole(rec)
    if (role === 'user') {
      const content = stripUserRequestEnvelope(extractRecordText(rec))
      if (!content) return
      pushMessage({ role: 'user', content, compressed: false })
      return
    }
    if (role === 'assistant') {
      const contentText = extractRecordText(rec).trim()
      const thinking = stringField(rec.thinking)?.trim()
      const toolCalls = extractToolCalls(rec)
      const parts: SessionSnapshotMessagePart[] = []
      if (thinking) parts.push({ type: 'thinking', text: thinking.slice(0, 2000) })
      if (contentText) parts.push({ type: 'text', text: contentText })
      for (const call of toolCalls) {
        parts.push({ type: 'tool_call', name: call.name, text: `${call.name}(${call.rawArgs.slice(0, 2000)})` })
      }
      const combined = contentText || toolCalls.map(call => `${call.name}(${call.rawArgs.slice(0, 2000)})`).join('\n')
      if (!combined && parts.length === 0) return
      pushMessage({
        role: 'assistant',
        content: combined,
        ...(parts.length > 0 ? { parts } : {}),
        compressed: false,
      })
      return
    }
    if (role === 'tool') {
      const content = extractRecordText(rec).trim()
      if (!content) return
      pushMessage({ role: 'tool', content: content.slice(0, 2000), compressed: false })
    }
  })

  if (bodyLineCount < 1) {
    throw new Error('unsupported-format: AGY snapshot contains no transcript records')
  }

  const next = offset + page.length
  return {
    messages: page,
    total,
    ...(next < total ? { next } : {}),
  }
}

export interface AgySnapshotExtractOptions {
  eventCursor?: number
  turnCursor?: number
  maxEvents?: number
  maxTurns?: number
  skipEvents?: boolean
  skipTurns?: boolean
}

export async function extractAgySnapshot(
  filePath: string,
  options: AgySnapshotExtractOptions = {},
): Promise<SessionSnapshotExtractResult> {
  const skipEvents = options.skipEvents === true || (options.eventCursor === undefined && (options.turnCursor ?? 0) > 0)
  const skipTurns = options.skipTurns === true || (options.turnCursor === undefined && (options.eventCursor ?? 0) > 0)
  const eventStart = options.eventCursor ?? 0
  const turnStart = options.turnCursor ?? 0
  const maxEvents = options.maxEvents ?? SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS
  const maxTurns = options.maxTurns ?? SESSION_SNAPSHOT_EXTRACT_MAX_TURNS
  const eventEnd = eventStart + maxEvents
  const turnEnd = turnStart + maxTurns

  let header: AgyExportHeader | undefined
  let embeddedSessionId: string | undefined
  let embeddedCwd: string | undefined
  let firstUserTitle: string | undefined
  let modelId: string | undefined
  let createdAt: string | undefined
  let updatedAt: string | undefined
  let totalTokens = 0
  let messageCount = 0
  let bodyLineCount = 0
  let currentTurnNumber = 0
  let currentTurn: SessionSnapshotExtractTurn | undefined
  const turns: SessionSnapshotExtractTurn[] = []
  const eventsSlice: SessionSnapshotExtractEvent[] = []
  const domainTurnsSlice: SessionSnapshotExtractDomainTurn[] = []
  const pageTouchedFiles = new Set<string>()
  let totalEventCount = 0
  let totalDomainTurnCount = 0
  const unparsedCount = 0
  const gapCount = 0

  const emitEvent = (build: (sequence: number) => SessionSnapshotExtractEvent): void => {
    const idx = totalEventCount
    totalEventCount++
    if (!skipEvents && idx >= eventStart && idx < eventEnd) {
      eventsSlice.push(build(totalEventCount))
    }
  }

  const emitDomainTurn = (build: () => SessionSnapshotExtractDomainTurn): void => {
    const idx = totalDomainTurnCount
    totalDomainTurnCount++
    if (!skipTurns && idx >= turnStart && idx < turnEnd) {
      const domainTurn = build()
      domainTurnsSlice.push(domainTurn)
      if (domainTurn.touchedFiles) {
        for (const file of domainTurn.touchedFiles) {
          if (pageTouchedFiles.size < MAX_TURN_TOUCHED_FILES) pageTouchedFiles.add(file)
        }
      }
    }
  }

  const { sha256 } = await streamJsonlFile(filePath, (rec, lineNumber) => {
    if (rec.type === AGY_EXPORT_HEADER_TYPE) {
      header = parseAgyExportHeader(rec, lineNumber)
      return
    }
    bodyLineCount++

    const sid = stringField(rec.conversation_id) ?? stringField(rec.session_id) ?? stringField(rec.sessionId)
    if (!embeddedSessionId && sid && isAgyUuid(sid)) embeddedSessionId = sid
    const cwd = stringField(rec.cwd) ?? stringField(rec.workspace)
    if (!embeddedCwd && cwd && isAbsolute(cwd)) embeddedCwd = cwd

    const ts = extractTimestamp(rec)
    if (ts) {
      if (!createdAt) createdAt = ts
      updatedAt = ts
    }

    const recModel = stringField(rec.model)
    if (recModel) modelId = recModel

    const tokens = extractTokens(rec)
    totalTokens += tokens.input + tokens.output + tokens.cacheRead

    const role = classifyRecordRole(rec)
    const stepIndex = numberField(rec.step_index) ?? (bodyLineCount - 1)
    const toolCalls = extractToolCalls(rec)

    if (role === 'user') {
      currentTurnNumber++
      const turnId = `turn-${currentTurnNumber}`
      currentTurn = {
        turnNumber: currentTurnNumber,
        turnId,
        ...(ts ? { startedAt: ts, endedAt: ts } : {}),
      }
      turns.push(currentTurn)
      const cleaned = stripUserRequestEnvelope(extractRecordText(rec))
      if (cleaned) {
        if (!firstUserTitle) firstUserTitle = cleaned.slice(0, 256)
        messageCount++
        emitDomainTurn(() => ({
          turnId: `${turnId}:user:${stepIndex}`,
          turnNumber: currentTurnNumber,
          role: 'user',
          content: boundTurnContent(cleaned),
          createdAt: ts ?? header?.createdAt ?? new Date(0).toISOString(),
        }))
      }
      emitEvent(sequence => ({
        eventId: `agy-evt-${sequence}`,
        sequence,
        eventType: 'user_message',
        turnId,
        actorKind: 'user',
        actorRole: 'user',
        ...(ts ? { occurredAt: ts } : {}),
        outcome: stringField(rec.status)?.toLowerCase() ?? 'done',
      }))
      return
    }

    if (role === 'assistant') {
      if (!currentTurn) {
        currentTurnNumber++
        currentTurn = {
          turnNumber: currentTurnNumber,
          turnId: `turn-${currentTurnNumber}`,
          ...(ts ? { startedAt: ts } : {}),
        }
        turns.push(currentTurn)
      }
      if (ts) currentTurn.endedAt = ts
      const turnId = currentTurn.turnId!
      const textContent = extractRecordText(rec).trim()
      if (textContent) {
        messageCount++
        emitDomainTurn(() => {
          const stepFiles = new Set<string>()
          extractTouchedFilesFromToolCalls(toolCalls, stepFiles)
          return {
            turnId: `${turnId}:assistant:${stepIndex}`,
            turnNumber: currentTurnNumber,
            role: 'assistant',
            content: boundTurnContent(textContent),
            ...(stepFiles.size > 0 ? { touchedFiles: [...stepFiles] } : {}),
            createdAt: ts ?? header?.createdAt ?? new Date(0).toISOString(),
          }
        })
      } else if (!skipTurns && turnStart === 0 && toolCalls.length > 0 && pageTouchedFiles.size < MAX_TURN_TOUCHED_FILES) {
        extractTouchedFilesFromToolCalls(toolCalls, pageTouchedFiles)
      }
      emitEvent(sequence => ({
        eventId: `agy-evt-${sequence}`,
        sequence,
        eventType: 'assistant_response',
        turnId,
        actorKind: 'assistant',
        actorRole: 'assistant',
        ...(ts ? { occurredAt: ts } : {}),
        outcome: rec.error ? 'error' : (stringField(rec.status)?.toLowerCase() ?? 'done'),
        ...(tokens.input > 0 ? { inputTokens: tokens.input } : {}),
        ...(tokens.output > 0 ? { outputTokens: tokens.output } : {}),
      }))
      for (const call of toolCalls) {
        emitEvent(sequence => ({
          eventId: `agy-evt-${sequence}`,
          sequence,
          eventType: 'tool_call',
          turnId,
          actorKind: 'tool',
          actorRole: 'assistant',
          ...(ts ? { occurredAt: ts } : {}),
          toolName: call.name,
          toolKind: 'agy-tool',
          outcome: rec.error ? 'error' : 'ok',
        }))
      }
      return
    }

    if (role === 'tool' || role === 'system') {
      emitEvent(sequence => ({
        eventId: `agy-evt-${sequence}`,
        sequence,
        eventType: role === 'tool' ? 'tool_result' : 'system_message',
        ...(currentTurn?.turnId ? { turnId: currentTurn.turnId } : {}),
        actorKind: role,
        actorRole: role,
        ...(ts ? { occurredAt: ts } : {}),
        outcome: stringField(rec.status)?.toLowerCase() ?? 'done',
      }))
    }
  })

  if (bodyLineCount < 1) {
    throw new Error('unsupported-format: AGY snapshot contains no transcript records')
  }

  const brainPath = parseBrainTranscriptPath(filePath)
  let dbSummary: Awaited<ReturnType<typeof lookupAgySessionSummary>> | undefined
  if (brainPath && (!header?.cwd || !header?.title)) {
    dbSummary = await lookupAgySessionSummary(brainPath.configRoot, brainPath.sessionId)
  }

  const sessionId = header?.sessionId ?? embeddedSessionId ?? brainPath?.sessionId
  if (!sessionId) {
    throw new Error('invalid-snapshot: missing AGY sessionId')
  }
  const cwd = header?.cwd ?? embeddedCwd ?? dbSummary?.cwd
  const title = header?.title ?? dbSummary?.title ?? firstUserTitle
  const finalCreatedAt = createdAt ?? header?.createdAt
  const finalUpdatedAt = updatedAt ?? header?.updatedAt

  const nextEventCursor = !skipEvents && eventStart + eventsSlice.length < totalEventCount
    ? eventStart + eventsSlice.length
    : undefined

  const nextTurnCursor = !skipTurns && turnStart + domainTurnsSlice.length < totalDomainTurnCount
    ? turnStart + domainTurnsSlice.length
    : undefined

  return {
    index: {
      sessionId,
      agentTool: 'agy',
      sourceFormat: `${AGY_SNAPSHOT_FORMAT}/v1`,
      contentHash: sha256,
      ...(title ? { title } : {}),
      ...(modelId ? { modelId } : {}),
      ...(finalCreatedAt ? { createdAt: finalCreatedAt } : {}),
      ...(finalUpdatedAt ? { updatedAt: finalUpdatedAt } : {}),
      schemaVersion: 1,
      turnCount: turns.length,
      messageCount,
      totalTokens,
    },
    ...(cwd ? { cwd } : {}),
    turns,
    eventsPage: skipEvents
      ? {
          events: [],
          firstSequence: 0,
          lastSequence: 0,
          unparsedCount: 0,
          gapCount: 0,
          completeness: 'complete',
        }
      : {
          events: eventsSlice,
          firstSequence: eventsSlice[0]?.sequence ?? 0,
          lastSequence: eventsSlice.at(-1)?.sequence ?? 0,
          unparsedCount: eventStart === 0 ? unparsedCount : 0,
          gapCount: eventStart === 0 ? gapCount : 0,
          completeness: 'complete',
          ...(nextEventCursor !== undefined ? { nextCursor: nextEventCursor } : {}),
        },
    domainTurnsPage: skipTurns
      ? {
          turns: [],
          touchedFiles: [],
        }
      : {
          turns: domainTurnsSlice,
          touchedFiles: [...pageTouchedFiles],
          ...(nextTurnCursor !== undefined ? { nextCursor: nextTurnCursor } : {}),
        },
  }
}

export async function captureAgyText(file: string | undefined, command: SessionCaptureTextCommand): Promise<SessionCaptureTextResult> {
  return await readSessionText(file, command, entry => {
    if (entry.source === 'SYSTEM' || entry.type === 'SYSTEM_MESSAGE' || entry.type === 'TOOL_RESULT') return
    const role = classifyRecordRole(entry)
    if (role !== 'user' && role !== 'assistant') return
    const files = new Set<string>()
    extractTouchedFilesFromToolCalls(extractToolCalls(entry), files)
    const text = visibleText(entry.content)
    return {
      touchedFiles: [...files],
      message: {
        id: entry.step_index !== undefined ? 'step-' + String(entry.step_index) : stringField(entry.id),
        role, content: role === 'user' ? stripUserRequestEnvelope(text) : text,
        createdAt: extractTimestamp(entry), phase: replyPhase(entry.phase, entry.finish_reason),
      },
    }
  })
}
