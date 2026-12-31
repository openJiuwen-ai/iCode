// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { captureWatermarks } from './capture-watermarks.js'
import type { LocalSessionsResult, ManagedSessionRow, SessionSource } from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import type { CaptureLogger } from './capture.js'
import {
  captureInstanceKey, captureStorageKey, listAgentSessions, discoverAgentSources, inspectAgentSession,
  type CaptureSource, type CapturePage,
} from './multi-agent-capture.js'

export type AgentTarget = { adapter: CaptureSource }
type Entry = { source: SessionSource; target: AgentTarget }
type Snapshot = { at: number; page: CapturePage }

export class AgentInventory {
  private entries = new Map<string, Entry>()
  private details = new Map<string, ManagedSessionRow>()
  private pages = new Map<string, Snapshot>()
  private discoveredAt = 0
  private generation = 0

  constructor(private readonly dataDir: string, private readonly configuredRoot: () => string | undefined) {}

  clear(): void {
    this.generation++
    this.pages.clear()
    this.entries.clear()
    this.details.clear()
    this.discoveredAt = 0
  }

  async sources(call: ManagedCall, reuse = false): Promise<SessionSource[]> {
    const configuredRoot = this.configuredRoot()
    if (reuse && configuredRoot === undefined && Date.now() - this.discoveredAt < 30 * 60_000) return [...this.entries.values()].map(item => item.source)
    const generation = ++this.generation
    const sources = await discoverAgentSources(call, configuredRoot)
    const entries = new Map<string, Entry>()
    for (const adapter of sources) {
      const { adapterId, instanceId } = adapter.owner
      const formats = Array.isArray(adapter.snapshotFormats) ? adapter.snapshotFormats : []
      if (adapter.supportsCaptureList === false || formats.includes('icode-session-json')) continue
      const key = captureInstanceKey(adapter.owner)
      const name = sources.filter(item => item.owner.adapterId === adapterId).length > 1
        ? `${adapter.adapterName} · ${instanceId}` : adapter.adapterName
      entries.set(key, { source: { key, storageKey: captureStorageKey(adapter), name, agentTool: adapter.canonicalToolId, canSync: adapter.supportsExport }, target: { adapter } })
    }
    if (this.generation === generation) {
      this.entries = entries
      this.discoveredAt = Date.now()
      this.pages.clear()
    }
    return [...entries.values()].map(item => item.source)
  }

  async resolve(call: ManagedCall, key: string): Promise<Entry> {
    if (Date.now() - this.discoveredAt >= 30 * 60_000) await this.sources(call)
    const entry = this.entries.get(key)
    if (!entry) throw new Error('所选 Agent 实例已不可用，请刷新清单')
    return entry
  }

  invalidate(key: string): void {
    for (const id of this.pages.keys()) if (id.startsWith(key + ':')) this.pages.delete(id)
  }

  async inspect(call: ManagedCall, key: string, sessionId: string, logger: CaptureLogger): Promise<LocalSessionsResult> {
    const { source, target } = await this.resolve(call, key)
    if (!source.canSync) throw new Error('此 Agent 不支持导出快照')
    const listed = await listPage(call, target, 1, undefined, sessionId)
    const item = listed.items.find(row => row.sessionId === sessionId)
    if (!item) throw new Error('未找到本地会话')
    const cacheKey = JSON.stringify([key, sessionId, item.watermark])
    const previous = this.details.get(cacheKey)
    const row = previous ?? await inspectRow(call, this.dataDir, target, sessionId, item.updatedAtMs, logger)
    if (!previous && this.entries.has(key)) {
      if (this.details.size >= 256) this.details.delete(this.details.keys().next().value!)
      this.details.set(cacheKey, row)
    }
    return {
      source, sessions: [row], probed: [], failures: [], complete: true, progress: { total: 1, delivered: 1 },
      scannedAt: new Date().toISOString(), verification: { state: 'ready' },
    }
  }

  async page(call: ManagedCall, key: string, identity: ClientRequestIdentity | undefined, limit: number, cursor?: string, refresh?: boolean): Promise<LocalSessionsResult> {
    const { source, target } = await this.resolve(call, key)
    if (refresh) this.invalidate(key)
    const generation = this.generation
    const id = `${key}:${limit}:${cursor ?? ''}`
    const previous = this.pages.get(id)
    const cached = previous !== undefined && Date.now() - previous.at < 15_000
    const snapshot = cached ? previous : { page: await listPage(call, target, limit, cursor), at: Date.now() }
    if (!cached && generation === this.generation) {
      if (this.pages.size >= 64) this.pages.delete(this.pages.keys().next().value!)
      this.pages.set(id, snapshot)
    }
    const { items, nextCursor } = snapshot.page
    const watermarks = identity && await captureWatermarks(this.dataDir, identity)
    const sessions = items.map((item): ManagedSessionRow => {
      const detail = this.details.get(JSON.stringify([key, item.sessionId, item.watermark]))
      if (detail) return { ...detail, sourceWatermark: item.watermark }
      const entry = watermarks?.get(source.storageKey, item.sessionId)
      const contentHash = entry?.watermark === item.watermark ? entry.contentHash : undefined
      return {
        sourceWatermark: item.watermark, sessionId: item.sessionId, updatedAt: new Date(item.updatedAtMs).toISOString(), updatedAtSource: 'adapter',
        excerpt: item.title ?? '', excerptSource: item.title ? 'title' : 'none', sync: 'unknown',
        ...(item.cwd ? { workingDirectory: item.cwd } : {}),
        ...(item.sizeBytes === undefined ? {} : { sizeBytes: item.sizeBytes }),
        ...(contentHash ? { contentHash } : {}),
      }
    })
    return {
      source, sessions, probed: [], failures: [], cached, scannedAt: new Date(snapshot.at).toISOString(),
      complete: nextCursor === undefined, ...(nextCursor ? { nextCursor } : {}),
      progress: { delivered: items.length, total: items.length }, verification: { state: 'ready' },
    }
  }
}

async function listPage(call: ManagedCall, target: AgentTarget, limit: number, cursor?: string, inspectId?: string): Promise<CapturePage> {
  const result = await listAgentSessions(call, target.adapter, limit, cursor, inspectId)
  if (!Array.isArray(result?.items) || result.items.length > limit ||
      (result.nextCursor !== undefined && (!result.nextCursor || result.nextCursor === cursor))) throw new Error('Agent 会话分页无效')
  return result
}

async function inspectRow(call: ManagedCall, dataDir: string, target: AgentTarget, sessionId: string, updatedMs: number, logger: CaptureLogger): Promise<ManagedSessionRow> {
  const { index: meta, cwd, sha256: contentHash, sizeBytes } = await inspectAgentSession(call, dataDir, target.adapter, sessionId, logger)
  return {
    sessionId, updatedAt: new Date(updatedMs).toISOString(), updatedAtSource: 'adapter', contentHash, sizeBytes, sourceFormat: meta.sourceFormat,
    excerpt: meta.title ?? '', excerptSource: meta.title ? 'title' : 'none', sync: 'unknown',
    turns: meta.turnCount, messages: meta.messageCount, totalTokens: meta.totalTokens,
    ...(meta.createdAt ? { startedAt: meta.createdAt, startedAtSource: 'meta' } : {}),
    ...(meta.modelId ? { modelId: meta.modelId } : {}),
    ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    ...(cwd ? { workingDirectory: cwd } : {}),
  }
}
