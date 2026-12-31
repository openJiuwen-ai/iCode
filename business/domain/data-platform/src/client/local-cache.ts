// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  listLocalSessions, stampSessionDirectories,
  type LocalSessionPage, type ReusableSessionRow, type SessionCursor, type SessionDirectoryStamp,
} from './inventory.js'


export interface LocalSessionPageSnapshot {
  page: LocalSessionPage
  cached: boolean
  readAt: string
}

const MAX_ROOTS = 8
const MAX_ROWS_PER_ROOT = 5_000
const PASS_SNAPSHOT_TTL_MS = 5 * 60_000

interface RootCache {
  rows: Map<string, ReusableSessionRow>
  readAt: string
}

interface PassSnapshot {
  stamps: SessionDirectoryStamp[]
  at: number
}

export class LocalSessionsCache {
  private readonly roots = new Map<string, RootCache>()
  private readonly passes = new Map<string, PassSnapshot>()
  private readonly inflight = new Map<string, Promise<LocalSessionPageSnapshot>>()

  clear(): void {
    this.roots.clear()
    this.passes.clear()
  }

  async page(input: { sessionsRoot: string; limit?: number; after?: SessionCursor; mode: 'prefer' | 'refresh' }): Promise<LocalSessionPageSnapshot> {
    const key = `${input.sessionsRoot}\u0000${input.limit ?? '-'}\u0000${input.after === undefined ? '-' : `${input.after.updatedMs}\u0000${input.after.directory}`}`
    const running = this.inflight.get(key)
    if (running !== undefined) return await running
    const promise = this.read(input)
    this.inflight.set(key, promise)
    try {
      return await promise
    } finally {
      this.inflight.delete(key)
    }
  }

  private async read(input: { sessionsRoot: string; limit?: number; after?: SessionCursor; mode: 'prefer' | 'refresh' }): Promise<LocalSessionPageSnapshot> {
    if (input.mode === 'refresh') {
      this.roots.delete(input.sessionsRoot)
      this.passes.delete(input.sessionsRoot)
    }
    const previous = this.roots.get(input.sessionsRoot)
    const remembered = input.after === undefined ? undefined : this.passes.get(input.sessionsRoot)
    const reusable = remembered !== undefined && Date.now() - remembered.at <= PASS_SNAPSHOT_TTL_MS ? remembered : undefined
    const stamps = reusable === undefined ? await stampSessionDirectories(input.sessionsRoot) : reusable.stamps
    const page = await listLocalSessions(input.sessionsRoot, {
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.after === undefined ? {} : { after: input.after }),
      ...(previous === undefined ? {} : { reuse: previous.rows }),
      stamps,
    })
    if (input.after === undefined || reusable === undefined) {
      this.passes.delete(input.sessionsRoot)
      this.passes.set(input.sessionsRoot, { stamps, at: Date.now() })
      while (this.passes.size > MAX_ROOTS) {
        const oldest = this.passes.keys().next().value
        if (oldest === undefined) break
        this.passes.delete(oldest)
      }
    }
    const cached = page.sessions.length > 0 && page.reused === page.sessions.length
    const readAt = cached && previous !== undefined ? previous.readAt : new Date().toISOString()
    this.remember(input.sessionsRoot, { rows: this.merge(previous, page.entries), readAt })
    return { page, cached, readAt }
  }

  private merge(previous: RootCache | undefined, entries: ReusableSessionRow[]): Map<string, ReusableSessionRow> {
    const rows = new Map(previous?.rows ?? [])
    for (const entry of entries) rows.set(entry.row.directory, entry)
    while (rows.size > MAX_ROWS_PER_ROOT) {
      const oldest = rows.keys().next().value
      if (oldest === undefined) break
      rows.delete(oldest)
    }
    return rows
  }

  private remember(sessionsRoot: string, entry: RootCache): void {
    this.roots.delete(sessionsRoot)
    this.roots.set(sessionsRoot, entry)
    while (this.roots.size > MAX_ROOTS) {
      const oldest = this.roots.keys().next().value
      if (oldest === undefined) break
      this.roots.delete(oldest)
    }
  }
}
