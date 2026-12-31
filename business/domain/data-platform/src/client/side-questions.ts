// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, open, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SIDE_QUESTION_ANSWER_MAX_CHARS, SIDE_QUESTION_BATCH_MAX_BYTES, SIDE_QUESTION_ITEM_ID_MAX_CHARS, SIDE_QUESTION_MAX_ENTRIES,
  SIDE_QUESTION_MAX_FILE_BYTES, SIDE_QUESTION_MAX_FILE_ENTRIES, SIDE_QUESTION_MAX_REJECTED, SIDE_QUESTION_QUESTION_MAX_CHARS,
  SIDE_QUESTION_SCHEMA, SIDE_QUESTION_TURN_NUMBER_MAX, sideQuestionCanonicalFields,
  type EnqueueRequest, type SideQuestionEntryPayload,
} from '../contract.js'
import { sha256Hex } from './hash.js'


export const SIDE_QUESTION_FILE_NAME = 'btw.json'
export { SIDE_QUESTION_BATCH_MAX_BYTES, SIDE_QUESTION_MAX_ENTRIES }

export interface ParsedSideQuestionEntry {
  entryKey: string
  contentHash: string
  createdAt: string
  question: string
  answer: string
  threadId?: string
  turnNumber?: number
  isMidTurn?: boolean
  lastItemId?: string
}

export interface SideQuestionRejection {
  fingerprint: string
  reason: string
  detail: string
}

export interface SideQuestionRead {
  entries: ParsedSideQuestionEntry[]
  rejected: SideQuestionRejection[]
  invalid: number
  invalidReasons: string[]
}

export interface SideQuestionSnapshot {
  bytes: Buffer
  fileSha256: string
  size: number
  mtimeMs: number
}

export interface SideQuestionEntryCursor {
  hash: string
  capturedAt: string
}

export interface SideQuestionCursorState {
  sessionId: string
  fileSha256?: string
  fileSize?: number
  fileMtimeMs?: number
  fileObservedAt?: string
  failedFileSha256?: string
  failedFileSize?: number
  failedFileMtimeMs?: number
  entries: Record<string, SideQuestionEntryCursor>
  rejected: Record<string, string>
  updatedAt: string
}

export interface PendingSideQuestionUnit {
  idempotencyKey: string
  sessionId: string
  fileSha256: string
  fileSize: number
  fileMtimeMs: number
  fileObservedAt: string
  all: Array<{ entryKey: string; contentHash: string }>
  rejected: string[]
  delivered: Array<{ entryKey: string; contentHash: string; capturedAt: string }>
}

const SESSION_ID_PATTERN = /^[0-9a-f]{12}$|^[0-9a-f]{32}$|^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const HEX32 = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const ZONED_TIMESTAMP = /(?:[zZ]|[+-]\d{2}:?\d{2})$/

export function sameSessionId(stored: unknown, requested: string): boolean {
  if (typeof stored !== 'string') return false
  const key = (value: string): string => SESSION_ID_PATTERN.test(value) ? value.replaceAll('-', '').toLowerCase() : value
  return key(stored) === key(requested)
}

export function sideQuestionBaseKey(createdAt: string, question: string): string {
  return sha256Hex(`${createdAt}\u0000${question}`)
}

export interface SideQuestionEntryFields {
  createdAt: string
  question: string
  answer: string
  threadId?: string
  turnNumber?: number
  isMidTurn?: boolean
  lastItemId?: string
}

export function sideQuestionContentHash(entry: SideQuestionEntryFields): string {
  return sha256Hex(sideQuestionCanonicalFields(entry))
}

export function sideQuestionEntryFingerprint(entry: { entryKey: string; contentHash: string }): string {
  return `${entry.entryKey}:${entry.contentHash}`
}

function nonEmptyString(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined
}

function optionalThreadId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'string' && HEX32.test(value) ? value : undefined
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 64 || !ZONED_TIMESTAMP.test(value)) return undefined
  return Number.isNaN(Date.parse(value)) ? undefined : value
}

export function parseSideQuestionDocument(document: unknown, sessionId: string): SideQuestionRead {
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('btw.json 顶层必须是对象')
  const record = document as Record<string, unknown>
  if (!sameSessionId(record.session_id, sessionId)) throw new Error('btw.json 的 session_id 与会话不一致')
  if (!Array.isArray(record.items)) throw new Error('btw.json 缺少 items 数组')
  if (record.items.length > SIDE_QUESTION_MAX_FILE_ENTRIES) {
    throw new Error(`btw.json 条目数超过读取上限（${record.items.length} > ${SIDE_QUESTION_MAX_FILE_ENTRIES}）`)
  }
  const parsed: Array<Omit<ParsedSideQuestionEntry, 'entryKey'>> = []
  const rejected: SideQuestionRejection[] = []
  const invalidReasons: string[] = []
  for (const [index, item] of record.items.entries()) {
    const fingerprint = sha256Hex(JSON.stringify(item ?? null))
    const reject = (reason: string): void => {
      rejected.push({ fingerprint, reason, detail: `items[${index}]:${reason}` })
      invalidReasons.push(`items[${index}]:${reason}`)
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      reject('not-object')
      continue
    }
    const value = item as Record<string, unknown>
    const createdAt = timestamp(value.created_at)
    const question = nonEmptyString(value.question, SIDE_QUESTION_QUESTION_MAX_CHARS)
    const answer = nonEmptyString(value.answer, SIDE_QUESTION_ANSWER_MAX_CHARS)
    if (createdAt === undefined || question === undefined || answer === undefined) {
      reject('missing-or-oversize')
      continue
    }
    if (question.includes('\u0000') || answer.includes('\u0000')) {
      reject('nul')
      continue
    }
    const hasTurn = 'turn_number' in value || 'is_mid_turn' in value
    const hasItemId = 'last_item_id' in value
    let turnNumber: number | undefined
    let isMidTurn: boolean | undefined
    let lastItemId: string | undefined
    if (hasTurn || hasItemId) {
      const rawTurn = value.turn_number
      const rawMid = value.is_mid_turn
      if (typeof rawTurn !== 'number' || !Number.isSafeInteger(rawTurn) || rawTurn < 0 || rawTurn > SIDE_QUESTION_TURN_NUMBER_MAX
        || typeof rawMid !== 'boolean') {
        reject('invalid-position')
        continue
      }
      turnNumber = rawTurn
      isMidTurn = rawMid
      if (hasItemId) {
        const rawItemId = value.last_item_id
        if (typeof rawItemId !== 'string' || !rawItemId || rawItemId.length > SIDE_QUESTION_ITEM_ID_MAX_CHARS) {
          reject('invalid-item-id')
          continue
        }
        lastItemId = rawItemId
      }
    }
    let threadId: string | undefined
    if ('thread_id' in value && value.thread_id !== null) {
      threadId = optionalThreadId(value.thread_id)
      if (threadId === undefined) {
        reject('invalid-thread-id')
        continue
      }
    }
    const fields: SideQuestionEntryFields = {
      createdAt, question, answer,
      ...(threadId === undefined ? {} : { threadId }),
      ...(turnNumber === undefined ? {} : { turnNumber }),
      ...(isMidTurn === undefined ? {} : { isMidTurn }),
      ...(lastItemId === undefined ? {} : { lastItemId }),
    }
    parsed.push({ contentHash: sideQuestionContentHash(fields), ...fields })
  }
  const groups = new Map<string, Array<Omit<ParsedSideQuestionEntry, 'entryKey'>>>()
  for (const entry of parsed) {
    const base = sideQuestionBaseKey(entry.createdAt, entry.question)
    const group = groups.get(base)
    if (group === undefined) groups.set(base, [entry])
    else group.push(entry)
  }
  const entries: ParsedSideQuestionEntry[] = []
  for (const [base, group] of groups) {
    const unique = [...new Map(group.map(entry => [entry.contentHash, entry])).values()]
      .sort((left, right) => left.contentHash.localeCompare(right.contentHash))
    unique.forEach((entry, ordinal) => entries.push({ ...entry, entryKey: ordinal === 0 ? base : `${base}#${ordinal}` }))
  }
  return { entries, rejected, invalid: invalidReasons.length, invalidReasons }
}

export function parseSideQuestionBytes(bytes: Buffer, sessionId: string): SideQuestionRead {
  let document: unknown
  try {
    document = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(`btw.json 解析失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return parseSideQuestionDocument(document, sessionId)
}

export async function readSideQuestionSnapshot(directory: string): Promise<SideQuestionSnapshot | undefined> {
  const file = join(directory, SIDE_QUESTION_FILE_NAME)
  let handle
  try {
    handle = await open(file, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    if (info.size > SIDE_QUESTION_MAX_FILE_BYTES) throw new Error(`btw.json 超过读取上限（${info.size} > ${SIDE_QUESTION_MAX_FILE_BYTES}）`)
    const bytes = Buffer.alloc(info.size)
    let read = 0
    while (read < bytes.length) {
      const part = await handle.read(bytes, read, bytes.length - read, read)
      if (!part.bytesRead) break
      read += part.bytesRead
    }
    if (read !== info.size) throw new Error('btw.json 在读取期间被改写：无法确认一致快照')
    const extra = await handle.read(Buffer.alloc(1), 0, 1, info.size)
    if (extra.bytesRead !== 0) throw new Error('btw.json 在读取期间被改写：无法确认一致快照')
    return { bytes, fileSha256: sha256Hex(bytes), size: info.size, mtimeMs: info.mtimeMs }
  } finally {
    await handle.close()
  }
}

export async function sideQuestionFileChanged(dataDir: string, sessionId: string, directory: string): Promise<boolean> {
  const file = join(directory, SIDE_QUESTION_FILE_NAME)
  let info
  try {
    info = await stat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const cursor = await readSideQuestionCursor(dataDir, sessionId)
  if (cursor.failedFileSha256 !== undefined && cursor.failedFileSize === info.size && cursor.failedFileMtimeMs === info.mtimeMs) return false
  if (cursor.fileSha256 !== undefined && cursor.fileSize === info.size && cursor.fileMtimeMs === info.mtimeMs) return false
  const snapshot = await readSideQuestionSnapshot(directory)
  if (snapshot === undefined) return false
  if (snapshot.fileSha256 === cursor.failedFileSha256) return false
  return snapshot.fileSha256 !== cursor.fileSha256
}

export async function recordSideQuestionFailure(dataDir: string, sessionId: string, directory: string): Promise<void> {
  const snapshot = await readSideQuestionSnapshot(directory)
  if (snapshot === undefined) return
  const cursor = await readSideQuestionCursor(dataDir, sessionId)
  await writeSideQuestionCursor(dataDir, {
    ...cursor,
    failedFileSha256: snapshot.fileSha256,
    failedFileSize: snapshot.size,
    failedFileMtimeMs: snapshot.mtimeMs,
    updatedAt: new Date().toISOString(),
  })
}


function stateFile(dataDir: string, sessionId: string): string {
  return join(dataDir, 'state', 'side-questions', `${sha256Hex(sessionId).slice(0, 32)}.json`)
}

export async function readSideQuestionCursor(dataDir: string, sessionId: string): Promise<SideQuestionCursorState> {
  let handle
  try {
    handle = await open(stateFile(dataDir, sessionId), 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { sessionId, entries: {}, rejected: {}, updatedAt: new Date(0).toISOString() }
    }
    throw error
  }
  try {
    const text = await handle.readFile('utf8')
    const parsed = JSON.parse(text) as SideQuestionCursorState
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.sessionId !== sessionId
      || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      throw new Error('side-question 水位文件结构非法')
    }
    const entries: Record<string, SideQuestionEntryCursor> = {}
    for (const [key, value] of Object.entries(parsed.entries)) {
      if (!HEX64.test(key.split('#')[0] ?? '') || !value || typeof value !== 'object'
        || typeof value.hash !== 'string' || !HEX64.test(value.hash) || typeof value.capturedAt !== 'string') {
        throw new Error('side-question 水位文件包含非法条目')
      }
      entries[key] = { hash: value.hash, capturedAt: value.capturedAt }
    }
    const rejected: Record<string, string> = {}
    const rawRejected: unknown = parsed.rejected
    if (rawRejected !== undefined && rawRejected !== null) {
      if (typeof rawRejected !== 'object' || Array.isArray(rawRejected)) throw new Error('side-question 水位文件包含非法拒绝条目')
      for (const [key, value] of Object.entries(rawRejected as Record<string, unknown>)) {
        if (!key || typeof value !== 'string' || !value) throw new Error('side-question 水位文件包含非法拒绝条目')
        rejected[key] = value
      }
    }
    const fileSize = typeof parsed.fileSize === 'number' && Number.isSafeInteger(parsed.fileSize) && parsed.fileSize >= 0
      ? parsed.fileSize : undefined
    const fileMtimeMs = typeof parsed.fileMtimeMs === 'number' && Number.isFinite(parsed.fileMtimeMs) && parsed.fileMtimeMs >= 0
      ? parsed.fileMtimeMs : undefined
    const failedFileSize = typeof parsed.failedFileSize === 'number' && Number.isSafeInteger(parsed.failedFileSize) && parsed.failedFileSize >= 0
      ? parsed.failedFileSize : undefined
    const failedFileMtimeMs = typeof parsed.failedFileMtimeMs === 'number' && Number.isFinite(parsed.failedFileMtimeMs) && parsed.failedFileMtimeMs >= 0
      ? parsed.failedFileMtimeMs : undefined
    return {
      sessionId,
      entries,
      rejected,
      ...(typeof parsed.fileSha256 === 'string' && HEX64.test(parsed.fileSha256) ? { fileSha256: parsed.fileSha256 } : {}),
      ...(fileSize === undefined ? {} : { fileSize }),
      ...(fileMtimeMs === undefined ? {} : { fileMtimeMs }),
      ...(typeof parsed.fileObservedAt === 'string' ? { fileObservedAt: parsed.fileObservedAt } : {}),
      ...(typeof parsed.failedFileSha256 === 'string' && HEX64.test(parsed.failedFileSha256) ? { failedFileSha256: parsed.failedFileSha256 } : {}),
      ...(failedFileSize === undefined ? {} : { failedFileSize }),
      ...(failedFileMtimeMs === undefined ? {} : { failedFileMtimeMs }),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    }
  } catch (error) {
    throw new Error(`side-question 水位文件损坏：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await handle.close()
  }
}

export async function writeSideQuestionCursor(dataDir: string, state: SideQuestionCursorState): Promise<void> {
  await mkdir(join(dataDir, 'state', 'side-questions'), { recursive: true })
  const file = stateFile(dataDir, state.sessionId)
  const temporary = `${file}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flush: true })
  await rename(temporary, file)
}

export function pendingSideQuestionEntries(read: SideQuestionRead, cursor: SideQuestionCursorState): ParsedSideQuestionEntry[] {
  return read.entries.filter(entry => cursor.entries[entry.entryKey]?.hash !== entry.contentHash)
}

export function mergeSideQuestionRejections(
  cursor: SideQuestionCursorState,
  additions: ReadonlyArray<{ fingerprint: string; reason: string }>,
): SideQuestionCursorState {
  const rejected = { ...cursor.rejected }
  let changed = false
  for (const item of additions) {
    if (rejected[item.fingerprint] !== undefined) continue
    rejected[item.fingerprint] = item.reason
    changed = true
  }
  if (!changed) return cursor
  const count = Object.keys(rejected).length
  if (count > SIDE_QUESTION_MAX_REJECTED) {
    throw new Error(`side-question 无法上报的条目超过上限（${count} > ${SIDE_QUESTION_MAX_REJECTED}）：btw.json 需要人工处置`)
  }
  return { ...cursor, rejected, updatedAt: new Date().toISOString() }
}

export function sideQuestionUnits(
  sessionId: string,
  allEntries: ParsedSideQuestionEntry[],
  pendingEntries: ParsedSideQuestionEntry[],
  fileSha256: string,
  fileSize: number,
  fileMtimeMs: number,
  capturedAt: string,
  rejected: readonly string[],
): { units: EnqueueRequest[]; pending: PendingSideQuestionUnit[]; oversize: Array<{ entryKey: string; contentHash: string; bytes: number }> } {
  const units: EnqueueRequest[] = []
  const pending: PendingSideQuestionUnit[] = []
  const oversize: Array<{ entryKey: string; contentHash: string; bytes: number }> = []
  const oversizeKeys = new Set<string>()
  const deliverable: Array<{ entry: ParsedSideQuestionEntry; item: SideQuestionEntryPayload; size: number }> = []
  for (const entry of pendingEntries) {
    const item = sideQuestionPayload(entry, capturedAt)
    const size = Buffer.byteLength(JSON.stringify(item))
    if (size > SIDE_QUESTION_BATCH_MAX_BYTES) {
      oversize.push({ entryKey: entry.entryKey, contentHash: entry.contentHash, bytes: size })
      oversizeKeys.add(sideQuestionEntryFingerprint(entry))
      continue
    }
    deliverable.push({ entry, item, size })
  }
  const rejectedKeys = [...rejected, ...oversizeKeys]
  const all = allEntries
    .filter(entry => !oversizeKeys.has(sideQuestionEntryFingerprint(entry)))
    .map(entry => ({ entryKey: entry.entryKey, contentHash: entry.contentHash }))
  const sorted = [...deliverable].sort((left, right) =>
    left.entry.createdAt.localeCompare(right.entry.createdAt) || left.entry.entryKey.localeCompare(right.entry.entryKey))
  let batch: SideQuestionEntryPayload[] = []
  let bytes = 0
  const flush = (): void => {
    if (!batch.length) return
    const items = batch
    const batchHash = sha256Hex(JSON.stringify(items.map(item => [item.entryKey, item.contentHash])))
    const idempotencyKey = `side-question:${sessionId}:${batchHash}`
    units.push({
      kind: 'side_question',
      idempotencyKey,
      sessionId,
      createdAt: capturedAt,
      payload: JSON.stringify({ schema: SIDE_QUESTION_SCHEMA, sessionId, items }),
    })
    pending.push({
      idempotencyKey,
      sessionId,
      fileSha256,
      fileSize,
      fileMtimeMs,
      fileObservedAt: capturedAt,
      all,
      rejected: rejectedKeys,
      delivered: items.map(item => ({ entryKey: item.entryKey, contentHash: item.contentHash, capturedAt: item.capturedAt })),
    })
    batch = []
    bytes = 0
  }
  for (const { item, size } of sorted) {
    if (batch.length >= SIDE_QUESTION_MAX_ENTRIES || (batch.length > 0 && bytes + size > SIDE_QUESTION_BATCH_MAX_BYTES)) flush()
    batch.push(item)
    bytes += size
  }
  flush()
  return { units, pending, oversize }
}

function sideQuestionPayload(entry: ParsedSideQuestionEntry, capturedAt: string): SideQuestionEntryPayload {
  return {
    entryKey: entry.entryKey,
    contentHash: entry.contentHash,
    createdAt: entry.createdAt,
    question: entry.question,
    answer: entry.answer,
    ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
    ...(entry.turnNumber === undefined ? {} : { turnNumber: entry.turnNumber }),
    ...(entry.isMidTurn === undefined ? {} : { isMidTurn: entry.isMidTurn }),
    ...(entry.lastItemId === undefined ? {} : { lastItemId: entry.lastItemId }),
    capturedAt,
  }
}

export function confirmPendingSideQuestion(
  cursor: SideQuestionCursorState,
  unit: PendingSideQuestionUnit,
): { state: SideQuestionCursorState; advanced: boolean } {
  if (cursor.fileObservedAt !== undefined && cursor.fileObservedAt > unit.fileObservedAt) {
    return { state: cursor, advanced: false }
  }
  const entries = { ...cursor.entries }
  for (const delivered of unit.delivered) {
    const existing = entries[delivered.entryKey]
    if (existing === undefined || existing.capturedAt <= delivered.capturedAt) {
      entries[delivered.entryKey] = { hash: delivered.contentHash, capturedAt: delivered.capturedAt }
    }
  }
  const complete = unit.all.every(entry => entries[entry.entryKey]?.hash === entry.contentHash)
    && unit.rejected.every(fingerprint => cursor.rejected[fingerprint] !== undefined)
  if (!complete) {
    return { state: { ...cursor, entries, updatedAt: new Date().toISOString() }, advanced: false }
  }
  const converged: Record<string, SideQuestionEntryCursor> = {}
  for (const entry of unit.all) {
    const record = entries[entry.entryKey]
    if (record !== undefined) converged[entry.entryKey] = record
  }
  const rejected: Record<string, string> = {}
  for (const fingerprint of unit.rejected) {
    const reason = cursor.rejected[fingerprint]
    if (reason !== undefined) rejected[fingerprint] = reason
  }
  return {
    state: {
      sessionId: cursor.sessionId,
      fileSha256: unit.fileSha256,
      fileSize: unit.fileSize,
      fileMtimeMs: unit.fileMtimeMs,
      fileObservedAt: unit.fileObservedAt,
      entries: converged,
      rejected,
      updatedAt: new Date().toISOString(),
    },
    advanced: true,
  }
}
