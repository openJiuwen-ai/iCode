// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { fileWatermark } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { SESSION_CAPTURE_MAX_LIMIT, type SessionCaptureListItem, type SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { isAgyUuid } from './native-sessions.js'

export interface AgySessionSummary {
  sessionId: string
  lastModifiedTime: string
  updatedAtMs: number
  stepCount: number
  cwd?: string
  title?: string
  createdAt?: string
}

export interface AgyTranscriptLocation {
  path: string
  sizeBytes: number
  watermark: string
}

const isRegularNonSymlink = async (target: string, expect: 'dir' | 'file'): Promise<{ ok: true; size: number; watermark: string } | { ok: false; missing: boolean }> => {
  try {
    const info = await lstat(target)
    if (info.isSymbolicLink()) return { ok: false, missing: false }
    if (expect === 'dir' ? !info.isDirectory() : !info.isFile()) return { ok: false, missing: false }
    return { ok: true, size: info.size, watermark: fileWatermark(info) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, missing: true }
    throw error
  }
}

export async function locateAgyTranscript(configRoot: string, sessionId: string): Promise<AgyTranscriptLocation | undefined> {
  if (!isAgyUuid(sessionId)) return undefined
  const root = resolve(configRoot)
  const segments = [
    join(root, 'brain'),
    join(root, 'brain', sessionId),
    join(root, 'brain', sessionId, '.system_generated'),
    join(root, 'brain', sessionId, '.system_generated', 'logs'),
  ]
  for (const dir of segments) {
    const check = await isRegularNonSymlink(dir, 'dir')
    if (!check.ok) return undefined
  }
  const transcriptPath = join(segments[3]!, 'transcript_full.jsonl')
  const fileCheck = await isRegularNonSymlink(transcriptPath, 'file')
  if (!fileCheck.ok || fileCheck.size < 1) return undefined
  return { path: transcriptPath, sizeBytes: fileCheck.size, watermark: fileCheck.watermark }
}

export function parseAgyTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return 0
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed)
      return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num)
    }
    const normalized = trimmed.includes(' ') && !trimmed.includes('T')
      ? trimmed.replace(' ', 'T')
      : trimmed
    const parsed = Date.parse(normalized)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

export function parseAgyWorkspaceCwd(rawWorkspaceUris: unknown, rawCwd?: unknown): string | undefined {
  if (typeof rawCwd === 'string' && rawCwd.trim() && isAbsolute(rawCwd.trim())) {
    return rawCwd.trim()
  }
  if (typeof rawWorkspaceUris !== 'string' || !rawWorkspaceUris.trim()) return undefined
  const trimmed = rawWorkspaceUris.trim()
  let candidates: string[] = []
  if (trimmed.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      if (error instanceof SyntaxError) return undefined
      throw error
    }
    if (Array.isArray(parsed)) {
      candidates = parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    }
  } else {
    candidates = [trimmed]
  }
  for (const candidate of candidates) {
    if (candidate.startsWith('file://')) {
      const parsedUrl = URL.parse(candidate)
      if (!parsedUrl || parsedUrl.protocol !== 'file:') continue
      if (parsedUrl.hostname && parsedUrl.hostname.toLowerCase() !== 'localhost') continue
      let fsPath: string
      try {
        fsPath = fileURLToPath(parsedUrl)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ERR_INVALID_FILE_URL_HOST' || code === 'ERR_INVALID_FILE_URL_PATH') continue
        throw error
      }
      if (fsPath && isAbsolute(fsPath)) return fsPath
    } else if (isAbsolute(candidate)) {
      return candidate
    }
  }
  return undefined
}

interface SqliteColumnInfo {
  name: string
}

function discoverSummaryColumns(db: DatabaseSync): Set<string> {
  const rows = db.prepare('PRAGMA table_info(conversation_summaries)').all() as unknown as SqliteColumnInfo[]
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('Antigravity CLI conversation_summaries.db is missing required table conversation_summaries')
  }
  const columns = new Set(rows.map(row => String(row.name)))
  for (const required of ['conversation_id', 'last_modified_time', 'step_count']) {
    if (!columns.has(required)) {
      throw new Error(`Antigravity CLI conversation_summaries table is missing required column ${required}`)
    }
  }
  return columns
}

function selectColumnList(columns: Set<string>): string {
  const wanted = ['conversation_id', 'last_modified_time', 'step_count']
  for (const optional of ['workspace_uris', 'cwd', 'title', 'summary', 'preview', 'created_time', 'created_at']) {
    if (columns.has(optional)) wanted.push(optional)
  }
  return wanted.join(', ')
}

function mapSummaryRow(row: Record<string, unknown>): AgySessionSummary | undefined {
  const sessionId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
  if (!isAgyUuid(sessionId)) return undefined
  const lastModifiedTime = row.last_modified_time !== undefined && row.last_modified_time !== null
    ? String(row.last_modified_time)
    : ''
  const stepCount = typeof row.step_count === 'number' && Number.isFinite(row.step_count)
    ? Math.trunc(row.step_count)
    : Number.parseInt(String(row.step_count ?? '0'), 10) || 0
  const updatedAtMs = parseAgyTimestampMs(row.last_modified_time)
  const rawCreatedAt = row.created_time ?? row.created_at
  const createdAtMs = rawCreatedAt !== undefined && rawCreatedAt !== null ? parseAgyTimestampMs(rawCreatedAt) : 0
  const createdAt = createdAtMs > 0 ? new Date(createdAtMs).toISOString() : undefined
  const cwd = parseAgyWorkspaceCwd(row.workspace_uris, row.cwd)
  const rawTitle = typeof row.title === 'string' && row.title.trim()
    ? row.title.trim()
    : typeof row.summary === 'string' && row.summary.trim()
      ? row.summary.trim()
      : undefined
  return {
    sessionId,
    lastModifiedTime,
    updatedAtMs,
    stepCount,
    ...(cwd ? { cwd } : {}),
    ...(rawTitle ? { title: rawTitle.slice(0, 256) } : {}),
    ...(createdAt ? { createdAt } : {}),
  }
}

async function openSummariesDbReadOnly(configRoot: string): Promise<DatabaseSync | undefined> {
  const dbPath = join(resolve(configRoot), 'conversation_summaries.db')
  try {
    const info = await lstat(dbPath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`permission-denied: Antigravity CLI conversation_summaries.db must be a regular file: ${dbPath}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 })
}

export async function lookupAgySessionSummary(configRoot: string, sessionId: string): Promise<AgySessionSummary | undefined> {
  if (!isAgyUuid(sessionId)) return undefined
  const db = await openSummariesDbReadOnly(configRoot)
  if (!db) return undefined
  try {
    const columns = discoverSummaryColumns(db)
    const sql = `SELECT ${selectColumnList(columns)} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`
    const row = db.prepare(sql).get(sessionId) as Record<string, unknown> | undefined
    if (!row) return undefined
    return mapSummaryRow(row)
  } finally {
    db.close()
  }
}

export interface AgyCaptureListOptions {
  cursor?: string
  limit?: number
  modifiedAfterMs?: number
  targetSessionIds?: string[]
}

export async function listAgyCapturedSessions(
  configRoot: string,
  options: AgyCaptureListOptions = {},
): Promise<SessionCaptureListResult> {
  let offset = 0
  if (options.cursor !== undefined) {
    if (!/^\d+$/.test(options.cursor)) throw new Error('Invalid session capture cursor')
    offset = Number.parseInt(options.cursor, 10)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid session capture cursor')
  }
  const limit = options.limit ?? SESSION_CAPTURE_MAX_LIMIT
  const targets = options.targetSessionIds ? [...new Set(options.targetSessionIds)] : undefined
  if (targets?.length === 0) return { items: [] }
  const db = await openSummariesDbReadOnly(configRoot)
  if (!db) return { items: [] }
  const summaries: AgySessionSummary[] = []
  let nextIndex: number | undefined
  try {
    const selectCols = selectColumnList(discoverSummaryColumns(db))
    const where = targets ? ' WHERE conversation_id IN (' + targets.map(() => '?').join(', ') + ')' : ''
    const statement = db.prepare('SELECT ' + selectCols + ' FROM conversation_summaries' + where + ' ORDER BY last_modified_time DESC, conversation_id DESC LIMIT ? OFFSET ?')
    const rows = statement.all(...(targets ?? []), limit + 1, offset)
    if (rows.length > limit) nextIndex = offset + limit
    for (const row of rows.slice(0, limit)) {
      const entry = mapSummaryRow(row)
      if (!entry || options.modifiedAfterMs !== undefined && entry.updatedAtMs < options.modifiedAfterMs) continue
      summaries.push(entry)
    }
  } finally {
    db.close()
  }
  const items: SessionCaptureListItem[] = []
  for (const entry of summaries) {
    const located = await locateAgyTranscript(configRoot, entry.sessionId)
    if (!located) continue
    items.push({
      sessionId: entry.sessionId,
      watermark: [entry.lastModifiedTime, entry.stepCount, located.watermark].join(':'),
      updatedAtMs: entry.updatedAtMs,
      sizeBytes: located.sizeBytes,
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
    })
  }

  return {
    items,
    ...(nextIndex !== undefined ? { nextCursor: String(nextIndex) } : {}),
  }
}
