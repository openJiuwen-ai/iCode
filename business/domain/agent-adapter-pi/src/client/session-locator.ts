// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cacheSessionHeader, fileWatermark } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeSessionJsonLine } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { SESSION_CAPTURE_MAX_LIMIT, type SessionCaptureListCommand, type SessionCaptureListItem, type SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { SESSION_SNAPSHOT_MAX_BYTES } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'

export const PI_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PI_FILENAME_UUID_PATTERN = /(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const HEADER_READ_BYTES = 64 * 1024
const MAX_SCAN_DIRS = 4096
const MAX_SCAN_FILES = 16_384
const sessionHeader = cacheSessionHeader<PiHeaderSummary | undefined>(MAX_SCAN_FILES)

export function isPiUuid(value: unknown): value is string {
  return typeof value === 'string' && PI_UUID_PATTERN.test(value)
}

export function piSessionsRoot(piDir: string): string {
  return join(piDir, 'sessions')
}

export async function createPiProjectSession(piDir: string, cwd: string): Promise<string> {
  if (!isAbsolute(cwd)) throw new Error('Pi project directory must be absolute')
  const root = piSessionsRoot(piDir)
  const directory = join(root, `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`)
  for (const path of [root, directory]) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid Pi session directory')
  }
  const id = randomUUID()
  const timestamp = new Date().toISOString()
  const file = join(directory, `${timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`)
  await writeSessionJsonLine(file, { type: 'session', version: 3, id, timestamp, cwd })
  return id
}

export interface PiHeaderSummary {
  sessionId?: string
  cwd?: string
  version?: number
}

export async function readPiSessionHeader(filePath: string, options?: { requireHeaderId: boolean }): Promise<PiHeaderSummary | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) return undefined
    const length = Math.min(info.size, HEADER_READ_BYTES)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    if (bytesRead < 1) return undefined
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const nl = text.indexOf('\n')
    const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim()
    if (!firstLine) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(firstLine)
    } catch (error) {
      if (error instanceof SyntaxError) return undefined
      throw error
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    const headerId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined
    const fileId = PI_FILENAME_UUID_PATTERN.exec(basename(filePath))?.[1]
    const sessionId = options?.requireHeaderId ? headerId : headerId ?? fileId
    const cwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd.trim() : undefined
    const version = typeof rec.version === 'number' ? rec.version : undefined
    if (rec.type !== 'session') return undefined
    return { sessionId, cwd, version }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return undefined
    throw error
  } finally {
    await handle?.close()
  }
}

interface CandidateFile {
  filePath: string
  fileName: string
  mtimeMs: number
  sizeBytes: number
  watermark: string
}

async function collectPiCandidateFiles(sessionsRoot: string): Promise<CandidateFile[] | undefined> {
  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(sessionsRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (rootStat.isSymbolicLink()) throw new Error('permission-denied: symbolic Pi sessions root')
  if (!rootStat.isDirectory()) throw new Error('unsupported-format: Pi sessions root is not a directory')

  const folders = await readdir(sessionsRoot)
  const candidates: CandidateFile[] = []
  let scannedDirs = 0

  for (const folder of folders) {
    if (scannedDirs >= MAX_SCAN_DIRS || candidates.length >= MAX_SCAN_FILES) break
    const folderPath = join(sessionsRoot, folder)
    let folderStat: Awaited<ReturnType<typeof lstat>>
    try {
      folderStat = await lstat(folderPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) continue
    scannedDirs++

    let entries: string[]
    try {
      entries = await readdir(folderPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const fileName of entries) {
      if (candidates.length >= MAX_SCAN_FILES) break
      if (!fileName.endsWith('.jsonl')) continue
      const filePath = join(folderPath, fileName)
      let fileStat: Awaited<ReturnType<typeof lstat>>
      try {
        fileStat = await lstat(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue
      if (fileStat.size < 1 || fileStat.size > SESSION_SNAPSHOT_MAX_BYTES) continue
      candidates.push({
        filePath,
        fileName,
        mtimeMs: fileStat.mtimeMs,
        sizeBytes: fileStat.size,
        watermark: fileWatermark(fileStat),
      })
    }
  }

  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.filePath.localeCompare(a.filePath))
  return candidates
}

export async function listPiCaptureSessions(
  sessionsRoot: string,
  command: SessionCaptureListCommand,
): Promise<SessionCaptureListResult> {
  const offset = command.cursor ? Number(command.cursor) : 0
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Invalid session capture cursor')
  }
  const limit = command.limit ?? SESSION_CAPTURE_MAX_LIMIT
  const candidates = await collectPiCandidateFiles(sessionsRoot)
  if (!candidates) return { items: [] }

  const targetIds = command.targetSessionIds
    ? new Set(command.targetSessionIds.map(id => id.toLowerCase()))
    : undefined
  const seen = new Set<string>()
  const matched: SessionCaptureListItem[] = []
  const needed = offset + limit + 1

  for (const candidate of candidates) {
    const updatedAtMs = Math.trunc(candidate.mtimeMs)
    if (command.modifiedAfterMs !== undefined && updatedAtMs < command.modifiedAfterMs) {
      break
    }
    const header = await sessionHeader(candidate.filePath, candidate.watermark, () => readPiSessionHeader(candidate.filePath))
    if (!header?.sessionId) continue
    const normalizedId = header.sessionId.toLowerCase()
    if (targetIds && !targetIds.has(normalizedId)) continue
    if (seen.has(normalizedId)) continue
    seen.add(normalizedId)
    matched.push({
      sessionId: header.sessionId,
      watermark: candidate.watermark,
      updatedAtMs,
      sizeBytes: candidate.sizeBytes,
      ...(header.cwd ? { cwd: header.cwd } : {}),
    })
    if (matched.length >= needed) break
  }

  const items = matched.slice(offset, offset + limit)
  const hasMore = matched.length > offset + limit
  return {
    items,
    ...(hasMore ? { nextCursor: String(offset + items.length) } : {}),
  }
}

export async function locatePiSessionFile(sessionsRoot: string, sessionId: string): Promise<string | undefined> {
  const candidates = await collectPiCandidateFiles(sessionsRoot)
  if (!candidates) return undefined
  const targetLower = sessionId.toLowerCase()

  for (const candidate of candidates) {
    const fileUuid = PI_FILENAME_UUID_PATTERN.exec(candidate.fileName)?.[1]
    if (fileUuid && fileUuid.toLowerCase() === targetLower) {
      const header = await sessionHeader(candidate.filePath, candidate.watermark, () => readPiSessionHeader(candidate.filePath))
      if (header?.sessionId && header.sessionId.toLowerCase() === targetLower) {
        return candidate.filePath
      }
    }
  }

  for (const candidate of candidates) {
    const header = await sessionHeader(candidate.filePath, candidate.watermark, () => readPiSessionHeader(candidate.filePath))
    if (header?.sessionId && header.sessionId.toLowerCase() === targetLower) {
      return candidate.filePath
    }
  }
  return undefined
}
