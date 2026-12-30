// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureTextCommand, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { replyPhase, visibleText } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS, SESSION_SNAPSHOT_EXTRACT_MAX_TURNS, SESSION_SNAPSHOT_MAX_LIMIT, type SessionSnapshotExtractDomainTurn, type SessionSnapshotExtractEvent, type SessionSnapshotExtractResult, type SessionSnapshotExtractTurn, type SessionSnapshotInspectResult, type SessionSnapshotMessage, type SessionSnapshotMessagePart, type SessionSnapshotReadMessagesResult, type SessionSnapshotVerifyExpected, type SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'

export const OPENCODE_SESSION_MAX_BYTES = 64 * 1024 * 1024

const EDIT_TOOL_NAMES = new Set(['edit', 'write', 'patch', 'apply_patch', 'multiedit', 'notebookedit'])

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

const nonNegInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0

const epochMsToIso = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return new Date(value).toISOString()
  }
  if (typeof value === 'string' && value && Number.isFinite(Date.parse(value))) {
    return new Date(Date.parse(value)).toISOString()
  }
  return undefined
}

export interface UnwrappedOpenCodeExport {
  info: Record<string, unknown>
  messages: Record<string, unknown>[]
}

export function unwrapOpenCodeExportPayload(raw: unknown): UnwrappedOpenCodeExport {
  if (!isObject(raw)) {
    throw new Error('unsupported-format: OpenCode session snapshot must be a JSON object')
  }
  const container = isObject(raw.data) && !Object.hasOwn(raw, 'info') && !Object.hasOwn(raw, 'messages')
    ? raw.data
    : raw
  if (!isObject(container.info) || !Array.isArray(container.messages)) {
    throw new Error('unsupported-format: OpenCode session snapshot requires { info, messages }')
  }
  const messages: Record<string, unknown>[] = []
  for (let i = 0; i < container.messages.length; i++) {
    const item = container.messages[i]
    if (!isObject(item)) {
      throw new Error(`unsupported-format: OpenCode session message[${i}] must be an object`)
    }
    messages.push(item)
  }
  return { info: container.info, messages }
}

export function extractOpenCodeDirectory(info: Record<string, unknown>): string {
  const direct = stringField(info.directory)
  if (direct) return direct
  if (isObject(info.location)) {
    const fromLocation = stringField(info.location.directory)
    if (fromLocation) return fromLocation
  }
  return ''
}

function messageInfoRecord(msg: Record<string, unknown>): Record<string, unknown> {
  return isObject(msg.info) ? msg.info : msg
}

function messageRole(msg: Record<string, unknown>): 'user' | 'assistant' | 'unknown' {
  const info = messageInfoRecord(msg)
  const rawRole = stringField(info.role) ?? stringField(msg.role) ?? stringField(msg.type)
  if (rawRole === 'user' || rawRole === 'assistant') return rawRole
  return 'unknown'
}

export function countOpenCodeTurns(messages: Record<string, unknown>[]): number {
  let userCount = 0
  let assistantCount = 0
  for (const msg of messages) {
    const role = messageRole(msg)
    if (role === 'user') userCount += 1
    else if (role === 'assistant') assistantCount += 1
  }
  return userCount > 0 ? userCount : assistantCount
}

export function extractOpenCodeTokensFromObj(tokens: unknown): { inputTokens: number; outputTokens: number; cacheHitTokens: number } {
  if (!isObject(tokens)) return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0 }
  const cache = isObject(tokens.cache) ? tokens.cache : undefined
  const cacheRead = nonNegInt(cache?.read)
  const cacheWrite = nonNegInt(cache?.write)
  const input = nonNegInt(tokens.input) + cacheRead + cacheWrite
  const output = nonNegInt(tokens.output) + nonNegInt(tokens.reasoning)
  return { inputTokens: input, outputTokens: output, cacheHitTokens: cacheRead }
}

function messagePartsArray(msg: Record<string, unknown>): unknown[] | undefined {
  return Array.isArray(msg.parts) ? msg.parts : Array.isArray(msg.content) ? msg.content : undefined
}

export function extractOpenCodeMessageTokens(msg: Record<string, unknown>): { inputTokens: number; outputTokens: number; cacheHitTokens: number; hasUsage: boolean } {
  const info = messageInfoRecord(msg)
  if (isObject(info.tokens)) {
    return { ...extractOpenCodeTokensFromObj(info.tokens), hasUsage: true }
  }
  const parts = messagePartsArray(msg) ?? []
  let inputTokens = 0
  let outputTokens = 0
  let cacheHitTokens = 0
  let hasUsage = false
  for (const part of parts) {
    if (isObject(part) && part.type === 'step-finish' && isObject(part.tokens)) {
      const step = extractOpenCodeTokensFromObj(part.tokens)
      inputTokens += step.inputTokens
      outputTokens += step.outputTokens
      cacheHitTokens += step.cacheHitTokens
      hasUsage = true
    }
  }
  return { inputTokens, outputTokens, cacheHitTokens, hasUsage }
}

function extractTouchedFilesFromPart(part: Record<string, unknown>): string[] {
  const paths: string[] = []
  if (part.type === 'patch' && Array.isArray(part.files)) {
    for (const file of part.files) {
      if (typeof file === 'string' && file) paths.push(file)
    }
    return paths
  }
  if (part.type === 'tool') {
    const rawName = (stringField(part.tool) ?? stringField(part.name) ?? '').toLowerCase()
    if (!EDIT_TOOL_NAMES.has(rawName)) return paths
    const state = isObject(part.state) ? part.state : undefined
    const input = isObject(state?.input) ? state.input : isObject(part.input) ? part.input : undefined
    if (input) {
      for (const key of ['filePath', 'file_path', 'path', 'target_file', 'notebook_path'] as const) {
        const candidate = stringField(input[key])
        if (candidate) paths.push(candidate)
      }
      if (Array.isArray(input.files)) {
        for (const item of input.files) {
          if (typeof item === 'string' && item) paths.push(item)
          else if (isObject(item)) {
            const nested = stringField(item.filePath) ?? stringField(item.file_path) ?? stringField(item.path)
            if (nested) paths.push(nested)
          }
        }
      }
    }
  }
  return paths
}

function renderOpenCodeMessage(msg: Record<string, unknown>): { parts: SessionSnapshotMessagePart[]; content: string } {
  const parts: SessionSnapshotMessagePart[] = []
  const rawParts = messagePartsArray(msg)

  if (rawParts) {
    for (const rawPart of rawParts) {
      if (!isObject(rawPart)) continue
      if (rawPart.type === 'text' && typeof rawPart.text === 'string' && rawPart.text) {
        parts.push({ type: 'text', text: rawPart.text })
      } else if (rawPart.type === 'tool') {
        const name = stringField(rawPart.tool) ?? stringField(rawPart.name) ?? 'tool'
        const state = isObject(rawPart.state) ? rawPart.state : undefined
        const input = state?.input ?? rawPart.input
        const output = stringField(state?.output)
          ?? (Array.isArray(state?.content)
            ? state.content
              .filter(c => isObject(c) && c.type === 'text' && typeof c.text === 'string')
              .map(c => (c as { text: string }).text)
              .join('\n')
            : undefined)
        const argPreview = input !== undefined ? JSON.stringify(input).slice(0, 1000) : ''
        const text = output ? `${name}(${argPreview}) -> ${output.slice(0, 1000)}` : `${name}(${argPreview})`
        parts.push({ type: 'tool', name, text })
      } else if (rawPart.type === 'patch' && Array.isArray(rawPart.files)) {
        const files = rawPart.files.filter((f): f is string => typeof f === 'string' && f.length > 0)
        if (files.length > 0) {
          parts.push({ type: 'patch', name: 'patch', text: `patch(${files.join(', ')})` })
        }
      }
    }
  } else if (typeof msg.text === 'string' && msg.text) {
    parts.push({ type: 'text', text: msg.text })
  }

  return { parts, content: parts.map(part => part.text).join('\n') }
}

const READ_CHUNK_BYTES = 256 * 1024

export async function readBoundedRegularFile(
  filePath: string,
  maxBytes = OPENCODE_SESSION_MAX_BYTES,
  options?: {
    tooLargeMessage?: string
    invalidFileMessage?: string
    changedMessage?: string
  },
): Promise<{ raw: Buffer; sha256: string; bytes: number }> {
  if (!isAbsolute(filePath) || filePath.includes('\0')) {
    throw new Error('unsafe-path: OpenCode snapshot path must be absolute')
  }
  const preLink = await lstat(filePath)
  if (preLink.isSymbolicLink()) {
    throw Object.assign(new Error('unsafe-path: OpenCode snapshot must not be a symbolic link'), { code: 'ELOOP' })
  }
  let file
  try {
    file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw Object.assign(new Error('unsafe-path: OpenCode snapshot must not be a symbolic link'), { code: 'ELOOP' })
    }
    throw error
  }
  try {
    const info = await file.stat()
    const postLink = await lstat(filePath)
    if (postLink.isSymbolicLink() || postLink.dev !== info.dev || postLink.ino !== info.ino) {
      throw Object.assign(new Error('unsafe-path: OpenCode snapshot must not be a symbolic link'), { code: 'ELOOP' })
    }
    if (!info.isFile()) {
      throw new Error(options?.invalidFileMessage ?? 'unsupported-format: OpenCode snapshot is not a valid non-empty regular file')
    }
    if (info.size < 1) {
      throw new Error(options?.invalidFileMessage ?? 'unsupported-format: OpenCode snapshot is not a valid non-empty regular file')
    }
    if (info.size > maxBytes) {
      throw new Error(options?.tooLargeMessage ?? `capacity-exceeded: OpenCode snapshot exceeds ${maxBytes} byte limit`)
    }
    const chunks: Buffer[] = []
    const hash = createHash('sha256')
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, info.size))
    let total = 0
    for (;;) {
      const remaining = maxBytes - total + 1
      const toRead = Math.min(scratch.length, remaining)
      const { bytesRead } = await file.read(scratch, 0, toRead, total)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        throw new Error(options?.tooLargeMessage ?? `capacity-exceeded: OpenCode snapshot exceeds ${maxBytes} byte limit`)
      }
      const copy = Buffer.from(scratch.subarray(0, bytesRead))
      hash.update(copy)
      chunks.push(copy)
    }
    const after = await file.stat()
    if (total !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw new Error(options?.changedMessage ?? 'unsupported-format: OpenCode snapshot changed while reading')
    }
    const raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)
    return { raw, sha256: hash.digest('hex'), bytes: total }
  } finally {
    await file.close()
  }
}

async function readOpenCodeSnapshotFile(filePath: string): Promise<{ sha256: string; bytes: number; payload: UnwrappedOpenCodeExport }> {
  const { raw, sha256, bytes } = await readBoundedRegularFile(filePath, OPENCODE_SESSION_MAX_BYTES)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    throw new Error('unsupported-format: invalid OpenCode session JSON')
  }
  return { sha256, bytes, payload: unwrapOpenCodeExportPayload(parsed) }
}

function normalizeOpenCodeTitle(raw: string): string | undefined {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  return normalized ? normalized.slice(0, 256) : undefined
}

function firstOpenCodeUserTitle(messages: Record<string, unknown>[]): string | undefined {
  for (const msg of messages) {
    if (messageRole(msg) !== 'user') continue
    const rawParts = messagePartsArray(msg)
    if (rawParts) {
      for (const rawPart of rawParts) {
        if (isObject(rawPart) && rawPart.type === 'text' && typeof rawPart.text === 'string') {
          const candidate = normalizeOpenCodeTitle(rawPart.text)
          if (candidate) return candidate
        }
      }
    } else if (typeof msg.text === 'string') {
      const candidate = normalizeOpenCodeTitle(msg.text)
      if (candidate) return candidate
    } else if (typeof msg.content === 'string') {
      const candidate = normalizeOpenCodeTitle(msg.content)
      if (candidate) return candidate
    }
  }
  return undefined
}

function resolveOpenCodeTitle(payload: UnwrappedOpenCodeExport): string | undefined {
  const explicit = stringField(payload.info.title)?.trim().slice(0, 256)
  return explicit || firstOpenCodeUserTitle(payload.messages)
}

export async function inspectOpenCodeSnapshot(filePath: string): Promise<SessionSnapshotInspectResult> {
  const { sha256, payload } = await readOpenCodeSnapshotFile(filePath)
  const sessionId = stringField(payload.info.id) ?? ''
  const cwd = extractOpenCodeDirectory(payload.info)
  const title = resolveOpenCodeTitle(payload)
  const turnCounter = countOpenCodeTurns(payload.messages)

  let reason: string | undefined
  if (!sessionId) reason = 'OpenCode snapshot info.id is missing'
  else if (!cwd) reason = 'OpenCode snapshot info.directory is missing'

  return {
    format: 'opencode-session-json',
    schemaVersion: 1,
    sessionId,
    checkpoint: sha256.slice(0, 32),
    cwd,
    ...(title ? { title } : {}),
    turnCounter,
    compatible: reason === undefined,
    ...(reason !== undefined ? { reason } : {}),
  }
}

export async function verifyOpenCodeSnapshot(
  filePath: string,
  expected: SessionSnapshotVerifyExpected,
): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 1) {
    throw new Error('unsupported-format: unsupported OpenCode session schemaVersion')
  }
  if (expected.bytes > OPENCODE_SESSION_MAX_BYTES) {
    throw new Error(`capacity-exceeded: OpenCode snapshot exceeds ${OPENCODE_SESSION_MAX_BYTES} byte limit`)
  }
  const { sha256, bytes, payload } = await readOpenCodeSnapshotFile(filePath)
  const sessionId = stringField(payload.info.id) ?? ''
  const cwd = extractOpenCodeDirectory(payload.info)

  if (
    bytes !== expected.bytes
    || sha256 !== expected.sha256
    || sha256.slice(0, 32) !== expected.checkpoint
    || !sessionId
    || sessionId !== expected.sessionId
    || (cwd && cwd !== expected.cwd)
  ) {
    throw new Error('digest-mismatch: OpenCode native snapshot metadata or full digest differs')
  }
  return { ok: true }
}

export async function readOpenCodeSnapshotMessages(
  filePath: string,
  offset: number,
  limit: number,
): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_SNAPSHOT_MAX_LIMIT) {
    throw new Error('Invalid message page')
  }
  const { payload } = await readOpenCodeSnapshotFile(filePath)
  const all: SessionSnapshotMessage[] = []
  for (const msg of payload.messages) {
    const role = messageRole(msg)
    if (role !== 'user' && role !== 'assistant') continue
    const { parts, content } = renderOpenCodeMessage(msg)
    if (parts.length === 0) continue
    all.push({ role, content, parts, compressed: false })
  }
  const page = all.slice(offset, offset + limit)
  const next = offset + page.length
  return {
    messages: page,
    total: all.length,
    ...(next < all.length ? { next } : {}),
  }
}

export interface ExtractOpenCodeSnapshotOptions {
  eventCursor?: number
  turnCursor?: number
  maxEvents?: number
  maxTurns?: number
  skipEvents?: boolean
  skipTurns?: boolean
}

export async function extractOpenCodeSnapshot(
  filePath: string,
  options: ExtractOpenCodeSnapshotOptions = {},
): Promise<SessionSnapshotExtractResult> {
  const eventStart = options.eventCursor ?? 0
  const turnStart = options.turnCursor ?? 0
  const maxEvents = options.maxEvents ?? SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS
  const maxTurns = options.maxTurns ?? SESSION_SNAPSHOT_EXTRACT_MAX_TURNS
  const skipEvents = options.skipEvents === true || (options.eventCursor === undefined && (options.turnCursor ?? 0) > 0)
  const skipTurns = options.skipTurns === true || (options.turnCursor === undefined && (options.eventCursor ?? 0) > 0)

  const { sha256, payload } = await readOpenCodeSnapshotFile(filePath)
  const sessionId = stringField(payload.info.id)
  if (!sessionId) throw new Error('unsupported-format: OpenCode snapshot missing info.id')

  const cwd = extractOpenCodeDirectory(payload.info)
  const title = resolveOpenCodeTitle(payload)
  const parentSessionId = stringField(payload.info.parentID)
  const appVersion = stringField(payload.info.version)
  const infoTime = isObject(payload.info.time) ? payload.info.time : undefined
  let createdAt = epochMsToIso(infoTime?.created)
  let updatedAt = epochMsToIso(infoTime?.updated)

  const sessionModel = isObject(payload.info.model) ? payload.info.model : undefined
  let agentProfile: string | undefined
  let modelProvider: string | undefined = stringField(payload.info.providerID) ?? stringField(sessionModel?.providerID)
  let modelId: string | undefined = stringField(payload.info.modelID) ?? stringField(sessionModel?.id)
  let totalTokens = 0
  let messageCount = 0

  const turns: SessionSnapshotExtractTurn[] = []
  const events: SessionSnapshotExtractEvent[] = []
  const domainTurns: SessionSnapshotExtractDomainTurn[] = []
  const allTouchedFiles = new Set<string>()

  let currentTurnNumber = 0
  let currentTurnId: string | undefined
  let sequence = 0

  for (let i = 0; i < payload.messages.length; i++) {
    const msg = payload.messages[i]!
    const role = messageRole(msg)
    if (role !== 'user' && role !== 'assistant') continue

    const info = messageInfoRecord(msg)
    const msgId = stringField(msg.id) ?? stringField(info.id) ?? `msg-${i + 1}`
    const msgTime = isObject(info.time) ? info.time : undefined
    const startedIso = epochMsToIso(msgTime?.created)
    const endedIso = epochMsToIso(msgTime?.completed) ?? startedIso

    if (startedIso && (!createdAt || startedIso < createdAt)) createdAt = startedIso
    if (endedIso && (!updatedAt || endedIso > updatedAt)) updatedAt = endedIso

    messageCount += 1
    const { content } = renderOpenCodeMessage(msg)

    if (role === 'user') {
      currentTurnNumber += 1
      currentTurnId = msgId
      turns.push({
        turnNumber: currentTurnNumber,
        turnId: currentTurnId,
        ...(startedIso ? { startedAt: startedIso } : {}),
      })
      sequence += 1
      events.push({
        eventId: msgId,
        sequence,
        eventType: 'user_message',
        turnId: currentTurnId,
        actorKind: 'user',
        actorRole: 'user',
        ...(startedIso ? { occurredAt: startedIso } : {}),
      })
      if (content) {
        domainTurns.push({
          turnId: currentTurnId,
          turnNumber: currentTurnNumber,
          role: 'user',
          content,
          createdAt: startedIso ?? createdAt ?? new Date(0).toISOString(),
        })
      }
      continue
    }

    const agent = stringField(info.agent)
    if (agent) agentProfile = agent
    const msgModel = isObject(info.model) ? info.model : undefined
    const provider = stringField(info.providerID) ?? stringField(msgModel?.providerID)
    if (provider) modelProvider = provider
    const model = stringField(info.modelID) ?? stringField(msgModel?.id)
    if (model) modelId = model

    if (currentTurnNumber === 0) {
      currentTurnNumber = 1
      currentTurnId = msgId
      turns.push({
        turnNumber: currentTurnNumber,
        turnId: currentTurnId,
        ...(startedIso ? { startedAt: startedIso } : {}),
      })
    }

    const activeTurn = turns.at(-1)
    if (activeTurn) {
      if (endedIso) {
        activeTurn.endedAt = endedIso
        if (activeTurn.startedAt) {
          const delta = Date.parse(endedIso) - Date.parse(activeTurn.startedAt)
          if (Number.isFinite(delta) && delta >= 0) activeTurn.durationMs = delta
        }
      }
      const finish = stringField(info.finish)
      if (finish) activeTurn.endReason = finish
    }

    const usage = extractOpenCodeMessageTokens(msg)
    totalTokens += usage.inputTokens + usage.outputTokens

    const rawParts = messagePartsArray(msg) ?? []
    const turnTouchedFiles: string[] = []
    for (let partIdx = 0; partIdx < rawParts.length; partIdx++) {
      const part = rawParts[partIdx]
      if (!isObject(part)) continue
      const touched = extractTouchedFilesFromPart(part)
      for (const file of touched) {
        allTouchedFiles.add(file)
        if (!turnTouchedFiles.includes(file)) turnTouchedFiles.push(file)
      }
      if (part.type === 'tool') {
        const toolName = stringField(part.tool) ?? stringField(part.name) ?? 'tool'
        const state = isObject(part.state) ? part.state : undefined
        const status = stringField(state?.status)
        sequence += 1
        events.push({
          eventId: stringField(part.id) ?? stringField(part.callID) ?? `${msgId}:tool:${partIdx}`,
          sequence,
          eventType: 'tool_use',
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
          actorKind: 'assistant',
          actorRole: 'assistant',
          ...(endedIso ? { occurredAt: endedIso } : {}),
          toolName,
          toolKind: EDIT_TOOL_NAMES.has(toolName.toLowerCase()) ? 'file_edit' : 'tool',
          ...(status ? { outcome: status } : {}),
        })
      }
    }

    sequence += 1
    events.push({
      eventId: msgId,
      sequence,
      eventType: 'assistant_message',
      ...(currentTurnId ? { turnId: currentTurnId } : {}),
      actorKind: 'assistant',
      actorRole: 'assistant',
      ...(endedIso ? { occurredAt: endedIso } : {}),
      ...(stringField(info.finish) ? { outcome: stringField(info.finish) } : {}),
      ...(usage.inputTokens > 0 ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens > 0 ? { outputTokens: usage.outputTokens } : {}),
    })

    if (content || turnTouchedFiles.length > 0) {
      domainTurns.push({
        turnId: msgId,
        turnNumber: currentTurnNumber,
        role: 'assistant',
        content,
        ...(turnTouchedFiles.length > 0 ? { touchedFiles: turnTouchedFiles } : {}),
        createdAt: endedIso ?? updatedAt ?? createdAt ?? new Date(0).toISOString(),
      })
    }
  }

  const pagedEvents = skipEvents ? [] : events.slice(eventStart, eventStart + maxEvents)
  const nextEventCursor = !skipEvents && eventStart + pagedEvents.length < events.length
    ? eventStart + pagedEvents.length
    : undefined

  const pagedDomainTurns = skipTurns ? [] : domainTurns.slice(turnStart, turnStart + maxTurns)
  const nextTurnCursor = !skipTurns && turnStart + pagedDomainTurns.length < domainTurns.length
    ? turnStart + pagedDomainTurns.length
    : undefined

  const pageTouchedFiles = skipTurns
    ? []
    : turnStart === 0
      ? [...allTouchedFiles]
      : [...new Set(pagedDomainTurns.flatMap(turn => turn.touchedFiles ?? []))]

  const totalUnparsedCount = 0
  const totalGapCount = 0
  const reportPageErrors = !skipEvents && eventStart === 0
  const pageUnparsedCount = reportPageErrors ? totalUnparsedCount : 0
  const pageGapCount = reportPageErrors ? totalGapCount : 0

  return {
    index: {
      sessionId,
      agentTool: 'opencode',
      sourceFormat: 'opencode-session-json/v1',
      contentHash: sha256,
      ...(title ? { title } : {}),
      ...(agentProfile ? { agentProfile } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      schemaVersion: 1,
      turnCount: turns.length,
      messageCount,
      totalTokens,
    },
    ...(cwd ? { cwd } : {}),
    turns,
    eventsPage: {
      events: pagedEvents,
      firstSequence: pagedEvents[0]?.sequence ?? 0,
      lastSequence: pagedEvents.at(-1)?.sequence ?? 0,
      unparsedCount: pageUnparsedCount,
      gapCount: pageGapCount,
      completeness: pageUnparsedCount > 0 || pageGapCount > 0 ? 'gapped' : 'complete',
      ...(nextEventCursor !== undefined ? { nextCursor: nextEventCursor } : {}),
    },
    domainTurnsPage: {
      turns: pagedDomainTurns,
      touchedFiles: pageTouchedFiles,
      ...(nextTurnCursor !== undefined ? { nextCursor: nextTurnCursor } : {}),
    },
  }
}

export async function captureOpenCodeText(
  service: { httpJson(path: string): Promise<unknown> },
  command: SessionCaptureTextCommand,
): Promise<SessionCaptureTextResult> {
  const previous = command.cursor ? JSON.parse(command.cursor) as { tail: string[]; turn: number } : undefined
  if (previous && (!Array.isArray(previous.tail) || previous.tail.length > 2 || !Number.isSafeInteger(previous.turn) || previous.turn < 0)) {
    throw new Error('invalid OpenCode message cursor')
  }
  const records: Array<{ message?: SessionSnapshotExtractDomainTurn; files: string[]; digest: string }> = []
  const visited = new Set<string>()
  let cursor: string | undefined
  let append = false
  let scanned = 0
  let bytes = 0
  do {
    const params = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : { order: 'desc' }) })
    const page = await service.httpJson('/api/session/' + encodeURIComponent(command.sessionId) + '/message?' + params.toString())
    if (!isObject(page) || !Array.isArray(page.data)) throw new Error('invalid OpenCode message page')
    for (const row of page.data) {
      if (!isObject(row)) throw new Error('invalid OpenCode message')
      if (++scanned > 100_000) throw new Error('capacity-exceeded: OpenCode message budget')
      const info = messageInfoRecord(row)
      const role = messageRole(row)
      const parts = messagePartsArray(row) ?? []
      const files = parts.flatMap(part => isObject(part) ? extractTouchedFilesFromPart(part) : [])
      const content = role === 'user' && row.type === 'user' && typeof row.text === 'string'
        ? visibleText({ ...row, type: 'text' })
        : visibleText(parts)
      const id = stringField(info.id) ?? stringField(row.id)
      if (!id) throw new Error('OpenCode message ID required')
      const message: SessionSnapshotExtractDomainTurn | undefined = role !== 'unknown' && content.trim() ? {
        role, content, turnId: id, turnNumber: 0, phase: role === 'user' ? 'unknown' : replyPhase(info.phase, info.finish),
        createdAt: (isObject(info.time) && epochMsToIso(info.time.created)) || new Date(0).toISOString(),
      } : undefined
      if (!message && !files.length) continue
      bytes += Buffer.byteLength(content)
      if (bytes > 16 * 1024 * 1024) throw new Error('capacity-exceeded: OpenCode message budget')
      const digest = createHash('sha256').update(JSON.stringify([id, message, files])).digest('hex')
      records.push({ message, files, digest })
      if (previous?.tail.length && previous.tail.every((value, index) => records[records.length - previous.tail.length + index]?.digest === value)) {
        append = true
        break
      }
    }
    cursor = isObject(page.cursor) ? stringField(page.cursor.next) : undefined
    if (cursor && visited.has(cursor)) throw new Error('repeated OpenCode message cursor')
    if (cursor) visited.add(cursor)
  } while (!append && cursor)
  const tail = records.slice(0, 2).map(record => record.digest)
  if (append) records.splice(records.length - previous!.tail.length)
  const files = new Set<string>()
  let turn = append ? previous!.turn : 0
  const turns: SessionSnapshotExtractDomainTurn[] = []
  for (const { message, files: paths } of records.reverse()) {
    for (const path of paths) if (files.size < 200) files.add(path)
    if (!message) continue
    if (message.role === 'user') turn++
    turns.push({ ...message, turnNumber: Math.max(1, turn) })
  }
  return { sessionId: command.sessionId, turns, touchedFiles: [...files], replace: !append, cursor: JSON.stringify({ tail, turn }) }
}
