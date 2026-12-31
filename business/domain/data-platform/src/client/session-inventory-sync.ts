// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  MAX_LOCAL_SESSIONS, MAX_PAGE_LIMIT,
  type LocalInventorySyncResult, type LocalSessionsResult, type ManagedSessionRow,
  type SessionSource, type SessionSyncRow,
} from '../contract.js'
import { join } from 'node:path'
import type { CapturePipeline } from './capture.js'
import { sideQuestionFileChanged } from './side-questions.js'
import { sessionTextStates, textStateKey, type DomainSessionBridge, type ExtractedDomainBridgeSession } from './domain-session-bridge.js'
import type { SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import type { AgentInventory, AgentTarget } from './agent-inventory.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { SESSION_CAPTURE_STAGE, SESSION_REGISTER_STAGE, SIDE_QUESTION_STAGE, shortHash } from './client-runtime.js'
import type { ResolvedIcodeLayout } from './inventory.js'
import type { LocalSessionsCache } from './local-cache.js'
import type { ExternalBoundary } from './source.js'
import { agentSessionKey } from './session-source.js'
import { unitIdFor, type LocalStore, type StoreLogger } from './store.js'
import type { SessionUploadState, SubmitTaskRequest, TaskQueue } from './task-queue.js'
import type { Transport } from './transport.js'
import {
  ICODE_CACHE_KEY, SESSION_INVENTORY_CACHE_SCHEMA,
  inventoryAccess, type SessionInventoryCache,
} from './session-inventory-cache.js'

export const SESSION_INVENTORY_SYNC_INTERVAL_MS = 30 * 60_000
type Access = Awaited<ReturnType<typeof inventoryAccess>>

export interface SessionInventorySyncDeps {
  bridge?: DomainSessionBridge
  pendingBridges?: (identity: NonNullable<Access['identity']>) => Promise<ReadonlyMap<string, string>>
  cache: SessionInventoryCache
  capture: Pick<CapturePipeline, 'sessionScanState' | 'hasAgentConfigRoot'>
  localCache: LocalSessionsCache
  inventory: AgentInventory
  store: LocalStore
  tasks: TaskQueue
  transport: Transport
  boundary: ExternalBoundary
  resolveLayout(root: string | undefined): Promise<ResolvedIcodeLayout>
  admitTask(request: SubmitTaskRequest): Promise<{ outcome: 'queued'; replaced: boolean } | { outcome: 'rejected'; code: string; reason: string }>
  logger: StoreLogger
}

export interface SyncSessionInventoryOptions {
  call: CallClientPlugin | undefined
  submitTasks: boolean
  minute?: boolean
  recheckIcode?: boolean
  onlyIcode?: boolean
  source?: string
}

type PendingSessionRow = Omit<ManagedSessionRow, 'sync'>

function parseTime(value: string): number | undefined {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function unverifiedSessions(rows: PendingSessionRow[], reason: string): ManagedSessionRow[] {
  return rows.map(row => ({ ...row, sync: 'unknown' as const, syncDetail: `无法比对服务端状态：${reason}` }))
}

export function projectSessionSync(
  rows: PendingSessionRow[], remote: ReadonlyMap<string, SessionSyncRow>, agentTool: string, agentSource: boolean,
): ManagedSessionRow[] {
  return rows.map((row): ManagedSessionRow => {
    const found = remote.get(row.sessionId)
    const observed = found?.observedAt ? { remoteObservedAt: found.observedAt } : {}
    if (!found) return { ...row, sync: 'unknown', syncDetail: '服务端未返回该会话的比对结果' }
    if (!found.exists) return { ...row, sync: 'unreported' }
    if (found.agentTool && found.agentTool !== agentTool) {
      return { ...row, conflict: true, sync: 'unknown', syncDetail: '相同 ID 已由其他 Agent 上报' }
    }
    if (found.sourceConflict) {
      return { ...row, conflict: true, sync: 'unknown', syncDetail: '同一会话 ID 已从其他来源上报' }
    }
    if (!row.contentHash) return { ...row, ...observed, sync: 'unknown', syncDetail: '云端已有记录，本地版本尚未计算摘要' }
    if (found.synchronized) {
      return {
        ...row, sync: 'in-sync', ...observed,
        ...(agentSource ? {
          ...(found.title && !row.excerpt ? { excerpt: found.title, excerptSource: 'title' as const } : {}),
          ...(found.createdAt ? { startedAt: found.createdAt, startedAtSource: 'meta' as const } : {}),
          ...(found.modelId ? { modelId: found.modelId } : {}),
          ...(found.sourceFormat ? { sourceFormat: found.sourceFormat } : {}),
          ...(found.parentSessionId ? { parentSessionId: found.parentSessionId } : {}),
          ...(found.turns === undefined ? {} : { turns: found.turns }),
          ...(found.messages === undefined ? {} : { messages: found.messages }),
          ...(found.totalTokens === undefined ? {} : { totalTokens: found.totalTokens }),
        } : {}),
      }
    }
    return {
      ...row,
      sync: 'out-of-sync',
      syncDetail: `远端摘要 ${shortHash(found.contentHash)} ≠ 本地 ${shortHash(row.contentHash)}`,
      ...observed,
    }
  })
}

async function verifyRows(
  deps: Pick<SessionInventorySyncDeps, 'transport' | 'logger'>,
  call: ManagedCall | undefined,
  rows: PendingSessionRow[],
  agentTool: string,
  options: { storageKey?: string; access: Access },
): Promise<{ sessions: ManagedSessionRow[]; verification: LocalSessionsResult['verification'] }> {
  const { identity } = options.access
  if (!identity) {
    const reason = options.access.reason ?? '当前账号未登录'
    return { sessions: unverifiedSessions(rows, reason), verification: { state: 'unavailable', reason } }
  }
  if (!rows.length) return { sessions: [], verification: { state: 'ready' } }
  const remote = new Map<string, SessionSyncRow>()
  try {
    for (let offset = 0; offset < rows.length; offset += MAX_PAGE_LIMIT) {
      const chunk = rows.slice(offset, offset + MAX_PAGE_LIMIT)
      const verified = await deps.transport.verifySessions(call, chunk.map(row => ({
        sessionId: row.sessionId,
        agentTool,
        ...(options.storageKey ? { storageKey: options.storageKey } : {}),
        ...(row.contentHash ? { contentHash: row.contentHash } : {}),
      })), identity)
      for (const item of verified.items) remote.set(item.sessionId, item)
      if (chunk.some(row => !remote.has(row.sessionId))) throw new Error('服务端会话比对结果不完整')
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    deps.logger.warn('data.client.session-inventory.verify-failed', { agentTool, reason })
    return { sessions: unverifiedSessions(rows, reason), verification: { state: 'unavailable', reason } }
  }
  const sessions = projectSessionSync(rows, remote, agentTool, options.storageKey !== undefined)
  return { sessions, verification: { state: 'ready' } }
}

async function scanIcode(deps: SessionInventorySyncDeps, call: ManagedCall | undefined, access: Access, periodic: boolean): Promise<LocalSessionsResult> {
  const layout = await deps.resolveLayout(undefined)
  const rows: PendingSessionRow[] = []
  const failures: { directory: string; reason: string }[] = []
  let total = 0
  if (layout.sessionsRoot !== undefined && layout.rootError === undefined) {
    let page = await deps.localCache.page({ sessionsRoot: layout.sessionsRoot, limit: MAX_LOCAL_SESSIONS, mode: periodic ? 'prefer' : 'refresh' })
    rows.push(...page.page.sessions)
    failures.push(...page.page.failures)
    total = page.page.progress.total
    let cursor = page.page.cursor
    const seen = new Set<string>()
    while (!page.page.complete && cursor !== undefined) {
      const key = JSON.stringify(cursor)
      if (seen.has(key)) throw new Error('本地会话游标重复')
      seen.add(key)
      page = await deps.localCache.page({
        sessionsRoot: layout.sessionsRoot, limit: MAX_LOCAL_SESSIONS, after: cursor, mode: 'prefer',
      })
      rows.push(...page.page.sessions)
      failures.push(...page.page.failures)
      total = page.page.progress.total
      cursor = page.page.cursor
    }
  }
  const verified = await verifyRows(deps, call, rows, 'icode', { access })
  return {
    ...(layout.sessionsRoot === undefined ? {} : { sessionsRoot: layout.sessionsRoot }),
    ...(layout.rootSource === undefined ? {} : { rootSource: layout.rootSource }),
    ...(layout.rootError === undefined ? {} : { rootError: layout.rootError }),
    probed: layout.probed,
    sessions: verified.sessions,
    failures,
    complete: true,
    progress: { delivered: verified.sessions.length, total: Math.max(total, verified.sessions.length) },
    scannedAt: new Date().toISOString(),
    verification: verified.verification,
  }
}

async function scanAgentSource(
  deps: SessionInventorySyncDeps,
  call: ManagedCall,
  source: SessionSource,
  access: Access,
): Promise<LocalSessionsResult> {
  const rows: PendingSessionRow[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const page = await deps.inventory.page(call, source.key, access.identity, MAX_LOCAL_SESSIONS, cursor, cursor === undefined)
    if (page.source?.key !== source.key) throw new Error('Agent 会话来源与请求不一致')
    rows.push(...page.sessions)
    cursor = page.nextCursor
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error('Agent 会话游标重复')
      seen.add(cursor)
    }
  } while (cursor !== undefined)
  const verified = await verifyRows(deps, call, rows, source.agentTool, { storageKey: source.storageKey, access })
  return {
    source,
    sessions: verified.sessions,
    probed: [],
    failures: [],
    complete: true,
    progress: { delivered: verified.sessions.length, total: verified.sessions.length },
    scannedAt: new Date().toISOString(),
    verification: verified.verification,
  }
}

export function taskSubject(source: SessionSource | undefined, sessionId: string): string {
  return source === undefined ? sessionId : `${source.agentTool}:${source.key}:${sessionId}`
}

async function enqueueSourceTasks(
  deps: SessionInventorySyncDeps,
  options: {
    source?: SessionSource
    sessionsRoot?: string
    result: LocalSessionsResult
    existing: Map<string, SessionUploadState>
    baselineMs: number | undefined
    generation: number
    scope: string
    pendingBridges?: ReadonlyMap<string, string>
    taskSource: string
    nativeOnly?: boolean
  },
): Promise<{ queued: number; full: boolean }> {
  if (options.source !== undefined && !options.source.canSync) return { queued: 0, full: false }
  const hasConfig = options.sessionsRoot !== undefined && await deps.capture.hasAgentConfigRoot()
  let queued = 0
  for (const row of options.result.sessions) {
    if (row.conflict) continue
    const existing = options.existing.get(row.sessionId)
    if (existing !== undefined && existing.state !== 'failed') continue
    const updatedMs = parseTime(row.updatedAt)
    const historical = options.baselineMs !== undefined && updatedMs !== undefined && updatedMs <= options.baselineMs
    const bridgeHash = !options.nativeOnly && (row.sync === 'in-sync' || (row.sync === 'unknown' && row.remoteObservedAt))
      ? options.pendingBridges?.get(row.sessionId) : undefined
    let stage: string = SESSION_REGISTER_STAGE
    let retryIcodeText = false
    if (options.source !== undefined) {
      const needsDigest = row.sync === 'unknown' && !row.contentHash && options.result.verification.state === 'ready'
      if (!bridgeHash && !needsDigest && row.sync !== 'unreported' && row.sync !== 'out-of-sync') continue
      if (historical && row.sync !== 'out-of-sync') continue
      if (options.nativeOnly) {
        if (!nativeCaptureDue(updatedMs, row.nativePendingSince, Date.now())) continue
        if (row.contentHash) {
          const unit = deps.store.unit(unitIdFor(agentSessionKey(options.source.storageKey, row.sessionId, 0, row.contentHash)))
          if (unit && (unit.state === 'prepared' || unit.state === 'sending')) continue
        }
      }
    } else {
      const state = await deps.capture.sessionScanState(row.sessionId)
      if (historical && row.sync === 'unreported') continue
      if (historical && !state && row.sync !== 'out-of-sync') continue
      if (row.sync === 'in-sync' || row.sync === 'unknown') {
        retryIcodeText = !!bridgeHash && bridgeHash === row.contentHash
        if (!retryIcodeText && state?.deliveredContentHash === row.contentHash && (!hasConfig || state?.agentConfigSettled)) {
          if (!options.sessionsRoot || !row.directory ||
              !await sideQuestionFileChanged(deps.store.dataDir, row.sessionId, join(options.sessionsRoot, row.directory))) continue
          stage = SIDE_QUESTION_STAGE
        }
      }
    }
    const subject = taskSubject(options.source, row.sessionId)
    const request: SubmitTaskRequest = options.source === undefined
      ? {
          category: 'session', subject, source: stage === SIDE_QUESTION_STAGE ? '侧问扫描' : options.taskSource, stage, scan: true, waitForCapacity: false,
          checkpoint: {
            stage, cursor: '',
            payload: { inventoryScope: options.scope, directory: row.directory, ...(retryIcodeText ? { layer: 'text' } : {}), ...(options.sessionsRoot === undefined ? {} : { sessionsRoot: options.sessionsRoot }) },
          },
        }
      : {
          category: 'session', subject, source: options.taskSource, stage: SESSION_CAPTURE_STAGE, scan: true, waitForCapacity: false,
          checkpoint: {
            stage: SESSION_CAPTURE_STAGE, cursor: '',
            payload: {
              inventoryScope: options.scope, sourceKey: options.source.key, sessionId: row.sessionId, agentTool: options.source.agentTool,
              ...(options.nativeOnly ? { layer: 'native' } : {}), ...(bridgeHash ? { bridgeHash } : {}),
              ...(row.sourceWatermark ? { watermark: row.sourceWatermark, updatedAtMs: updatedMs, cwd: row.workingDirectory } : {}),
            },
          },
        }
    deps.cache.assertCurrent(options.generation)
    if (!deps.store.consentState().enabled) throw new Error('会话采集授权已撤销')
    const receipt = await deps.admitTask(request)
    if (receipt.outcome === 'rejected') {
      if (receipt.code === 'queue_full') return { queued, full: true }
      throw new Error(`${receipt.code}：${receipt.reason}`)
    }
    options.existing.set(row.sessionId, { state: 'queued' })
    queued += 1
  }
  return { queued, full: false }
}

export async function syncSessionInventory(
  deps: SessionInventorySyncDeps,
  options: SyncSessionInventoryOptions,
): Promise<LocalInventorySyncResult> {
  return deps.cache.refresh(generation => refreshInventory(deps, options, generation))
}

async function refreshInventory(deps: SessionInventorySyncDeps, options: SyncSessionInventoryOptions, generation: number): Promise<LocalInventorySyncResult> {
  const syncedAt = new Date().toISOString()
  const call = options.call as ManagedCall | undefined
  const failures: Array<{ source: string; reason: string }> = []
  const entries: Record<string, LocalSessionsResult> = {}
  const access = await inventoryAccess(deps.boundary, call)
  let totalSessions = 0

  const previous = deps.cache.read()
  const known = previous?.scope === access.scope ? previous.entries : undefined
  const minute = options.minute === true && options.submitTasks && !!known
  if (minute && !options.recheckIcode && known[ICODE_CACHE_KEY]) {
    entries[ICODE_CACHE_KEY] = structuredClone(known[ICODE_CACHE_KEY])
  } else try {
    const icode = await scanIcode(deps, call, access, options.submitTasks)
    entries[ICODE_CACHE_KEY] = icode
    totalSessions += icode.sessions.length
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    failures.push({ source: 'iCode', reason })
    deps.logger.warn('data.client.session-inventory.icode-failed', { reason })
  }

  let sources: SessionSource[] = []
  if (options.onlyIcode) {
    if (options.submitTasks) throw new Error('清单核验不允许提交采集任务')
    if (known && previous) {
      sources = previous.sources
      for (const [key, value] of Object.entries(known)) if (key !== ICODE_CACHE_KEY) entries[key] = structuredClone(value)
    }
  } else if (!call) {
    failures.push({ source: 'sources', reason: 'Agent 管理通道不可用' })
  } else {
    try {
      sources = await deps.inventory.sources(call, minute)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push({ source: 'sources', reason })
      deps.logger.warn('data.client.session-inventory.sources-failed', { reason })
    }
    for (const source of sources) {
      try {
        const saved = known?.[source.key] as IncrementalInventory | undefined
        const result = minute ? await scanAgentChanges(deps, call, source, access, saved) : await scanAgentSource(deps, call, source, access)
        const savedRows = new Map(saved?.sessions.map(row => [row.sessionId, row]))
        for (const row of result.sessions) {
          if (row.sync !== 'in-sync') row.nativePendingSince = savedRows.get(row.sessionId)?.nativePendingSince ?? Date.now()
          else delete row.nativePendingSince
        }
        entries[source.key] = result
        totalSessions += result.sessions.length
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        failures.push({ source: source.key, reason })
        deps.logger.warn('data.client.session-inventory.source-failed', { source: source.key, reason })
        entries[source.key] = {
          source, sessions: [], probed: [], failures: [{ directory: source.name, reason }], complete: true,
          progress: { delivered: 0, total: 0 }, scannedAt: syncedAt,
          verification: { state: 'unavailable', reason },
        }
      }
    }
  }

  let queued = 0
  deps.cache.assertCurrent(generation)
  if ((await inventoryAccess(deps.boundary, call)).scope !== access.scope) throw new Error('同步期间账号已变更，请重新刷新')
  if (options.submitTasks && access.identity && deps.store.consentState().enabled && call !== undefined) {
    let baselineMs: number | undefined
    try {
      const baseline = await deps.store.ensureAutoCollectSince()
      const parsed = Date.parse(baseline)
      baselineMs = Number.isFinite(parsed) ? parsed : undefined
      const taskSource = options.source ?? '定期同步'
      const pendingBridges = await deps.pendingBridges?.(access.identity)
      const icode = entries[ICODE_CACHE_KEY]
      const snapshot = await deps.tasks.sessionUploadSnapshot(icode?.sessionsRoot, sources.map(source => source.key))
      if (!minute && icode?.sessionsRoot !== undefined && icode.sessionsRoot === deps.store.collectionConfig().sessionsRoot) {
        const existing = snapshot.icode
        const admitted = await enqueueSourceTasks(deps, {
          sessionsRoot: icode.sessionsRoot, result: icode, existing, pendingBridges, baselineMs, taskSource, generation, scope: access.scope,
        })
        queued += admitted.queued
        if (admitted.full) failures.push({ source: 'iCode', reason: '会话任务队列已满，剩余待同步会话将在下一轮重试' })
      }
      for (const source of sources) {
        const entry = entries[source.key]
        if (entry === undefined) continue
        const existing = snapshot.agents.get(source.key)!
        const target = deps.bridge && (await deps.inventory.resolve(call, source.key)).target
        const nativeOnly = target?.adapter.supportsCaptureText === true
        if (nativeOnly && deps.bridge && source.canSync) {
          const eligible = entry.sessions.filter(row => !row.conflict && row.sourceWatermark &&
            (baselineMs === undefined || Date.parse(row.updatedAt) > baselineMs || row.sync === 'out-of-sync'))
          const report = await publishAgentText(deps.bridge, call, access.identity, source, target, eligible, Date.now() + 12_000)
          failures.push(...report.failures.map(failure => ({ source: source.key, reason: failure.reason })))
        }
        const admitted = await enqueueSourceTasks(deps, {
          source, result: entry, existing, pendingBridges, baselineMs, taskSource, generation, scope: access.scope, nativeOnly,
        })
        queued += admitted.queued
        if (admitted.full) failures.push({ source: source.key, reason: '会话任务队列已满，剩余待同步会话将在下一轮重试' })
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push({ source: 'tasks', reason })
      deps.logger.warn('data.client.session-inventory.enqueue-failed', { reason })
    }
  }

  if (access.identity) {
    const marks = await sessionTextStates(deps.store.dataDir, access.identity)
    for (const [key, entry] of Object.entries(entries)) {
      if (options.onlyIcode && key !== ICODE_CACHE_KEY) continue
      for (const row of entry.sessions) {
        const mark = marks[textStateKey(key, row.sessionId)]
        row.textObservedAt = mark?.observedAt
        const indexOnly = mark?.version === null && (row.sourceWatermark ?? row.contentHash) === mark.watermark
        row.textSyncDetail = indexOnly ? '暂无可用的历史对话' : mark?.error
        row.textSync = indexOnly || mark?.error || mark?.outcome === 'retryable' || row.conflict ? 'unknown' : !mark?.observedAt ? 'unreported'
          : mark.watermark === (row.sourceWatermark ?? row.contentHash) ? 'in-sync' : 'out-of-sync'
      }
    }
  }
  for (const [source, entry] of Object.entries(entries)) {
    if (options.onlyIcode && source !== ICODE_CACHE_KEY) continue
    const reason = entry.rootError ?? (entry.verification.state === 'unavailable' ? entry.verification.reason : undefined)
    if (reason && !failures.some(failure => failure.source === source)) failures.push({ source, reason })
  }
  const verification = failures.some(item => item.source !== 'tasks')
    ? { state: 'unavailable' as const, reason: failures[0]!.reason }
    : { state: 'ready' as const }
  const native = entries[ICODE_CACHE_KEY]
  const nativeVerification = native && native.sessionsRoot && !native.rootError && native.verification.state === 'ready' ? {
    checkedAt: native.scannedAt,
    synchronized: native.sessions.filter(row => row.sync === 'in-sync').length,
    unreported: native.sessions.filter(row => row.sync === 'unreported').length,
    changed: native.sessions.filter(row => row.sync === 'out-of-sync').length,
    unknown: native.sessions.filter(row => row.sync === 'unknown').length + native.failures.length,
  } : undefined
  const result: LocalInventorySyncResult = {
    ...(nativeVerification ? { nativeVerification } : {}),
    syncedAt,
    sources: sources.length,
    sessions: totalSessions,
    queued,
    failures,
    verification,
  }
  const periodicAt = !minute && options.submitTasks && access.identity ? syncedAt : deps.cache.periodicAt()
  await deps.cache.write({
    schema: SESSION_INVENTORY_CACHE_SCHEMA, scope: access.scope, syncedAt, sources, entries, lastSync: result,
    ...(periodicAt ? { periodicAt } : {}),
  }, generation)
  deps.logger.info('data.client.session-inventory.synced', {
    trigger: options.submitTasks ? 'periodic' : 'manual',
    sources: sources.length, sessions: totalSessions, queued, failures: failures.length,
  })
  return result
}

type IncrementalInventory = LocalSessionsResult & { scanCursor?: string }

export function nativeCaptureDue(updatedAt: number | undefined, pendingSince: number | undefined, now: number): boolean {
  return (updatedAt !== undefined && now - updatedAt >= 5 * 60_000)
    || (pendingSince !== undefined && now - pendingSince >= SESSION_INVENTORY_SYNC_INTERVAL_MS)
}

async function scanAgentChanges(
  deps: SessionInventorySyncDeps, call: ManagedCall, source: SessionSource, access: Access, saved?: IncrementalInventory,
): Promise<IncrementalInventory> {
  const page = await deps.inventory.page(call, source.key, access.identity, MAX_LOCAL_SESSIONS, saved?.scanCursor, true)
  if (page.source?.key !== source.key) throw new Error('Agent 会话来源与请求不一致')
  const known = new Map(saved?.sessions.map(row => [row.sessionId, row]))
  const changes = page.sessions.filter(row => {
    const old = known.get(row.sessionId)
    return !old || row.sourceWatermark !== old.sourceWatermark || row.contentHash !== old.contentHash || old.sync === 'unknown' || (old.sync !== 'in-sync' && !!row.contentHash)
  })
  const verification = changes.length ? await verifyRows(deps, call, changes, source.agentTool, {
    storageKey: source.storageKey, access,
  }) : undefined
  for (const row of verification?.sessions ?? []) known.set(row.sessionId, row)
  const sessions = [...known.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const complete = saved?.complete === true || !page.nextCursor
  return {
    ...page, sessions, nextCursor: undefined, scanCursor: page.nextCursor, complete,
    progress: { total: sessions.length, delivered: sessions.length }, verification: verification?.verification ?? page.verification,
  }
}

export async function publishAgentText(
  bridge: DomainSessionBridge,
  call: ManagedCall,
  identity: NonNullable<Access['identity']>,
  source: SessionSource,
  target: AgentTarget,
  rows: ManagedSessionRow[],
  deadline?: number,
) {
  const { owner, supportsCaptureText } = target.adapter
  const sessions = rows.map((row): ExtractedDomainBridgeSession => {
    const sessionId = row.sessionId
    if (!row.sourceWatermark) throw new Error('未取得会话源版本')
    return {
      sessionId, sourceKey: source.key, tool: source.agentTool, nativeOwner: owner,
      title: row.excerpt, cwd: row.workingDirectory, turns: [], watermark: row.sourceWatermark, contentHash: row.sourceWatermark,
      readText: async cursor => {
        if (!supportsCaptureText) throw new Error('当前 Agent 不支持读取问答')
        return await call('agent-management', {
          action: 'session.capture.text', owner, sessionId, ...(cursor ? { cursor } : {}),
        }) as SessionCaptureTextResult
      },
    }
  })
  return await bridge.bridgeExtractedSessions({ call, identity, sessions, deadline })
}
