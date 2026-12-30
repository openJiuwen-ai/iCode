// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { fileWatermark } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { assertContainedPath, assertOwnedPathPermissions } from '@icode-teams/plugin-sdk/node/permissions'
import { SESSION_CAPTURE_MAX_LIMIT, type SessionCaptureListItem, type SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'

const UUID_PATTERN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const ROLLOUT_FILE_PATTERN = /^rollout-.*-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i
const CAPTURE_CURSOR_PATTERN = /^v1:(\d+(?:\.\d+)?):([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i
const MAX_DATE_DIRS = 512
const MAX_FILES_PER_DAY = 2000
const MAX_CAPTURE_SCAN_ENTRIES = 5000
const MAX_ROLLOUT_META_BYTES = 16 * 1024 * 1024

export interface CodexRolloutSummary {
  path: string
  sessionId: string
  cwd?: string
  model?: string
  modelProvider?: string
  cliVersion?: string
  title?: string
  turnCounter: number
  messageCount: number
  createdAt?: string
  updatedAt?: string
  size: number
  mtimeMs: number
  sha256: string
  checkpoint: string
}

export function isCodexUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function codexSessionsRoot(configRoot: string): string {
  if (!isAbsolute(configRoot)) throw new Error('Codex configuration root must be absolute')
  return join(resolve(configRoot), 'sessions')
}

async function listNonSymlinkDirsDesc(dir: string, limit: number): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^\d{2,4}$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, limit)
}

export async function locateCodexRollout(sessionsRoot: string, sessionId: string): Promise<string | undefined> {
  if (!isAbsolute(sessionsRoot) || !isCodexUuid(sessionId)) throw new Error('Invalid Codex rollout locator')
  const page = await listCodexCaptureSessions(sessionsRoot, { targetSessionIds: [sessionId], limit: 1 })
  return page.items[0]?.filePath
}

export interface ListCodexCaptureOptions {
  cursor?: string
  limit?: number
  modifiedAfterMs?: number
  targetSessionIds?: string[]
}

function parseCaptureCursor(cursor: string): { mtimeMs: number; sessionId: string } {
  const match = cursor.match(CAPTURE_CURSOR_PATTERN)
  if (!match) throw new Error('Invalid session capture cursor')
  const mtimeMs = Number(match[1])
  if (!Number.isFinite(mtimeMs) || mtimeMs < 0) throw new Error('Invalid session capture cursor')
  return { mtimeMs, sessionId: match[2]!.toLowerCase() }
}

function formatCaptureCursor(mtimeMs: number, sessionId: string): string {
  return `v1:${mtimeMs}:${sessionId.toLowerCase()}`
}

export async function verifyRolloutPermissions(path: string, location: 'sessions-root' | 'rollout-directory' | 'rollout-file') {
  try {
    await assertOwnedPathPermissions(path)
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith('unsafe-path:')) throw error
    throw new Error(`${error.message} [Codex ${location}]`, { cause: error })
  }
}

export async function listCodexCaptureSessions(
  sessionsRoot: string,
  options: ListCodexCaptureOptions = {},
): Promise<SessionCaptureListResult> {
  if (!isAbsolute(sessionsRoot)) throw new Error('Codex sessions root must be absolute')
  const limit = options.limit ?? SESSION_CAPTURE_MAX_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_CAPTURE_MAX_LIMIT) {
    throw new Error('Invalid session capture limit')
  }
  const modifiedAfterMs = options.modifiedAfterMs
  if (modifiedAfterMs !== undefined && (typeof modifiedAfterMs !== 'number' || !Number.isFinite(modifiedAfterMs) || modifiedAfterMs < 0)) {
    throw new Error('Invalid session capture modifiedAfterMs')
  }
  const parsedCursor = options.cursor !== undefined ? parseCaptureCursor(options.cursor) : undefined

  let rootInfo
  try {
    rootInfo = await lstat(sessionsRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [] }
    throw error
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error('permission-denied: unsafe Codex sessions root')
  }
  const canonicalRoot = await realpath(sessionsRoot)
  await verifyRolloutPermissions(canonicalRoot, 'sessions-root')

  const targetSet = options.targetSessionIds !== undefined
    ? new Set(options.targetSessionIds.map(id => id.toLowerCase()))
    : undefined
  if (targetSet && targetSet.size === 0) return { items: [] }

  const bySessionId = new Map<string, { sessionId: string; filePath: string; mtimeMs: number; size: number; watermark: string }>()
  let scannedDays = 0
  let scannedEntries = 0

  outer: for (const year of await listNonSymlinkDirsDesc(canonicalRoot, 32)) {
    const yearDir = join(canonicalRoot, year)
    for (const month of await listNonSymlinkDirsDesc(yearDir, 12)) {
      const monthDir = join(yearDir, month)
      for (const day of await listNonSymlinkDirsDesc(monthDir, 31)) {
        if (++scannedDays > MAX_DATE_DIRS) break outer
        const dayDir = join(monthDir, day)
        let files
        try {
          files = await readdir(dayDir, { withFileTypes: true })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        for (const file of files.slice(0, MAX_FILES_PER_DAY)) {
          if (!file.isFile() || file.isSymbolicLink()) continue
          const match = file.name.match(ROLLOUT_FILE_PATTERN)
          if (!match) continue
          const sessionId = match[1]!
          const normalizedId = sessionId.toLowerCase()
          if (targetSet && !targetSet.has(normalizedId)) continue
          const fullPath = join(dayDir, file.name)
          let st
          try {
            st = await lstat(fullPath)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
            throw error
          }
          if (!st.isFile() || st.isSymbolicLink()) continue
          const updatedAtMs = Math.trunc(st.mtimeMs)
          if (modifiedAfterMs !== undefined && updatedAtMs <= modifiedAfterMs) continue
          const existing = bySessionId.get(normalizedId)
          if (!existing || st.mtimeMs > existing.mtimeMs || (st.mtimeMs === existing.mtimeMs && st.size > existing.size)) {
            bySessionId.set(normalizedId, { sessionId, filePath: fullPath, mtimeMs: st.mtimeMs, size: st.size, watermark: fileWatermark(st) })
          }
          if (++scannedEntries >= MAX_CAPTURE_SCAN_ENTRIES) break outer
        }
      }
    }
  }

  const sorted = [...bySessionId.values()].sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.sessionId.toLowerCase().localeCompare(b.sessionId.toLowerCase()),
  )
  const afterCursor = parsedCursor
    ? sorted.filter(
      item => item.mtimeMs < parsedCursor.mtimeMs
        || (item.mtimeMs === parsedCursor.mtimeMs && item.sessionId.toLowerCase().localeCompare(parsedCursor.sessionId) > 0),
    )
    : sorted

  const page = afterCursor.slice(0, limit)
  const hasMore = afterCursor.length > limit
  const nextCursor = hasMore && page.length > 0
    ? formatCaptureCursor(page[page.length - 1]!.mtimeMs, page[page.length - 1]!.sessionId)
    : undefined

  const items: SessionCaptureListItem[] = await Promise.all(page.map(async entry => ({
    filePath: await assertContainedPath(canonicalRoot, entry.filePath),
    sessionId: entry.sessionId,
    watermark: entry.watermark,
    updatedAtMs: Math.trunc(entry.mtimeMs),
    sizeBytes: entry.size,
  })))
  return { items, ...(nextCursor ? { nextCursor } : {}) }
}

const CODEX_INJECTED_CONTEXT_PREFIX = /^(?:<(?:environment_context|permissions\s+instructions|collaboration_mode|user_instructions|INSTRUCTIONS|turn_aborted)\b[^>]*>|#\s*AGENTS\.md\s+instructions\b)/i

export function isCodexInjectedUserContext(text: string): boolean {
  return CODEX_INJECTED_CONTEXT_PREFIX.test(text.trim())
}

export function extractCodexUserTitle(payload: Record<string, unknown>, maxLength = 120): string | undefined {
  if (payload.type !== 'message' || payload.role !== 'user' || !Array.isArray(payload.content)) return undefined
  const parts: string[] = []
  for (const item of payload.content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.text !== 'string') continue
    const trimmed = rec.text.trim()
    if (!trimmed || isCodexInjectedUserContext(trimmed)) continue
    parts.push(trimmed)
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  return joined ? joined.slice(0, maxLength) : undefined
}

export async function inspectCodexRolloutFile(filePath: string, expectedSessionId?: string): Promise<CodexRolloutSummary> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('Codex rollout path must be a regular file')
    if (info.size < 1 || info.size > MAX_ROLLOUT_META_BYTES) {
      throw new Error('Codex rollout file is empty or exceeds inspection budget')
    }
    const bytes = await handle.readFile()
    if (bytes.byteLength !== info.size) throw new Error('Codex rollout file changed while reading')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const lines = text.split('\n').filter(line => line.trim().length > 0)
    if (!lines.length) throw new Error('Codex rollout JSONL is empty')

    let sessionId: string | undefined
    let cwd: string | undefined
    let model: string | undefined
    let modelProvider: string | undefined
    let cliVersion: string | undefined
    let title: string | undefined
    let createdAt: string | undefined
    let updatedAt: string | undefined
    let turnCounter = 0
    let messageCount = 0
    const seenTurns = new Set<string>()

    for (let i = 0; i < lines.length; i++) {
      let entry: unknown
      try {
        entry = JSON.parse(lines[i]!)
      } catch (error) {
        throw new Error(`Invalid Codex rollout JSONL at line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid Codex rollout entry at line ${i + 1}`)
      }
      const record = entry as Record<string, unknown>
      const ts = typeof record.timestamp === 'string' && record.timestamp ? record.timestamp : undefined
      if (ts) {
        if (!createdAt) createdAt = ts
        updatedAt = ts
      }
      const payload = record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
        ? record.payload as Record<string, unknown>
        : undefined
      if (!payload) continue

      if (record.type === 'session_meta') {
        const metaId = typeof payload.id === 'string' ? payload.id : typeof payload.session_id === 'string' ? payload.session_id : undefined
        if (metaId && isCodexUuid(metaId)) sessionId = metaId
        if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
        if (typeof payload.cli_version === 'string' && payload.cli_version) cliVersion = payload.cli_version
        if (typeof payload.model_provider === 'string' && payload.model_provider) modelProvider = payload.model_provider
        if (typeof payload.timestamp === 'string' && payload.timestamp && !createdAt) createdAt = payload.timestamp
      } else if (record.type === 'turn_context') {
        if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
        if (typeof payload.model === 'string' && payload.model) model = payload.model
        if (typeof payload.turn_id === 'string' && payload.turn_id) seenTurns.add(payload.turn_id)
      } else if (record.type === 'event_msg') {
        if (payload.type === 'task_started' || payload.type === 'task_complete') {
          if (typeof payload.turn_id === 'string' && payload.turn_id) seenTurns.add(payload.turn_id)
          else if (payload.type === 'task_complete') turnCounter++
        }
      } else if (record.type === 'response_item' && payload.type === 'message') {
        if (payload.role === 'user' || payload.role === 'assistant') messageCount++
        if (!title) title = extractCodexUserTitle(payload)
      }
    }

    if (!sessionId) throw new Error('Codex rollout is missing session_meta.id')
    if (expectedSessionId && sessionId.toLowerCase() !== expectedSessionId.toLowerCase()) {
      throw new Error('Codex rollout session_meta.id differs from requested sessionId')
    }
    const finalTurns = Math.max(turnCounter, seenTurns.size)
    return {
      path: filePath,
      sessionId,
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(cliVersion ? { cliVersion } : {}),
      ...(title ? { title } : {}),
      turnCounter: finalTurns,
      messageCount,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      size: info.size,
      mtimeMs: info.mtimeMs,
      sha256,
      checkpoint: sha256.slice(0, 32),
    }
  } finally {
    await handle.close()
  }
}

export async function readCodexConfigDefaults(configRoot: string): Promise<{ model: string; modelProvider?: string; configRevision: string }> {
  const file = join(resolve(configRoot), 'config.toml')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('请在 Codex 配置中设置默认模型（未找到 config.toml）')
    }
    throw error
  }
  let model: string | undefined
  let modelProvider: string | undefined
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    if (line.startsWith('[')) break
    const match = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"/)
    if (!match) continue
    if (match[1] === 'model') model = match[2]!.trim()
    else if (match[1] === 'model_provider') modelProvider = match[2]!.trim()
  }
  if (!model) {
    throw new Error('请在 Codex config.toml 中配置有效的默认 model')
  }
  const configRevision = createHash('sha256').update(raw).digest('hex')
  return { model, ...(modelProvider ? { modelProvider } : {}), configRevision }
}
