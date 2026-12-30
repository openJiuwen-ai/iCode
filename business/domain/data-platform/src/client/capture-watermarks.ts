// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sessionSourceKey } from './session-source.js'

type Watermark = { watermark: string; contentHash: string }

async function readEntries(file: string): Promise<Record<string, Watermark>> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(raw)
  if (parsed?.schema !== 1 || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
    throw new Error(`Multi-agent capture watermark file is corrupt: ${file}`)
  }
  return parsed.entries
}

export async function captureWatermarks(dataDir: string, identity: ClientRequestIdentity) {
  const file = join(dataDir, 'state', 'multi-agent-capture-watermarks.json')
  const scope = sessionSourceKey(identity.serviceBindingId, identity.subject)
  const entries = await readEntries(file)
  const changes = new Map<string, Watermark>()
  return {
    scope,
    get(source: string, sessionId: string) {
      const key = `${scope}:${source}:${sessionId}`
      return changes.get(key) ?? entries[key]
    },
    set(source: string, sessionId: string, watermark: string, contentHash: string) {
      changes.set(`${scope}:${source}:${sessionId}`, { watermark, contentHash })
    },
    async flush() {
      if (!changes.size) return
      await mkdir(dirname(file), { recursive: true })
      const release = await acquireFileLock(`${file}.lock`, { waitMs: 8000 })
      const temp = `${file}.${randomUUID()}.tmp`
      try {
        const latest = await readEntries(file)
        for (const [key, entry] of changes) latest[key] = entry
        await writeFile(temp, JSON.stringify({ schema: 1, entries: latest }), { mode: 0o600, flag: 'wx', flush: true })
        release.assertHeld()
        await rename(temp, file)
      } finally {
        await release()
        await rm(temp, { force: true })
      }
    },
  }
}
