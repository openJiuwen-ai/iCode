// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const UUID_PATTERN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const ROLLOUT_PATTERN = /^rollout-.*-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i
const MAX_DATE_DIRS = 512
const MAX_FILES_PER_DAY = 2000
const MAX_PRESENCE_ROLLOUT_SCAN = 5000

export interface CodexRolloutEntry {
  sessionId: string
  filePath: string
  mtimeMs: number
  size: number
}

function shortSessionDirectory(sessionId: string): string {
  return sessionId.replace(/-/g, '').slice(0, 12)
}

function sessionDirectoryCandidates(sessionsRoot: string, sessionId: string): string[] {
  return [...new Set([join(sessionsRoot, sessionId), join(sessionsRoot, shortSessionDirectory(sessionId))])]
}

export async function locateSessionFile(sessionsRoot: string, sessionId: string, directory?: string): Promise<string | undefined> {
  const candidates = [...new Set([
    ...(directory === undefined ? [] : [join(sessionsRoot, directory)]),
    ...sessionDirectoryCandidates(sessionsRoot, sessionId),
  ])]
  for (const name of candidates) {
    const candidate = join(name, 'session.json')
    try {
      await stat(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
  return undefined
}

async function listNumericDirsDesc(dir: string, limit: number): Promise<string[]> {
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

export async function listCodexRolloutFiles(codexSessionsRoot: string, maxFiles = 200): Promise<CodexRolloutEntry[]> {
  if (!isAbsolute(codexSessionsRoot)) throw new Error('Codex sessions root must be absolute')
  const info = await lstat(codexSessionsRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!info) return []
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Codex sessions root must be a regular directory')
  const canonical = await realpath(codexSessionsRoot)
  const results: CodexRolloutEntry[] = []
  let scannedDays = 0

  outer: for (const year of await listNumericDirsDesc(canonical, 32)) {
    const yearDir = join(canonical, year)
    for (const month of await listNumericDirsDesc(yearDir, 12)) {
      const monthDir = join(yearDir, month)
      for (const day of await listNumericDirsDesc(monthDir, 31)) {
        if (++scannedDays > MAX_DATE_DIRS || results.length >= maxFiles) break outer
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
          const match = file.name.match(ROLLOUT_PATTERN)
          if (!match) continue
          const full = join(dayDir, file.name)
          let st
          try {
            st = await stat(full)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
            throw error
          }
          results.push({ sessionId: match[1]!, filePath: full, mtimeMs: st.mtimeMs, size: st.size })
          if (results.length >= maxFiles) break outer
        }
      }
    }
  }
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.sessionId.localeCompare(b.sessionId))
}

export async function locateCodexRolloutFile(codexSessionsRoot: string, sessionId: string): Promise<string | undefined> {
  if (!UUID_PATTERN.test(sessionId)) return undefined
  const target = sessionId.toLowerCase()
  const entries = await listCodexRolloutFiles(codexSessionsRoot, MAX_PRESENCE_ROLLOUT_SCAN)
  return entries.find(item => item.sessionId.toLowerCase() === target)?.filePath
}

export async function locateLocalSessionFile(snapshotFormat: string, sessionsRoot: string, sessionId: string): Promise<string | undefined> {
  if (snapshotFormat === 'codex-rollout-jsonl') return locateCodexRolloutFile(sessionsRoot, sessionId)
  if (snapshotFormat === 'icode-session-json') return locateSessionFile(sessionsRoot, sessionId)
  return undefined
}

export async function findExistingLocalSessionIds(
  snapshotFormat: string,
  sessionsRoot: string,
  sessionIds: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>()
  if (!sessionIds.length) return found
  if (snapshotFormat === 'codex-rollout-jsonl') {
    const entries = await listCodexRolloutFiles(sessionsRoot, MAX_PRESENCE_ROLLOUT_SCAN)
    const available = new Set(entries.map(entry => entry.sessionId.toLowerCase()))
    for (const sessionId of sessionIds) {
      if (available.has(sessionId.toLowerCase())) found.add(sessionId)
    }
    return found
  }
  if (snapshotFormat === 'icode-session-json') {
    await Promise.all(sessionIds.map(async sessionId => {
      if (await locateSessionFile(sessionsRoot, sessionId)) found.add(sessionId)
    }))
    return found
  }
  return found
}
