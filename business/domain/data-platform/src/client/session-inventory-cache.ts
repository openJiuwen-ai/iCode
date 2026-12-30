// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { checkedClientRequestIdentity, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import type { ExternalBoundary } from './source.js'
import type { LocalInventorySyncResult, LocalSessionsResult, SessionSource } from '../contract.js'

export const SESSION_INVENTORY_CACHE_SCHEMA = 1
export const SESSION_INVENTORY_CACHE_FILE = 'session-inventory-cache.json'

export const ICODE_CACHE_KEY = 'icode'

export interface SessionInventorySnapshot {
  schema: 1
  scope: string
  periodicAt?: string
  syncedAt: string
  sources: SessionSource[]
  entries: Record<string, LocalSessionsResult>
  lastSync?: LocalInventorySyncResult
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function inventoryScope(identity: ClientRequestIdentity): string {
  return createHash('sha256').update(JSON.stringify([identity.serviceBindingId, identity.subject])).digest('hex')
}

export async function inventoryAccess(boundary: ExternalBoundary, call: ManagedCall | undefined): Promise<{
  scope: string; identity?: ClientRequestIdentity; reason?: string
}> {
  const auth = await boundary.auth(call)
  if (auth.state !== 'ready' || !call) return { scope: 'local', reason: auth.detail ?? auth.state }
  const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
  return { scope: inventoryScope(identity), identity }
}

function temporaryPath(file: string): string {
  return `${file}.${process.pid.toString(36)}-${randomUUID().slice(0, 8)}.tmp`
}

function checkedSnapshot(value: unknown, file: string): SessionInventorySnapshot {
  if (!isRecord(value)) throw new Error(`会话缓存顶层必须是对象（${file}）`)
  if (value.schema !== SESSION_INVENTORY_CACHE_SCHEMA) {
    throw new Error(`会话缓存 schema 不受支持：${String(value.schema)}（${file}）`)
  }
  if (typeof value.syncedAt !== 'string' || !Number.isFinite(Date.parse(value.syncedAt))) {
    throw new Error(`会话缓存缺少合法 syncedAt（${file}）`)
  }
  if (typeof value.scope !== 'string' || !/^(local|[a-f0-9]{64})$/.test(value.scope)) throw new Error('会话缓存身份无效')
  if (value.periodicAt !== undefined && (typeof value.periodicAt !== 'string' || !Number.isFinite(Date.parse(value.periodicAt)))) throw new Error('会话缓存周期时间无效')
  if (!Array.isArray(value.sources)) throw new Error(`会话缓存 sources 必须是数组（${file}）`)
  if (!isRecord(value.entries)) throw new Error(`会话缓存 entries 必须是对象（${file}）`)
  for (const [key, entry] of Object.entries(value.entries)) {
    if (!isRecord(entry) || !Array.isArray(entry.sessions) || !isRecord(entry.verification)) {
      throw new Error(`会话缓存条目 ${key} 结构损坏（${file}）`)
    }
  }
  return value as unknown as SessionInventorySnapshot
}

export class SessionInventoryCache {
  private snapshot: SessionInventorySnapshot | undefined
  private loadError: string | undefined
  private tail: Promise<void> = Promise.resolve()
  private generation = 0

  async invalidate(): Promise<void> {
    this.generation++
    this.snapshot = undefined
    await this.refresh(async () => {
      await rm(this.filePath(), { force: true })
      this.loadError = undefined
    })
  }

  async refresh<Result>(work: (generation: number) => Promise<Result>): Promise<Result> {
    const generation = this.generation
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>(resolve => { release = resolve })
    try {
      await previous
      return await work(generation)
    } finally {
      release()
    }
  }

  assertCurrent(generation: number): void {
    if (generation !== this.generation) throw new Error('会话采集配置已变更，请重新刷新')
  }

  periodicAt(): string | undefined {
    return this.snapshot?.periodicAt
  }

  constructor(private readonly dataDir: string) {}

  filePath(): string {
    return join(this.dataDir, 'state', SESSION_INVENTORY_CACHE_FILE)
  }

  async initialize(): Promise<void> {
    const file = this.filePath()
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      this.snapshot = checkedSnapshot(JSON.parse(raw) as unknown, file)
      this.loadError = undefined
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error)
      this.snapshot = undefined
    }
  }

  read(): SessionInventorySnapshot | undefined {
    if (this.loadError !== undefined) throw new Error(`本地会话缓存损坏：${this.loadError}`)
    return this.snapshot
  }

  syncedAt(): string | undefined {
    if (this.loadError !== undefined) return undefined
    return this.snapshot?.syncedAt
  }

  cachedSessionIds(): ReadonlySet<string> {
    const ids = new Set<string>()
    if (this.loadError !== undefined || !this.snapshot) return ids
    for (const entry of Object.values(this.snapshot.entries)) {
      for (const row of entry.sessions) {
        if (typeof row.sessionId === 'string' && row.sessionId) {
          ids.add(row.sessionId)
          ids.add(row.sessionId.toLowerCase())
        }
      }
    }
    return ids
  }

  async write(snapshot: SessionInventorySnapshot, generation: number): Promise<void> {
    const file = this.filePath()
    const checked = checkedSnapshot(snapshot, file)
    await mkdir(dirname(file), { recursive: true })
    const tmp = temporaryPath(file)
    try {
      await writeFile(tmp, JSON.stringify(checked), { mode: 0o600, flag: 'wx', flush: true })
      this.assertCurrent(generation)
      await rename(tmp, file)
      this.assertCurrent(generation)
      this.snapshot = checked
      this.loadError = undefined
    } finally {
      await rm(tmp, { force: true })
    }
  }
}
