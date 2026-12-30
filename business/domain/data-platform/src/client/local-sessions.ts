// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { agentSessionKey } from './session-source.js'
import { AgentInventory } from './agent-inventory.js'
import type { SyncRunner } from './sync-runner.js'
import type { LocalInventorySyncResult, LocalSessionsResult, ManagedSessionRow, SessionSource, OpenFolderResult, LocalSyncResult, SessionSyncRow, TaskCategory, UnitChannel } from '../contract.js'
import { LOCAL_SESSIONS_CACHE_EMPTY_REASON, MAX_LOCAL_SESSIONS } from '../contract.js'
import { spawn } from 'node:child_process'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  LOCAL_SESSIONS_VERIFY_PENDING_REASON,
  MAX_FLUSH_BUDGET_MS, MAX_LOCAL_SYNC_BATCH,
  type DataPlatformCommand,
} from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import {
  CONSENT_GATE_ERRORS, DEFAULT_FLUSH_BUDGET_MS, SERVER_COMPONENT_ID, SESSION_CAPTURE_STAGE, SESSION_REGISTER_STAGE,
  type DrainQueueResult, type LaneReport,
} from './client-runtime.js'
import { listLocalSessions, type LocalSessionPage, type resolveIcodeLayout } from './inventory.js'
import type { LocalSessionsCache } from './local-cache.js'
import { projectSessionSync, taskSubject, unverifiedSessions } from './session-inventory-sync.js'
import { ICODE_CACHE_KEY, inventoryAccess, SessionInventoryCache } from './session-inventory-cache.js'
import { listSessionDirectories, locateSessionDirectory, sessionDirectoryCandidates, shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import type { SharedSessionClient } from './shared-session/client.js'
import type { ExternalBoundary } from './source.js'
import { unitIdFor, type LocalStore, type StoreLogger } from './store.js'
import { taskIdFor, type SubmitTaskRequest, type TaskQueue } from './task-queue.js'
import type { Transport } from './transport.js'


export interface LocalOperationsDeps {
  syncAgent?: SyncRunner['syncAgent']
  syncInventory?: (callPlugin: CallClientPlugin | undefined, options?: { submitTasks?: boolean; source?: string }) => Promise<LocalInventorySyncResult>
  store: LocalStore
  tasks: TaskQueue
  transport: Transport
  boundary: ExternalBoundary
  sharedSessions: SharedSessionClient
  localCache: LocalSessionsCache
  cache?: SessionInventoryCache
  inventory?: AgentInventory
  logger: StoreLogger
  backgroundCall: ManagedCall | undefined
  resolveLayout(root: string | undefined): ReturnType<typeof resolveIcodeLayout>
  admitTask(request: SubmitTaskRequest): Promise<{ outcome: 'queued'; replaced: boolean } | { outcome: 'rejected'; code: string; reason: string }>
  wakeRunner(category: TaskCategory): Promise<void>
  serializedDrain<T>(work: () => Promise<T>): Promise<T>
  runReadyTasks(channel: ManagedCall | undefined, budgetMs: number): Promise<LaneReport>
  drainQueue(channel: ManagedCall | undefined, deadline: number, unitChannel?: UnitChannel): Promise<DrainQueueResult>
}

export interface LocalOperations {
  clearSources(): void
  localSources(call: ManagedCall | undefined, cached?: boolean): Promise<SessionSource[]>
  localSessions(command: Extract<DataPlatformCommand, { action: 'local.sessions' }>, callPlugin: CallClientPlugin | undefined): Promise<LocalSessionsResult>
  localSync(command: Extract<DataPlatformCommand, { action: 'local.sync' }>, callPlugin: CallClientPlugin | undefined): Promise<LocalSyncResult>
  syncInventory(command: Extract<DataPlatformCommand, { action: 'local.inventory.sync' }>, callPlugin: CallClientPlugin | undefined): Promise<LocalInventorySyncResult>
  openSessionFolder(command: Extract<DataPlatformCommand, { action: 'local.openFolder' }>): Promise<OpenFolderResult>
}

export function createLocalOperations(deps: LocalOperationsDeps): LocalOperations {
  const {
    store, tasks, transport, boundary, sharedSessions, localCache, logger,
    backgroundCall, resolveLayout, admitTask, wakeRunner, serializedDrain, runReadyTasks, drainQueue,
  } = deps
  const cache = deps.cache ?? new SessionInventoryCache(store.dataDir)

  const inventory = deps.inventory ?? new AgentInventory(store.dataDir, () => store.collectionConfig().codexSessionsRoot)
  const channel = (call: ManagedCall | undefined): ManagedCall => {
    if (!call) throw new Error('Agent 管理通道不可用')
    return call
  }

  const listIcode = async (
    command: Extract<DataPlatformCommand, { action: 'local.sessions' }>,
  ): Promise<LocalSessionsResult> => {
    const layout = await resolveLayout(command.root)
    const limit = command.limit ?? MAX_LOCAL_SESSIONS
    const usable = layout.sessionsRoot !== undefined && layout.rootError === undefined
    let page: LocalSessionPage = { sessions: [], failures: [], complete: true, progress: { delivered: 0, total: 0 }, entries: [], reused: 0 }
    let cached = false
    let readAt = new Date().toISOString()
    if (usable) {
      const snapshot = await localCache.page({
        sessionsRoot: layout.sessionsRoot!, limit,
        ...(command.after === undefined ? {} : { after: command.after }),
        mode: command.refresh === true ? 'refresh' : 'prefer',
      })
      page = snapshot.page
      cached = snapshot.cached
      readAt = snapshot.readAt
    }
    const uploadTasks = page.sessions.length === 0 ? undefined : await tasks.sessionUploadTasks(layout.sessionsRoot!)
    const rows = page.sessions.map(row => {
      const uploadTask = uploadTasks?.get(row.sessionId)
      return uploadTask === undefined ? row : { ...row, uploadTask }
    })
    const base: LocalSessionsResult = {
      ...(layout.sessionsRoot === undefined ? {} : { sessionsRoot: layout.sessionsRoot }),
      ...(layout.rootSource === undefined ? {} : { rootSource: layout.rootSource }),
      ...(layout.rootError === undefined ? {} : { rootError: layout.rootError }),
      probed: layout.probed,
      sessions: [],
      failures: page.failures,
      complete: page.complete,
      ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      progress: page.progress,
      scannedAt: readAt,
      ...(cached ? { cached: true } : {}),
      verification: { state: 'ready' },
    }
    return { ...base, sessions: rows.map(row => ({ ...row, sync: 'unknown' })) }
  }

  const visibleSnapshot = async (call: ManagedCall | undefined) => {
    const snapshot = cache.read()
    if (!snapshot) return undefined
    const access = await inventoryAccess(boundary, call)
    return snapshot.scope === access.scope ? snapshot : undefined
  }

  const cachedPage = async (command: Extract<DataPlatformCommand, { action: 'local.sessions' }>, call: ManagedCall | undefined): Promise<LocalSessionsResult> => {
    const key = command.sourceKey ?? ICODE_CACHE_KEY
    const snapshot = await visibleSnapshot(call)
    const entry = snapshot && Object.hasOwn(snapshot.entries, key) ? snapshot.entries[key] : undefined
    if (entry === undefined) {
      if (command.sourceKey !== undefined) throw new Error('所选 Agent 实例已不可用，请刷新清单')
      const empty: LocalSessionsResult = {
        probed: [], sessions: [], failures: [], complete: true, progress: { delivered: 0, total: 0 },
        scannedAt: cache.syncedAt() ?? new Date().toISOString(),
        verification: { state: 'unavailable', reason: LOCAL_SESSIONS_CACHE_EMPTY_REASON },
      }
      return empty
    }
    const limit = command.limit ?? MAX_LOCAL_SESSIONS
    const prefix = `${entry.scannedAt}:${key}:`
    if (command.cursor !== undefined && !command.cursor.startsWith(prefix)) throw new Error('会话缓存已更新，请重新读取')
    const offset = command.cursor === undefined ? 0 : Number(command.cursor.slice(prefix.length))
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.sessions.length) throw new Error('会话缓存游标无效')
    const all = entry.sessions
    const slice = structuredClone(all.slice(offset, offset + limit))
    for (const row of slice) {
      const task = tasks.cachedSessionTask(taskSubject(entry.source, row.sessionId), entry.sessionsRoot)
      if (task) row.uploadTask = task
      else if (entry.source && row.contentHash) {
        const unit = store.unit(unitIdFor(agentSessionKey(entry.source.storageKey, row.sessionId, 0, row.contentHash)))
        if (unit && unit.state !== 'acknowledged') row.uploadTask = {
          state: unit.state === 'prepared' ? 'queued' : unit.state === 'sending' ? 'running' : 'failed',
          ...(unit.lastError ? { reason: unit.lastError } : {}),
        }
      }
    }
    const nextCursor = offset + slice.length < all.length ? prefix + String(offset + slice.length) : undefined
    const page: LocalSessionsResult = {
      ...entry,
      sessions: slice,
      complete: entry.complete && nextCursor === undefined,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      progress: { delivered: offset + slice.length, total: all.length },
      cached: true,
    }
    delete page.cursor
    return page
  }

  const localSessions: LocalOperations['localSessions'] = async (command, callPlugin) => {
    if (command.cached === true) return await cachedPage(command, callPlugin)
    const auth = command.verify === false ? undefined : await boundary.auth(callPlugin)
    const identity = command.sourceKey && auth?.state === 'ready'
      ? checkedClientRequestIdentity(await channel(callPlugin)('account-access', { action: 'request-identity' }))
      : undefined
    const base = command.sourceKey
      ? command.inspectId
        ? await inventory.inspect(channel(callPlugin), command.sourceKey, command.inspectId, logger)
        : await inventory.page(channel(callPlugin), command.sourceKey, identity, command.limit ?? MAX_LOCAL_SESSIONS, command.cursor, command.refresh)
      : await listIcode(command)
    const rows = base.sessions.map((row): ManagedSessionRow => {
      if (!base.source || !row.contentHash) return row
      const unit = store.unit(unitIdFor(agentSessionKey(base.source.storageKey, row.sessionId, 0, row.contentHash)))
      if (!unit || unit.state === 'acknowledged') return row
      return { ...row, uploadTask: {
        state: unit.state === 'prepared' ? 'queued' : unit.state === 'sending' ? 'running' : 'failed',
        ...(unit.lastError ? { reason: unit.lastError } : {}),
      } }
    })
    const agentTool = base.source?.agentTool ?? 'icode'
    if (!auth) {
      return {
        ...base,
        sessions: rows.map(row => ({ ...row, sync: 'unknown' as const })),
        verification: { state: 'unavailable', reason: LOCAL_SESSIONS_VERIFY_PENDING_REASON },
      }
    }
    if (auth.state !== 'ready') {
      const reason = auth.detail ?? `身份状态为 ${auth.state}`
      return {
        ...base,
        sessions: unverifiedSessions(rows, reason),
        verification: { state: 'unavailable', reason },
      }
    }
    if (!rows.length) return base
    let remote: Map<string, SessionSyncRow>
    try {
      const verified = await transport.verifySessions(callPlugin, rows.map(row => ({
        sessionId: row.sessionId, agentTool,
        ...(base.source ? { storageKey: base.source.storageKey } : {}),
        ...(row.contentHash ? { contentHash: row.contentHash } : {}),
      })), identity)
      remote = new Map(verified.items.map(item => [item.sessionId, item]))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn('data.client.local.verify-failed', { reason })
      return {
        ...base,
        sessions: unverifiedSessions(rows, reason),
        verification: { state: 'unavailable', reason },
      }
    }
    const sessions = projectSessionSync(rows, remote, agentTool, base.source !== undefined)
    return { ...base, sessions, verification: { state: 'ready' } }
  }

  const localSync = async (
    command: Extract<DataPlatformCommand, { action: 'local.sync' }>,
    callPlugin: CallClientPlugin | undefined,
  ): Promise<LocalSyncResult> => {
    const budgetMs = Math.min(command.budgetMs ?? DEFAULT_FLUSH_BUDGET_MS, MAX_FLUSH_BUDGET_MS)
    const pendingUnits = () => { const counts = store.counts(); return counts.prepared + counts.sending }
    const blocked = (reason: string, blockedBy: string): LocalSyncResult => {
      store.recordError(reason)
      return { outcome: 'blocked', attempted: [], synced: [], missing: [], failed: [], remaining: 0, pendingUnits: pendingUnits(), lastError: reason, blockedBy }
    }
    const local = store.state()
    if (local.storage === 'corrupt') return blocked(`本地队列损坏，拒绝同步：${local.corruption ?? '原因未知'}`, 'storage')
    if (!store.consentState().enabled) return blocked(CONSENT_GATE_ERRORS[1], 'consent')
    const auth = await boundary.auth(callPlugin)
    if (auth.state !== 'ready') return blocked(auth.detail ?? `身份状态为 ${auth.state}`, 'account-access')
    if (command.sourceKey) {
      const call = channel(callPlugin)
      const { source } = await inventory.resolve(call, command.sourceKey)
      if (!source.canSync || !deps.syncAgent) return blocked('此 Agent 不支持会话上报', 'collection')
      const attempted = [...new Set(command.sessionIds)]
      if (!attempted.length || attempted.length > 64) throw new Error('每次请选择 1 至 64 个会话')
      if (command.background && backgroundCall) {
        const { scope: inventoryScope } = await inventoryAccess(boundary, call)
        for (const sessionId of attempted) {
          const receipt = await admitTask({
            category: 'session', subject: taskSubject(source, sessionId), source: command.source === 'auto' ? '页面自动补同步' : '手动上报',
            stage: SESSION_CAPTURE_STAGE, waitForCapacity: true,
            checkpoint: {
              stage: SESSION_CAPTURE_STAGE, cursor: '',
              payload: { inventoryScope, sourceKey: source.key, agentTool: source.agentTool, sessionId, layer: command.layer },
            },
          })
          if (receipt.outcome === 'rejected') return blocked(receipt.reason, receipt.code)
        }
        inventory.invalidate(command.sourceKey)
        await wakeRunner('session')
        return { outcome: 'partial', attempted, queued: attempted, synced: [], missing: [], failed: [], remaining: attempted.length, pendingUnits: pendingUnits() }
      }
      try {
        const queued = await deps.syncAgent(call, source.key, attempted, budgetMs, command.layer)
        const missing = attempted.filter(id => !queued.includes(id))
        if (command.layer === 'text') return { outcome: missing.length ? 'partial' : 'uploaded', attempted, missing, synced: queued, failed: [], remaining: 0, pendingUnits: pendingUnits() }
        return { outcome: 'partial', attempted, queued, missing, synced: [], failed: [], remaining: queued.length, pendingUnits: pendingUnits() }
      } finally {
        inventory.invalidate(command.sourceKey)
      }
    }
    const layout = await resolveLayout(command.root)
    if (layout.sessionsRoot === undefined || layout.rootError !== undefined) {
      return blocked(layout.rootError ?? '未检测到本地 session 存储：请先检测或配置 iCode 会话根', 'collection')
    }
    const { scope: inventoryScope } = await inventoryAccess(boundary, callPlugin)
    const directories = new Set(await listSessionDirectories(layout.sessionsRoot))
    const isKnown = (sessionId: string): boolean => directories.has(sessionId) || directories.has(shortSessionDirectory(sessionId))
    const head = command.sessionIds === undefined ? await listLocalSessions(layout.sessionsRoot, { limit: MAX_LOCAL_SYNC_BATCH }) : undefined
    const requested = command.sessionIds ?? head!.sessions.map(row => row.sessionId)
    const missing = requested.filter(id => !isKnown(id))
    const targets = requested.filter(id => isKnown(id))
    if (command.background && backgroundCall && targets.length) {
      for (const subject of targets) {
        const receipt = await admitTask({ category: 'session', subject, source: command.source === 'auto' ? '页面自动补同步' : '手动上报',
          stage: SESSION_REGISTER_STAGE, waitForCapacity: true,
          checkpoint: { stage: SESSION_REGISTER_STAGE, cursor: '', payload: { sessionsRoot: layout.sessionsRoot, inventoryScope, layer: command.layer } } })
        if (receipt.outcome === 'rejected') return blocked(receipt.reason, receipt.code)
      }
      await wakeRunner('session')
      return { outcome: 'partial', attempted: targets, queued: targets, synced: [], failed: [], missing, remaining: targets.length, pendingUnits: pendingUnits() }
    }
    const batch = targets.slice(0, MAX_LOCAL_SYNC_BATCH)
    const remaining = head === undefined ? targets.length - batch.length : Math.max(0, head.progress.total - batch.length)
    if (!batch.length) {
      return { outcome: 'nothing-pending', attempted: [], synced: [], missing, failed: [], remaining, pendingUnits: pendingUnits() }
    }
    const rejected = new Map<string, string>()
    const { synced, drained, collected } = await serializedDrain(async () => {
      for (const sessionId of batch) {
        const receipt = await admitTask({ category: 'session', subject: sessionId, source: '手动上报', stage: SESSION_REGISTER_STAGE, waitForCapacity: true,
          checkpoint: { stage: SESSION_REGISTER_STAGE, cursor: '', payload: { sessionsRoot: layout.sessionsRoot, inventoryScope, layer: command.layer } } })
        if (receipt.outcome === 'rejected') rejected.set(sessionId, receipt.reason)
      }
      const slice = await runReadyTasks(callPlugin, budgetMs)
      if (callPlugin) await sharedSessions.call({ action: 'shared-session.drain' }, callPlugin)
      const drained = await drainQueue(callPlugin, Date.now() + budgetMs)
      const synced: string[] = []
      for (const completed of slice.completedSessions) {
        const { sessionId } = completed
        if (!batch.includes(sessionId) || rejected.has(sessionId)) continue
        if ('textSynced' in completed) {
          synced.push(sessionId)
          continue
        }
        const { unitId, noop } = completed
        const unit = store.unit(unitId)
        if (unit?.state === 'acknowledged' || (unit === undefined && noop === true)) synced.push(sessionId)
        else if (unit && ['failed', 'conflict', 'dropped'].includes(unit.state)) rejected.set(sessionId, unit.lastError ?? unit.state)
      }
      for (const id of batch) {
        const task = await tasks.readTask('session', taskIdFor('session', id))
        if (task?.state === 'failed') rejected.set(id, task.lastFailure ?? '会话采集失败')
      }
      const collected = await store.collect()
      return { synced, drained, collected }
    })
    const queued = batch.filter(id => !rejected.has(id) && !synced.includes(id))
    const failed = [...rejected].map(([sessionId, reason]) => ({ sessionId, reason }))
    const outcome: LocalSyncResult['outcome'] = drained.blockedBy !== undefined
      ? (drained.blockedBy === SERVER_COMPONENT_ID || drained.blockedBy === 'obs-endpoint' ? 'unavailable' : 'blocked')
      : synced.length === batch.length ? 'uploaded'
        : 'partial'
    const finalError = drained.lastError
      ?? (!synced.length && !drained.backoff && store.state().backoff === undefined && pendingUnits() > 0
        ? '上行无进展：预算耗尽或通道不可用（本轮没有任何单元被服务端确认，队列中仍有待上报单元）'
        : undefined)
    if (synced.length) store.recordSuccess(new Date().toISOString())
    else if (finalError) store.recordError(finalError, drained.backoff)
    logger.info('data.client.local.sync', { outcome, attempted: batch.length, synced: synced.length, failed: failed.length, remaining: remaining + queued.length, collected: collected.units })
    return {
      outcome, attempted: batch, synced, queued, missing, failed, remaining: remaining + queued.length, pendingUnits: pendingUnits(),
      ...(finalError === undefined ? {} : { lastError: finalError }),
      ...(drained.blockedBy === undefined ? {} : { blockedBy: drained.blockedBy }),
    }
  }

  const openSessionFolder = async (command: Extract<DataPlatformCommand, { action: 'local.openFolder' }>): Promise<OpenFolderResult> => {
    const layout = await resolveLayout(command.root)
    if (layout.sessionsRoot === undefined || layout.rootError !== undefined) {
      throw new Error(layout.rootError ?? '未检测到本地 session 存储：无法定位会话目录')
    }
    const directory = await locateSessionDirectory(layout.sessionsRoot, command.sessionId)
    if (directory === undefined) {
      const candidates = sessionDirectoryCandidates(layout.sessionsRoot, command.sessionId)
      throw new Error(`会话目录不存在：${candidates.join('、')}（会话可能已被删除，或本地会话根已变化）`)
    }
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open'
    await new Promise<void>((resolveSpawn, reject) => {
      const child = spawn(opener, [directory], { detached: true, stdio: 'ignore', windowsHide: false })
      child.once('error', reject)
      child.once('spawn', () => { child.unref(); resolveSpawn() })
    })
    logger.info('data.client.local.open-folder', { opened: true })
    return { sessionId: command.sessionId, directory }
  }

  const syncInventory: LocalOperations['syncInventory'] = async (_command, callPlugin) => {
    if (!deps.syncInventory) throw new Error('会话缓存同步未装配')
    return await deps.syncInventory(callPlugin, { submitTasks: false, source: '手动刷新' })
  }

  return {
    localSessions, localSync, openSessionFolder,
    syncInventory,
    clearSources: () => inventory.clear(),
    localSources: async (call, cached) => cached === true ? structuredClone((await visibleSnapshot(call))?.sources ?? []) : await inventory.sources(channel(call)),
  }
}
