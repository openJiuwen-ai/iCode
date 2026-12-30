// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cacheSessionHeader, fileWatermark } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { SESSION_CAPTURE_MAX_LIMIT, type SessionCaptureListCommand, type SessionCaptureListItem, type SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { SESSION_SNAPSHOT_MAX_BYTES } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { isZstdMagicAt, readFirstZstdLineFromHandle } from './zstd-frames.js'

export const DSH_SESSION_FILE_PATTERN = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/
const HEADER_PREFIX_BYTES = 64 * 1024
const MAX_PROJECT_DIRS = 4096
const MAX_SESSION_DIRS = 16_384
const sessionHeader = cacheSessionHeader<DshHeaderSummary | undefined>(MAX_SESSION_DIRS)

export function dshSessionsRoot(dshHome: string): string {
  return join(dshHome, 'sessions')
}

export interface ParsedDshSessionFileName {
  fileName: string
  version: number
  compressed: boolean
}

export function parseDshSessionFileName(fileName: string): ParsedDshSessionFileName | undefined {
  const match = DSH_SESSION_FILE_PATTERN.exec(fileName)
  if (!match) return undefined
  return {
    fileName,
    version: match[1] ? Number(match[1]) : 0,
    compressed: Boolean(match[2]),
  }
}

export function compareDshSessionFiles(a: ParsedDshSessionFileName, b: ParsedDshSessionFileName): number {
  if (a.version !== b.version) return b.version - a.version
  if (a.compressed !== b.compressed) return a.compressed ? -1 : 1
  return b.fileName.localeCompare(a.fileName)
}

function safeDecodeDirSessionId(dirName: string): string {
  try {
    return decodeURIComponent(dirName)
  } catch (error) {
    if (error instanceof URIError) return dirName
    throw error
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

export interface DshHeaderSummary {
  sessionId: string
  cwd?: string
}

function parseDshHeaderLine(text: string, fallbackSessionId: string): DshHeaderSummary {
  const nl = text.indexOf('\n')
  const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim()
  if (!firstLine) return { sessionId: fallbackSessionId }
  let parsed: unknown
  try {
    parsed = JSON.parse(firstLine)
  } catch (error) {
    if (error instanceof SyntaxError) return { sessionId: fallbackSessionId }
    throw error
  }
  if (!isRecord(parsed)) return { sessionId: fallbackSessionId }
  const data = isRecord(parsed.data) ? parsed.data : undefined
  const sessionId = nonEmptyString(data?.sessionId)
    ?? nonEmptyString(data?.id)
    ?? nonEmptyString(parsed.sessionId)
    ?? nonEmptyString(parsed.id)
    ?? fallbackSessionId
  const cwd = nonEmptyString(data?.cwd) ?? nonEmptyString(parsed.cwd)
  return { sessionId, ...(cwd ? { cwd } : {}) }
}

function isRecoverableDshHeaderError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ELOOP' || code === 'ERR_BUFFER_TOO_LARGE') return true
  if (typeof code === 'string' && code.startsWith('ZSTD_error_')) return true
  return error.message.startsWith('unsupported-format:') || error.message.startsWith('capacity-exceeded:')
}

export async function readDshHeaderSummary(filePath: string, encodedDirName?: string): Promise<DshHeaderSummary | undefined> {
  const fallbackId = encodedDirName === undefined ? '' : safeDecodeDirSessionId(encodedDirName)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1 || info.size > SESSION_SNAPSHOT_MAX_BYTES) return undefined
    const magicBuf = Buffer.alloc(Math.min(info.size, 4))
    const { bytesRead: magicRead } = await handle.read(magicBuf, 0, magicBuf.length, 0)
    if (magicRead < 1) return undefined

    if (isZstdMagicAt(magicBuf.subarray(0, magicRead), 0)) {
      const firstLine = await readFirstZstdLineFromHandle(handle, info.size, HEADER_PREFIX_BYTES)
      return parseDshHeaderLine(firstLine, fallbackId)
    }

    if (filePath.endsWith('.zstd')) return undefined
    const prefixLen = Math.min(info.size, HEADER_PREFIX_BYTES)
    const prefix = Buffer.alloc(prefixLen)
    const { bytesRead } = await handle.read(prefix, 0, prefixLen, 0)
    if (bytesRead < 1) return undefined
    const text = prefix.subarray(0, bytesRead).toString('utf8')
    return parseDshHeaderLine(text, fallbackId)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return undefined
    throw error
  } finally {
    await handle?.close()
  }
}

interface DshSessionCandidate {
  filePath: string
  encodedSessionDir: string
  mtimeMs: number
  sizeBytes: number
  watermark: string
}

async function selectCanonicalSessionFile(sessionDirPath: string): Promise<{ filePath: string; mtimeMs: number; sizeBytes: number; watermark: string } | undefined> {
  let entries: string[]
  try {
    entries = await readdir(sessionDirPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }

  const parsed = entries
    .map(parseDshSessionFileName)
    .filter((item): item is ParsedDshSessionFileName => item !== undefined)
    .sort(compareDshSessionFiles)

  for (const item of parsed) {
    const filePath = join(sessionDirPath, item.fileName)
    let fileStat: Awaited<ReturnType<typeof lstat>>
    try {
      fileStat = await lstat(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue
    if (fileStat.size < 1 || fileStat.size > SESSION_SNAPSHOT_MAX_BYTES) continue
    return {
      filePath,
      mtimeMs: fileStat.mtimeMs,
      sizeBytes: fileStat.size,
      watermark: fileWatermark(fileStat),
    }
  }
  return undefined
}

async function collectDshCandidates(sessionsRoot: string): Promise<DshSessionCandidate[] | undefined> {
  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(sessionsRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (rootStat.isSymbolicLink()) throw new Error('permission-denied: symbolic DSH sessions root')
  if (!rootStat.isDirectory()) throw new Error('unsupported-format: DSH sessions root is not a directory')

  const projectDirs = await readdir(sessionsRoot)
  const candidates: DshSessionCandidate[] = []
  let scannedProjects = 0

  for (const projectDir of projectDirs) {
    if (scannedProjects >= MAX_PROJECT_DIRS || candidates.length >= MAX_SESSION_DIRS) break
    const projectPath = join(sessionsRoot, projectDir)
    let projectStat: Awaited<ReturnType<typeof lstat>>
    try {
      projectStat = await lstat(projectPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) continue
    scannedProjects++

    let sessionDirs: string[]
    try {
      sessionDirs = await readdir(projectPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }

    for (const encodedSessionDir of sessionDirs) {
      if (candidates.length >= MAX_SESSION_DIRS) break
      const sessionDirPath = join(projectPath, encodedSessionDir)
      let dirStat: Awaited<ReturnType<typeof lstat>>
      try {
        dirStat = await lstat(sessionDirPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
      const selected = await selectCanonicalSessionFile(sessionDirPath)
      if (!selected) continue
      candidates.push({
        filePath: selected.filePath,
        encodedSessionDir,
        mtimeMs: selected.mtimeMs,
        sizeBytes: selected.sizeBytes,
        watermark: selected.watermark,
      })
    }
  }

  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.filePath.localeCompare(a.filePath))
  return candidates
}

export async function listDshCaptureSessions(
  sessionsRoot: string,
  command: SessionCaptureListCommand,
): Promise<SessionCaptureListResult> {
  const offset = command.cursor ? Number(command.cursor) : 0
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Invalid session capture cursor')
  }
  const limit = command.limit ?? SESSION_CAPTURE_MAX_LIMIT
  const candidates = await collectDshCandidates(sessionsRoot)
  if (!candidates) return { items: [] }

  const targetIds = command.targetSessionIds ? new Set(command.targetSessionIds) : undefined
  const seen = new Set<string>()
  const matched: SessionCaptureListItem[] = []
  const needed = offset + limit + 1

  for (const candidate of candidates) {
    const updatedAtMs = Math.trunc(candidate.mtimeMs)
    if (command.modifiedAfterMs !== undefined && updatedAtMs < command.modifiedAfterMs) {
      break
    }
    let header: DshHeaderSummary | undefined
    try {
      header = await sessionHeader(candidate.filePath, candidate.watermark, () => readDshHeaderSummary(candidate.filePath, candidate.encodedSessionDir))
    } catch (error) {
      if (isRecoverableDshHeaderError(error)) {
        continue
      }
      throw error
    }
    if (!header?.sessionId) continue
    if (targetIds && !targetIds.has(header.sessionId)) continue
    if (seen.has(header.sessionId)) continue
    seen.add(header.sessionId)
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

export async function locateDshSessionFile(sessionsRoot: string, sessionId: string): Promise<string | undefined> {
  const candidates = await collectDshCandidates(sessionsRoot)
  if (!candidates) return undefined

  for (const candidate of candidates) {
    if (candidate.encodedSessionDir === sessionId || safeDecodeDirSessionId(candidate.encodedSessionDir) === sessionId) {
      let header: DshHeaderSummary | undefined
      try {
        header = await sessionHeader(candidate.filePath, candidate.watermark, () => readDshHeaderSummary(candidate.filePath, candidate.encodedSessionDir))
      } catch (error) {
        if (isRecoverableDshHeaderError(error)) continue
        throw error
      }
      if (header?.sessionId === sessionId) return candidate.filePath
    }
  }

  for (const candidate of candidates) {
    let header: DshHeaderSummary | undefined
    try {
      header = await sessionHeader(candidate.filePath, candidate.watermark, () => readDshHeaderSummary(candidate.filePath, candidate.encodedSessionDir))
    } catch (error) {
      if (isRecoverableDshHeaderError(error)) continue
      throw error
    }
    if (header?.sessionId === sessionId) return candidate.filePath
  }
  return undefined
}
