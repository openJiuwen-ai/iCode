// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { InboxReader as JournalReader } from '@icode-teams/internal-data-tools/journal'

const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

export interface InboxKept {
  name: string
  value: Record<string, unknown>
}

async function probeRecord(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    // fallback-reviewed: journal-probe
    return undefined
  }
}

export class InboxReader extends JournalReader {
  override pruneHistory(ttlMs: number): Promise<number> {
    return super.pruneHistory(ttlMs, name => !name.startsWith('recapture_'))
  }

  async claim(
    limit: number,
    accept: (record: Record<string, unknown>) => boolean,
    keep?: (record: Record<string, unknown>) => boolean,
  ): Promise<{ records: InboxKept[]; rejected: number; kept: InboxKept[] }> {
    await this.initialize()
    const names = (await readdir(this.inboxDir)).filter(name => name.endsWith('.json')).sort().slice(0, limit)
    const records: InboxKept[] = []
    const kept: InboxKept[] = []
    let rejected = 0
    for (const name of names) {
      if (keep) {
        const value = await probeRecord(join(this.inboxDir, name))
        if (value && keep(value)) {
          kept.push({ name, value })
          continue
        }
      }
      const claimed = join(this.claimedDir, name)
      try {
        await rename(join(this.inboxDir, name), claimed)
      } catch (error) {
        if (isEnoent(error)) continue
        throw error
      }
      try {
        const value = JSON.parse(await readFile(claimed, 'utf8')) as Record<string, unknown>
        if (!accept(value)) {
          this.unsupportedKinds += 1
          rejected += 1
          await rename(claimed, join(this.failedDir, name))
          continue
        }
        records.push({ name, value })
        await rm(claimed, { force: true })
      } catch (error) {
        rejected += 1
        await rm(claimed, { force: true })
        await writeFile(join(this.failedDir, name), JSON.stringify({ at: new Date().toISOString(), reason: error instanceof Error ? error.message : String(error) }), { mode: 0o600, flush: true })
      }
    }
    return { records, rejected, kept }
  }

  async discard(names: string[]): Promise<void> {
    await this.initialize()
    for (const name of names) {
      const claimed = join(this.claimedDir, name)
      try {
        await rename(join(this.inboxDir, name), claimed)
      } catch (error) {
        if (isEnoent(error)) continue
        throw error
      }
      await rm(claimed, { force: true })
    }
  }

  async unclaimedSessionIds(): Promise<Set<string>> {
    const names = await readdir(this.inboxDir).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
      throw error
    })
    const sessionIds = new Set<string>()
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const value = await probeRecord(join(this.inboxDir, name))
      if (typeof value?.sessionId === 'string' && value.sessionId) sessionIds.add(value.sessionId)
    }
    return sessionIds
  }
}
