// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from './native-session.js'

export const SESSION_SNAPSHOT_FORMAT_PATTERN = /^[a-z][a-z0-9-]{1,63}$/
export const SESSION_SNAPSHOT_MAX_BYTES = 536_870_912
export const SESSION_SNAPSHOT_MAX_LIMIT = 100
export const SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS = 200
export const SESSION_SNAPSHOT_EXTRACT_MAX_TURNS = 100

export function isValidSessionSnapshotFormat(value: unknown): value is string {
  return typeof value === 'string' && SESSION_SNAPSHOT_FORMAT_PATTERN.test(value)
}

export const sessionSnapshotActions = [
  'session.snapshot.inspect',
  'session.snapshot.verify',
  'session.snapshot.read-messages',
  'session.snapshot.extract',
] as const

export type SessionSnapshotAction = typeof sessionSnapshotActions[number]

export interface SessionSnapshotInspectResult {
  format: string
  schemaVersion: number
  sessionId: string
  checkpoint: string
  cwd: string
  title?: string
  turnCounter?: number
  compatible: boolean
  reason?: string
}

export interface SessionSnapshotVerifyExpected {
  sha256: string
  bytes: number
  sessionId: string
  schemaVersion: number
  checkpoint: string
  cwd: string
  turnCounter?: number
}

export interface SessionSnapshotVerifyResult {
  ok: true
}

export interface SessionSnapshotMessagePart {
  type: string
  text: string
  name?: string
}

export interface SessionSnapshotMessage {
  role: string
  content: string
  parts?: SessionSnapshotMessagePart[]
  compressed: boolean
}

export interface SessionSnapshotReadMessagesResult {
  messages: SessionSnapshotMessage[]
  total: number
  next?: number
}

export interface SessionSnapshotMutation {
  path: string
  operation: string
  source: string
}

export interface SessionSnapshotExtractIndex {
  mutations?: SessionSnapshotMutation[]
  sessionId: string
  agentTool: string
  sourceFormat: string
  contentHash: string
  title?: string
  agentProfile?: string
  modelProvider?: string
  modelId?: string
  modelProfileId?: string
  appVersion?: string
  parentSessionId?: string
  createdAt?: string
  updatedAt?: string
  schemaVersion: number
  turnCount: number
  messageCount: number
  totalTokens: number
}

export interface SessionSnapshotExtractTurn {
  turnNumber: number
  turnId?: string
  startedAt?: string
  endedAt?: string
  durationMs?: number
  endReason?: string
}

export interface SessionSnapshotExtractEvent {
  eventId: string
  sequence: number
  eventType: string
  turnId?: string
  operationId?: string
  actorKind?: string
  actorRole?: string
  occurredAt?: string
  monotonicNs?: number
  toolName?: string
  toolKind?: string
  durationMs?: number
  outcome?: string
  outputTokens?: number
  inputTokens?: number
}

export interface SessionSnapshotExtractDomainTurn {
  turnId: string
  turnNumber: number
  role: 'user' | 'assistant'
  content: string
  phase?: 'unknown' | 'progress' | 'final'
  touchedFiles?: string[]
  createdAt: string
}

export interface SessionSnapshotExtractResult {
  index: SessionSnapshotExtractIndex
  cwd?: string
  turns: SessionSnapshotExtractTurn[]
  eventsPage: {
    events: SessionSnapshotExtractEvent[]
    firstSequence: number
    lastSequence: number
    unparsedCount: number
    gapCount: number
    completeness: 'complete' | 'gapped' | 'unknown'
    nextCursor?: number
  }
  domainTurnsPage: {
    turns: SessionSnapshotExtractDomainTurn[]
    touchedFiles: string[]
    nextCursor?: number
  }
}

export type SessionSnapshotCommand =
  | { action: 'session.snapshot.inspect'; owner: SessionOwner; filePath: string }
  | { action: 'session.snapshot.verify'; format: string; filePath: string; expected: SessionSnapshotVerifyExpected }
  | { action: 'session.snapshot.read-messages'; format: string; filePath: string; offset: number; limit: number }
  | { action: 'session.snapshot.extract'; format: string; filePath: string; eventCursor?: number; turnCursor?: number; maxEvents?: number; maxTurns?: number; skipEvents?: boolean; skipTurns?: boolean }

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid session snapshot object')
  return value as Record<string, unknown>
}

function exactFields(value: Record<string, unknown>, required: string[], optional: string[] = []): void {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid session snapshot fields')
  }
}

function nonEmptyString(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) {
    throw new Error('Invalid session snapshot string')
  }
  return value
}

function checkedFilePath(value: unknown): string {
  const filePath = nonEmptyString(value, 4096)
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(filePath)) throw new Error('Invalid session snapshot filePath: absolute path required')
  return filePath
}

function checkedOwner(value: unknown): SessionOwner {
  const owner = record(value)
  exactFields(owner, ['adapterId', 'instanceId', 'environment'])
  if (typeof owner.adapterId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(owner.adapterId) || owner.environment !== 'local') {
    throw new Error('Invalid session snapshot owner')
  }
  return {
    adapterId: owner.adapterId,
    instanceId: nonEmptyString(owner.instanceId, 8192),
    environment: 'local',
  }
}

export function checkedSessionSnapshotCommand(value: unknown): SessionSnapshotCommand {
  const raw = record(value)
  const action = raw.action
  if (action === 'session.snapshot.inspect') {
    exactFields(raw, ['action', 'owner', 'filePath'])
    return {
      action,
      owner: checkedOwner(raw.owner),
      filePath: checkedFilePath(raw.filePath),
    }
  }
  if (action === 'session.snapshot.verify') {
    exactFields(raw, ['action', 'format', 'filePath', 'expected'])
    if (!isValidSessionSnapshotFormat(raw.format)) throw new Error('unsupported-format: invalid snapshot format')
    const expected = record(raw.expected)
    exactFields(expected, ['sha256', 'bytes', 'sessionId', 'schemaVersion', 'checkpoint', 'cwd'], ['turnCounter'])
    if (typeof expected.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expected.sha256)) {
      throw new Error('Invalid session snapshot expected sha256')
    }
    if (!Number.isSafeInteger(expected.bytes) || (expected.bytes as number) < 1 || (expected.bytes as number) > SESSION_SNAPSHOT_MAX_BYTES) {
      throw new Error('Invalid session snapshot expected bytes')
    }
    if (!Number.isSafeInteger(expected.schemaVersion) || (expected.schemaVersion as number) < 1) {
      throw new Error('Invalid session snapshot expected schemaVersion')
    }
    if (expected.turnCounter !== undefined && (!Number.isSafeInteger(expected.turnCounter) || (expected.turnCounter as number) < 0)) {
      throw new Error('Invalid session snapshot expected turnCounter')
    }
    return {
      action,
      format: raw.format,
      filePath: checkedFilePath(raw.filePath),
      expected: {
        sha256: expected.sha256,
        bytes: expected.bytes as number,
        sessionId: nonEmptyString(expected.sessionId, 256),
        schemaVersion: expected.schemaVersion as number,
        checkpoint: nonEmptyString(expected.checkpoint, 256),
        cwd: nonEmptyString(expected.cwd, 4096),
        ...(expected.turnCounter !== undefined ? { turnCounter: expected.turnCounter as number } : {}),
      },
    }
  }
  if (action === 'session.snapshot.read-messages') {
    exactFields(raw, ['action', 'format', 'filePath', 'offset', 'limit'])
    if (!isValidSessionSnapshotFormat(raw.format)) throw new Error('unsupported-format: invalid snapshot format')
    if (!Number.isSafeInteger(raw.offset) || (raw.offset as number) < 0 || !Number.isSafeInteger(raw.limit) || (raw.limit as number) < 1 || (raw.limit as number) > SESSION_SNAPSHOT_MAX_LIMIT) {
      throw new Error('Invalid message page')
    }
    return {
      action,
      format: raw.format,
      filePath: checkedFilePath(raw.filePath),
      offset: raw.offset as number,
      limit: raw.limit as number,
    }
  }
  if (action === 'session.snapshot.extract') {
    exactFields(raw, ['action', 'format', 'filePath'], ['eventCursor', 'turnCursor', 'maxEvents', 'maxTurns', 'skipEvents', 'skipTurns'])
    if (!isValidSessionSnapshotFormat(raw.format)) throw new Error('unsupported-format: invalid snapshot format')
    const eventCursor = raw.eventCursor === undefined ? undefined : raw.eventCursor
    const turnCursor = raw.turnCursor === undefined ? undefined : raw.turnCursor
    const maxEvents = raw.maxEvents === undefined ? undefined : raw.maxEvents
    const maxTurns = raw.maxTurns === undefined ? undefined : raw.maxTurns
    const skipEvents = raw.skipEvents === undefined ? undefined : raw.skipEvents
    const skipTurns = raw.skipTurns === undefined ? undefined : raw.skipTurns
    if (eventCursor !== undefined && (!Number.isSafeInteger(eventCursor) || (eventCursor as number) < 0)) throw new Error('Invalid session extract eventCursor')
    if (turnCursor !== undefined && (!Number.isSafeInteger(turnCursor) || (turnCursor as number) < 0)) throw new Error('Invalid session extract turnCursor')
    if (maxEvents !== undefined && (!Number.isSafeInteger(maxEvents) || (maxEvents as number) < 1 || (maxEvents as number) > SESSION_SNAPSHOT_EXTRACT_MAX_EVENTS)) throw new Error('Invalid session extract maxEvents')
    if (maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || (maxTurns as number) < 1 || (maxTurns as number) > SESSION_SNAPSHOT_EXTRACT_MAX_TURNS)) throw new Error('Invalid session extract maxTurns')
    if (skipEvents !== undefined && typeof skipEvents !== 'boolean') throw new Error('Invalid session extract skipEvents')
    if (skipTurns !== undefined && typeof skipTurns !== 'boolean') throw new Error('Invalid session extract skipTurns')
    return {
      action,
      format: raw.format,
      filePath: checkedFilePath(raw.filePath),
      ...(eventCursor === undefined ? {} : { eventCursor: eventCursor as number }),
      ...(turnCursor === undefined ? {} : { turnCursor: turnCursor as number }),
      ...(maxEvents === undefined ? {} : { maxEvents: maxEvents as number }),
      ...(maxTurns === undefined ? {} : { maxTurns: maxTurns as number }),
      ...(skipEvents === undefined ? {} : { skipEvents: skipEvents as boolean }),
      ...(skipTurns === undefined ? {} : { skipTurns: skipTurns as boolean }),
    }
  }
  throw new Error('Invalid session snapshot action')
}
