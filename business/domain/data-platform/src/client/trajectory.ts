// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'


export const MAX_WINDOW_BYTES = 4 * 1024 * 1024
export const PREFIX_SAMPLE_BYTES = 64 * 1024
export const MAX_PAGE_EVENTS = 200

export interface TrajectoryCursor {
  lastByteOffset: number
  lineNumber: number
  lastSequence: number
  coveredRanges: Array<[number, number]>
  prefixDigest: string
  size: number
  mtimeMs: number
  generation: number
  branchId?: string
}

export interface EventIndexRow {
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
  branchId?: string
  newBranchId?: string
  oldBranchId?: string
  supersededFromSequence?: number
  supersededToSequence?: number
  targetTurnId?: string
}

export interface RollbackSignal {
  oldBranchId?: string
  newBranchId: string
  supersededFromSequence?: number
  supersededToSequence?: number
  targetTurnId?: string
  atSequence: number
  occurredAt?: string
}

export interface TrajectoryWindow {
  generation: number
  firstSequence: number
  lastSequence: number
  eventCount: number
  unparsedCount: number
  gapCount: number
  completeness: 'complete' | 'gapped' | 'unknown'
  rows: EventIndexRow[]
  rawBytes: Buffer
  reset: boolean
  rollbacks: RollbackSignal[]
}

const EMPTY_CURSOR = (generation = 0): TrajectoryCursor => ({
  lastByteOffset: 0, lineNumber: 0, lastSequence: 0, coveredRanges: [], prefixDigest: '', size: -1, mtimeMs: -1, generation,
})

export function initialCursor(generation = 0): TrajectoryCursor {
  return EMPTY_CURSOR(generation)
}

export function checkedCursor(value: unknown, generation: number): TrajectoryCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('trajectory cursor must be an object')
  const record = value as Record<string, unknown>
  const numbers = ['lastByteOffset', 'lineNumber', 'lastSequence', 'size'] as const
  for (const field of numbers) if (typeof record[field] !== 'number' || !Number.isFinite(record[field])) throw new Error(`trajectory cursor has no numeric ${field}`)
  if (typeof record.prefixDigest !== 'string') throw new Error('trajectory cursor has no prefixDigest')
  if (record.branchId !== undefined && typeof record.branchId !== 'string') throw new Error('trajectory cursor branchId must be a string')
  const ranges = Array.isArray(record.coveredRanges) ? record.coveredRanges : []
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2 || range.some(item => typeof item !== 'number')) throw new Error('trajectory cursor coveredRanges must be [start, end] pairs')
  }
  const cursor = record as unknown as TrajectoryCursor
  return { ...cursor, coveredRanges: ranges as Array<[number, number]>, generation, mtimeMs: typeof record.mtimeMs === 'number' ? record.mtimeMs : -1 }
}

const stringField = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const intField = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) ? value : undefined)
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function extractEventRow(value: Record<string, unknown>): EventIndexRow | undefined {
  const eventType = stringField(value.event_type)
  const eventId = stringField(value.event_id)
  const sequence = intField(value.sequence)
  if (!eventType || !eventId || sequence === undefined) return undefined
  const payload = isObject(value.payload) ? value.payload : {}
  const actor = isObject(value.actor) ? value.actor : {}
  const usage = isObject(payload.usage) && isObject(payload.usage.normalized) ? payload.usage.normalized : undefined
  const row: EventIndexRow = {
    eventId,
    sequence,
    eventType,
    ...(stringField(value.turn_id) === undefined ? {} : { turnId: stringField(value.turn_id)! }),
    ...(stringField(value.operation_id) === undefined ? {} : { operationId: stringField(value.operation_id)! }),
    ...(stringField(actor.kind) === undefined ? {} : { actorKind: stringField(actor.kind)! }),
    ...(stringField(actor.role) === undefined ? {} : { actorRole: stringField(actor.role)! }),
    ...(stringField(value.occurred_at) === undefined ? {} : { occurredAt: stringField(value.occurred_at)! }),
    ...(intField(value.monotonic_ns) === undefined ? {} : { monotonicNs: intField(value.monotonic_ns)! }),
    ...(stringField(payload.tool_name) === undefined ? {} : { toolName: stringField(payload.tool_name)! }),
    ...(stringField(payload.tool_kind) === undefined ? {} : { toolKind: stringField(payload.tool_kind)! }),
    ...(intField(payload.duration_ms) === undefined ? {} : { durationMs: intField(payload.duration_ms)! }),
    ...(stringField(payload.outcome) === undefined ? {} : { outcome: stringField(payload.outcome)! }),
    ...(usage && intField(usage.output_total) !== undefined ? { outputTokens: intField(usage.output_total)! } : {}),
    ...(usage && intField(usage.input_total) !== undefined ? { inputTokens: intField(usage.input_total)! } : {}),
    ...(stringField(value.branch_id) === undefined ? {} : { branchId: stringField(value.branch_id)! }),
    ...(stringField(payload.new_branch_id) === undefined ? {} : { newBranchId: stringField(payload.new_branch_id)! }),
    ...(stringField(payload.old_branch_id) === undefined ? {} : { oldBranchId: stringField(payload.old_branch_id)! }),
    ...(intField(payload.superseded_from_sequence) === undefined ? {} : { supersededFromSequence: intField(payload.superseded_from_sequence)! }),
    ...(intField(payload.superseded_to_sequence) === undefined ? {} : { supersededToSequence: intField(payload.superseded_to_sequence)! }),
    ...(stringField(payload.target_turn_id) === undefined ? {} : { targetTurnId: stringField(payload.target_turn_id)! }),
  }
  return row
}

export function extractTurnIndex(rows: EventIndexRow[]): Array<{ turnNumber: number; turnId?: string; startedAt?: string; endedAt?: string; durationMs?: number; endReason?: string }> {
  const turns = new Map<string, { turnNumber: number; turnId?: string; startedAt?: string; endedAt?: string; durationMs?: number; endReason?: string }>()
  for (const row of rows) {
    const key = row.turnId ?? `#${row.sequence}`
    if (row.eventType === 'turn.started') {
      const existing = turns.get(key) ?? { turnNumber: turns.size + 1 }
      turns.set(key, { ...existing, turnId: row.turnId, startedAt: row.occurredAt ?? existing.startedAt, turnNumber: existing.turnNumber })
    } else if (row.eventType === 'turn.finished') {
      const existing = turns.get(key) ?? { turnNumber: turns.size + 1 }
      turns.set(key, { ...existing, turnId: row.turnId, endedAt: row.occurredAt ?? existing.endedAt, durationMs: row.durationMs ?? existing.durationMs })
    }
  }
  return [...turns.values()]
}

async function prefixDigestOf(file: string, length: number): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const size = Math.max(0, Math.min(length, PREFIX_SAMPLE_BYTES))
    if (!size) return ''
    const buffer = Buffer.alloc(size)
    await handle.read(buffer, 0, size, 0)
    return createHash('sha256').update(buffer).digest('hex')
  } finally {
    await handle.close()
  }
}

function markCovered(cursor: TrajectoryCursor, start: number, end: number): void {
  if (end < start) return
  const all: Array<[number, number]> = [...cursor.coveredRanges]
  all.push([start, end])
  all.sort((left, right) => left[0] - right[0])
  const merged: Array<[number, number]> = []
  for (const range of all) {
    const last = merged[merged.length - 1]
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  cursor.coveredRanges = merged
}

export interface ReadWindowResult {
  cursor: TrajectoryCursor
  window?: TrajectoryWindow
  missing: boolean
}

export async function readTrajectoryWindow(file: string, previous: TrajectoryCursor): Promise<ReadWindowResult> {
  const cursor: TrajectoryCursor = { ...previous, coveredRanges: previous.coveredRanges.map(range => [...range] as [number, number]) }
  let info
  try { info = await stat(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { cursor, missing: true }
    throw error
  }
  const digestAtOffset = await prefixDigestOf(file, cursor.lastByteOffset)
  let reset = false
  if (info.size < cursor.lastByteOffset || (cursor.prefixDigest && cursor.prefixDigest !== digestAtOffset)) {
    reset = true
    cursor.lastByteOffset = 0
    cursor.lineNumber = 0
    cursor.lastSequence = 0
    cursor.coveredRanges = []
    cursor.generation += 1
  }
  cursor.size = info.size
  cursor.mtimeMs = info.mtimeMs
  if (info.size === cursor.lastByteOffset) {
    cursor.prefixDigest = await prefixDigestOf(file, cursor.lastByteOffset)
    return { cursor, missing: false }
  }

  const length = Math.min(info.size - cursor.lastByteOffset, MAX_WINDOW_BYTES)
  const handle = await open(file, 'r')
  let buffer: Buffer
  try {
    buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, cursor.lastByteOffset)
    buffer = buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }

  const lastNewline = buffer.lastIndexOf(0x0a)
  if (lastNewline < 0) return { cursor, missing: false }
  const consumed = buffer.subarray(0, lastNewline + 1)
  const rows: EventIndexRow[] = []
  const rollbacks: RollbackSignal[] = []
  let unparsed = 0
  let gapCount = 0
  let lineNumber = cursor.lineNumber
  let branch = cursor.branchId
  let pending: { oldBranchId?: string; newBranchId?: string; supersededFromSequence?: number; supersededToSequence?: number; targetTurnId?: string; occurredAt?: string } | undefined
  for (const line of consumed.toString('utf8').split('\n')) {
    if (!line) continue
    lineNumber += 1
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { unparsed += 1; continue }
    if (!isObject(parsed)) { unparsed += 1; continue }
    if (parsed.schema_version !== undefined && parsed.schema_version !== 1) { unparsed += 1; continue }
    const row = extractEventRow(parsed)
    if (!row) { unparsed += 1; continue }
    if (row.eventType === 'trajectory.gap') {
      gapCount += 1
      const range = isObject(parsed.payload) && Array.isArray(parsed.payload.lost_sequences) ? parsed.payload.lost_sequences : undefined
      if (range && range.length === 2 && typeof range[0] === 'number' && typeof range[1] === 'number') markCovered(cursor, range[0] as number, range[1] as number)
    }
    if (row.eventType === 'session.rollback' || row.eventType === 'branch.superseded') {
      pending = {
        ...(pending ?? {}),
        ...(row.oldBranchId === undefined ? {} : { oldBranchId: row.oldBranchId }),
        ...(row.newBranchId === undefined ? {} : { newBranchId: row.newBranchId }),
        ...(row.supersededFromSequence === undefined ? {} : { supersededFromSequence: row.supersededFromSequence }),
        ...(row.supersededToSequence === undefined ? {} : { supersededToSequence: row.supersededToSequence }),
        ...(row.targetTurnId === undefined ? {} : { targetTurnId: row.targetTurnId }),
        ...(row.occurredAt === undefined ? {} : { occurredAt: row.occurredAt }),
      }
    }
    if (row.branchId && branch !== undefined && row.branchId !== branch) {
      const oldBranchId = pending?.oldBranchId ?? branch
      const occurredAt = pending?.occurredAt ?? row.occurredAt
      rollbacks.push({
        ...(oldBranchId === undefined ? {} : { oldBranchId }),
        newBranchId: pending?.newBranchId ?? row.branchId,
        ...(pending?.supersededFromSequence === undefined ? {} : { supersededFromSequence: pending.supersededFromSequence }),
        ...(pending?.supersededToSequence === undefined ? {} : { supersededToSequence: pending.supersededToSequence }),
        ...(pending?.targetTurnId === undefined ? {} : { targetTurnId: pending.targetTurnId }),
        atSequence: row.sequence,
        ...(occurredAt === undefined ? {} : { occurredAt }),
      })
      pending = undefined
    }
    if (row.branchId) branch = row.branchId
    cursor.lastSequence = Math.max(cursor.lastSequence, row.sequence)
    rows.push(row)
  }
  if (rollbacks.length) cursor.generation += rollbacks.length
  cursor.branchId = branch

  const firstSequence = rows.length ? rows[0].sequence : cursor.lastSequence
  const present = new Set(rows.map(row => row.sequence)).size
  const missingSequences = cursor.lastSequence - firstSequence + 1 - present
  const window: TrajectoryWindow = {
    generation: cursor.generation,
    firstSequence,
    lastSequence: cursor.lastSequence,
    eventCount: rows.length,
    unparsedCount: unparsed,
    gapCount,
    completeness: unparsed === 0 && gapCount === 0 && missingSequences <= 0 ? 'complete' : 'gapped',
    rows,
    rawBytes: consumed,
    reset,
    rollbacks,
  }
  cursor.lastByteOffset += consumed.length
  cursor.lineNumber = lineNumber
  cursor.prefixDigest = await prefixDigestOf(file, cursor.lastByteOffset)
  return { cursor, window, missing: false }
}

export function paginate(rows: EventIndexRow[], size = MAX_PAGE_EVENTS): EventIndexRow[][] {
  const pages: EventIndexRow[][] = []
  for (let index = 0; index < rows.length; index += size) pages.push(rows.slice(index, index + size))
  return pages
}
