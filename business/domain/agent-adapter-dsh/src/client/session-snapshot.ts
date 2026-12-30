// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureTextCommand, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { objectField, readSessionText, replyPhase, textField, visibleText } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS, SESSION_SNAPSHOT_EXTRACT_MAX_TURNS, SESSION_SNAPSHOT_MAX_BYTES, SESSION_SNAPSHOT_MAX_LIMIT, type SessionSnapshotExtractDomainTurn, type SessionSnapshotExtractEvent, type SessionSnapshotExtractResult, type SessionSnapshotExtractTurn, type SessionSnapshotInspectResult, type SessionSnapshotMessage, type SessionSnapshotMessagePart, type SessionSnapshotReadMessagesResult, type SessionSnapshotVerifyExpected, type SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { decodeDshFrames, decodeDshSessionPayload, isZstdMagicAt } from './zstd-frames.js'

const FILE_EDIT_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'create_file',
  'patch',
  'patch_file',
  'multi_edit',
  'str_replace_editor',
])
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetPath', 'file'] as const
const PATCH_FILE_PATTERN = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

const finiteNonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
    return value.trim()
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString()
  }
  return undefined
}

function parseJsonlLine(rawLine: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    throw new Error('unsupported-format: invalid DSH session JSONL line')
  }
  if (!isRecord(parsed)) {
    throw new Error('unsupported-format: invalid DSH session JSONL entry')
  }
  return parsed
}

function parseToolArguments(raw: unknown): { obj?: Record<string, unknown>; text: string } {
  if (isRecord(raw)) {
    return { obj: raw, text: JSON.stringify(raw).slice(0, 1000) }
  }
  if (typeof raw !== 'string') {
    return { text: '' }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { text: '' }
  try {
    const parsed = JSON.parse(trimmed)
    if (isRecord(parsed)) {
      return { obj: parsed, text: trimmed.slice(0, 1000) }
    }
    return { text: trimmed.slice(0, 1000) }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { text: trimmed.slice(0, 1000) }
    }
    throw error
  }
}

function extractTouchedFilesFromToolCall(name: string, rawArgs: unknown): string[] {
  const lower = name.toLowerCase()
  if (!FILE_EDIT_TOOLS.has(lower)) return []
  const { obj, text } = parseToolArguments(rawArgs)
  const files = new Set<string>()
  if (obj) {
    for (const key of PATH_ARG_KEYS) {
      const candidate = nonEmptyString(obj[key])
      if (candidate) files.add(candidate)
    }
    if (lower === 'apply_patch' || lower === 'patch') {
      const patchText = nonEmptyString(obj.patch) ?? nonEmptyString(obj.input) ?? nonEmptyString(obj.diff)
      if (patchText) {
        for (const match of patchText.matchAll(PATCH_FILE_PATTERN)) {
          const path = match[1]?.trim()
          if (path) files.add(path)
        }
      }
    }
  } else if ((lower === 'apply_patch' || lower === 'patch') && text) {
    for (const match of text.matchAll(PATCH_FILE_PATTERN)) {
      const path = match[1]?.trim()
      if (path) files.add(path)
    }
  }
  return [...files]
}

interface ParsedToolCall {
  id?: string
  name: string
  rawArguments: unknown
  argsText: string
  touchedFiles: string[]
}

function extractDshTextContent(content: unknown): {
  text: string
  parts: SessionSnapshotMessagePart[]
  toolCalls: ParsedToolCall[]
} {
  if (typeof content === 'string') {
    return {
      text: content,
      parts: content ? [{ type: 'text', text: content }] : [],
      toolCalls: [],
    }
  }
  if (!Array.isArray(content)) {
    return { text: '', parts: [], toolCalls: [] }
  }
  const textParts: string[] = []
  const parts: SessionSnapshotMessagePart[] = []
  const toolCalls: ParsedToolCall[] = []
  for (const item of content) {
    if (!isRecord(item)) continue
    if (item.type === 'text' && typeof item.text === 'string' && item.text) {
      textParts.push(item.text)
      parts.push({ type: 'text', text: item.text })
    } else if (item.type === 'tool-call' || item.type === 'tool_call' || item.type === 'toolCall' || item.type === 'tool_use') {
      const name = nonEmptyString(item.name) ?? nonEmptyString(item.toolName) ?? 'tool'
      const rawArgs = item.arguments ?? item.args ?? item.input
      const parsedArgs = parseToolArguments(rawArgs)
      const summary = `${name}(${parsedArgs.text})`
      parts.push({ type: 'tool-call', name, text: summary })
      toolCalls.push({
        id: nonEmptyString(item.id) ?? nonEmptyString(item.toolCallId),
        name,
        rawArguments: rawArgs,
        argsText: parsedArgs.text,
        touchedFiles: extractTouchedFilesFromToolCall(name, rawArgs),
      })
    }
  }
  return {
    text: textParts.length ? textParts.join('\n') : toolCalls.map(call => `${call.name}(${call.argsText})`).join('\n'),
    parts,
    toolCalls,
  }
}

function extractAssistantToolCalls(data: Record<string, unknown>): ParsedToolCall[] {
  const list = Array.isArray(data.toolCalls) ? data.toolCalls
    : Array.isArray(data.tool_calls) ? data.tool_calls
    : []
  const calls: ParsedToolCall[] = []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const fn = isRecord(entry.function) ? entry.function : undefined
    const name = nonEmptyString(entry.name) ?? nonEmptyString(entry.toolName) ?? nonEmptyString(fn?.name)
    if (!name) continue
    const rawArgs = entry.arguments ?? entry.args ?? entry.input ?? fn?.arguments
    const parsedArgs = parseToolArguments(rawArgs)
    calls.push({
      id: nonEmptyString(entry.id) ?? nonEmptyString(entry.toolCallId),
      name,
      rawArguments: rawArgs,
      argsText: parsedArgs.text,
      touchedFiles: extractTouchedFilesFromToolCall(name, rawArgs),
    })
  }
  return calls
}

function extractUsageTokens(usage: unknown): { inputTokens: number; outputTokens: number; totalTokens: number } {
  if (!isRecord(usage)) return { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const input = finiteNonNegative(usage.inputTokens ?? usage.input ?? usage.promptTokens ?? usage.prompt_tokens)
  const cacheRead = finiteNonNegative(usage.cacheReadTokens ?? usage.cacheRead ?? usage.cachedInputTokens)
  const cacheWrite = finiteNonNegative(usage.cacheWriteTokens ?? usage.cacheWrite)
  const output = finiteNonNegative(usage.outputTokens ?? usage.output ?? usage.completionTokens ?? usage.completion_tokens)
  const reasoning = finiteNonNegative(usage.reasoningTokens ?? usage.reasoning)
  const declaredTotal = finiteNonNegative(usage.totalTokens ?? usage.total ?? usage.total_tokens)
  const inputTokens = input + cacheRead + cacheWrite
  const outputTokens = output + reasoning
  const totalTokens = Math.max(declaredTotal, inputTokens + outputTokens)
  return { inputTokens, outputTokens, totalTokens }
}

async function readAndDecodeDshFile(filePath: string): Promise<{
  rawBytes: Buffer
  sha256: string
  records: Record<string, unknown>[]
}> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1) {
      throw new Error('unsupported-format: DSH snapshot is not a non-empty regular file')
    }
    if (info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('capacity-exceeded: DSH snapshot exceeds byte budget')
    }
    const rawBytes = await file.readFile()
    const sha256 = createHash('sha256').update(rawBytes).digest('hex')
    const decoded = decodeDshSessionPayload(rawBytes, { requireZstd: filePath.endsWith('.zstd') })
    const records: Record<string, unknown>[] = []
    for (const rawLine of decoded.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      records.push(parseJsonlLine(line))
    }
    return { rawBytes, sha256, records }
  } finally {
    await file.close()
  }
}

export async function inspectDshSnapshot(filePath: string): Promise<SessionSnapshotInspectResult> {
  const { sha256, records } = await readAndDecodeDshFile(filePath)
  let sessionId = ''
  let cwd = ''
  let explicitTitle: string | undefined
  let firstUserTitle: string | undefined
  let turnCounter = 0

  for (const rec of records) {
    const data = isRecord(rec.data) ? rec.data : undefined
    if (rec.type === 'session' || rec.type === 'session/create' || (!sessionId && (rec.sessionId || data?.sessionId))) {
      const id = nonEmptyString(data?.sessionId) ?? nonEmptyString(data?.id) ?? nonEmptyString(rec.sessionId) ?? nonEmptyString(rec.id)
      const dir = nonEmptyString(data?.cwd) ?? nonEmptyString(rec.cwd)
      if (id && !sessionId) sessionId = id
      if (dir && !cwd) cwd = dir
      continue
    }
    if (rec.type === 'session/title') {
      const title = nonEmptyString(data?.title) ?? nonEmptyString(rec.title)
      if (title) explicitTitle = title.slice(0, 256)
      continue
    }
    if (rec.type === 'user/message') {
      const source = isRecord(data?.source) ? data.source : undefined
      if (source?.kind !== 'user') continue
      turnCounter++
      if (!firstUserTitle) {
        const text = extractDshTextContent(data?.content ?? data?.text ?? data?.message).text.trim()
        if (text) firstUserTitle = text.slice(0, 256)
      }
    }
  }

  const checkpoint = sha256.slice(0, 32)
  const title = explicitTitle ?? firstUserTitle
  let reason: string | undefined
  if (!sessionId) reason = 'DSH session/create sessionId is missing'
  else if (!cwd) reason = 'DSH session/create cwd is missing'

  return {
    format: 'dsh-session-jsonl-zstd',
    schemaVersion: 1,
    sessionId,
    checkpoint,
    cwd,
    ...(title ? { title } : {}),
    turnCounter,
    compatible: reason === undefined,
    ...(reason !== undefined ? { reason } : {}),
  }
}

export async function verifyDshSnapshot(
  filePath: string,
  expected: SessionSnapshotVerifyExpected,
): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 1) {
    throw new Error('unsupported-format: unsupported DSH session schemaVersion')
  }
  const { rawBytes, sha256, records } = await readAndDecodeDshFile(filePath)
  let sessionId = ''
  let cwd = ''
  for (const rec of records) {
    const data = isRecord(rec.data) ? rec.data : undefined
    if (rec.type === 'session' || rec.type === 'session/create' || (!sessionId && (rec.sessionId || data?.sessionId))) {
      sessionId = nonEmptyString(data?.sessionId) ?? nonEmptyString(data?.id) ?? nonEmptyString(rec.sessionId) ?? nonEmptyString(rec.id) ?? sessionId
      cwd = nonEmptyString(data?.cwd) ?? nonEmptyString(rec.cwd) ?? cwd
      if (sessionId && cwd) break
    }
  }
  const checkpoint = sha256.slice(0, 32)
  if (
    rawBytes.length !== expected.bytes
    || sha256 !== expected.sha256
    || checkpoint !== expected.checkpoint
    || !sessionId
    || sessionId !== expected.sessionId
    || !cwd
    || cwd !== expected.cwd
  ) {
    throw new Error('digest-mismatch: DSH native snapshot metadata or full digest differs')
  }
  return { ok: true }
}

export async function readDshSnapshotMessages(
  filePath: string,
  offset: number,
  limit: number,
): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_SNAPSHOT_MAX_LIMIT) {
    throw new Error('Invalid message page')
  }
  const { records } = await readAndDecodeDshFile(filePath)
  const all: SessionSnapshotMessage[] = []

  for (const rec of records) {
    const data = isRecord(rec.data) ? rec.data : undefined
    if (rec.type === 'user/message') {
      const source = isRecord(data?.source) ? data.source : undefined
      if (source?.kind !== 'user') continue
      const extracted = extractDshTextContent(data?.content ?? data?.text ?? data?.message)
      if (!extracted.text) continue
      all.push({
        role: 'user',
        content: extracted.text,
        ...(extracted.parts.length ? { parts: extracted.parts } : {}),
        compressed: false,
      })
    } else if (rec.type === 'assistant/message' && data) {
      const extracted = extractDshTextContent(
        data.content !== undefined ? data.content : data.text !== undefined ? data.text : isRecord(data.message) ? data.message.content : undefined,
      )
      const extraCalls = extractAssistantToolCalls(data)
      const parts: SessionSnapshotMessagePart[] = [...extracted.parts]
      for (const call of extraCalls) {
        parts.push({ type: 'tool-call', name: call.name, text: `${call.name}(${call.argsText})` })
      }
      const content = extracted.text || extraCalls.map(call => `${call.name}(${call.argsText})`).join('\n')
      if (!content && !parts.length) continue
      all.push({
        role: 'assistant',
        content,
        ...(parts.length ? { parts } : {}),
        compressed: false,
      })
    } else if (rec.type === 'tool-call' && data) {
      const name = nonEmptyString(data.name) ?? nonEmptyString(data.toolName) ?? nonEmptyString(rec.name) ?? 'tool'
      const parsedArgs = parseToolArguments(data.arguments ?? data.args ?? data.input)
      const summary = `${name}(${parsedArgs.text})`
      all.push({
        role: 'assistant',
        content: summary,
        parts: [{ type: 'tool-call', name, text: summary }],
        compressed: false,
      })
    } else if ((rec.type === 'tool-result' || rec.type === 'tool/result') && data) {
      const toolName = nonEmptyString(data.name) ?? nonEmptyString(data.toolName)
      const extracted = extractDshTextContent(data.content ?? data.output ?? data.result)
      const text = extracted.text.slice(0, 2000)
      if (!text && !toolName) continue
      all.push({
        role: 'tool',
        content: text || `${toolName} result`,
        ...(toolName ? { parts: [{ type: 'tool-result', name: toolName, text }] } : {}),
        compressed: false,
      })
    }
  }

  const page = all.slice(offset, offset + limit)
  const next = offset + page.length
  return {
    messages: page,
    total: all.length,
    ...(next < all.length ? { next } : {}),
  }
}

export async function extractDshSnapshot(
  filePath: string,
  options?: { eventCursor?: number; turnCursor?: number; maxEvents?: number; maxTurns?: number; skipEvents?: boolean; skipTurns?: boolean },
): Promise<SessionSnapshotExtractResult> {
  const skipEvents = options?.skipEvents === true || (options?.eventCursor === undefined && (options?.turnCursor ?? 0) > 0)
  const skipTurns = options?.skipTurns === true || (options?.turnCursor === undefined && (options?.eventCursor ?? 0) > 0)
  const eventStart = options?.eventCursor ?? 0
  const turnStart = options?.turnCursor ?? 0
  const maxEvents = options?.maxEvents ?? SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS
  const maxTurns = options?.maxTurns ?? SESSION_SNAPSHOT_EXTRACT_MAX_TURNS

  const { sha256, records } = await readAndDecodeDshFile(filePath)
  let sessionId = ''
  let cwd: string | undefined
  let explicitTitle: string | undefined
  let firstUserTitle: string | undefined
  let modelProvider: string | undefined
  let modelId: string | undefined
  let createdAt: string | undefined
  let updatedAt: string | undefined
  let totalTokens = 0
  let messageCount = 0

  const turns: SessionSnapshotExtractTurn[] = []
  let activeTurn: SessionSnapshotExtractTurn | undefined
  let currentTurnNumber = 0
  let currentTurnId: string | undefined
  const allEvents: SessionSnapshotExtractEvent[] = []
  const allDomainTurns: SessionSnapshotExtractDomainTurn[] = []
  const allTouchedFiles = new Set<string>()
  const pendingTurnTouched = new Set<string>()
  let lastAssistantDomainTurn: SessionSnapshotExtractDomainTurn | undefined
  let sequence = 0

  const ensureTurn = (ts: string) => {
    if (!activeTurn) {
      currentTurnNumber++
      currentTurnId = `turn-${currentTurnNumber}`
      activeTurn = {
        turnNumber: currentTurnNumber,
        turnId: currentTurnId,
        startedAt: ts,
        endedAt: ts,
      }
      turns.push(activeTurn)
    } else {
      activeTurn.endedAt = ts
      const startMs = activeTurn.startedAt ? Date.parse(activeTurn.startedAt) : NaN
      const endMs = Date.parse(ts)
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        activeTurn.durationMs = endMs - startMs
      }
    }
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!
    const data = isRecord(rec.data) ? rec.data : undefined
    const ts = normalizeIsoTimestamp(rec.timestamp ?? rec.time ?? rec.createdAt ?? data?.timestamp ?? data?.createdAt)
    if (ts) {
      createdAt ??= ts
      updatedAt = ts
    }
    const effectiveTs = ts ?? createdAt ?? new Date(0).toISOString()
    const eventKey = nonEmptyString(rec.id) ?? `line-${i + 1}`

    if (rec.type === 'session' || rec.type === 'session/create') {
      sessionId = nonEmptyString(data?.sessionId) ?? nonEmptyString(data?.id) ?? nonEmptyString(rec.sessionId) ?? nonEmptyString(rec.id) ?? sessionId
      cwd = nonEmptyString(data?.cwd) ?? nonEmptyString(rec.cwd) ?? cwd
      modelProvider = nonEmptyString(data?.provider) ?? nonEmptyString(data?.modelProvider) ?? modelProvider
      modelId = nonEmptyString(data?.model) ?? nonEmptyString(data?.modelId) ?? modelId
      continue
    }

    if (rec.type === 'request/context' && data) {
      modelProvider = nonEmptyString(data.provider) ?? nonEmptyString(data.modelProvider) ?? modelProvider
      modelId = nonEmptyString(data.model) ?? nonEmptyString(data.modelId) ?? modelId
      continue
    }

    if (rec.type === 'session/title') {
      const title = nonEmptyString(data?.title) ?? nonEmptyString(rec.title)
      if (title) explicitTitle = title.slice(0, 256)
      continue
    }

    if (rec.type === 'user/message') {
      const source = isRecord(data?.source) ? data.source : undefined
      if (source?.kind !== 'user') continue
      const extracted = extractDshTextContent(data?.content ?? data?.text ?? data?.message)
      messageCount++
      currentTurnNumber++
      currentTurnId = `turn-${currentTurnNumber}`
      activeTurn = {
        turnNumber: currentTurnNumber,
        turnId: currentTurnId,
        startedAt: effectiveTs,
        endedAt: effectiveTs,
      }
      turns.push(activeTurn)
      pendingTurnTouched.clear()
      lastAssistantDomainTurn = undefined
      if (!firstUserTitle && extracted.text.trim()) {
        firstUserTitle = extracted.text.trim().slice(0, 256)
      }
      sequence++
      allEvents.push({
        eventId: `dsh:${eventKey}:${sequence}`,
        sequence,
        eventType: 'message.user',
        turnId: currentTurnId,
        actorKind: 'user',
        actorRole: 'user',
        occurredAt: effectiveTs,
      })
      if (extracted.text.trim()) {
        allDomainTurns.push({
          turnId: `${currentTurnId}-u-${eventKey}`,
          turnNumber: currentTurnNumber,
          role: 'user',
          content: extracted.text,
          createdAt: effectiveTs,
        })
      }
      continue
    }

    if (rec.type === 'assistant/message' && data) {
      messageCount++
      ensureTurn(effectiveTs)
      const nestedMsg = isRecord(data.message) ? data.message : undefined
      const nestedSource = nestedMsg && isRecord(nestedMsg.source) ? nestedMsg.source : undefined
      modelProvider = nonEmptyString(data.provider) ?? nonEmptyString(data.modelProvider) ?? nonEmptyString(nestedSource?.provider) ?? modelProvider
      modelId = nonEmptyString(data.model) ?? nonEmptyString(data.modelId) ?? nonEmptyString(nestedSource?.model) ?? modelId
      const stopReason = nonEmptyString(data.stopReason) ?? nonEmptyString(data.finishReason) ?? nonEmptyString(nestedMsg?.stopReason)
      if (stopReason && activeTurn) activeTurn.endReason = stopReason

      const usage = extractUsageTokens(data.usage ?? nestedMsg?.usage)
      totalTokens += usage.totalTokens

      const extracted = extractDshTextContent(
        data.content !== undefined ? data.content : data.text !== undefined ? data.text : isRecord(data.message) ? data.message.content : undefined,
      )
      const calls = [...extracted.toolCalls, ...extractAssistantToolCalls(data)]

      sequence++
      allEvents.push({
        eventId: `dsh:${eventKey}:${sequence}`,
        sequence,
        eventType: 'message.assistant',
        turnId: currentTurnId,
        actorKind: 'agent',
        actorRole: 'assistant',
        occurredAt: effectiveTs,
        ...(usage.inputTokens > 0 ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens > 0 ? { outputTokens: usage.outputTokens } : {}),
        ...(stopReason === 'error' ? { outcome: 'error' } : {}),
      })

      for (const call of calls) {
        for (const file of call.touchedFiles) {
          allTouchedFiles.add(file)
          pendingTurnTouched.add(file)
        }
        sequence++
        allEvents.push({
          eventId: `dsh:${eventKey}:tool:${sequence}`,
          sequence,
          eventType: 'tool.call',
          turnId: currentTurnId,
          actorKind: 'agent',
          actorRole: 'assistant',
          occurredAt: effectiveTs,
          toolName: call.name,
          toolKind: call.touchedFiles.length > 0 ? 'file_edit' : 'tool',
        })
      }

      if (extracted.text.trim() || pendingTurnTouched.size > 0) {
        const domainTurn: SessionSnapshotExtractDomainTurn = {
          turnId: `${currentTurnId}-a-${eventKey}`,
          turnNumber: currentTurnNumber,
          role: 'assistant',
          content: extracted.text || [...pendingTurnTouched].map(file => `edited ${file}`).join('\n'),
          ...(pendingTurnTouched.size > 0 ? { touchedFiles: [...pendingTurnTouched] } : {}),
          createdAt: effectiveTs,
        }
        allDomainTurns.push(domainTurn)
        lastAssistantDomainTurn = domainTurn
        pendingTurnTouched.clear()
      }
      continue
    }

    if (rec.type === 'tool-call' && data) {
      ensureTurn(effectiveTs)
      const name = nonEmptyString(data.name) ?? nonEmptyString(data.toolName) ?? nonEmptyString(rec.name) ?? 'tool'
      const rawArgs = data.arguments ?? data.args ?? data.input
      const touched = extractTouchedFilesFromToolCall(name, rawArgs)
      for (const file of touched) {
        allTouchedFiles.add(file)
        if (lastAssistantDomainTurn) {
          lastAssistantDomainTurn.touchedFiles ??= []
          if (!lastAssistantDomainTurn.touchedFiles.includes(file)) {
            lastAssistantDomainTurn.touchedFiles.push(file)
          }
        } else {
          pendingTurnTouched.add(file)
        }
      }
      sequence++
      allEvents.push({
        eventId: `dsh:${eventKey}:tool:${sequence}`,
        sequence,
        eventType: 'tool.call',
        turnId: currentTurnId,
        actorKind: 'agent',
        actorRole: 'assistant',
        occurredAt: effectiveTs,
        toolName: name,
        toolKind: touched.length > 0 ? 'file_edit' : 'tool',
      })
      continue
    }

    if ((rec.type === 'tool-result' || rec.type === 'tool/result') && data) {
      const toolName = nonEmptyString(data.name) ?? nonEmptyString(data.toolName)
      const isError = data.isError === true || data.error !== undefined
      sequence++
      allEvents.push({
        eventId: `dsh:${eventKey}:result:${sequence}`,
        sequence,
        eventType: 'tool.result',
        turnId: currentTurnId,
        actorKind: 'tool',
        actorRole: 'tool',
        occurredAt: effectiveTs,
        ...(toolName ? { toolName } : {}),
        outcome: isError ? 'error' : 'ok',
      })
    }
  }

  if (!sessionId) {
    throw new Error('unsupported-format: DSH session/create sessionId is missing')
  }

  const unparsedCount = 0
  const gapCount = 0
  const eventsSlice = skipEvents ? [] : allEvents.slice(eventStart, eventStart + maxEvents)
  const nextEventCursor = !skipEvents && eventStart + eventsSlice.length < allEvents.length
    ? eventStart + eventsSlice.length
    : undefined

  const domainSlice = skipTurns ? [] : allDomainTurns.slice(turnStart, turnStart + maxTurns)
  const nextTurnCursor = !skipTurns && turnStart + domainSlice.length < allDomainTurns.length
    ? turnStart + domainSlice.length
    : undefined

  const title = explicitTitle ?? firstUserTitle
  return {
    index: {
      sessionId,
      agentTool: 'dsh',
      sourceFormat: 'dsh-session-jsonl-zstd/v1',
      contentHash: sha256,
      ...(title ? { title } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      schemaVersion: 1,
      turnCount: turns.length,
      messageCount,
      totalTokens,
    },
    ...(cwd ? { cwd } : {}),
    turns: eventStart === 0 && turnStart === 0 ? turns : [],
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
          turns: domainSlice,
          touchedFiles: turnStart === 0 ? [...allTouchedFiles] : [],
          ...(nextTurnCursor !== undefined ? { nextCursor: nextTurnCursor } : {}),
        },
  }
}

export async function captureDshText(file: string | undefined, command: SessionCaptureTextCommand): Promise<SessionCaptureTextResult> {
  let pending: { turn: unknown; message: { phase: ReturnType<typeof replyPhase> } } | undefined
  let earlierCompletion = false
  const result = await readSessionText(file, command, entry => {
    const data = objectField(entry.data)
    if (entry.type === 'session' || entry.type === 'session/create') {
      pending = undefined
      return { sessionId: textField(data?.sessionId ?? data?.id ?? entry.sessionId ?? entry.id), cwd: textField(data?.cwd ?? entry.cwd) }
    }
    if (entry.type === 'session/title') return { title: textField(data?.title ?? entry.title) }
    if (entry.type === 'turn/end' && data) {
      if (objectField(data.reason)?.kind === 'completed') {
        if (!pending) earlierCompletion = true
        else if (data.turn !== undefined && pending.turn === data.turn && pending.message.phase === 'unknown') pending.message.phase = 'final'
      }
      pending = undefined
      return
    }
    if (!data || (entry.type !== 'user/message' && entry.type !== 'assistant/message')) return
    if (entry.type === 'user/message' && objectField(data.source)?.kind !== 'user') return
    const nested = objectField(data.message)
    const content = data.content ?? data.text ?? nested?.content ?? textField(data.message)
    const calls = [...extractDshTextContent(content).toolCalls, ...extractAssistantToolCalls(data)]
    const role = entry.type === 'user/message' ? 'user' as const : 'assistant' as const
    const message = {
      id: textField(nested?.id ?? data.id ?? entry.id), role, content: visibleText(content),
      phase: replyPhase(data.phase ?? nested?.phase, data.stopReason ?? data.finishReason ?? nested?.stopReason),
      createdAt: normalizeIsoTimestamp(entry.timestamp ?? entry.time ?? entry.createdAt ?? data.timestamp ?? data.createdAt),
    }
    if (role === 'assistant' && calls.length && message.phase === 'unknown') message.phase = 'progress'
    pending = role === 'assistant' ? { turn: data.turn, message } : undefined
    return { touchedFiles: calls.flatMap(call => call.touchedFiles), message }
  }, {
    compression: {
      matches: prefix => {
        const compressed = isZstdMagicAt(prefix)
        if (!compressed && file?.endsWith('.zstd')) throw new Error('unsupported-format: expected Zstd-compressed DSH session file')
        return compressed
      },
      decode: decodeDshFrames,
    },
  })
  if (!result.replace && earlierCompletion) return await captureDshText(file, { ...command, cursor: undefined })
  return result
}
