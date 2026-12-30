// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  SESSION_ARCHIVE_SCHEMA, SESSION_ROLLBACK_SCHEMA, SESSION_SUPERSEDED_SCHEMA,
  type EnqueueRequest, type SessionArchivePayload, type SessionRollbackPayload,
} from '../contract.js'
import { sha256Hex } from './hash.js'
import { generateCodeChange, type CodeChangeMutation } from './code-change.js'
import type { RollbackSignal } from './trajectory.js'


const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const stringField = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const numberField = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'


export interface PreRollbackCacheMeta { sessionId: string; turnCounter: number; capturedAt: string }
export interface PreRollbackCache extends PreRollbackCacheMeta { document: Record<string, unknown> }

export function preRollbackCachePath(dataDir: string, sessionId: string): string {
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/]/.test(sessionId)) throw new Error(`会话 ID 不能作为缓存路径段：${sessionId}`)
  return join(dataDir, 'state', 'sessions', sessionId, 'last.json')
}

export async function writePreRollbackCache(dataDir: string, meta: PreRollbackCacheMeta, document: Record<string, unknown>): Promise<void> {
  const file = preRollbackCachePath(dataDir, meta.sessionId)
  await mkdir(dirname(file), { recursive: true })
  const value: PreRollbackCache = { sessionId: meta.sessionId, turnCounter: meta.turnCounter, capturedAt: meta.capturedAt, document }
  await writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600, flush: true })
  await rename(`${file}.tmp`, file)
}

export async function stagePreRollbackCacheRaw(dataDir: string, meta: PreRollbackCacheMeta, chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const file = preRollbackCachePath(dataDir, meta.sessionId), temporary = `${file}.${randomUUID()}.tmp`
  await mkdir(dirname(file), { recursive: true })
  const target = await open(temporary, 'wx', 0o600)
  try {
    await target.writeFile(JSON.stringify(meta).slice(0, -1) + ',"document":')
    for await (const chunk of chunks) await target.writeFile(chunk)
    await target.writeFile('}'); await target.sync()
  } catch (error) { await rm(temporary, { force: true }); throw error }
  finally { await target.close() }
  return temporary
}

export async function readPreRollbackCache(dataDir: string, sessionId: string): Promise<PreRollbackCache | undefined> {
  let text: string
  try {
    text = await readFile(preRollbackCachePath(dataDir, sessionId), 'utf8')
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (error) {
    throw new Error(`回退前缓存损坏（${sessionId}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(parsed) || !isObject(parsed.document)) throw new Error(`回退前缓存结构非法（${sessionId}）`)
  return {
    sessionId: stringField(parsed.sessionId) ?? sessionId,
    turnCounter: numberField(parsed.turnCounter) ?? 0,
    capturedAt: stringField(parsed.capturedAt) ?? '',
    document: parsed.document,
  }
}


export function rollbackIdFor(sessionId: string, oldBranchId: string | undefined, newBranchId: string | undefined, fromTurn: number, toTurn: number): string {
  return sha256Hex(`${sessionId}:${oldBranchId ?? ''}:${newBranchId ?? ''}:${fromTurn}:${toTurn}`)
}

export interface TrajectoryTurn { turnNumber: number; turnId?: string; startedSequence: number }

export function supersededTurns(document: Record<string, unknown>, supersededFromSequence: number): TrajectoryTurn[] {
  const state = isObject(document.state) ? document.state : undefined
  const trajectory = state && isObject(state.chrys_trajectory) ? state.chrys_trajectory : undefined
  const turns = trajectory && isObject(trajectory.turns) ? trajectory.turns : undefined
  const result: TrajectoryTurn[] = []
  if (turns) {
    for (const [key, value] of Object.entries(turns)) {
      const turnNumber = Number(key)
      if (!Number.isInteger(turnNumber) || !isObject(value)) continue
      const startedSequence = numberField(value.started_sequence)
      if (startedSequence === undefined || startedSequence < supersededFromSequence) continue
      result.push({ turnNumber, ...(stringField(value.turn_id) === undefined ? {} : { turnId: stringField(value.turn_id)! }), startedSequence })
    }
  }
  return result.sort((left, right) => left.turnNumber - right.turnNumber)
}


export interface SupersededTurn { turnNumber: number; turnId?: string }

export interface SupersededDocument {
  schema: typeof SESSION_SUPERSEDED_SCHEMA
  sessionId: string
  fromTurn: number
  toTurn: number
  turns: SupersededTurn[]
  messages: unknown[]
  keptCount: number
  removedCount: number
  generatedAt: string
}

function messagesOf(document: Record<string, unknown>): unknown[] | undefined {
  const state = isObject(document.state) ? document.state : undefined
  return state && Array.isArray(state.messages) ? state.messages : undefined
}

function isPrefixOf(pre: unknown[], post: unknown[]): boolean {
  if (pre.length < post.length) return false
  for (let index = 0; index < post.length; index += 1) {
    if (!isDeepStrictEqual(pre[index], post[index])) return false
  }
  return true
}

export function buildSupersededDocument(input: {
  sessionId: string
  fromTurn: number
  toTurn: number
  turns: TrajectoryTurn[]
  preDocument: Record<string, unknown>
  postDocument: Record<string, unknown>
  generatedAt: string
}): { document: SupersededDocument; bytes: Buffer } | { reason: string } {
  const pre = messagesOf(input.preDocument)
  const post = messagesOf(input.postDocument)
  if (!pre || !post) return { reason: '回退前/后的 session.json 缺少 state.messages 数组，无法按前缀差量定位被超越内容' }
  if (!isPrefixOf(pre, post)) return { reason: '回退后 session.json 的 messages 不是回退前的前缀，无法安全裁剪被超越内容' }
  const removed = pre.slice(post.length)
  const document: SupersededDocument = {
    schema: SESSION_SUPERSEDED_SCHEMA,
    sessionId: input.sessionId,
    fromTurn: input.fromTurn,
    toTurn: input.toTurn,
    turns: input.turns.map(turn => ({ turnNumber: turn.turnNumber, ...(turn.turnId === undefined ? {} : { turnId: turn.turnId }) })),
    messages: removed,
    keptCount: post.length,
    removedCount: removed.length,
    generatedAt: input.generatedAt,
  }
  return { document, bytes: Buffer.from(JSON.stringify(document), 'utf8') }
}

export function rollbackMutations(document: Record<string, unknown>, toTurn: number): CodeChangeMutation[] {
  const state = isObject(document.state) ? document.state : undefined
  const log = state && isObject(state.chrys_mutations) ? state.chrys_mutations : undefined
  const turns = log && Array.isArray(log.turns) ? log.turns : []
  interface Entry { seen: boolean; firstBefore?: string; latestAfter?: string; provenance?: string; contested: boolean; unavailable: boolean }
  const byPath = new Map<string, Entry>()
  for (const turn of turns) {
    if (!isObject(turn)) continue
    const turnNumber = numberField(turn.turn_id) ?? 0
    if (turnNumber <= toTurn) continue
    const mutations = Array.isArray(turn.mutations) ? turn.mutations : []
    for (const mutation of mutations) {
      if (!isObject(mutation)) continue
      const path = stringField(mutation.path)
      if (!path) continue
      const before = stringField(mutation.before_hash)
      const after = stringField(mutation.after_hash)
      const entry = byPath.get(path) ?? { seen: false, contested: false, unavailable: false }
      if (!entry.seen) { entry.seen = true; if (before !== undefined) entry.firstBefore = before }
      if (after !== undefined) entry.latestAfter = after
      else delete entry.latestAfter
      entry.contested = entry.contested || mutation.contested === true
      entry.unavailable = entry.unavailable || Boolean(stringField(mutation.before_skip) || stringField(mutation.after_skip))
      const provenance = mutation.provenance === 'proven' || mutation.provenance === 'assumed' || mutation.provenance === 'foreign' ? mutation.provenance : undefined
      if (provenance !== undefined) entry.provenance = provenance
      byPath.set(path, entry)
    }
  }
  return [...byPath].map(([path, entry]) => ({
    path,
    operation: 'modify',
    ...(entry.provenance === undefined ? {} : { provenance: entry.provenance }),
    contested: entry.contested,
    ...(entry.latestAfter === undefined ? {} : { beforeHash: entry.latestAfter }),
    ...(entry.firstBefore === undefined ? {} : { afterHash: entry.firstBefore }),
    contentUnavailable: entry.unavailable,
  }))
}


export interface ArchiveUnitInput {
  sessionId: string
  generation: number
  branchId: string
  turn: number
  capturedAt: string
  snapshot: { sha256: string; size: number; source?: import('@icode-teams/internal-session-ui/session-sharing').SessionSnapshotLocator }
  snapshotBytes?: Buffer
  codeChange: { sha256: string; size: number; fileCount: number }
  codeChangeBytes: Buffer
}

export function buildArchiveUnit(input: ArchiveUnitInput): EnqueueRequest {
  const payload: SessionArchivePayload = {
    schema: SESSION_ARCHIVE_SCHEMA,
    sessionId: input.sessionId,
    generation: input.generation,
    branchId: input.branchId,
    turn: input.turn,
    snapshot: input.snapshot,
    codeChange: input.codeChange,
    capturedAt: input.capturedAt,
  }
  return {
    kind: 'session-archive',
    idempotencyKey: `session-archive:${input.sessionId}:${input.generation}:${input.codeChange.sha256}`,
    sessionId: input.sessionId,
    createdAt: input.capturedAt,
    payload: JSON.stringify(payload),
    blobs: [
      ...(input.snapshotBytes ? [{ sha256: input.snapshot.sha256, bytes: input.snapshotBytes }] : []),
      { sha256: input.codeChange.sha256, bytes: input.codeChangeBytes },
    ],
  }
}

export interface RollbackUnitInput {
  dataDir: string
  sessionId: string
  mutationsDir: string
  signal: RollbackSignal
  currentDocument: Record<string, unknown>
  relativePath: (absolutePath: string) => string | undefined | Promise<string | undefined>
}

export async function buildRollbackUnit(input: RollbackUnitInput): Promise<{ unit: EnqueueRequest } | { reason: string }> {
  const cache = await readPreRollbackCache(input.dataDir, input.sessionId)
  if (!cache) return { reason: '回退前 session.json 缓存缺失' }
  const fromSequence = input.signal.supersededFromSequence
  if (fromSequence === undefined) return { reason: '回滚事件未携带 superseded_from_sequence，无法定位被超越轮次' }
  const superseded = supersededTurns(cache.document, fromSequence)
  if (!superseded.length) return { reason: '回退前 session.json 中没有 started_sequence 落入被超越区间的轮次' }
  const fromTurn = superseded[superseded.length - 1]!.turnNumber
  const toTurn = superseded[0]!.turnNumber - 1
  if (toTurn < 0) return { reason: '被超越轮次从第 1 轮开始，回退目标轮次非法' }
  const occurredAt = input.signal.occurredAt ?? cache.capturedAt
  const rollbackId = rollbackIdFor(input.sessionId, input.signal.oldBranchId, input.signal.newBranchId, fromTurn, toTurn)
  const supersededDocument = buildSupersededDocument({
    sessionId: input.sessionId, fromTurn, toTurn, turns: superseded,
    preDocument: cache.document, postDocument: input.currentDocument, generatedAt: occurredAt,
  })
  if ('reason' in supersededDocument) return { reason: supersededDocument.reason }
  const codeChange = await generateCodeChange({
    sessionId: input.sessionId, scope: 'rollback', mutationsDir: input.mutationsDir,
    mutations: rollbackMutations(cache.document, toTurn), relativePath: input.relativePath, generatedAt: occurredAt,
  })
  const payload: SessionRollbackPayload = {
    schema: SESSION_ROLLBACK_SCHEMA,
    rollbackId,
    sessionId: input.sessionId,
    occurredAt,
    fromTurn,
    toTurn,
    ...(input.signal.oldBranchId === undefined ? {} : { oldBranchId: input.signal.oldBranchId }),
    newBranchId: input.signal.newBranchId,
    ...(input.signal.supersededFromSequence === undefined ? {} : { supersededFromSequence: input.signal.supersededFromSequence }),
    ...(input.signal.supersededToSequence === undefined ? {} : { supersededToSequence: input.signal.supersededToSequence }),
    superseded: { sha256: sha256Hex(supersededDocument.bytes), size: supersededDocument.bytes.length },
    codeChange: { sha256: sha256Hex(codeChange.bytes), size: codeChange.bytes.length, fileCount: codeChange.document.files.length },
  }
  return {
    unit: {
      kind: 'session-rollback',
      idempotencyKey: `session-rollback:${rollbackId}`,
      sessionId: input.sessionId,
      createdAt: occurredAt,
      payload: JSON.stringify(payload),
      blobs: [
        { sha256: payload.superseded.sha256, bytes: supersededDocument.bytes },
        { sha256: payload.codeChange.sha256, bytes: codeChange.bytes },
      ],
    },
  }
}
