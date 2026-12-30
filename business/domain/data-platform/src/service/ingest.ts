// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AgentConfigInput, EventBatchInput, SessionIndexInput, SessionArchiveInput, SessionRollbackInput, SideQuestionInput, WorkspaceStateInput } from './sql.js'
import { createHash } from 'node:crypto'
import {
  AGENT_CONFIG_MAX_BYTES, BODY_STATUS_DEFAULT_OBJECTS, MAX_OBJECT_BYTES, OBJECT_BATCH_LIMIT, SIDE_QUESTION_ANSWER_MAX_CHARS,
  SIDE_QUESTION_ITEM_ID_MAX_CHARS, SIDE_QUESTION_MAX_ENTRIES, SIDE_QUESTION_QUESTION_MAX_CHARS, SIDE_QUESTION_SCHEMA,
  SIDE_QUESTION_TURN_NUMBER_MAX, WORKSPACE_IGNORED_MAX, sideQuestionCanonicalFields,
} from '../contract.js'


export const fail: (status: number, message: string) => never = (status, message) => {
  throw Object.assign(new Error(message), { status })
}

export const UNIT_SCHEMA = {
  session: 'session/1.0',
  eventBatch: 'event-batch/1.0',
  sessionArchive: 'session-archive/1.0',
  sessionRollback: 'session-rollback/1.0',
  workspaceState: 'workspace-state/1.0',
  agentConfig: 'agent-config/2.0',
  sideQuestion: SIDE_QUESTION_SCHEMA,
} as const

export type UnitKind = keyof typeof UNIT_SCHEMA

export function inspectUnitSchema(value: unknown, kind: UnitKind): { schema: string; supported: boolean } {
  if (typeof value !== 'string' || !value) fail(400, `${kind} unit must declare schema (supported: ${UNIT_SCHEMA[kind]})`)
  return { schema: value, supported: value === UNIT_SCHEMA[kind] }
}

const object = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `${field} must be an object`)
  return value as Record<string, unknown>
}

const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value || value.length > max) fail(400, `${field} must be a non-empty string of at most ${max} characters`)
  return value
}

const optionalText = (value: unknown, field: string, max: number): string | undefined => {
  if (value === undefined || value === null) return undefined
  return text(value, field, max)
}

const int = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(400, `${field} must be an integer between ${min} and ${max}`)
  return value
}

const optionalInt = (value: unknown, field: string, min: number, max: number): number | undefined => {
  if (value === undefined || value === null) return undefined
  return int(value, field, min, max)
}

const optionalBool = (value: unknown, field: string): boolean | undefined => {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') fail(400, `${field} must be a boolean`)
  return value
}

const array = (value: unknown, field: string, max: number): unknown[] => {
  if (!Array.isArray(value)) fail(400, `${field} must be an array`)
  if (value.length > max) fail(400, `${field} must contain at most ${max} entries`)
  return value
}

const SHA = /^[a-f0-9]{64}$/
const HEX40 = /^[a-f0-9]{40}$/
const HEX64 = /^[a-f0-9]{64}$/

const sha256 = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !SHA.test(value)) fail(400, `${field} must be a lowercase sha256 hex digest`)
  return value
}

const sha256Loose = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !(HEX40.test(value) || HEX64.test(value))) fail(400, `${field} must be a 40 or 64 character hex digest`)
  return value
}

function sessionMeta(value: unknown): Record<string, unknown> {
  const meta = object(value, 'meta')
  const result: Record<string, unknown> = {}
  const mapping: Array<[string, 'text' | 'int']> = [
    ['title', 'text'], ['agentProfile', 'text'], ['modelProvider', 'text'], ['modelId', 'text'], ['modelProfileId', 'text'],
    ['appVersion', 'text'], ['parentSessionId', 'text'], ['primaryCwdDigest', 'text'],
    ['createdAt', 'text'], ['updatedAt', 'text'],
    ['schemaVersion', 'int'], ['turnCount', 'int'], ['messageCount', 'int'], ['totalTokens', 'int'],
  ]
  for (const [field, kind] of mapping) {
    const raw = meta[field]
    if (raw === undefined || raw === null) continue
    result[field] = kind === 'text' ? text(raw, `meta.${field}`, 1024) : int(raw, `meta.${field}`, 0, Number.MAX_SAFE_INTEGER)
  }
  return result
}

function sessionRepositoryIdentities(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const entries = array(value, 'meta.repositoryIdentities', 16)
  return entries.map((entry, index) => sha256(entry, `meta.repositoryIdentities[${index}]`))
}

const WORKSPACE_KINDS = ['git', 'non_git', 'no_repo']

export function checkedAgentConfigPut(input: Record<string, unknown>): AgentConfigInput {
  const agentConfig = blobRef(input.agentConfig, 'agentConfig')
  if (agentConfig.size > AGENT_CONFIG_MAX_BYTES) fail(400, `agentConfig.size must not exceed ${AGENT_CONFIG_MAX_BYTES} bytes`)
  const workspaceKind = text(input.workspaceKind, 'workspaceKind', 16)
  if (!WORKSPACE_KINDS.includes(workspaceKind)) fail(400, `workspaceKind must be one of ${WORKSPACE_KINDS.join('|')}`)
  const contentHash = sha256(input.contentHash, 'contentHash')
  if (contentHash !== agentConfig.sha256) fail(400, 'mismatch: contentHash must equal the referenced agent-config blob sha256')
  const capturedAt = text(input.capturedAt, 'capturedAt', 64)
  if (Number.isNaN(Date.parse(capturedAt))) fail(400, 'capturedAt must be an ISO-8601 timestamp')
  return {
    sessionId: text(input.sessionId, 'sessionId', 128),
    contentHash,
    agentConfig,
    workspaceKind,
    capturedAt: new Date(capturedAt).toISOString(),
  }
}

export function checkedSideQuestionPut(input: Record<string, unknown>, userId: string): SideQuestionInput {
  const sessionId = text(input.sessionId, 'sessionId', 128)
  const items = array(input.items, 'items', SIDE_QUESTION_MAX_ENTRIES)
  if (!items.length) fail(400, 'items must contain at least one side question entry')
  const seen = new Set<string>()
  const entries = items.map((item, index) => {
    const record = object(item, `items[${index}]`)
    const createdAt = text(record.createdAt, `items[${index}].createdAt`, 64)
    if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
      fail(400, `items[${index}].createdAt must be an ISO-8601 timestamp with a timezone`)
    }
    const question = text(record.question, `items[${index}].question`, SIDE_QUESTION_QUESTION_MAX_CHARS)
    const answer = text(record.answer, `items[${index}].answer`, SIDE_QUESTION_ANSWER_MAX_CHARS)
    if (question.includes('\u0000') || answer.includes('\u0000')) fail(400, `items[${index}].question/answer must not contain NUL`)
    const rawThread = record.threadId
    const threadId = rawThread === undefined || rawThread === null ? undefined : text(rawThread, `items[${index}].threadId`, 32)
    if (threadId !== undefined && !/^[a-f0-9]{32}$/.test(threadId)) fail(400, `items[${index}].threadId must be a 32-character lowercase hex id`)
    const hasTurn = record.turnNumber !== undefined || record.isMidTurn !== undefined
    const hasItemId = record.lastItemId !== undefined
    let turnNumber: number | undefined
    let isMidTurn: boolean | undefined
    let lastItemId: string | undefined
    if (hasTurn || hasItemId) {
      turnNumber = optionalInt(record.turnNumber, `items[${index}].turnNumber`, 0, SIDE_QUESTION_TURN_NUMBER_MAX)
      isMidTurn = optionalBool(record.isMidTurn, `items[${index}].isMidTurn`)
      if (turnNumber === undefined || isMidTurn === undefined) fail(400, `items[${index}] side question turn position requires turnNumber and isMidTurn together`)
      if (hasItemId) {
        lastItemId = text(record.lastItemId, `items[${index}].lastItemId`, SIDE_QUESTION_ITEM_ID_MAX_CHARS)
      }
    }
    const normalized = {
      createdAt, question, answer,
      ...(threadId === undefined ? {} : { threadId }),
      ...(turnNumber === undefined ? {} : { turnNumber }),
      ...(isMidTurn === undefined ? {} : { isMidTurn }),
      ...(lastItemId === undefined ? {} : { lastItemId }),
    }
    const contentHash = sha256(record.contentHash, `items[${index}].contentHash`)
    const expected = createHash('sha256').update(sideQuestionCanonicalFields(normalized)).digest('hex')
    if (contentHash !== expected) fail(400, `items[${index}].contentHash does not match the reported fields`)
    const entryKey = text(record.entryKey, `items[${index}].entryKey`, 80)
    const base = sha256(entryKey.split('#')[0] ?? '', `items[${index}].entryKey`)
    const expectedBase = createHash('sha256').update(`${createdAt}\u0000${question}`).digest('hex')
    if (base !== expectedBase || !/^[a-f0-9]{64}(?:#[0-9]{1,6})?$/.test(entryKey)) {
      fail(400, `items[${index}].entryKey must be sha256(createdAt + NUL + question), optionally suffixed with #n`)
    }
    if (seen.has(entryKey)) fail(400, `items[${index}].entryKey is duplicated in this batch`)
    seen.add(entryKey)
    const capturedAt = text(record.capturedAt, `items[${index}].capturedAt`, 64)
    if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(capturedAt) || Number.isNaN(Date.parse(capturedAt))) {
      fail(400, `items[${index}].capturedAt must be an ISO-8601 timestamp with a timezone`)
    }
    return {
      entryKey, contentHash, ...normalized,
      capturedAt: new Date(capturedAt).toISOString(),
    }
  })
  return { sessionId, userId, entries }
}

export type UnsupportedUnitState =
  | { kind: 'session'; sessionId: string; generation: number; contentHash: string }
  | {
    kind: 'eventBatch'
    sessionId: string
    batchId: string
    generation: number
    clientSequence: number
    firstSequence: number
    lastSequence: number
    eventCount: number
    unparsedCount: number
    gapCount: number
  }

export function unsupportedUnitState(kind: UnitKind, input: Record<string, unknown>): UnsupportedUnitState | undefined {
  if (kind === 'session') {
    return {
      kind, sessionId: text(input.sessionId, 'sessionId', 128),
      generation: int(input.generation ?? 0, 'generation', 0, 1_000_000),
      contentHash: sha256(input.contentHash, 'contentHash'),
    }
  }
  if (kind === 'eventBatch') {
    const firstSequence = int(input.firstSequence, 'firstSequence', 1, Number.MAX_SAFE_INTEGER)
    return {
      kind, sessionId: text(input.sessionId, 'sessionId', 128), batchId: text(input.batchId, 'batchId', 256),
      generation: int(input.generation ?? 0, 'generation', 0, 1_000_000),
      clientSequence: int(input.sequence ?? 1, 'sequence', 1, Number.MAX_SAFE_INTEGER),
      firstSequence, lastSequence: int(input.lastSequence, 'lastSequence', firstSequence, Number.MAX_SAFE_INTEGER),
      eventCount: int(input.eventCount, 'eventCount', 1, 200),
      unparsedCount: int(input.unparsedCount, 'unparsedCount', 0, 1_000_000),
      gapCount: int(input.gapCount ?? 0, 'gapCount', 0, 1_000_000),
    }
  }
  return undefined
}

function sessionSource(input: Record<string, unknown>): { agentTool?: string; storageKey?: string } {
  const agentTool = input.agentTool === undefined ? undefined : text(input.agentTool, 'agentTool', 32)
  if (agentTool !== undefined && !/^[a-z][a-z0-9-]{1,31}$/.test(agentTool)) {
    fail(400, 'agentTool must match /^[a-z][a-z0-9-]{1,31}$/')
  }
  if (input.storageKey !== undefined) {
    if (!agentTool || agentTool === 'icode') fail(400, 'storageKey requires a non-iCode agentTool')
    return { agentTool, storageKey: sha256(input.storageKey, 'storageKey') }
  }
  return agentTool === undefined ? {} : { agentTool }
}

export function checkedSessionPut(input: Record<string, unknown>, userId: string): SessionIndexInput {
  const snapshot = object(input.snapshot, 'snapshot')
  const turns = array(input.turns ?? [], 'turns', 5_000).map((turn, index) => {
    const record = object(turn, `turns[${index}]`)
    return {
      turnNumber: int(record.turnNumber, `turns[${index}].turnNumber`, 0, 1_000_000),
      ...(optionalText(record.turnId, `turns[${index}].turnId`, 128) === undefined ? {} : { turnId: optionalText(record.turnId, `turns[${index}].turnId`, 128)! }),
      ...(optionalText(record.startedAt, `turns[${index}].startedAt`, 64) === undefined ? {} : { startedAt: optionalText(record.startedAt, `turns[${index}].startedAt`, 64)! }),
      ...(optionalText(record.endedAt, `turns[${index}].endedAt`, 64) === undefined ? {} : { endedAt: optionalText(record.endedAt, `turns[${index}].endedAt`, 64)! }),
      ...(optionalInt(record.durationMs, `turns[${index}].durationMs`, 0, Number.MAX_SAFE_INTEGER) === undefined ? {} : { durationMs: optionalInt(record.durationMs, `turns[${index}].durationMs`, 0, Number.MAX_SAFE_INTEGER)! }),
      ...(optionalText(record.endReason, `turns[${index}].endReason`, 128) === undefined ? {} : { endReason: optionalText(record.endReason, `turns[${index}].endReason`, 128)! }),
    }
  })
  const size = int(snapshot.size, 'snapshot.size', 0, Number.MAX_SAFE_INTEGER)
  const meta = sessionMeta(input.meta)
  const repositoryIdentities = sessionRepositoryIdentities(object(input.meta, 'meta').repositoryIdentities)
  const sourceFormat = optionalText(input.sourceFormat, 'sourceFormat', 64)
  if (sourceFormat !== undefined && !/^[a-z][a-z0-9-]{1,55}\/v[1-9][0-9]{0,2}$/.test(sourceFormat)) {
    fail(400, 'sourceFormat must match /^[a-z][a-z0-9-]{1,55}\\/v[1-9][0-9]{0,2}$/')
  }
  return {
    sessionId: text(input.sessionId, 'sessionId', 128),
    generation: int(input.generation ?? 0, 'generation', 0, 1_000_000),
    contentHash: sha256(input.contentHash, 'contentHash'),
    userId,
    sequence: int(input.sequence ?? 1, 'sequence', 1, Number.MAX_SAFE_INTEGER),
    meta,
    turns,
    snapshot: { sha256: sha256(snapshot.sha256, 'snapshot.sha256'), size, ...(snapshot.source === undefined ? {} : { source: object(snapshot.source, 'snapshot.source') as unknown as import('@icode-teams/internal-session-ui/session-sharing').SessionSnapshotLocator }) },
    repositoryIdentities,
    ...sessionSource(input),
    ...(sourceFormat === undefined ? {} : { sourceFormat }),
  }
}

export function checkedEventBatchPut(input: Record<string, unknown>, userId: string): EventBatchInput {
  const events = array(input.events, 'events', 200).map((event, index) => {
    const record = object(event, `events[${index}]`)
    return {
      eventId: text(record.eventId, `events[${index}].eventId`, 128),
      sequence: int(record.sequence, `events[${index}].sequence`, 1, Number.MAX_SAFE_INTEGER),
      eventType: text(record.eventType, `events[${index}].eventType`, 128),
      ...(optionalText(record.turnId, `events[${index}].turnId`, 128) === undefined ? {} : { turnId: optionalText(record.turnId, `events[${index}].turnId`, 128)! }),
      ...(optionalText(record.operationId, `events[${index}].operationId`, 128) === undefined ? {} : { operationId: optionalText(record.operationId, `events[${index}].operationId`, 128)! }),
      ...(optionalText(record.actorKind, `events[${index}].actorKind`, 64) === undefined ? {} : { actorKind: optionalText(record.actorKind, `events[${index}].actorKind`, 64)! }),
      ...(optionalText(record.actorRole, `events[${index}].actorRole`, 64) === undefined ? {} : { actorRole: optionalText(record.actorRole, `events[${index}].actorRole`, 64)! }),
      ...(optionalText(record.occurredAt, `events[${index}].occurredAt`, 64) === undefined ? {} : { occurredAt: optionalText(record.occurredAt, `events[${index}].occurredAt`, 64)! }),
      ...(optionalInt(record.monotonicNs, `events[${index}].monotonicNs`, 0, Number.MAX_SAFE_INTEGER) === undefined ? {} : { monotonicNs: optionalInt(record.monotonicNs, `events[${index}].monotonicNs`, 0, Number.MAX_SAFE_INTEGER)! }),
      ...(optionalText(record.toolName, `events[${index}].toolName`, 128) === undefined ? {} : { toolName: optionalText(record.toolName, `events[${index}].toolName`, 128)! }),
      ...(optionalText(record.toolKind, `events[${index}].toolKind`, 128) === undefined ? {} : { toolKind: optionalText(record.toolKind, `events[${index}].toolKind`, 128)! }),
      ...(optionalInt(record.durationMs, `events[${index}].durationMs`, 0, Number.MAX_SAFE_INTEGER) === undefined ? {} : { durationMs: optionalInt(record.durationMs, `events[${index}].durationMs`, 0, Number.MAX_SAFE_INTEGER)! }),
      ...(optionalText(record.outcome, `events[${index}].outcome`, 128) === undefined ? {} : { outcome: optionalText(record.outcome, `events[${index}].outcome`, 128)! }),
      ...(optionalInt(record.outputTokens, `events[${index}].outputTokens`, 0, Number.MAX_SAFE_INTEGER) === undefined ? {} : { outputTokens: optionalInt(record.outputTokens, `events[${index}].outputTokens`, 0, Number.MAX_SAFE_INTEGER)! }),
      ...(optionalInt(record.inputTokens, `events[${index}].inputTokens`, 0, Number.MAX_SAFE_INTEGER) === undefined ? {} : { inputTokens: optionalInt(record.inputTokens, `events[${index}].inputTokens`, 0, Number.MAX_SAFE_INTEGER)! }),
    }
  })
  const firstSequence = int(input.firstSequence, 'firstSequence', 1, Number.MAX_SAFE_INTEGER)
  const lastSequence = int(input.lastSequence, 'lastSequence', firstSequence, Number.MAX_SAFE_INTEGER)
  if (events.length !== int(input.eventCount, 'eventCount', 1, 200)) fail(400, 'eventCount must equal the number of events in this page')
  for (const event of events) if (event.sequence < firstSequence || event.sequence > lastSequence) fail(400, 'event sequence falls outside the declared window')
  const completeness = text(input.completeness, 'completeness', 16)
  if (!['complete', 'gapped', 'unknown'].includes(completeness)) fail(400, 'completeness must be complete, gapped or unknown')
  return {
    sessionId: text(input.sessionId, 'sessionId', 128),
    generation: int(input.generation ?? 0, 'generation', 0, 1_000_000),
    batchId: text(input.batchId, 'batchId', 256),
    userId, ...sessionSource(input),
    sequence: int(input.sequence ?? 1, 'sequence', 1, Number.MAX_SAFE_INTEGER),
    firstSequence,
    lastSequence,
    eventCount: events.length,
    unparsedCount: int(input.unparsedCount ?? 0, 'unparsedCount', 0, 1_000_000),
    gapCount: int(input.gapCount ?? 0, 'gapCount', 0, 1_000_000),
    completeness,
    ...(input.payloadSource === undefined ? {} : { payloadSource: object(input.payloadSource, 'payloadSource') as unknown as import('@icode-teams/internal-session-ui/session-sharing').SessionSnapshotLocator }),
    payloadSha256: sha256(input.payloadSha256, 'payloadSha256'),
    payloadSize: int(input.payloadSize, 'payloadSize', 0, Number.MAX_SAFE_INTEGER),
    events,
  }
}

export function checkedSessionVerify(input: Record<string, unknown>): { items: Array<{ sessionId: string; contentHash?: string; agentTool?: string; storageKey?: string }> } {
  const items = array(input.items, 'items', 200).map((item, index) => {
    const record = object(item, `items[${index}]`)
    const source = sessionSource(record)
    return {
      sessionId: text(record.sessionId, `items[${index}].sessionId`, 128),
      ...source,
      ...(source.agentTool && record.contentHash === undefined ? {} : { contentHash: sha256(record.contentHash, `items[${index}].contentHash`) }),
    }
  })
  if (!items.length) fail(400, 'items must contain at least one entry')
  return { items }
}

export function checkedPaging(input: Record<string, unknown>, defaultLimit = 50): { limit: number; offset: number } {
  const limit = optionalInt(input.limit, 'limit', 1, 200) ?? defaultLimit
  const cursor = optionalText(input.pageCursor, 'pageCursor', 512)
  const offset = cursor === undefined ? 0 : Number.parseInt(Buffer.from(cursor, 'base64url').toString('utf8'), 10)
  if (!Number.isInteger(offset) || offset < 0) fail(400, 'pageCursor is not a valid cursor')
  return { limit, offset }
}

export const cursorFor = (offset: number): string | undefined => (offset > 0 ? Buffer.from(String(offset)).toString('base64url') : undefined)


const IDENTITY64 = /^[a-f0-9]{64}$/

export const identityOf = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !IDENTITY64.test(value)) fail(400, `${field} must be a lowercase sha256 hex digest`)
  return value
}

const SESSION_KEY = /^[A-Za-z0-9._-]{1,128}$/

const sessionKeyText = (value: unknown, field: string): string => {
  const id = text(value, field, 128)
  if (!SESSION_KEY.test(id) || id === '.' || id === '..') fail(400, `${field} must be a safe path segment matching [A-Za-z0-9._-]{1,128} (not . or ..)`)
  return id
}

const blobRef = (value: unknown, field: string): { sha256: string; size: number } => {
  const record = object(value, field)
  return { sha256: sha256(record.sha256, `${field}.sha256`), size: int(record.size, `${field}.size`, 0, Number.MAX_SAFE_INTEGER) }
}

const codeChangeRef = (value: unknown, field: string): { sha256: string; size: number; fileCount: number } => {
  const record = object(value, field)
  return {
    sha256: sha256(record.sha256, `${field}.sha256`),
    size: int(record.size, `${field}.size`, 0, Number.MAX_SAFE_INTEGER),
    fileCount: int(record.fileCount, `${field}.fileCount`, 0, 1_000_000),
  }
}

export function checkedSessionArchivePut(input: Record<string, unknown>, userId: string): Omit<SessionArchiveInput, 'manifest'> {
  return {
    sessionId: sessionKeyText(input.sessionId, 'sessionId'),
    generation: int(input.generation ?? 0, 'generation', 0, 1_000_000),
    branchId: text(input.branchId, 'branchId', 128),
    turn: int(input.turn, 'turn', 0, 1_000_000),
    snapshot: { ...blobRef(input.snapshot, 'snapshot'), ...(object(input.snapshot, 'snapshot').source === undefined ? {} : { source: object(object(input.snapshot, 'snapshot').source, 'snapshot.source') as unknown as import('@icode-teams/internal-session-ui/session-sharing').SessionSnapshotLocator }) },
    codeChange: codeChangeRef(input.codeChange, 'codeChange'),
    capturedAt: text(input.capturedAt, 'capturedAt', 64),
    userId,
  }
}

export function checkedSessionRollbackPut(input: Record<string, unknown>): Omit<SessionRollbackInput, 'manifest'> {
  const fromTurn = int(input.fromTurn, 'fromTurn', 0, 1_000_000)
  const toTurn = int(input.toTurn, 'toTurn', 0, 1_000_000)
  if (toTurn > fromTurn) fail(400, 'toTurn must not exceed fromTurn：回滚是回退到更早的轮次')
  const supersededFromSequence = optionalInt(input.supersededFromSequence, 'supersededFromSequence', 0, Number.MAX_SAFE_INTEGER)
  const supersededToSequence = optionalInt(input.supersededToSequence, 'supersededToSequence', 0, Number.MAX_SAFE_INTEGER)
  if (supersededFromSequence !== undefined && supersededToSequence !== undefined && supersededToSequence < supersededFromSequence) {
    fail(400, 'supersededToSequence must not precede supersededFromSequence')
  }
  const oldBranchId = optionalText(input.oldBranchId, 'oldBranchId', 128)
  const newBranchId = optionalText(input.newBranchId, 'newBranchId', 128)
  return {
    rollbackId: text(input.rollbackId, 'rollbackId', 256),
    sessionId: sessionKeyText(input.sessionId, 'sessionId'),
    occurredAt: text(input.occurredAt, 'occurredAt', 64),
    fromTurn,
    toTurn,
    ...(oldBranchId === undefined ? {} : { oldBranchId }),
    ...(newBranchId === undefined ? {} : { newBranchId }),
    ...(supersededFromSequence === undefined ? {} : { supersededFromSequence }),
    ...(supersededToSequence === undefined ? {} : { supersededToSequence }),
    superseded: blobRef(input.superseded, 'superseded'),
    codeChange: codeChangeRef(input.codeChange, 'codeChange'),
  }
}

export function checkedSessionArchiveGet(input: Record<string, unknown>): { sessionId: string } {
  return { sessionId: sessionKeyText(input.sessionId, 'sessionId') }
}


export function checkedObjectBegin(input: Record<string, unknown>): { objects: Array<{ sha256: string; sizeBytes: number; channel?: string }> } {
  if (input.target !== undefined) fail(400, 'object.begin does not accept a storage target')
  const entries = array(input.objects, 'objects', OBJECT_BATCH_LIMIT)
  if (!entries.length) fail(400, 'objects must contain at least one entry')
  const seen = new Set<string>()
  const objects = entries.map((entry, index) => {
    const record = object(entry, `objects[${index}]`)
    const digest = sha256(record.sha256, `objects[${index}].sha256`)
    if (seen.has(digest)) fail(400, `objects[${index}].sha256 在同一批内重复：${digest}`)
    seen.add(digest)
    const channel = optionalText(record.channel, `objects[${index}].channel`, 64)
    return {
      sha256: digest,
      sizeBytes: int(record.sizeBytes, `objects[${index}].sizeBytes`, 0, MAX_OBJECT_BYTES),
      ...(channel === undefined ? {} : { channel }),
    }
  })
  return { objects }
}

export function checkedObjectVerify(input: Record<string, unknown>): { items: Array<{ uploadId: string; sha256: string; etag?: string }> } {
  const entries = array(input.items, 'items', OBJECT_BATCH_LIMIT)
  if (!entries.length) fail(400, 'items must contain at least one entry')
  return {
    items: entries.map((entry, index) => {
      const record = object(entry, `items[${index}]`)
      const etag = optionalText(record.etag, `items[${index}].etag`, 256)
      return {
        uploadId: text(record.uploadId, `items[${index}].uploadId`, 128),
        sha256: sha256(record.sha256, `items[${index}].sha256`),
        ...(etag === undefined ? {} : { etag }),
      }
    }),
  }
}

export function checkedObjectAbort(input: Record<string, unknown>): { uploadIds: string[] } {
  return { uploadIds: array(input.uploadIds ?? [], 'uploadIds', OBJECT_BATCH_LIMIT).map((entry, index) => text(entry, `uploadIds[${index}]`, 128)) }
}

export function checkedBodyStatus(input: Record<string, unknown>): { sessionId: string; maxObjects: number } {
  return {
    sessionId: text(input.sessionId, 'sessionId', 128),
    maxObjects: optionalInt(input.maxObjects, 'maxObjects', 1, 200) ?? BODY_STATUS_DEFAULT_OBJECTS,
  }
}

export function checkedBodyAudit(input: Record<string, unknown>): { limit: number } {
  return { limit: optionalInt(input.limit, 'limit', 1, 50) ?? 50 }
}

export function checkedBodyDownload(input: Record<string, unknown>): { sessionId: string; role?: 'snapshot' | 'eventPayload' | 'codeChange' | 'superseded' | 'workspaceState'; sha256?: string; repositoryIdentity?: string } {
  const role = optionalText(input.role, 'role', 16)
  if (role !== undefined && !['snapshot', 'eventPayload', 'codeChange', 'superseded', 'workspaceState'].includes(role)) {
    fail(400, 'role must be snapshot, eventPayload, codeChange, superseded or workspaceState')
  }
  const digest = input.sha256 === undefined ? undefined : sha256(input.sha256, 'sha256')
  if ((role === undefined) === (digest === undefined)) fail(400, 'body.download requires exactly one of role or sha256')
  const repositoryIdentity = role === 'workspaceState'
    ? identityOf(input.repositoryIdentity, 'repositoryIdentity')
    : undefined
  if (role !== 'workspaceState' && input.repositoryIdentity !== undefined) fail(400, 'repositoryIdentity is only accepted with role=workspaceState')
  return {
    sessionId: text(input.sessionId, 'sessionId', 128),
    ...(role === undefined ? {} : { role: role as 'snapshot' | 'eventPayload' | 'codeChange' | 'superseded' | 'workspaceState' }),
    ...(digest === undefined ? {} : { sha256: digest }),
    ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
  }
}

export function checkedWorkspaceStatesList(input: Record<string, unknown>): { sessionId: string } {
  return { sessionId: text(input.sessionId, 'sessionId', 128) }
}

const REMOTE_KINDS = ['origin', 'single', 'no_remote', 'ambiguous_remotes', 'git_failed']

function checkedIgnoredPaths(value: unknown): { count: number; truncated: boolean; entries: Array<{ path: string; kind: 'dir' | 'file' }> } {
  const record = object(value, 'ignored')
  const entries = array(record.entries, 'ignored.entries', WORKSPACE_IGNORED_MAX).map((entry, index) => {
    const item = object(entry, `ignored.entries[${index}]`)
    const kind = text(item.kind, `ignored.entries[${index}].kind`, 8)
    if (kind !== 'dir' && kind !== 'file') fail(400, `ignored.entries[${index}].kind must be dir or file`)
    return { path: text(item.path, `ignored.entries[${index}].path`, 1024), kind: kind as 'dir' | 'file' }
  })
  const count = int(record.count, 'ignored.count', 0, 1_000_000)
  if (count < entries.length) fail(400, 'ignored.count must not be smaller than the reported entries')
  if (typeof record.truncated !== 'boolean') fail(400, 'ignored.truncated must be a boolean')
  return { count, truncated: record.truncated, entries }
}

export function checkedWorkspaceStatePut(input: Record<string, unknown>, userId: string): WorkspaceStateInput {
  const blob = object(input.blob, 'blob')
  const counts = object(input.counts, 'counts')
  const remoteKind = text(input.remoteKind, 'remoteKind', 32)
  if (!REMOTE_KINDS.includes(remoteKind)) fail(400, `remoteKind must be one of ${REMOTE_KINDS.join('|')}`)
  if (typeof input.complete !== 'boolean') fail(400, 'complete must be a boolean')
  if (typeof input.detached !== 'boolean') fail(400, 'detached must be a boolean')
  const ignored = input.ignored === undefined || input.ignored === null ? undefined : checkedIgnoredPaths(input.ignored)
  return {
    sessionId: text(input.sessionId, 'sessionId', 128),
    repositoryIdentity: identityOf(input.repositoryIdentity, 'repositoryIdentity'),
    userId,
    ...(input.headSha === undefined ? {} : { headSha: sha256Loose(input.headSha, 'headSha') }),
    ...(input.headTreeSha === undefined ? {} : { headTreeSha: sha256Loose(input.headTreeSha, 'headTreeSha') }),
    ...(input.branch === undefined ? {} : { branch: text(input.branch, 'branch', 256) }),
    detached: input.detached,
    remoteKind,
    stagedEntries: int(counts.staged, 'counts.staged', 0, 1_000_000),
    worktreeEntries: int(counts.worktree, 'counts.worktree', 0, 1_000_000),
    untrackedEntries: int(counts.untracked, 'counts.untracked', 0, 1_000_000),
    omittedCount: int(counts.omitted, 'counts.omitted', 0, 1_000_000),
    complete: input.complete,
    ...(optionalText(input.sessionStartedAt, 'sessionStartedAt', 64) === undefined ? {} : { sessionStartedAt: optionalText(input.sessionStartedAt, 'sessionStartedAt', 64)! }),
    ...(optionalText(input.capturedAt, 'capturedAt', 64) === undefined ? {} : { capturedAt: optionalText(input.capturedAt, 'capturedAt', 64)! }),
    ...(optionalInt(input.captureDurationMs, 'captureDurationMs', 0, Number.MAX_SAFE_INTEGER) === undefined ? {} : { captureDurationMs: optionalInt(input.captureDurationMs, 'captureDurationMs', 0, Number.MAX_SAFE_INTEGER)! }),
    ...(ignored === undefined ? {} : { ignored }),
    body: { sha256: sha256(blob.sha256, 'blob.sha256'), size: int(blob.size, 'blob.size', 1, MAX_OBJECT_BYTES) },
  }
}
