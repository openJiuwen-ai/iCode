// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureTextCommand, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { messageDate, objectField, readSessionText, replyPhase, textField, visibleText } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS, SESSION_SNAPSHOT_EXTRACT_MAX_TURNS, SESSION_SNAPSHOT_MAX_BYTES, SESSION_SNAPSHOT_MAX_LIMIT, type SessionSnapshotExtractDomainTurn, type SessionSnapshotExtractEvent, type SessionSnapshotExtractResult, type SessionSnapshotExtractTurn, type SessionSnapshotInspectResult, type SessionSnapshotMessage, type SessionSnapshotMessagePart, type SessionSnapshotReadMessagesResult, type SessionSnapshotVerifyExpected, type SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { isClaudeSessionUuid } from './native-sessions.js'

const STREAM_BUFFER_BYTES = 256 * 1024
const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const CROSS_PLATFORM_ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/])/
const CLAUDE_INJECTED_TAG_NAMES = [
  'local-command-caveat',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'system-reminder',
  'task-notification',
] as const
const CLAUDE_INJECTED_TAG_PATTERN = CLAUDE_INJECTED_TAG_NAMES.join('|')
const LEADING_CLAUDE_INJECTED_BLOCK = new RegExp(
  `^<(${CLAUDE_INJECTED_TAG_PATTERN})(?:\\s[^>]*)?(?:\\/>|>[\\s\\S]*?<\\/\\1>)\\s*`,
  'i',
)
const LEADING_CLAUDE_INJECTED_OPEN = new RegExp(
  `^<(${CLAUDE_INJECTED_TAG_PATTERN})(?:\\s[^>]*)?>`,
  'i',
)

export function isCrossPlatformAbsolutePath(value: string): boolean {
  return value.length > 0 && value.length <= 4096 && !value.includes('\0') && CROSS_PLATFORM_ABSOLUTE_PATH.test(value)
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const nonNegInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0

function parseJsonlObject(rawLine: string, lineNumber: number): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    throw new Error(`unsupported-format: invalid Claude session JSONL line ${lineNumber}`)
  }
  if (!isObject(parsed)) {
    throw new Error(`unsupported-format: invalid Claude session JSONL entry at line ${lineNumber}`)
  }
  return parsed
}

export async function streamClaudeJsonlFile(
  filePath: string,
  onRecord: (record: Record<string, unknown>, lineNumber: number) => void,
): Promise<{ sha256: string; bytes: number; lineCount: number }> {
  if (!isAbsolute(filePath)) {
    throw new Error('unsafe-path: Claude snapshot path must be absolute')
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('unsupported-format: Claude snapshot is not a valid non-empty regular file')
    }
    const digest = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(STREAM_BUFFER_BYTES)
    let remainder = ''
    let lineCount = 0

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return
      lineCount += 1
      onRecord(parseJsonlObject(line, lineCount), lineCount)
    }

    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('unsupported-format: truncated Claude snapshot')
      const part = buffer.subarray(0, read.bytesRead)
      digest.update(part)
      remainder += decoder.decode(part, { stream: true })
      let pos = 0
      let nl: number
      while ((nl = remainder.indexOf('\n', pos)) >= 0) {
        consumeLine(remainder.slice(pos, nl))
        pos = nl + 1
      }
      if (pos > 0) remainder = remainder.slice(pos)
      offset += part.length
    }
    remainder += decoder.decode()
    if (remainder.trim()) consumeLine(remainder)
    if (lineCount < 1) throw new Error('unsupported-format: empty Claude session JSONL')
    return { sha256: digest.digest('hex'), bytes: info.size, lineCount }
  } finally {
    await file.close()
  }
}

export function isClaudeUserPromptEntry(entry: Record<string, unknown>): boolean {
  if (entry.type !== 'user' || entry.isMeta === true) return false
  const message = isObject(entry.message) ? entry.message : undefined
  const content = message ? message.content : entry.content
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content)) return false
  return content.some(block => {
    if (!isObject(block)) return false
    if (block.type === 'tool_result') return false
    if (block.type === 'text') return typeof block.text === 'string' && block.text.trim().length > 0
    return true
  })
}

export function extractClaudeUsageTokens(usage: unknown): { inputTokens: number; outputTokens: number; cacheHitTokens: number } {
  if (!isObject(usage)) return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 }
  const baseInput = nonNegInt(usage.input_tokens)
  const cacheCreate = nonNegInt(usage.cache_creation_input_tokens)
  const cacheRead = nonNegInt(usage.cache_read_input_tokens)
  const output = nonNegInt(usage.output_tokens)
  return {
    inputTokens: baseInput + cacheCreate + cacheRead,
    outputTokens: output,
    cacheHitTokens: cacheRead,
  }
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const lines: string[] = []
  for (const item of content) {
    if (isObject(item) && item.type === 'text' && typeof item.text === 'string' && item.text) {
      lines.push(item.text)
    }
  }
  return lines.join('\n')
}

function extractTouchedFilesFromToolUse(name: string, input: unknown): string[] {
  if (!EDIT_TOOL_NAMES.has(name) || !isObject(input)) return []
  const paths: string[] = []
  for (const key of ['file_path', 'notebook_path', 'path'] as const) {
    const candidate = stringField(input[key])
    if (candidate) paths.push(candidate)
  }
  return paths
}

function renderClaudeParts(
  role: 'user' | 'assistant',
  content: unknown,
): { parts: SessionSnapshotMessagePart[]; text: string } {
  const parts: SessionSnapshotMessagePart[] = []
  if (typeof content === 'string') {
    if (content) parts.push({ type: 'text', text: content })
    return { parts, text: content }
  }
  if (!Array.isArray(content)) return { parts, text: '' }
  for (const rawBlock of content) {
    if (!isObject(rawBlock)) continue
    if (rawBlock.type === 'text' && typeof rawBlock.text === 'string' && rawBlock.text) {
      parts.push({ type: 'text', text: rawBlock.text })
    } else if (role === 'assistant' && rawBlock.type === 'tool_use') {
      const name = stringField(rawBlock.name) ?? 'tool'
      const args = rawBlock.input !== undefined ? JSON.stringify(rawBlock.input) : ''
      parts.push({ type: 'tool_use', name, text: `${name}(${args.slice(0, 2000)})` })
    } else if (role === 'user' && rawBlock.type === 'tool_result') {
      const resultText = extractToolResultText(rawBlock.content)
      if (resultText) {
        parts.push({ type: 'tool_result', name: 'tool_result', text: resultText.slice(0, 2000) })
      }
    }
  }
  const text = parts.map(part => part.text).join('\n')
  return { parts, text }
}

function stripLeadingClaudeInjectedTags(raw: string): string {
  let remaining = raw.trimStart()
  while (remaining.length > 0) {
    const matched = LEADING_CLAUDE_INJECTED_BLOCK.exec(remaining)
    if (!matched) break
    remaining = remaining.slice(matched[0].length).trimStart()
  }
  if (LEADING_CLAUDE_INJECTED_OPEN.test(remaining)) return ''
  return remaining.trim()
}

function normalizeClaudeUserTitle(raw: string): string | undefined {
  const cleaned = stripLeadingClaudeInjectedTags(raw)
  if (!cleaned) return undefined
  const firstLine = cleaned.split(/\r?\n/, 1)[0]!.trim()
  return firstLine ? firstLine.slice(0, 256) : undefined
}

function firstUserLineText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return normalizeClaudeUserTitle(content)
  }
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
      const candidate = normalizeClaudeUserTitle(block.text)
      if (candidate) return candidate
    }
  }
  return undefined
}

export async function inspectClaudeSnapshot(filePath: string): Promise<SessionSnapshotInspectResult> {
  let sessionId = ''
  let cwd = ''
  let customTitle = ''
  let summaryTitle = ''
  let firstUserTitle = ''
  let userTurnCount = 0
  const assistantMessageIds = new Set<string>()
  let anonymousAssistantCount = 0

  const { sha256 } = await streamClaudeJsonlFile(filePath, entry => {
    const sid = stringField(entry.sessionId)
    if (sid && isClaudeSessionUuid(sid)) sessionId = sid
    const entryCwd = stringField(entry.cwd)
    if (entryCwd && isCrossPlatformAbsolutePath(entryCwd)) cwd = entryCwd

    if (entry.type === 'custom-title') {
      const title = stringField(entry.customTitle) ?? stringField(entry.title)
      if (title) customTitle = title.trim().slice(0, 256)
    } else if (entry.type === 'summary') {
      const summary = stringField(entry.summary)
      if (summary) summaryTitle = summary.trim().slice(0, 256)
    } else if (entry.type === 'user') {
      if (isClaudeUserPromptEntry(entry)) {
        userTurnCount += 1
        if (!firstUserTitle) {
          const message = isObject(entry.message) ? entry.message : undefined
          const candidate = firstUserLineText(message ? message.content : entry.content)
          if (candidate) firstUserTitle = candidate
        }
      }
    } else if (entry.type === 'assistant') {
      const message = isObject(entry.message) ? entry.message : undefined
      const msgId = stringField(message?.id)
      if (msgId) assistantMessageIds.add(msgId)
      else anonymousAssistantCount += 1
    }
  })

  const checkpoint = sha256.slice(0, 32)
  const title = customTitle || summaryTitle || firstUserTitle || undefined
  const turnCounter = userTurnCount > 0 ? userTurnCount : (assistantMessageIds.size + anonymousAssistantCount)
  let reason: string | undefined
  if (!sessionId) reason = 'Claude session JSONL sessionId is missing'
  else if (!cwd) reason = 'Claude session JSONL cwd is missing'

  return {
    format: 'claude-session-jsonl',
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

export async function verifyClaudeSnapshot(
  filePath: string,
  expected: SessionSnapshotVerifyExpected,
): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 1) {
    throw new Error('unsupported-format: unsupported Claude session schemaVersion')
  }
  let sessionId = ''
  let cwd = ''
  const { sha256, bytes } = await streamClaudeJsonlFile(filePath, entry => {
    const sid = stringField(entry.sessionId)
    if (sid) sessionId = sid
    const entryCwd = stringField(entry.cwd)
    if (entryCwd && isCrossPlatformAbsolutePath(entryCwd)) cwd = entryCwd
  })

  if (
    bytes !== expected.bytes
    || sha256 !== expected.sha256
    || sha256.slice(0, 32) !== expected.checkpoint
    || !sessionId
    || sessionId.toLowerCase() !== expected.sessionId.toLowerCase()
    || !cwd
    || cwd !== expected.cwd
  ) {
    throw new Error('digest-mismatch: Claude native snapshot metadata or full digest differs')
  }
  return { ok: true }
}

export async function readClaudeSnapshotMessages(
  filePath: string,
  offset: number,
  limit: number,
): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_SNAPSHOT_MAX_LIMIT) {
    throw new Error('Invalid message page')
  }

  const rendered: Array<{ message: SessionSnapshotMessage; assistantMessageId?: string }> = []

  await streamClaudeJsonlFile(filePath, entry => {
    if (entry.type !== 'user' && entry.type !== 'assistant') return
    if (entry.isMeta === true) return
    const messageObj = isObject(entry.message) ? entry.message : undefined
    const content = messageObj ? messageObj.content : entry.content
    const { parts, text } = renderClaudeParts(entry.type, content)
    if (parts.length === 0) return

    if (entry.type === 'assistant') {
      const msgId = stringField(messageObj?.id)
      const prev = rendered.at(-1)
      if (msgId && prev && prev.message.role === 'assistant' && prev.assistantMessageId === msgId) {
        prev.message.parts = [...(prev.message.parts ?? []), ...parts]
        prev.message.content = prev.message.content ? `${prev.message.content}\n${text}` : text
        return
      }
      rendered.push({
        assistantMessageId: msgId,
        message: { role: 'assistant', content: text, parts, compressed: false },
      })
      return
    }

    const role = parts.every(part => part.type === 'tool_result') ? 'tool' : 'user'
    rendered.push({
      message: { role, content: text, parts, compressed: false },
    })
  })

  const page = rendered.slice(offset, offset + limit).map(item => item.message)
  const next = offset + page.length
  return {
    messages: page,
    total: rendered.length,
    ...(next < rendered.length ? { next } : {}),
  }
}

export interface ExtractClaudeSnapshotOptions {
  eventCursor?: number
  turnCursor?: number
  maxEvents?: number
  maxTurns?: number
  skipEvents?: boolean
  skipTurns?: boolean
}

export async function extractClaudeSnapshot(
  filePath: string,
  options: ExtractClaudeSnapshotOptions = {},
): Promise<SessionSnapshotExtractResult> {
  const skipEvents = options.skipEvents === true || (options.eventCursor === undefined && (options.turnCursor ?? 0) > 0)
  const skipTurns = options.skipTurns === true || (options.turnCursor === undefined && (options.eventCursor ?? 0) > 0)
  const eventStart = options.eventCursor ?? 0
  const turnStart = options.turnCursor ?? 0
  const maxEvents = options.maxEvents ?? SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS
  const maxTurns = options.maxTurns ?? SESSION_SNAPSHOT_EXTRACT_MAX_TURNS

  let sessionId = ''
  let cwd = ''
  let customTitle = ''
  let summaryTitle = ''
  let firstUserTitle = ''
  let modelId: string | undefined
  let appVersion: string | undefined
  let createdAt: string | undefined
  let updatedAt: string | undefined

  let totalTokens = 0
  const usageByMessageId = new Map<string, { inputTokens: number; outputTokens: number; cacheHitTokens: number }>()
  const usageEventByMessageId = new Map<string, SessionSnapshotExtractEvent>()
  const seenAssistantMessageIds = new Set<string>()
  let messageCount = 0
  const unparsedCount = 0
  const gapCount = 0

  const turns: SessionSnapshotExtractTurn[] = []
  const events: SessionSnapshotExtractEvent[] = []
  const domainTurns: SessionSnapshotExtractDomainTurn[] = []
  const allTouchedFiles = new Set<string>()

  let currentTurnNumber = 0
  let currentTurnId: string | undefined
  let sequence = 0

  const trackTimestamp = (ts: string | undefined) => {
    if (!ts) return
    const ms = Date.parse(ts)
    if (!Number.isFinite(ms)) return
    const iso = new Date(ms).toISOString()
    if (!createdAt || iso < createdAt) createdAt = iso
    if (!updatedAt || iso > updatedAt) updatedAt = iso
  }

  const updateCurrentTurnEnd = (ts: string | undefined, endReason?: string) => {
    const activeTurn = turns.at(-1)
    if (!activeTurn) return
    if (ts) {
      const endMs = Date.parse(ts)
      if (Number.isFinite(endMs)) {
        activeTurn.endedAt = new Date(endMs).toISOString()
        if (activeTurn.startedAt) {
          const startMs = Date.parse(activeTurn.startedAt)
          if (Number.isFinite(startMs) && endMs >= startMs) {
            activeTurn.durationMs = endMs - startMs
          }
        }
      }
    }
    if (endReason) activeTurn.endReason = endReason
  }

  const { sha256 } = await streamClaudeJsonlFile(filePath, (entry, lineNumber) => {
    const sid = stringField(entry.sessionId)
    if (sid && isClaudeSessionUuid(sid)) sessionId = sid
    const entryCwd = stringField(entry.cwd)
    if (entryCwd && isCrossPlatformAbsolutePath(entryCwd)) cwd = entryCwd
    const ver = stringField(entry.version)
    if (ver) appVersion = ver
    const ts = stringField(entry.timestamp)
    trackTimestamp(ts)

    if (entry.type === 'custom-title') {
      const title = stringField(entry.customTitle) ?? stringField(entry.title)
      if (title) customTitle = title.trim().slice(0, 256)
      return
    }
    if (entry.type === 'summary') {
      const summary = stringField(entry.summary)
      if (summary) summaryTitle = summary.trim().slice(0, 256)
      return
    }
    if (entry.type !== 'user' && entry.type !== 'assistant') return
    if (entry.isMeta === true) return

    const entryUuid = stringField(entry.uuid) ?? `line-${lineNumber}`
    const messageObj = isObject(entry.message) ? entry.message : undefined
    const content = messageObj ? messageObj.content : entry.content
    const occurredAt = ts && Number.isFinite(Date.parse(ts)) ? new Date(Date.parse(ts)).toISOString() : undefined

    if (entry.type === 'user') {
      const isPrompt = isClaudeUserPromptEntry(entry)
      const { parts, text } = renderClaudeParts('user', content)
      if (isPrompt) {
        currentTurnNumber += 1
        currentTurnId = entryUuid
        messageCount += 1
        if (!firstUserTitle) {
          const candidate = firstUserLineText(content)
          if (candidate) firstUserTitle = candidate
        }
        turns.push({
          turnNumber: currentTurnNumber,
          turnId: currentTurnId,
          ...(occurredAt ? { startedAt: occurredAt } : {}),
        })
        sequence += 1
        events.push({
          eventId: entryUuid,
          sequence,
          eventType: 'user_message',
          turnId: currentTurnId,
          actorKind: 'user',
          actorRole: 'user',
          ...(occurredAt ? { occurredAt } : {}),
        })
        if (text) {
          domainTurns.push({
            turnId: currentTurnId,
            turnNumber: currentTurnNumber,
            role: 'user',
            content: text,
            createdAt: occurredAt ?? createdAt ?? new Date(0).toISOString(),
          })
        }
      } else if (parts.some(part => part.type === 'tool_result')) {
        sequence += 1
        events.push({
          eventId: entryUuid,
          sequence,
          eventType: 'tool_result',
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
          actorKind: 'tool',
          actorRole: 'tool',
          ...(occurredAt ? { occurredAt } : {}),
        })
        updateCurrentTurnEnd(occurredAt)
      }
      return
    }

    const msgId = stringField(messageObj?.id)
    const msgModel = stringField(messageObj?.model)
    if (msgModel) modelId = msgModel

    const isFirstForMsgId = !msgId || !seenAssistantMessageIds.has(msgId)
    if (msgId) seenAssistantMessageIds.add(msgId)
    if (isFirstForMsgId) messageCount += 1

    if (currentTurnNumber === 0) {
      currentTurnNumber = 1
      currentTurnId = msgId ?? entryUuid
      turns.push({
        turnNumber: currentTurnNumber,
        turnId: currentTurnId,
        ...(occurredAt ? { startedAt: occurredAt } : {}),
      })
    }

    let anonInputTokens: number | undefined
    let anonOutputTokens: number | undefined
    if (messageObj?.usage !== undefined) {
      const usage = extractClaudeUsageTokens(messageObj.usage)
      if (msgId) {
        const prev = usageByMessageId.get(msgId)
        if (!prev) {
          usageByMessageId.set(msgId, { ...usage })
        } else {
          prev.inputTokens = Math.max(prev.inputTokens, usage.inputTokens)
          prev.outputTokens = Math.max(prev.outputTokens, usage.outputTokens)
          prev.cacheHitTokens = Math.max(prev.cacheHitTokens, usage.cacheHitTokens)
        }
      } else {
        totalTokens += usage.inputTokens + usage.outputTokens
        if (usage.inputTokens > 0) anonInputTokens = usage.inputTokens
        if (usage.outputTokens > 0) anonOutputTokens = usage.outputTokens
      }
    }

    const stopReason = stringField(messageObj?.stop_reason)
    updateCurrentTurnEnd(occurredAt, stopReason)

    const { parts, text } = renderClaudeParts('assistant', content)
    const turnTouchedFiles: string[] = []
    if (Array.isArray(content)) {
      for (let i = 0; i < content.length; i++) {
        const block = content[i]
        if (!isObject(block) || block.type !== 'tool_use') continue
        const toolName = stringField(block.name) ?? 'tool'
        const toolId = stringField(block.id) ?? `${entryUuid}:tool:${i}`
        const touched = extractTouchedFilesFromToolUse(toolName, block.input)
        for (const file of touched) {
          allTouchedFiles.add(file)
          if (!turnTouchedFiles.includes(file)) turnTouchedFiles.push(file)
        }
        sequence += 1
        events.push({
          eventId: toolId,
          sequence,
          eventType: 'tool_use',
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
          actorKind: 'assistant',
          actorRole: 'assistant',
          ...(occurredAt ? { occurredAt } : {}),
          toolName,
          toolKind: EDIT_TOOL_NAMES.has(toolName) ? 'file_edit' : 'tool',
        })
      }
    }

    if (isFirstForMsgId || anonInputTokens !== undefined || anonOutputTokens !== undefined || parts.some(part => part.type === 'text')) {
      sequence += 1
      const assistantEvent: SessionSnapshotExtractEvent = {
        eventId: `${entryUuid}:assistant`,
        sequence,
        eventType: 'assistant_message',
        ...(currentTurnId ? { turnId: currentTurnId } : {}),
        actorKind: 'assistant',
        actorRole: 'assistant',
        ...(occurredAt ? { occurredAt } : {}),
        ...(stopReason ? { outcome: stopReason } : {}),
        ...(anonInputTokens !== undefined ? { inputTokens: anonInputTokens } : {}),
        ...(anonOutputTokens !== undefined ? { outputTokens: anonOutputTokens } : {}),
      }
      events.push(assistantEvent)
      if (msgId) usageEventByMessageId.set(msgId, assistantEvent)
    }

    if (text || turnTouchedFiles.length > 0) {
      const prevDomain = domainTurns.at(-1)
      if (prevDomain && prevDomain.role === 'assistant' && prevDomain.turnNumber === currentTurnNumber) {
        if (text) prevDomain.content = prevDomain.content ? `${prevDomain.content}\n${text}` : text
        if (turnTouchedFiles.length > 0) {
          const merged = new Set([...(prevDomain.touchedFiles ?? []), ...turnTouchedFiles])
          prevDomain.touchedFiles = [...merged]
        }
      } else {
        domainTurns.push({
          turnId: msgId ?? entryUuid,
          turnNumber: currentTurnNumber,
          role: 'assistant',
          content: text,
          ...(turnTouchedFiles.length > 0 ? { touchedFiles: turnTouchedFiles } : {}),
          createdAt: occurredAt ?? updatedAt ?? createdAt ?? new Date(0).toISOString(),
        })
      }
    }
  })

  if (!sessionId) {
    throw new Error('unsupported-format: Claude session JSONL missing sessionId')
  }

  for (const [msgId, finalUsage] of usageByMessageId) {
    totalTokens += finalUsage.inputTokens + finalUsage.outputTokens
    const targetEvent = usageEventByMessageId.get(msgId)
    if (targetEvent) {
      if (finalUsage.inputTokens > 0) targetEvent.inputTokens = finalUsage.inputTokens
      if (finalUsage.outputTokens > 0) targetEvent.outputTokens = finalUsage.outputTokens
    }
  }

  const title = customTitle || summaryTitle || firstUserTitle || undefined
  const pagedEvents = skipEvents ? [] : events.slice(eventStart, eventStart + maxEvents)
  const nextEventCursor = !skipEvents && eventStart + pagedEvents.length < events.length
    ? eventStart + pagedEvents.length
    : undefined

  const pagedDomainTurns = skipTurns ? [] : domainTurns.slice(turnStart, turnStart + maxTurns)
  const nextTurnCursor = !skipTurns && turnStart + pagedDomainTurns.length < domainTurns.length
    ? turnStart + pagedDomainTurns.length
    : undefined

  return {
    index: {
      sessionId,
      agentTool: 'claude-code',
      sourceFormat: 'claude-session-jsonl/v1',
      contentHash: sha256,
      ...(title ? { title } : {}),
      ...(modelId ? { modelId } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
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
          events: pagedEvents,
          firstSequence: pagedEvents[0]?.sequence ?? 0,
          lastSequence: pagedEvents.at(-1)?.sequence ?? 0,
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
          turns: pagedDomainTurns,
          touchedFiles: [...allTouchedFiles],
          ...(nextTurnCursor !== undefined ? { nextCursor: nextTurnCursor } : {}),
        },
  }
}

export async function captureClaudeText(file: string | undefined, command: SessionCaptureTextCommand): Promise<SessionCaptureTextResult> {
  return await readSessionText(file, command, entry => {
    if (entry.isMeta === true || entry.isSidechain === true || entry.isCompactSummary === true) return
    const message = objectField(entry.message)
    const role = entry.type
    if (role !== 'assistant' && !isClaudeUserPromptEntry(entry)) return
    const content = message?.content ?? entry.content
    const files = Array.isArray(content) ? content.flatMap(value => {
      const block = objectField(value)
      return block?.type === 'tool_use' ? extractTouchedFilesFromToolUse(String(block.name), block.input) : []
    }) : []
    return {
      cwd: textField(entry.cwd), touchedFiles: files,
      message: {
        id: textField(entry.uuid) ?? textField(message?.id), role: role === 'assistant' ? role : 'user',
        content: visibleText(content, text => /^<(?:system-reminder|local-command-caveat|local-command-stdout|command-name)>/.test(text.trim())),
        phase: replyPhase(message?.phase, message?.stop_reason), createdAt: messageDate(entry.timestamp),
      },
    }
  })
}
