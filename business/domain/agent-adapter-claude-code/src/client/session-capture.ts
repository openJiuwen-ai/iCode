// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cacheSessionHeader, fileWatermark } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { SESSION_CAPTURE_MAX_LIMIT, type SessionCaptureListCommand, type SessionCaptureListItem, type SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionImportProvenance, sessionImportProvenanceMaxBytes, type SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { SESSION_SNAPSHOT_MAX_BYTES } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { isClaudeSessionUuid } from './native-sessions.js'
import { inspectRegularDirectory } from './runtime.js'
import { isClaudeUserPromptEntry, isCrossPlatformAbsolutePath } from './session-snapshot.js'

const MAX_SCAN_PROJECT_DIRS = 500
const MAX_SCAN_FILES = 5000
const sessionHeader = cacheSessionHeader<string | undefined>(MAX_SCAN_FILES)
const CWD_PROBE_BYTES = 32 * 1024
const TAIL_STREAM_BYTES = 256 * 1024
const CLAUDE_IMPORT_PROVENANCE_MAX_BYTES = sessionImportProvenanceMaxBytes + 2048
const CURSOR_PATTERN = /^(\d+):([0-9a-f-]{36})$/i
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export interface ClaudeImportProvenanceBaseline {
  importedBytes: number | null
  importedMtimeMs: number | null
  importedSha256: string | null
}

export interface ClaudeImportProvenanceRecord extends ClaudeImportProvenanceBaseline {
  contractVersion: 1
  provenance: SessionImportProvenance
}

function validateProvenanceBaseline(raw: Record<string, unknown>): ClaudeImportProvenanceBaseline {
  const { importedBytes, importedMtimeMs, importedSha256 } = raw
  if (importedBytes === null && importedMtimeMs === null && importedSha256 === null) {
    return { importedBytes: null, importedMtimeMs: null, importedSha256: null }
  }
  if (
    typeof importedBytes === 'number'
    && Number.isSafeInteger(importedBytes)
    && importedBytes >= 1
    && importedBytes <= SESSION_SNAPSHOT_MAX_BYTES
    && typeof importedMtimeMs === 'number'
    && Number.isSafeInteger(importedMtimeMs)
    && importedMtimeMs >= 0
    && typeof importedSha256 === 'string'
    && SHA256_HEX_PATTERN.test(importedSha256)
  ) {
    return { importedBytes, importedMtimeMs, importedSha256 }
  }
  throw new Error('Invalid Claude Code import provenance baseline')
}

export async function writeClaudeImportProvenance(
  provenancePath: string,
  provenance: SessionImportProvenance,
  baseline: ClaudeImportProvenanceBaseline,
): Promise<void> {
  const validated = checkedSessionImportProvenance(provenance, provenance.nativeSessionId)
  if (validated.kind !== 'claude-code-session-import') {
    throw new Error('Invalid Claude Code import provenance kind')
  }
  const checkedBaseline = validateProvenanceBaseline(baseline as unknown as Record<string, unknown>)
  try {
    const existing = await lstat(provenancePath)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('unsafe-path: Claude import provenance path must be a regular file')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const payload: ClaudeImportProvenanceRecord = {
    contractVersion: 1,
    provenance: validated,
    ...checkedBaseline,
  }
  const temp = `${provenancePath}.${randomUUID()}.tmp`
  try {
    const fh = await open(temp, 'wx', 0o600)
    try {
      await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    await protectPrivatePath(temp)
    await rename(temp, provenancePath)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function readClaudeImportProvenance(
  provenancePath: string,
  sessionId: string,
): Promise<ClaudeImportProvenanceRecord | undefined> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(provenancePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    const entry = await lstat(provenancePath)
    if (
      !info.isFile()
      || entry.isSymbolicLink()
      || entry.dev !== info.dev
      || entry.ino !== info.ino
      || info.size < 1
      || info.size > CLAUDE_IMPORT_PROVENANCE_MAX_BYTES
    ) {
      throw new Error(`unsafe-path: invalid Claude Code import provenance file: ${provenancePath}`)
    }
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await handle.stat()
    if (offset !== info.size || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) {
      throw new Error('Claude Code import provenance changed while reading')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)))
    } catch {
      throw new Error(`Corrupt Claude Code import provenance JSON: ${provenancePath}`)
    }
    if (!isObject(parsed)) {
      throw new Error('Invalid Claude Code import provenance object')
    }
    const expectedKeys = 'contractVersion,importedBytes,importedMtimeMs,importedSha256,provenance'
    if (Object.keys(parsed).sort().join(',') !== expectedKeys || parsed.contractVersion !== 1) {
      throw new Error('Invalid Claude Code import provenance fields')
    }
    const provenance = checkedSessionImportProvenance(parsed.provenance, sessionId)
    if (provenance.kind !== 'claude-code-session-import') {
      throw new Error('Invalid Claude Code import provenance kind')
    }
    const baseline = validateProvenanceBaseline(parsed)
    return {
      contractVersion: 1,
      provenance,
      ...baseline,
    }
  } finally {
    await handle.close()
  }
}

async function hasAppendedPostImportTurn(filePath: string, importedBytes: number): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size <= importedBytes || info.size > SESSION_SNAPSHOT_MAX_BYTES) {
      return false
    }
    const decoder = new TextDecoder('utf-8', { fatal: false })
    const buffer = Buffer.alloc(TAIL_STREAM_BYTES)
    let remainder = ''

    const checkLine = (rawLine: string): boolean => {
      const line = rawLine.trim()
      if (!line) return false
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        if (error instanceof SyntaxError) return false
        throw error
      }
      return isObject(parsed) && parsed.isSidechain !== true && isClaudeUserPromptEntry(parsed)
    }

    for (let offset = importedBytes; offset < info.size;) {
      const toRead = Math.min(buffer.length, info.size - offset)
      const { bytesRead } = await handle.read(buffer, 0, toRead, offset)
      if (!bytesRead) break
      remainder += decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
      let pos = 0
      let nl: number
      while ((nl = remainder.indexOf('\n', pos)) >= 0) {
        if (checkLine(remainder.slice(pos, nl))) return true
        pos = nl + 1
      }
      if (pos > 0) remainder = remainder.slice(pos)
      offset += bytesRead
    }
    return false
  } finally {
    await handle.close()
  }
}

interface CandidateSessionFile {
  sessionId: string
  filePath: string
  updatedAtMs: number
  sizeBytes: number
  watermark: string
}

async function probeSessionCwd(filePath: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size < 1) return undefined
    const toRead = Math.min(CWD_PROBE_BYTES, info.size)
    const buffer = Buffer.alloc(toRead)
    const { bytesRead } = await handle.read(buffer, 0, toRead, 0)
    if (bytesRead < 1) return undefined
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const lines = text.split('\n')
    const completeCount = bytesRead < info.size ? Math.max(0, lines.length - 1) : lines.length
    for (let i = 0; i < completeCount; i++) {
      const line = lines[i]?.trim()
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const cwd = (parsed as Record<string, unknown>).cwd
        if (typeof cwd === 'string' && isCrossPlatformAbsolutePath(cwd)) return cwd
      }
    }
    return undefined
  } finally {
    await handle.close()
  }
}

function parseCursor(cursor: string): { updatedAtMs: number; sessionId: string } {
  const match = CURSOR_PATTERN.exec(cursor)
  if (!match) throw new Error('Invalid session capture cursor')
  const updatedAtMs = Number(match[1])
  if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) {
    throw new Error('Invalid session capture cursor')
  }
  return { updatedAtMs, sessionId: match[2]! }
}

export async function listClaudeCaptureSessions(
  configRoot: string,
  command: SessionCaptureListCommand,
): Promise<SessionCaptureListResult> {
  const projectsRoot = join(configRoot, 'projects')
  if (await inspectRegularDirectory(projectsRoot) === 'absent') {
    return { items: [] }
  }

  const targetIds = command.targetSessionIds ? new Set(command.targetSessionIds) : undefined
  const cursorBound = command.cursor ? parseCursor(command.cursor) : undefined
  const limit = command.limit ?? SESSION_CAPTURE_MAX_LIMIT

  const dirEntries = await readdir(projectsRoot, { withFileTypes: true })
  const candidates: CandidateSessionFile[] = []
  let scannedDirs = 0

  for (const dirEntry of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (dirEntry.name.startsWith('.')) continue
    if (dirEntry.isSymbolicLink() || !dirEntry.isDirectory()) continue
    if (++scannedDirs > MAX_SCAN_PROJECT_DIRS) break

    const projectDir = join(projectsRoot, dirEntry.name)
    let fileEntries
    try {
      fileEntries = await readdir(projectDir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }

    for (const fileEntry of fileEntries) {
      if (candidates.length >= MAX_SCAN_FILES) break
      if (fileEntry.name.startsWith('.')) continue
      if (fileEntry.name.startsWith('agent-')) continue
      if (!fileEntry.name.endsWith('.jsonl')) continue
      if (fileEntry.isSymbolicLink() || !fileEntry.isFile()) continue

      const sessionId = fileEntry.name.slice(0, -6)
      if (!isClaudeSessionUuid(sessionId)) continue
      if (targetIds && !targetIds.has(sessionId)) continue

      const filePath = join(projectDir, fileEntry.name)
      let info
      try {
        info = await lstat(filePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (info.isSymbolicLink() || !info.isFile() || info.size < 1) continue

      const updatedAtMs = Math.trunc(info.mtimeMs)
      if (command.modifiedAfterMs !== undefined && updatedAtMs <= command.modifiedAfterMs) continue

      const provenancePath = join(projectDir, `.teams-import-${sessionId}.json`)
      const importRecord = await readClaudeImportProvenance(provenancePath, sessionId)
      if (importRecord) {
        if (importRecord.importedBytes === null || importRecord.importedSha256 === null) continue
        if (info.size <= importRecord.importedBytes) continue
        if (!(await hasAppendedPostImportTurn(filePath, importRecord.importedBytes))) continue
      }

      candidates.push({
        sessionId,
        filePath,
        updatedAtMs,
        sizeBytes: info.size,
        watermark: fileWatermark(info),
      })
    }
    if (candidates.length >= MAX_SCAN_FILES) break
  }

  candidates.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || a.sessionId.localeCompare(b.sessionId))

  const filtered = cursorBound
    ? candidates.filter(item =>
      item.updatedAtMs < cursorBound.updatedAtMs
      || (item.updatedAtMs === cursorBound.updatedAtMs && item.sessionId.localeCompare(cursorBound.sessionId) > 0),
    )
    : candidates

  const page = filtered.slice(0, limit)
  const items: SessionCaptureListItem[] = []
  for (const entry of page) {
    const cwd = await sessionHeader(entry.filePath, entry.watermark, () => probeSessionCwd(entry.filePath))
    items.push({
      sessionId: entry.sessionId,
      watermark: entry.watermark,
      updatedAtMs: entry.updatedAtMs,
      sizeBytes: entry.sizeBytes,
      ...(cwd ? { cwd } : {}),
    })
  }

  const last = page.at(-1)
  const nextCursor = filtered.length > limit && last
    ? `${last.updatedAtMs}:${last.sessionId}`
    : undefined

  return {
    items,
    ...(nextCursor ? { nextCursor } : {}),
  }
}
