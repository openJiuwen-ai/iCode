// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureTextCommand, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { codexExecCommand, codexExecExitCode, extractCommandString, codexTextRow, extractShellWriteTargets, MAX_TOUCHED_FILE_CHARS, readSessionText, replyPhase } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS, SESSION_SNAPSHOT_EXTRACT_MAX_TURNS, SESSION_SNAPSHOT_MAX_BYTES, type SessionSnapshotExtractDomainTurn, type SessionSnapshotExtractEvent, type SessionSnapshotExtractResult, type SessionSnapshotMutation, type SessionSnapshotExtractTurn, type SessionSnapshotInspectResult, type SessionSnapshotMessage, type SessionSnapshotReadMessagesResult, type SessionSnapshotVerifyExpected, type SessionSnapshotVerifyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { extractCodexUserTitle, isCodexInjectedUserContext, isCodexUuid } from './rollout-locator.js'

const SAFE_TURN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const MAX_TURN_CONTENT_CHARS = 65536
const MAX_TURN_TOUCHED_FILES = 200
const FILE_MUTATION_TOOLS = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
])

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const stringField = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const intField = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined)

function extractMessageText(content: unknown, filterInjected = false): string {
  if (typeof content === 'string') {
    if (filterInjected && isCodexInjectedUserContext(content)) return ''
    return content
  }
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!isObject(item)) continue
    if (typeof item.text === 'string' && item.text) {
      if (filterInjected && isCodexInjectedUserContext(item.text)) continue
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function parseJsonlObject(rawLine: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawLine)
  } catch {
    throw new Error('unsupported-format: invalid Codex rollout JSONL line')
  }
  if (!isObject(parsed)) throw new Error('unsupported-format: invalid Codex rollout JSONL entry')
  return parsed
}

export async function inspectCodexSnapshot(filePath: string): Promise<SessionSnapshotInspectResult> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1) throw new Error('unsupported-format: Codex snapshot is not a non-empty regular file')
    const digest = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    let remainder = ''
    let sessionId = ''
    let cwd = ''
    let title = ''
    const seenTurns = new Set<string>()
    let fallbackTurns = 0

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return
      const rec = parseJsonlObject(line)
      const payload = isObject(rec.payload) ? rec.payload : undefined
      if (!payload) return
      if (rec.type === 'session_meta') {
        const id = stringField(payload.id) ?? stringField(payload.session_id)
        if (id && isCodexUuid(id)) sessionId = id
        const metaCwd = stringField(payload.cwd)
        if (metaCwd) cwd = metaCwd
      } else if (rec.type === 'turn_context') {
        const tid = stringField(payload.turn_id)
        if (tid) seenTurns.add(tid)
      } else if (rec.type === 'event_msg' && (payload.type === 'task_started' || payload.type === 'task_complete')) {
        const tid = stringField(payload.turn_id)
        if (tid) seenTurns.add(tid)
        else if (payload.type === 'task_complete') fallbackTurns++
      } else if (!title && rec.type === 'response_item' && payload.type === 'message' && payload.role === 'user' && Array.isArray(payload.content)) {
        const candidate = extractCodexUserTitle(payload, 256)
        if (candidate) title = candidate
      }
    }

    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('unsupported-format: truncated Codex snapshot')
      const part = buffer.subarray(0, read.bytesRead)
      digest.update(part)
      remainder += decoder.decode(part, { stream: true })
      let nl: number
      while ((nl = remainder.indexOf('\n')) >= 0) {
        consumeLine(remainder.slice(0, nl))
        remainder = remainder.slice(nl + 1)
      }
      offset += part.length
    }
    remainder += decoder.decode()
    if (remainder.trim()) consumeLine(remainder)

    const checkpoint = digest.digest('hex').slice(0, 32)
    const turnCounter = Math.max(fallbackTurns, seenTurns.size)
    let reason: string | undefined
    if (!sessionId) reason = 'Codex rollout session_meta id is missing'
    else if (!cwd) reason = 'Codex rollout source directory is missing'

    return {
      format: 'codex-rollout-jsonl',
      schemaVersion: 1,
      sessionId,
      checkpoint,
      cwd,
      ...(title ? { title } : {}),
      turnCounter,
      compatible: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    }
  } finally {
    await file.close()
  }
}

export async function verifyCodexSnapshot(filePath: string, expected: SessionSnapshotVerifyExpected): Promise<SessionSnapshotVerifyResult> {
  if (expected.schemaVersion !== 1) throw new Error('unsupported-format: unsupported Codex rollout schemaVersion')
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size !== expected.bytes) throw new Error('digest-mismatch: incomplete materialized snapshot')
    const digest = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    let remainder = ''
    let sessionId: string | undefined
    let cwd: string | undefined

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return
      const rec = parseJsonlObject(line)
      if (rec.type === 'session_meta' && isObject(rec.payload)) {
        const id = stringField(rec.payload.id) ?? stringField(rec.payload.session_id)
        if (id) sessionId = id
        const metaCwd = stringField(rec.payload.cwd)
        if (metaCwd) cwd = metaCwd
      }
    }

    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('digest-mismatch: truncated Codex snapshot')
      const part = buffer.subarray(0, read.bytesRead)
      digest.update(part)
      const text = remainder + decoder.decode(part, { stream: offset + part.length < info.size })
      const lines = text.split('\n')
      remainder = offset + part.length < info.size ? (lines.pop() ?? '') : ''
      for (const line of lines) consumeLine(line)
      offset += part.length
    }
    if (remainder.trim()) consumeLine(remainder)

    const actualSha = digest.digest('hex')
    if (
      actualSha !== expected.sha256
      || (expected.checkpoint && actualSha.slice(0, 32) !== expected.checkpoint)
      || !sessionId
      || sessionId.toLowerCase() !== expected.sessionId.toLowerCase()
      || (cwd && cwd !== expected.cwd)
    ) {
      throw new Error('digest-mismatch: Codex native snapshot metadata or full digest differs')
    }
    return { ok: true }
  } finally {
    await file.close()
  }
}

export async function readCodexSnapshotMessages(filePath: string, offset: number, limit: number): Promise<SessionSnapshotReadMessagesResult> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid message page')
  }
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('unsupported-format: Codex snapshot is not a regular file')
    const raw = (await file.readFile()).toString('utf8')
    const all: SessionSnapshotMessage[] = []
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      const rec = parseJsonlObject(line)
      if (rec.type !== 'response_item' || !isObject(rec.payload)) continue
      const payload = rec.payload
      if (payload.type === 'message') {
        const role = stringField(payload.role) ?? 'unknown'
        if (role !== 'user' && role !== 'assistant') continue
        const content = extractMessageText(payload.content, role === 'user').trim()
        if (!content) continue
        all.push({ role, content, compressed: false })
      } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const name = stringField(payload.name) ?? 'tool'
        const args = stringField(payload.arguments) ?? stringField(payload.input) ?? ''
        const text = `${name}(${args.slice(0, 2000)})`
        all.push({ role: 'assistant', content: text, parts: [{ type: 'function_call', name, text }], compressed: false })
      } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        const output = stringField(payload.output) ?? ''
        all.push({ role: 'tool', content: output.slice(0, 2000), compressed: false })
      }
    }
    const page = all.slice(offset, offset + limit)
    const next = offset + page.length
    return { messages: page, total: all.length, ...(next < all.length ? { next } : {}) }
  } finally {
    await file.close()
  }
}

function normalizeCwd(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('file://')) {
    const withoutScheme = trimmed.slice('file://'.length)
    return withoutScheme.startsWith('/') ? withoutScheme : undefined
  }
  return trimmed
}

function resolveEffectiveCwd(workdir: string | undefined, primaryCwd: string | undefined): string | undefined {
  const normalized = normalizeCwd(workdir)
  if (!normalized) return primaryCwd
  return isAbsolute(normalized) || !primaryCwd ? normalized : resolve(primaryCwd, normalized)
}

function resolveTouchedPath(rawPath: string, baseCwd?: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  return isAbsolute(trimmed) || !baseCwd ? trimmed : resolve(baseCwd, trimmed)
}

function patchMutations(patchText: string, baseCwd?: string): SessionSnapshotMutation[] {
  const mutations: SessionSnapshotMutation[] = []
  for (const rawLine of patchText.split(/\r?\n/)) {
    const match = rawLine.match(/^\*\*\* (Add File|Update File|Delete File|Move to):\s+(.+)$/)
    if (!match) continue
    const path = resolveTouchedPath(match[2]!, baseCwd)
    const operation = match[1] === 'Add File' ? 'create' : match[1] === 'Delete File' ? 'delete' : 'modify'
    if (path) mutations.push({ path, operation, source: 'codex.apply_patch' })
  }
  return mutations
}

function shellMutations(cmd: string, cwd?: string): SessionSnapshotMutation[] {
  return extractShellWriteTargets(cmd, cwd).map(path => ({ path, operation: 'modify', source: 'codex.exec_command' }))
}

function toolMutations(
  toolName: string,
  itemType: string,
  payload: Record<string, unknown>,
  baseCwd?: string,
): SessionSnapshotMutation[] {
  if (toolName === 'apply_patch') {
    let patchBody: string
    if (itemType === 'custom_tool_call') {
      patchBody = stringField(payload.input) ?? ''
    } else {
      const rawArgs = stringField(payload.arguments) ?? stringField(payload.input) ?? ''
      if (rawArgs.trim().startsWith('{')) {
        try {
          const parsedArgs = JSON.parse(rawArgs) as unknown
          patchBody = isObject(parsedArgs)
            ? (stringField(parsedArgs.patch) ?? stringField(parsedArgs.input) ?? '')
            : ''
        } catch {
          patchBody = ''
        }
      } else {
        patchBody = rawArgs
      }
    }
    return patchMutations(patchBody, baseCwd)
  }
  if (FILE_MUTATION_TOOLS.has(toolName)) {
    const rawArgs = stringField(payload.arguments) ?? stringField(payload.input) ?? ''
    if (!rawArgs.trim().startsWith('{')) return []
    let parsedArgs: unknown
    try {
      parsedArgs = JSON.parse(rawArgs) as unknown
    } catch {
      parsedArgs = undefined
    }
    if (!isObject(parsedArgs)) return []
    const candidate = stringField(parsedArgs.path)
      ?? stringField(parsedArgs.file_path)
      ?? stringField(parsedArgs.filePath)
      ?? stringField(parsedArgs.TargetFile)
    if (!candidate) return []
    const resolved = resolveTouchedPath(candidate, baseCwd)
    return resolved ? [{ path: resolved, operation: 'modify', source: `codex.${toolName}` }] : []
  }
  return []
}

export interface ExtractCodexSnapshotOptions {
  eventCursor?: number
  turnCursor?: number
  maxEvents?: number
  maxTurns?: number
  skipEvents?: boolean
  skipTurns?: boolean
}

export async function extractCodexSnapshot(
  filePath: string,
  options: ExtractCodexSnapshotOptions = {},
): Promise<SessionSnapshotExtractResult> {
  const maxEvents = options.maxEvents ?? SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS
  const maxTurns = options.maxTurns ?? SESSION_SNAPSHOT_EXTRACT_MAX_TURNS
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS) {
    throw new Error('Invalid session extract maxEvents')
  }
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > SESSION_SNAPSHOT_EXTRACT_MAX_TURNS) {
    throw new Error('Invalid session extract maxTurns')
  }
  if (options.eventCursor !== undefined && (!Number.isSafeInteger(options.eventCursor) || options.eventCursor < 0)) {
    throw new Error('Invalid session extract eventCursor')
  }
  if (options.turnCursor !== undefined && (!Number.isSafeInteger(options.turnCursor) || options.turnCursor < 0)) {
    throw new Error('Invalid session extract turnCursor')
  }

  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1) {
      throw new Error('unsupported-format: Codex snapshot is not a non-empty regular file')
    }
    if (info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('capacity-exceeded: Codex snapshot exceeds maximum byte budget')
    }

    const digest = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const buffer = Buffer.alloc(256 * 1024)
    let remainder = ''
    let nonEmptyLines = 0

    let sessionId: string | undefined
    let primaryCwd: string | undefined
    let appVersion: string | undefined
    let modelProvider: string | undefined
    let modelId: string | undefined
    let title: string | undefined
    let createdAt: string | undefined
    let updatedAt: string | undefined
    let messageCount = 0
    let totalTokens = 0
    let currentTurnId: string | undefined
    let currentTurnNumber = 0

    const turnsById = new Map<string, SessionSnapshotExtractTurn>()
    const anonymousTurns: SessionSnapshotExtractTurn[] = []
    const events: SessionSnapshotExtractEvent[] = []
    const mutations: Array<SessionSnapshotMutation & { turnKey: string }> = []
    interface PendingExecCommand {
      turnKey: string
      changes: SessionSnapshotMutation[]
      exitCode?: number
    }
    const execCommandRecords: PendingExecCommand[] = []
    const pendingExecCommands = new Map<string, PendingExecCommand>()
    const rawConversationMessages: Array<{
      turnId: string
      turnNumber: number
      phase: SessionSnapshotExtractDomainTurn['phase']
      role: 'user' | 'assistant'
      content: string
      createdAt?: string
      codexTurnKey: string
    }> = []
    const usedConversationTurnIds = new Set<string>()

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim()
      if (!line) return
      nonEmptyLines += 1
      const sequence = nonEmptyLines
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        throw new Error(`unsupported-format: Codex rollout line ${sequence} JSON parse failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!isObject(parsed)) {
        throw new Error(`unsupported-format: Codex rollout line ${sequence} is not an object`)
      }
      const lineType = stringField(parsed.type) ?? 'unknown'
      const ts = stringField(parsed.timestamp)
      const tsMs = ts ? Date.parse(ts) : Number.NaN
      if (ts) {
        if (!createdAt) createdAt = ts
        updatedAt = ts
      }
      const payload = isObject(parsed.payload) ? parsed.payload : {}

      if (lineType === 'session_meta') {
        const id = stringField(payload.id) ?? stringField(payload.session_id)
        if (id && isCodexUuid(id)) sessionId = id
        primaryCwd = stringField(payload.cwd) ?? primaryCwd
        appVersion = stringField(payload.cli_version) ?? appVersion
        modelProvider = stringField(payload.model_provider) ?? modelProvider
        const metaTs = stringField(payload.timestamp)
        if (metaTs && !createdAt) createdAt = metaTs
        events.push({
          eventId: `codex-meta-${sequence}`,
          sequence,
          eventType: 'session.meta',
          ...(ts ? { occurredAt: ts } : {}),
        })
        return
      }

      if (lineType === 'turn_context') {
        primaryCwd = stringField(payload.cwd) ?? primaryCwd
        modelId = stringField(payload.model) ?? modelId
        const tid = stringField(payload.turn_id)
        if (tid) {
          currentTurnId = tid
          if (!turnsById.has(tid)) {
            currentTurnNumber += 1
            turnsById.set(tid, { turnNumber: currentTurnNumber, turnId: tid, ...(ts ? { startedAt: ts } : {}) })
          }
        }
        return
      }

      if (lineType === 'event_msg') {
        const evType = stringField(payload.type) ?? 'event'
        const tid = stringField(payload.turn_id) ?? currentTurnId
        if (evType === 'task_started') {
          if (tid) {
            currentTurnId = tid
            if (!turnsById.has(tid)) {
              currentTurnNumber += 1
              turnsById.set(tid, { turnNumber: currentTurnNumber, turnId: tid, ...(ts ? { startedAt: ts } : {}) })
            }
          }
          events.push({
            eventId: `codex-ev-${sequence}`,
            sequence,
            eventType: 'turn.started',
            ...(tid ? { turnId: tid } : {}),
            ...(ts ? { occurredAt: ts } : {}),
          })
        } else if (evType === 'task_complete') {
          const dur = intField(payload.duration_ms)
          if (tid) {
            const turn = turnsById.get(tid) ?? { turnNumber: ++currentTurnNumber, turnId: tid }
            if (ts) turn.endedAt = ts
            if (dur !== undefined && dur >= 0) turn.durationMs = dur
            turn.endReason = 'completed'
            turnsById.set(tid, turn)
          } else {
            currentTurnNumber += 1
            anonymousTurns.push({
              turnNumber: currentTurnNumber,
              ...(ts ? { endedAt: ts } : {}),
              ...(dur !== undefined && dur >= 0 ? { durationMs: dur } : {}),
              endReason: 'completed',
            })
          }
          events.push({
            eventId: `codex-ev-${sequence}`,
            sequence,
            eventType: 'turn.completed',
            ...(tid ? { turnId: tid } : {}),
            ...(ts ? { occurredAt: ts } : {}),
            ...(dur !== undefined && dur >= 0 ? { durationMs: dur } : {}),
            outcome: 'completed',
          })
        } else if (evType === 'token_count' && isObject(payload.info) && isObject(payload.info.total_token_usage)) {
          const usage = payload.info.total_token_usage as Record<string, unknown>
          const total = intField(usage.total_tokens)
          if (total !== undefined && total > totalTokens) totalTokens = total
          const inp = intField(usage.input_tokens)
          const out = intField(usage.output_tokens)
          events.push({
            eventId: `codex-tok-${sequence}`,
            sequence,
            eventType: 'model.usage',
            ...(tid ? { turnId: tid } : {}),
            ...(ts ? { occurredAt: ts } : {}),
            ...(inp !== undefined && inp >= 0 ? { inputTokens: inp } : {}),
            ...(out !== undefined && out >= 0 ? { outputTokens: out } : {}),
          })
        } else if (evType === 'item_completed' && isObject(payload.item)) {
          const item = payload.item
          const turnKey = tid ?? String(currentTurnNumber)
          if (item.type === 'fileChange' && Array.isArray(item.changes)) {
            for (const change of item.changes) {
              if (!isObject(change)) continue
              const targetPath = stringField(change.path)
              if (!targetPath) continue
              const resolvedPath = resolveTouchedPath(targetPath, primaryCwd)
              if (resolvedPath) mutations.push({ turnKey, path: resolvedPath, operation: stringField(change.kind) ?? 'modify', source: 'codex.fileChange' })
            }
          } else if (item.type === 'FileChange' && isObject(item.changes)) {
            for (const [targetPath, change] of Object.entries(item.changes)) {
              const resolvedPath = resolveTouchedPath(targetPath, primaryCwd)
              const kind = isObject(change) ? stringField(change.type)?.toLowerCase() : undefined
              const operation = kind === 'add' ? 'create' : kind === 'delete' ? 'delete' : 'modify'
              if (resolvedPath) mutations.push({ turnKey, path: resolvedPath, operation, source: 'codex.fileChange' })
            }
          } else if (item.type === 'CommandExecution' || item.type === 'commandExecution') {
            const exitCode = intField(item.exit_code) ?? intField(item.exitCode)
            const status = stringField(item.status)?.toLowerCase()
            const cmd = extractCommandString(item.command ?? item.cmd)
            if (cmd && status !== 'failed') {
              const effectiveCwd = resolveEffectiveCwd(stringField(item.workdir) ?? stringField(item.cwd), primaryCwd)
              if (exitCode === undefined || exitCode === 0) {
                for (const change of patchMutations(cmd, effectiveCwd)) mutations.push({ turnKey, ...change })
              }
              if (exitCode === 0) {
                for (const change of shellMutations(cmd, effectiveCwd)) mutations.push({ turnKey, ...change })
              }
            }
          }
        }
        return
      }

      if (lineType === 'token_usage_record' && isObject(payload.thread_token_usage)) {
        const total = intField((payload.thread_token_usage as Record<string, unknown>).total_tokens)
        if (total !== undefined && total > totalTokens) totalTokens = total
        return
      }

      if (lineType === 'response_item') {
        const itemType = stringField(payload.type)
        if (itemType === 'message') {
          const role = stringField(payload.role) ?? 'unknown'
          if (role === 'user' || role === 'assistant') {
            const rawText = extractMessageText(payload.content, role === 'user').replace(/\0/g, '').trim()
            if (role === 'user' && !rawText) return
            messageCount += 1
            const textBody = rawText.replace(/\s+/g, ' ').trim()
            if (role === 'user' && !title && textBody) title = textBody.slice(0, 120)
            const rawMessageId = stringField(payload.id)
            if (rawText) {
              const candidateTurnId = rawMessageId
                && rawMessageId.length <= 128
                && SAFE_TURN_ID_PATTERN.test(rawMessageId)
                && !usedConversationTurnIds.has(rawMessageId)
                ? rawMessageId
                : `codex-msg-${sequence}`
              usedConversationTurnIds.add(candidateTurnId)
              rawConversationMessages.push({
                turnId: candidateTurnId,
                turnNumber: Math.max(1, currentTurnNumber),
                phase: replyPhase(payload.phase),
                role,
                content: rawText.length > MAX_TURN_CONTENT_CHARS ? rawText.slice(0, MAX_TURN_CONTENT_CHARS) : rawText,
                ...(ts && Number.isFinite(tsMs) ? { createdAt: ts } : {}),
                codexTurnKey: currentTurnId ?? String(currentTurnNumber),
              })
            }
            events.push({
              eventId: rawMessageId ?? `codex-msg-${sequence}`,
              sequence,
              eventType: role === 'user' ? 'message.user' : 'message.assistant',
              ...(currentTurnId ? { turnId: currentTurnId } : {}),
              actorKind: role === 'user' ? 'user' : 'agent',
              actorRole: role,
              ...(ts ? { occurredAt: ts } : {}),
            })
          }
        } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
          const toolName = stringField(payload.name) ?? 'tool'
          const callId = stringField(payload.call_id)
          events.push({
            eventId: stringField(payload.id) ?? `codex-call-${sequence}`,
            sequence,
            eventType: 'tool.call',
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
            toolName,
            toolKind: itemType,
            ...(ts ? { occurredAt: ts } : {}),
          })
          const turnKey = currentTurnId ?? String(currentTurnNumber)
          if (toolName === 'exec_command') {
            const { cmd, workdir } = codexExecCommand(payload)
            if (cmd) {
              const effectiveCwd = resolveEffectiveCwd(workdir, primaryCwd)
              const changes = [...patchMutations(cmd, effectiveCwd), ...shellMutations(cmd, effectiveCwd)]
              if (changes.length > 0) {
                const entry: PendingExecCommand = { turnKey, changes }
                execCommandRecords.push(entry)
                if (callId) pendingExecCommands.set(callId, entry)
              }
            }
          } else {
            for (const change of toolMutations(toolName, itemType, payload, primaryCwd)) mutations.push({ turnKey, ...change })
          }
        } else if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
          const callId = stringField(payload.call_id)
          if (callId) {
            const pending = pendingExecCommands.get(callId)
            if (pending) {
              const exitCode = codexExecExitCode(payload)
              if (exitCode !== undefined) pending.exitCode = exitCode
            }
          }
          events.push({
            eventId: stringField(payload.id) ?? `codex-out-${sequence}`,
            sequence,
            eventType: 'tool.result',
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
            ...(ts ? { occurredAt: ts } : {}),
          })
        }
      }
    }

    for (let offset = 0; offset < info.size;) {
      const read = await file.read(buffer, 0, Math.min(buffer.length, info.size - offset), offset)
      if (!read.bytesRead) throw new Error('unsupported-format: truncated Codex snapshot')
      const part = buffer.subarray(0, read.bytesRead)
      digest.update(part)
      remainder += decoder.decode(part, { stream: true })
      let nl: number
      while ((nl = remainder.indexOf('\n')) >= 0) {
        consumeLine(remainder.slice(0, nl))
        remainder = remainder.slice(nl + 1)
      }
      offset += part.length
    }
    const finalInfo = await file.stat()
    if (finalInfo.size !== info.size || finalInfo.mtimeMs !== info.mtimeMs) {
      throw new Error('source-checkpoint-unavailable: Codex snapshot changed while reading')
    }
    remainder += decoder.decode()
    if (remainder.trim()) consumeLine(remainder)

    if (nonEmptyLines === 0) throw new Error('unsupported-format: Codex rollout JSONL is empty')
    if (!sessionId) throw new Error('unsupported-format: Codex rollout is missing session_meta.id')

    for (const entry of execCommandRecords) {
      if (entry.exitCode !== undefined && entry.exitCode !== 0) continue
      for (const change of entry.changes) mutations.push({ turnKey: entry.turnKey, ...change })
    }

    const contentHash = digest.digest('hex')
    const mtimeIso = info.mtime.toISOString()
    const finalCreatedAt = createdAt ?? mtimeIso
    const finalUpdatedAt = updatedAt ?? mtimeIso
    const turns = [...turnsById.values(), ...anonymousTurns].sort((a, b) => a.turnNumber - b.turnNumber)

    const conversationTurns: SessionSnapshotExtractDomainTurn[] = rawConversationMessages.map(msg => ({
      turnId: msg.turnId,
      turnNumber: msg.turnNumber,
      phase: msg.phase,
      role: msg.role,
      content: msg.content,
      createdAt: msg.createdAt ?? finalCreatedAt,
    }))

    if (conversationTurns.length > 0 && mutations.length > 0) {
      const pathsByTurnKey = new Map<string, string[]>()
      for (const mutation of mutations) {
        const cleanedPath = mutation.path.replace(/\0/g, '').trim()
        if (!cleanedPath || cleanedPath.length > MAX_TOUCHED_FILE_CHARS) continue
        const list = pathsByTurnKey.get(mutation.turnKey) ?? []
        if (!list.includes(cleanedPath)) list.push(cleanedPath)
        pathsByTurnKey.set(mutation.turnKey, list)
      }

      const attachPaths = (targetIndex: number, paths: string[]): void => {
        const target = conversationTurns[targetIndex]
        if (!target) return
        const merged = target.touchedFiles ? [...target.touchedFiles] : []
        for (const p of paths) {
          if (merged.length >= MAX_TURN_TOUCHED_FILES) break
          if (!merged.includes(p)) merged.push(p)
        }
        if (merged.length > 0) target.touchedFiles = merged
      }

      for (const [turnKey, paths] of pathsByTurnKey) {
        let targetIndex = -1
        for (let idx = rawConversationMessages.length - 1; idx >= 0; idx--) {
          if (rawConversationMessages[idx]!.codexTurnKey === turnKey && rawConversationMessages[idx]!.role === 'assistant') {
            targetIndex = idx
            break
          }
        }
        if (targetIndex === -1) {
          for (let idx = rawConversationMessages.length - 1; idx >= 0; idx--) {
            if (rawConversationMessages[idx]!.codexTurnKey === turnKey) {
              targetIndex = idx
              break
            }
          }
        }
        if (targetIndex === -1) targetIndex = conversationTurns.length - 1
        attachPaths(targetIndex, paths)
      }
    }

    const skipEvents = options.skipEvents === true || (options.eventCursor === undefined && options.turnCursor !== undefined && options.turnCursor > 0)
    const skipTurns = options.skipTurns === true || (options.turnCursor === undefined && options.eventCursor !== undefined && options.eventCursor > 0)

    const eventStart = options.eventCursor ?? 0
    const eventSlice = skipEvents ? [] : events.slice(eventStart, eventStart + maxEvents)
    const nextEventCursor = !skipEvents && eventStart + eventSlice.length < events.length
      ? eventStart + eventSlice.length
      : undefined

    const turnStart = options.turnCursor ?? 0
    const domainTurnSlice = skipTurns ? [] : conversationTurns.slice(turnStart, turnStart + maxTurns)
    const nextTurnCursor = !skipTurns && turnStart + domainTurnSlice.length < conversationTurns.length
      ? turnStart + domainTurnSlice.length
      : undefined

    const touchedFilesSet = new Set<string>()
    for (const turn of domainTurnSlice) {
      if (turn.touchedFiles) {
        for (const p of turn.touchedFiles) touchedFilesSet.add(p)
      }
    }
    if (!skipTurns && turnStart === 0 && conversationTurns.length === 0 && mutations.length > 0) {
      for (const mutation of mutations) {
        const cleanedPath = mutation.path.replace(/\0/g, '').trim()
        if (cleanedPath && cleanedPath.length <= MAX_TOUCHED_FILE_CHARS) touchedFilesSet.add(cleanedPath)
      }
    }

    return {
      index: {
        sessionId,
        agentTool: 'codex',
        sourceFormat: 'codex-rollout-jsonl/v1',
        contentHash,
        ...(title ? { title } : {}),
        agentProfile: 'codex',
        ...(modelProvider ? { modelProvider } : {}),
        ...(modelId ? { modelId } : {}),
        ...(appVersion ? { appVersion } : {}),
        createdAt: finalCreatedAt,
        updatedAt: finalUpdatedAt,
        schemaVersion: 1,
        turnCount: turns.length,
        mutations: mutations.map(({ path, operation, source }) => ({ path, operation, source })),
        messageCount,
        totalTokens,
      },
      ...(primaryCwd ? { cwd: primaryCwd } : {}),
      turns,
      eventsPage: {
        events: eventSlice,
        firstSequence: eventSlice.length > 0 ? eventSlice[0]!.sequence : 0,
        lastSequence: eventSlice.length > 0 ? eventSlice[eventSlice.length - 1]!.sequence : 0,
        unparsedCount: 0,
        gapCount: 0,
        completeness: 'complete',
        ...(nextEventCursor !== undefined ? { nextCursor: nextEventCursor } : {}),
      },
      domainTurnsPage: {
        turns: domainTurnSlice,
        touchedFiles: [...touchedFilesSet],
        ...(nextTurnCursor !== undefined ? { nextCursor: nextTurnCursor } : {}),
      },
    }
  } finally {
    await file.close()
  }
}

export async function captureCodexText(file: string | undefined, command: SessionCaptureTextCommand): Promise<SessionCaptureTextResult> {
  const result = await readSessionText(file, command, row => codexTextRow(
    row, isCodexInjectedUserContext,
    (tool, kind, payload) => toolMutations(tool, kind, payload).map(change => change.path),
    command => patchMutations(command).map(change => change.path),
  ), { verifyHeader: true, attachTurnFiles: true })
  return { ...result, filePath: file }
}
