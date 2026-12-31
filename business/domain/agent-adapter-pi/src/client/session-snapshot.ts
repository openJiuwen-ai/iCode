// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureTextCommand, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { objectField, readSessionText, replyPhase, textField, visibleText } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS, SESSION_SNAPSHOT_EXTRACT_MAX_TURNS, SESSION_SNAPSHOT_MAX_BYTES, SESSION_SNAPSHOT_MAX_LIMIT, type SessionSnapshotExtractDomainTurn, type SessionSnapshotExtractEvent, type SessionSnapshotExtractResult, type SessionSnapshotExtractTurn, type SessionSnapshotInspectResult, type SessionSnapshotMessage, type SessionSnapshotMessagePart, type SessionSnapshotReadMessagesResult, type SessionSnapshotVerifyExpected, type SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'

const STREAM_CHUNK_BYTES = 256 * 1024
const FILE_EDIT_TOOLS = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'create_file',
  'patch_file',
  'multi_edit',
  'str_replace_editor',
])
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetPath'] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

const finiteNonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0

function parseJsonlObject(rawLine: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    throw new Error('unsupported-format: invalid Pi session JSONL line')
  }
  if (!isRecord(parsed)) {
    throw new Error('unsupported-format: invalid Pi session JSONL entry')
  }
  return parsed
}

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

function extractPiContentParts(content: unknown): {
  text: string
  parts: SessionSnapshotMessagePart[]
  toolCalls: Array<{ id?: string; name: string; arguments?: Record<string, unknown>; argsText: string }>
} {
  if (typeof content === 'string') {
    const trimmed = content
    return {
      text: trimmed,
      parts: trimmed ? [{ type: 'text', text: trimmed }] : [],
      toolCalls: [],
    }
  }
  if (!Array.isArray(content)) {
    return { text: '', parts: [], toolCalls: [] }
  }
  const textSegments: string[] = []
  const parts: SessionSnapshotMessagePart[] = []
  const toolCalls: Array<{ id?: string; name: string; arguments?: Record<string, unknown>; argsText: string }> = []
  for (const item of content) {
    if (!isRecord(item)) continue
    if (item.type === 'text' && typeof item.text === 'string' && item.text) {
      textSegments.push(item.text)
      parts.push({ type: 'text', text: item.text })
    } else if (item.type === 'toolCall' || item.type === 'tool_use') {
      const name = nonEmptyString(item.name) ?? 'tool'
      const rawArgs = item.arguments ?? item.input
      const argsObj = isRecord(rawArgs) ? rawArgs : undefined
      const argsText = typeof rawArgs === 'string'
        ? rawArgs.slice(0, 1000)
        : argsObj
          ? JSON.stringify(argsObj).slice(0, 1000)
          : ''
      const summary = `${name}(${argsText})`
      parts.push({ type: 'tool-call', name, text: summary })
      toolCalls.push({
        id: nonEmptyString(item.id),
        name,
        arguments: argsObj,
        argsText,
      })
    }
  }
  const combinedText = textSegments.length
    ? textSegments.join('\n')
    : toolCalls.map(call => `${call.name}(${call.argsText})`).join('\n')
  return { text: combinedText, parts, toolCalls }
}

function extractTouchedFileFromToolCall(name: string, args?: Record<string, unknown>): string | undefined {
  if (!FILE_EDIT_TOOLS.has(name.toLowerCase()) || !args) return undefined
  for (const key of PATH_ARG_KEYS) {
    const candidate = nonEmptyString(args[key])
    if (candidate) return candidate
  }
  return undefined
}

async function streamPiJsonlFile(
  filePath: string,
  onLine: (rec: Record<string, unknown>, lineNumber: number) => void,
): Promise<{ sha256: string; bytes: number }> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1) {
      throw new Error('unsupported-format: Pi snapshot is not a non-empty regular file')
    }
    if (info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('capacity-exceeded: Pi snapshot exceeds byte budget')
    }
    const digest = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(STREAM_CHUNK_BYTES)
    let remainder = ''
    let lineNumber = 0

    const consume = (rawLine: string) => {
      const trimmed = rawLine.trim()
      if (!trimmed) return
      lineNumber++
      onLine(parseJsonlObject(trimmed), lineNumber)
    }

    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) {
        throw new Error('unsupported-format: truncated Pi snapshot')
      }
      const part = buffer.subarray(0, read.bytesRead)
      digest.update(part)
      remainder += decoder.decode(part, { stream: offset + part.length < info.size })
      let nl: number
      while ((nl = remainder.indexOf('\n')) >= 0) {
        consume(remainder.slice(0, nl))
        remainder = remainder.slice(nl + 1)
      }
      offset += part.length
    }
    remainder += decoder.decode()
    if (remainder.trim()) consume(remainder)

    return { sha256: digest.digest('hex'), bytes: info.size }
  } finally {
    await file.close()
  }
}

export async function inspectPiSnapshot(filePath: string): Promise<SessionSnapshotInspectResult> {
  let sessionId = ''
  let cwd = ''
  let schemaVersion = 0
  let infoTitle: string | undefined
  let firstUserTitle: string | undefined
  let turnCounter = 0

  const { sha256 } = await streamPiJsonlFile(filePath, (rec, lineNumber) => {
    if (lineNumber === 1) {
      if (rec.type === 'session') {
        schemaVersion = typeof rec.version === 'number' ? rec.version : 0
        sessionId = nonEmptyString(rec.id) ?? ''
        cwd = nonEmptyString(rec.cwd) ?? ''
      }
      return
    }
    if (rec.type === 'session_info') {
      const name = nonEmptyString(rec.name)
      if (name) infoTitle = name.slice(0, 256)
      return
    }
    if (rec.type === 'message' && isRecord(rec.message) && rec.message.role === 'user') {
      turnCounter++
      if (!firstUserTitle) {
        const extracted = extractPiContentParts(rec.message.content).text.trim()
        if (extracted) firstUserTitle = extracted.slice(0, 256)
      }
    }
  })

  const checkpoint = sha256.slice(0, 32)
  const title = infoTitle ?? firstUserTitle
  let reason: string | undefined
  if (schemaVersion !== 3) reason = `Pi session JSONL schemaVersion must be 3 (got ${schemaVersion})`
  else if (!sessionId) reason = 'Pi session header id is missing'
  else if (!cwd) reason = 'Pi session header cwd is missing'

  return {
    format: 'pi-session-jsonl',
    schemaVersion: schemaVersion || 3,
    sessionId,
    checkpoint,
    cwd,
    ...(title ? { title } : {}),
    turnCounter,
    compatible: reason === undefined,
    ...(reason !== undefined ? { reason } : {}),
  }
}

export async function verifyPiSnapshot(
  filePath: string,
  expected: SessionSnapshotVerifyExpected,
): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 3) {
    throw new Error('unsupported-format: unsupported Pi session schemaVersion')
  }
  let sessionId = ''
  let cwd = ''
  let schemaVersion = 0

  const { sha256, bytes } = await streamPiJsonlFile(filePath, (rec, lineNumber) => {
    if (lineNumber === 1) {
      if (rec.type !== 'session' || rec.version !== 3) {
        throw new Error('unsupported-format: Pi session JSONL v3 header required')
      }
      schemaVersion = rec.version
      sessionId = nonEmptyString(rec.id) ?? ''
      cwd = nonEmptyString(rec.cwd) ?? ''
    }
  })

  const checkpoint = sha256.slice(0, 32)
  if (
    bytes !== expected.bytes
    || sha256 !== expected.sha256
    || checkpoint !== expected.checkpoint
    || schemaVersion !== expected.schemaVersion
    || !sessionId
    || sessionId.toLowerCase() !== expected.sessionId.toLowerCase()
    || (cwd && cwd !== expected.cwd)
  ) {
    throw new Error('digest-mismatch: Pi native snapshot metadata or full digest differs')
  }
  return { ok: true }
}

export async function readPiSnapshotMessages(
  filePath: string,
  offset: number,
  limit: number,
): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_SNAPSHOT_MAX_LIMIT) {
    throw new Error('Invalid message page')
  }

  let total = 0
  const page: SessionSnapshotMessage[] = []
  const pushMessage = (msg: SessionSnapshotMessage) => {
    if (total >= offset && page.length < limit) {
      page.push(msg)
    }
    total++
  }

  await streamPiJsonlFile(filePath, (rec, lineNumber) => {
    if (lineNumber === 1) {
      if (rec.type !== 'session' || rec.version !== 3) {
        throw new Error('unsupported-format: Pi session JSONL v3 header required')
      }
      return
    }
    if (rec.type !== 'message' || !isRecord(rec.message)) return
    const msg = rec.message
    const role = nonEmptyString(msg.role)
    if (role === 'user') {
      const extracted = extractPiContentParts(msg.content)
      if (!extracted.text) return
      pushMessage({
        role: 'user',
        content: extracted.text,
        ...(extracted.parts.length ? { parts: extracted.parts } : {}),
        compressed: false,
      })
    } else if (role === 'assistant') {
      const extracted = extractPiContentParts(msg.content)
      if (!extracted.text && !extracted.parts.length) return
      pushMessage({
        role: 'assistant',
        content: extracted.text,
        ...(extracted.parts.length ? { parts: extracted.parts } : {}),
        compressed: false,
      })
    } else if (role === 'toolResult') {
      const extracted = extractPiContentParts(msg.content)
      const toolName = nonEmptyString(msg.toolName)
      const text = extracted.text.slice(0, 2000)
      if (!text && !toolName) return
      pushMessage({
        role: 'tool',
        content: text || `${toolName} result`,
        ...(toolName ? { parts: [{ type: 'tool-result', name: toolName, text }] } : {}),
        compressed: false,
      })
    }
  })

  const next = offset + page.length
  return {
    messages: page,
    total,
    ...(next < total ? { next } : {}),
  }
}

export async function extractPiSnapshot(
  filePath: string,
  options?: { eventCursor?: number; turnCursor?: number; maxEvents?: number; maxTurns?: number; skipEvents?: boolean; skipTurns?: boolean },
): Promise<SessionSnapshotExtractResult> {
  const skipEvents = options?.skipEvents === true || (options?.eventCursor === undefined && (options?.turnCursor ?? 0) > 0)
  const skipTurns = options?.skipTurns === true || (options?.turnCursor === undefined && (options?.eventCursor ?? 0) > 0)
  const eventStart = options?.eventCursor ?? 0
  const turnStart = options?.turnCursor ?? 0
  const maxEvents = options?.maxEvents ?? SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS
  const maxTurns = options?.maxTurns ?? SESSION_SNAPSHOT_EXTRACT_MAX_TURNS

  let sessionId = ''
  let cwd: string | undefined
  let parentSessionId: string | undefined
  let infoTitle: string | undefined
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
  let sequence = 0

  const { sha256 } = await streamPiJsonlFile(filePath, (rec, lineNumber) => {
    const ts = normalizeIsoTimestamp(rec.timestamp)
    if (ts) {
      createdAt ??= ts
      updatedAt = ts
    }

    if (lineNumber === 1) {
      if (rec.type !== 'session' || rec.version !== 3) {
        throw new Error('unsupported-format: Pi session JSONL v3 header required')
      }
      sessionId = nonEmptyString(rec.id) ?? ''
      cwd = nonEmptyString(rec.cwd)
      parentSessionId = nonEmptyString(rec.parentSession)
      if (!sessionId) throw new Error('unsupported-format: Pi session header id is missing')
      return
    }

    if (rec.type === 'session_info') {
      const name = nonEmptyString(rec.name)
      if (name) infoTitle = name.slice(0, 256)
      return
    }

    if (rec.type === 'model_change') {
      const provider = nonEmptyString(rec.provider)
      const model = nonEmptyString(rec.modelId) ?? nonEmptyString(rec.model)
      if (provider) modelProvider = provider
      if (model) modelId = model
      return
    }

    if (rec.type !== 'message' || !isRecord(rec.message)) return
    const msg = rec.message
    const role = nonEmptyString(msg.role)
    const entryId = nonEmptyString(rec.id) ?? `line-${lineNumber}`
    const msgTs = normalizeIsoTimestamp(msg.timestamp) ?? ts ?? createdAt ?? new Date(0).toISOString()

    if (role === 'user') {
      const extracted = extractPiContentParts(msg.content)
      messageCount++
      currentTurnNumber++
      currentTurnId = `turn-${currentTurnNumber}`
      activeTurn = {
        turnNumber: currentTurnNumber,
        turnId: currentTurnId,
        startedAt: msgTs,
        endedAt: msgTs,
      }
      turns.push(activeTurn)
      if (!firstUserTitle && extracted.text.trim()) {
        firstUserTitle = extracted.text.trim().slice(0, 256)
      }
      sequence++
      allEvents.push({
        eventId: `pi:${entryId}:${sequence}`,
        sequence,
        eventType: 'message.user',
        turnId: currentTurnId,
        actorKind: 'user',
        actorRole: 'user',
        occurredAt: msgTs,
      })
      if (extracted.text.trim()) {
        allDomainTurns.push({
          turnId: `${currentTurnId}-u-${entryId}`,
          turnNumber: currentTurnNumber,
          role: 'user',
          content: extracted.text,
          createdAt: msgTs,
        })
      }
      return
    }

    if (role === 'assistant') {
      const extracted = extractPiContentParts(msg.content)
      messageCount++
      const provider = nonEmptyString(msg.provider)
      const model = nonEmptyString(msg.model)
      if (provider) modelProvider = provider
      if (model) modelId = model

      let inputTokens = 0
      let outputTokens = 0
      if (isRecord(msg.usage)) {
        const input = finiteNonNegative(msg.usage.input)
        const output = finiteNonNegative(msg.usage.output)
        const reasoning = finiteNonNegative(msg.usage.reasoning)
        const cacheRead = finiteNonNegative(msg.usage.cacheRead)
        const cacheWrite = finiteNonNegative(msg.usage.cacheWrite)
        const declaredTotal = finiteNonNegative(msg.usage.totalTokens)
        inputTokens = input + cacheRead + cacheWrite
        outputTokens = output + reasoning
        totalTokens += Math.max(declaredTotal, inputTokens + outputTokens)
      }

      if (!activeTurn) {
        currentTurnNumber++
        currentTurnId = `turn-${currentTurnNumber}`
        activeTurn = {
          turnNumber: currentTurnNumber,
          turnId: currentTurnId,
          startedAt: msgTs,
          endedAt: msgTs,
        }
        turns.push(activeTurn)
      } else {
        activeTurn.endedAt = msgTs
        const startMs = activeTurn.startedAt ? Date.parse(activeTurn.startedAt) : NaN
        const endMs = Date.parse(msgTs)
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
          activeTurn.durationMs = endMs - startMs
        }
      }
      const stopReason = nonEmptyString(msg.stopReason)
      if (stopReason) activeTurn.endReason = stopReason

      sequence++
      allEvents.push({
        eventId: `pi:${entryId}:${sequence}`,
        sequence,
        eventType: 'message.assistant',
        turnId: currentTurnId,
        actorKind: 'agent',
        actorRole: 'assistant',
        occurredAt: msgTs,
        ...(inputTokens > 0 ? { inputTokens } : {}),
        ...(outputTokens > 0 ? { outputTokens } : {}),
        ...(stopReason === 'error' ? { outcome: 'error' } : {}),
      })

      const turnTouched: string[] = []
      for (const call of extracted.toolCalls) {
        const touched = extractTouchedFileFromToolCall(call.name, call.arguments)
        if (touched) {
          allTouchedFiles.add(touched)
          if (!turnTouched.includes(touched)) turnTouched.push(touched)
        }
        sequence++
        allEvents.push({
          eventId: `pi:${entryId}:tool:${sequence}`,
          sequence,
          eventType: 'tool.call',
          turnId: currentTurnId,
          actorKind: 'agent',
          actorRole: 'assistant',
          occurredAt: msgTs,
          toolName: call.name,
          toolKind: touched ? 'file_edit' : 'tool',
        })
      }

      if (extracted.text.trim() || turnTouched.length > 0) {
        allDomainTurns.push({
          turnId: `${currentTurnId}-a-${entryId}`,
          turnNumber: currentTurnNumber,
          role: 'assistant',
          content: extracted.text || turnTouched.map(file => `edited ${file}`).join('\n'),
          ...(turnTouched.length > 0 ? { touchedFiles: turnTouched } : {}),
          createdAt: msgTs,
        })
      }
      return
    }

    if (role === 'toolResult') {
      const toolName = nonEmptyString(msg.toolName)
      const isError = msg.isError === true
      sequence++
      allEvents.push({
        eventId: `pi:${entryId}:result:${sequence}`,
        sequence,
        eventType: 'tool.result',
        turnId: currentTurnId,
        actorKind: 'tool',
        actorRole: 'tool',
        occurredAt: msgTs,
        ...(toolName ? { toolName } : {}),
        outcome: isError ? 'error' : 'ok',
      })
    }
  })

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

  const title = infoTitle ?? firstUserTitle
  return {
    index: {
      sessionId,
      agentTool: 'pi',
      sourceFormat: 'pi-session-jsonl/v3',
      contentHash: sha256,
      ...(title ? { title } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      schemaVersion: 3,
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

export async function capturePiText(file: string | undefined, command: SessionCaptureTextCommand): Promise<SessionCaptureTextResult> {
  return await readSessionText(file, command, entry => {
    if (entry.type === 'session') {
      if (entry.version !== 3) throw new Error('unsupported-format: Pi session v3 required')
      return { sessionId: textField(entry.id), cwd: textField(entry.cwd) }
    }
    const id = textField(entry.id)
    const branch = id && Object.hasOwn(entry, 'parentId') ? { id, parent: textField(entry.parentId) } : undefined
    if (entry.type === 'session_info') return { branch, title: textField(entry.name) }
    const message = objectField(entry.message)
    if (entry.type !== 'message' || !message || (message.role !== 'user' && message.role !== 'assistant')) return { branch }
    const calls = extractPiContentParts(message.content).toolCalls
    return {
      branch,
      touchedFiles: calls.flatMap(call => extractTouchedFileFromToolCall(call.name, call.arguments) ?? []),
      message: {
        role: message.role, id, createdAt: normalizeIsoTimestamp(message.timestamp ?? entry.timestamp),
        content: visibleText(message.content), phase: replyPhase(message.phase, message.stopReason),
      },
    }
  }, { verifyHeader: true })
}
