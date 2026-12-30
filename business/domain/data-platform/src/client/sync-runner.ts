// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { stat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedClientRequestIdentity, type CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginSchedules } from '@icode-teams/plugin-sdk/host'
import {
  backoffMsFor, MAX_EVIDENCE_UNIT_ATTEMPTS, MAX_FLUSH_BUDGET_MS, MAX_LOCAL_SYNC_BATCH, MAX_UNIT_ATTEMPTS, SYNC_BUDGET_MS,
  type DataPlatformCommand, type EnqueueRequest, type FlushResult, type LocalInventorySyncResult, type SyncStatus, type SyncTriggerResult, type TaskCategory, type TaskQueueStatus, type UnitChannel,
} from '../contract.js'
import type { AgentInventory, AgentTarget } from './agent-inventory.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import type { CapturePipeline } from './capture.js'
import {
  BACKGROUND_ACTIVE_INTERVAL_MS, BACKGROUND_BUDGET_MS, BACKGROUND_INTERVAL_MS, BACKGROUND_JITTER_MS, CONSENT_GATE_ERRORS,
  DEFAULT_FLUSH_BUDGET_MS, DRAIN_BATCH, OTHER_SCAN_SIDE_QUESTIONS_STAGE, OTHER_SCAN_STAGE,
  OTHER_WORKSPACE_STAGE, SERVER_COMPONENT_ID, SESSION_CAPTURE_STAGE, SESSION_REGISTER_STAGE, SIDE_QUESTION_SCAN_BATCH,
  SIDE_QUESTION_SCAN_QUEUE_LIMIT, SIDE_QUESTION_SCAN_STAT_BATCH, SIDE_QUESTION_STAGE, emitClientEvent,
  type DrainQueueResult, type LaneReport, type SyncLog,
} from './client-runtime.js'
import { DomainSessionBridge, extractIcodeText, sessionTextStates, textStateKey } from './domain-session-bridge.js'
import { MultiAgentCaptureRunner } from './multi-agent-capture.js'
import { orderSessionStamps, stampSessionDirectories, summarizeSessionCandidate, type resolveIcodeLayout, type SessionDirectoryStamp } from './inventory.js'
import type { LocalSessionsCache } from './local-cache.js'
import { localSourceFile, stagedFileExport } from './shared-session/file-export.js'
import { locateSessionDirectory, locateSessionFile, shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import { inventoryAccess, inventoryScope, type SessionInventoryCache } from './session-inventory-cache.js'
import { SESSION_INVENTORY_SYNC_INTERVAL_MS, syncSessionInventory } from './session-inventory-sync.js'
import { sideQuestionFileChanged } from './side-questions.js'
import type { SharedSessionClient } from './shared-session/client.js'
import type { ExternalBoundary } from './source.js'
import { unitIdFor, type LocalStore, type StoreLogger } from './store.js'
import { TASK_CATEGORIES, taskIdFor, type SliceOutcome, type SubmitTaskRequest, type TaskEnvelope, type TaskQueue } from './task-queue.js'
import type { Transport } from './transport.js'

export const BACKGROUND_DRAIN_SCHEDULE_ID = 'data-platform-background-drain'
export const BACKGROUND_DRAIN_ACTION = 'background.drain'

export interface SyncRunnerDeps {
  ctx: Context
  dataDir: string
  store: LocalStore
  tasks: TaskQueue
  capture: CapturePipeline
  transport: Transport
  boundary: ExternalBoundary
  sharedSessions: SharedSessionClient
  logger: StoreLogger
  backgroundCall: ManagedCall | undefined
  schedules?: ClientPluginSchedules
  sessionCache?: SessionInventoryCache
  localCache?: LocalSessionsCache
  agentInventory?: AgentInventory
  resolveLayout(root: string | undefined): ReturnType<typeof resolveIcodeLayout>
  ensureTurnRepositories(sessionId: string, sessionsRoot: string): Promise<{ registered: number; skipped: number; truncated: number; aborted: boolean }>
  hasProjectBlueprint?: () => boolean
  hasSessionManagement?: () => boolean
  wakeSharedSessions?(): void
}

export interface SyncRunner {
  syncAgent(call: ManagedCall, sourceKey: string, ids: string[], budgetMs: number, layer?: 'native' | 'text'): Promise<string[]>
  syncInventory(callPlugin: CallClientPlugin | undefined, options?: { submitTasks?: boolean; source?: string; minute?: boolean; onlyIcode?: boolean }): Promise<LocalInventorySyncResult>
  admitTask(request: SubmitTaskRequest): Promise<{ outcome: 'queued'; replaced: boolean } | { outcome: 'rejected'; code: string; reason: string }>
  wakeRunner(category: TaskCategory): Promise<void>
  serializedDrain<T>(work: () => Promise<T>): Promise<T>
  drainQueue(channel: ManagedCall | undefined, deadline: number, unitChannel?: UnitChannel): Promise<DrainQueueResult>
  runReadyTasks(channel: ManagedCall | undefined, budgetMs: number): Promise<LaneReport>
  flush(command: Extract<DataPlatformCommand, { action: 'flush' }>, callPlugin: CallClientPlugin | undefined): Promise<FlushResult>
  syncTrigger(command: Extract<DataPlatformCommand, { action: 'sync.trigger' }>, callPlugin: CallClientPlugin | undefined): Promise<SyncTriggerResult>
  syncStatus(projection: TaskQueueStatus): Promise<SyncStatus>
  lastSyncReplaced(): boolean
  invalidateSourcesCache(): void
  runBackgroundRound(): Promise<void>
  onConsentChanged(enabled: boolean): Promise<void>
  isStopping(): boolean
  startBackgroundLoop(ctx: Context): void
}

export function createSyncRunner(deps: SyncRunnerDeps): SyncRunner {
  const {
    ctx, dataDir, store, tasks, capture, transport, boundary, sharedSessions, logger,
    backgroundCall, schedules, resolveLayout, ensureTurnRepositories, wakeSharedSessions,
  } = deps

  let backgroundStopping = false
  const backgroundScheduled = backgroundCall !== undefined
  const domainBridge = new DomainSessionBridge({
    dataDir,
    logger,
    consent: () => !backgroundStopping && store.consentState().enabled,
    hasProjectBlueprint: deps.hasProjectBlueprint,
    hasSessionManagement: deps.hasSessionManagement,
  })
  const multiAgentCapture = new MultiAgentCaptureRunner({
    dataDir,
    capture,
    logger,
    consent: () => !backgroundStopping && store.consentState().enabled,
  })
  const invalidateSourcesCache = () => multiAgentCapture.invalidateSourcesCache()
  const syncLog: SyncLog = {}
  let lastSyncReplacedValue = false

  let backgroundTimer: ReturnType<typeof setTimeout> | undefined
  let backgroundRoundRunning = false
  let backgroundScheduledIdle = false
  let lastPassiveScanAt = 0
  let lastTextScanAt = 0
  let lastInventorySyncAt = (() => {
    const value = deps.sessionCache?.periodicAt()
    const parsed = value === undefined ? undefined : Date.parse(value)
    return parsed !== undefined && Number.isFinite(parsed) ? parsed : 0
  })()
  let periodicRound: Promise<void> | undefined
  let inventorySyncPromise: Promise<void> | undefined

  const admitTask = async (request: SubmitTaskRequest): Promise<{ outcome: 'queued'; replaced: boolean } | { outcome: 'rejected'; code: string; reason: string }> => {
    const result = await tasks.submit(request)
    if (result.outcome === 'rejected') {
      logger.warn('data.tasks.rejected', { code: result.code, category: request.category, reason: result.reason })
      return { outcome: 'rejected', code: result.code, reason: result.reason }
    }
    logger.info('data.tasks.admitted', { category: request.category, replaced: result.replaced })
    return { outcome: 'queued', replaced: result.replaced }
  }

  let nativeChange = 0
  let verifiedNativeChange = 0
  const syncInventory: SyncRunner['syncInventory'] = async (callPlugin, options) => {
    if (deps.sessionCache === undefined || deps.localCache === undefined || deps.agentInventory === undefined) {
      throw new Error('会话缓存同步未配置')
    }
    const observed = nativeChange
    const result = await syncSessionInventory({
      bridge: domainBridge,
      pendingBridges: identity => domainBridge.pendingExtracted(identity),
      cache: deps.sessionCache,
      localCache: deps.localCache,
      inventory: deps.agentInventory,
      store, tasks, transport, boundary, capture, resolveLayout, admitTask, logger,
    }, {
      call: callPlugin,
      submitTasks: options?.submitTasks === true, minute: options?.minute,
      recheckIcode: verifiedNativeChange !== observed, onlyIcode: options?.onlyIcode,
      ...(options?.source === undefined ? {} : { source: options.source }),
    })
    if (result.nativeVerification) verifiedNativeChange = observed
    return result
  }

  const pendingTaskCount = async (): Promise<number> => {
    const projection = await tasks.status()
    return TASK_CATEGORIES
      .reduce((sum, category) => sum + projection.categories[category].queued + projection.categories[category].running + projection.categories[category].blocked + (projection.categories[category].waiting ?? 0), 0)
  }

  const runnableTaskCount = async (): Promise<number> => {
    const projection = await tasks.status()
    return TASK_CATEGORIES
      .reduce((sum, category) => sum + projection.categories[category].queued + projection.categories[category].running + (projection.categories[category].waiting ?? 0), 0)
  }

  const activeSessionTaskCount = async (): Promise<number> => {
    const session = (await tasks.status()).categories.session
    return session.queued + session.running + session.blocked + (session.waiting ?? 0)
  }

  interface SessionProjection {
    sessionId: string
    directory?: string
    contentHash?: string
    source?: { mtimeMs: number; size: number }
  }

  const projectionsByDirectory = (projections: readonly SessionProjection[]): Map<string, SessionProjection> => {
    const byDirectory = new Map<string, SessionProjection>()
    for (const projection of projections) {
      if (projection.directory !== undefined) byDirectory.set(projection.directory, projection)
      byDirectory.set(projection.sessionId, projection)
      byDirectory.set(shortSessionDirectory(projection.sessionId), projection)
    }
    return byDirectory
  }

  let scanSnapshotCache: {
    admittedSeq: number
    sessionsRoot: string
    byDirectory: Map<string, SessionProjection>
    stamps: SessionDirectoryStamp[]
  } | undefined
  const scanSnapshot = async (task: TaskEnvelope, sessionsRoot: string) => {
    if (scanSnapshotCache?.admittedSeq !== task.admittedSeq || scanSnapshotCache.sessionsRoot !== sessionsRoot) {
      const [projections, stamps] = await Promise.all([
        capture.sessionProjections(),
        stampSessionDirectories(sessionsRoot),
      ])
      scanSnapshotCache = {
        admittedSeq: task.admittedSeq,
        sessionsRoot,
        byDirectory: projectionsByDirectory(projections),
        stamps,
      }
    }
    return scanSnapshotCache
  }

  const manualRounds = new Map<boolean, Promise<FlushResult>>()
  let scanStarted = false

  const syncStatus = async (projection: TaskQueueStatus): Promise<SyncStatus> => {
    const pending = TASK_CATEGORIES
      .reduce((sum, category) => sum + projection.categories[category].queued + projection.categories[category].running + projection.categories[category].blocked + (projection.categories[category].waiting ?? 0), 0)
    return {
      running: manualRounds.size > 0 || projection.categories.session.running > 0 || store.counts().sending > 0,
      pendingSessions: pending,
      pendingTasks: pending,
      ...(syncLog.lastTriggerAt === undefined ? {} : { lastTriggerAt: syncLog.lastTriggerAt }),
      ...(syncLog.lastTriggerSource === undefined ? {} : { lastTriggerSource: syncLog.lastTriggerSource }),
      ...(syncLog.lastSyncedAt === undefined ? {} : { lastSyncedAt: syncLog.lastSyncedAt }),
      ...(syncLog.lastCompleteUploadAt === undefined ? {} : { lastCompleteUploadAt: syncLog.lastCompleteUploadAt }),
    }
  }

  let drainTail: Promise<unknown> = Promise.resolve()
  const serializedDrain = async <T>(work: () => Promise<T>): Promise<T> => {
    const previous = drainTail
    let release!: () => void
    drainTail = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      return await work()
    } finally {
      release()
    }
  }

  const drainQueue = async (channel: ManagedCall | undefined, deadline: number, unitChannel?: UnitChannel): Promise<DrainQueueResult> => {
    let uploaded = 0
    const uploadedUnits: string[] = []
    let lastError: string | undefined
    let blockedBy: string | undefined
    let backoff: { until: string; reason: string; attempt: number } | undefined
    while (Date.now() < deadline) {
      if (!store.consentState().enabled) {
        blockedBy = 'consent'
        lastError = CONSENT_GATE_ERRORS[0]
        break
      }
      const reports = () => sharedSessions.pendingReports()
      const claimed = unitChannel === undefined
        ? [...await store.claim(DRAIN_BATCH, 'evidence'), ...await store.claim(DRAIN_BATCH, 'session', reports)]
        : await store.claim(DRAIN_BATCH, unitChannel, reports)
      if (!store.consentState().enabled) {
        blockedBy = 'consent'
        lastError = CONSENT_GATE_ERRORS[0]
        if (claimed.length) await store.release(claimed.map(unit => unit.unitId), lastError)
        break
      }
      if (!claimed.length) break
      const outcome = await transport.upload(channel, claimed, Math.max(1, deadline - Date.now()))
      if (outcome.acknowledged.length) {
        await store.acknowledge(outcome.acknowledged)
        if (outcome.acknowledged.some(id => store.unit(id)?.kind === 'session')) nativeChange++
        uploaded += outcome.acknowledged.length
        uploadedUnits.push(...outcome.acknowledged)
        emitClientEvent(ctx, 'batch.uploaded', { units: outcome.acknowledged.length })
      }
      if (outcome.retry.length) {
        const reason = outcome.lastError ?? outcome.retry[0].reason
        const due: string[] = []
        const exhausted: string[] = []
        for (const item of outcome.retry) {
          const unit = store.unit(item.unitId)
          const attempts = unit?.attempts ?? 1
          const limit = (unit?.channel ?? 'session') === 'evidence' ? MAX_EVIDENCE_UNIT_ATTEMPTS : MAX_UNIT_ATTEMPTS
          if (attempts >= limit) exhausted.push(item.unitId)
          else due.push(item.unitId)
        }
        if (exhausted.length) {
          const stranded = exhausted.filter(id => store.unit(id)?.kind === 'agent_config').length
          const strandedSideQuestions = exhausted.filter(id => store.unit(id)?.kind === 'side_question').length
          const limit = Math.max(...exhausted.map(id => store.unit(id)?.channel === 'evidence' ? MAX_EVIDENCE_UNIT_ATTEMPTS : MAX_UNIT_ATTEMPTS))
          await store.discard(exhausted, `重试 ${limit} 次仍未成功：${reason}`)
          emitClientEvent(ctx, 'upload.dropped', { units: exhausted.length, reason: 'retry-limit' })
          if (stranded) emitClientEvent(ctx, 'capture.agentConfig.rejected', { units: stranded, reason: 'retry-limit' })
          if (strandedSideQuestions) emitClientEvent(ctx, 'capture.sideQuestion.rejected', { units: strandedSideQuestions, reason: 'retry-limit' })
        }
        if (due.length) {
          const dueByChannel = new Map<UnitChannel, string[]>()
          for (const id of due) {
            const channelOfUnit = store.unit(id)?.channel ?? 'session'
            const ids = dueByChannel.get(channelOfUnit) ?? []
            ids.push(id)
            dueByChannel.set(channelOfUnit, ids)
          }
          let latestUntil = ''
          let latestAttempt = 0
          for (const [channelOfUnit, ids] of dueByChannel) {
            const attempt = Math.max(...ids.map(id => store.unit(id)?.attempts ?? 1))
            const until = new Date(Date.now() + backoffMsFor(attempt, channelOfUnit)).toISOString()
            await store.release(ids, reason, until)
            if (until > latestUntil) {
              latestUntil = until
              latestAttempt = attempt
            }
          }
          backoff = { until: latestUntil, reason, attempt: latestAttempt }
        }
        lastError = reason
        emitClientEvent(ctx, 'upload.retry', { units: outcome.retry.length, reason: outcome.blockedBy ?? outcome.outcome })
      }
      if (outcome.terminal.length) {
        const rejected = outcome.terminal.filter(item => store.unit(item.unitId)?.kind === 'agent_config')
        if (rejected.length) emitClientEvent(ctx, 'capture.agentConfig.rejected', { units: rejected.length, reason: rejected[0]!.state })
        const rejectedSideQuestions = outcome.terminal.filter(item => store.unit(item.unitId)?.kind === 'side_question')
        if (rejectedSideQuestions.length) {
          emitClientEvent(ctx, 'capture.sideQuestion.rejected', { units: rejectedSideQuestions.length, reason: rejectedSideQuestions[0]!.state })
        }
        await store.fail(outcome.terminal.filter(item => item.state === 'failed').map(item => item.unitId), 'failed', outcome.terminal[0].reason)
        await store.fail(outcome.terminal.filter(item => item.state === 'conflict').map(item => item.unitId), 'conflict', outcome.terminal[0].reason)
        lastError = outcome.terminal[0].reason
      }
      if (outcome.outcome === 'blocked' || outcome.outcome === 'unavailable') {
        lastError = outcome.lastError
        blockedBy = outcome.blockedBy
        break
      }
    }
    return {
      uploaded, uploadedUnits,
      ...(lastError === undefined ? {} : { lastError }),
      ...(blockedBy === undefined ? {} : { blockedBy }),
      ...(backoff === undefined ? {} : { backoff }),
    }
  }

  const publishIcode = async (call: ManagedCall, sessionId: string, file: string, bytes: AsyncIterable<Uint8Array>, identity: ReturnType<typeof checkedClientRequestIdentity>, projectId?: string) => {
    const session = await extractIcodeText(bytes, sessionId, file)
    if (projectId) session.boundProjectId = projectId
    const report = await domainBridge.bridgeExtractedSessions({ call, identity, sessions: [session], retryFailed: true })
    nativeChange++
    if (report.failed || report.skippedConsent) throw new Error(report.failures[0]?.reason ?? '会话采集授权已撤销')
  }

  const captureSourceOf = (channel: ManagedCall | undefined, nativeOnly = false) => async (input: Parameters<SharedSessionClient['captureReport']>[0]) => {
    if (!channel) throw new Error('Collection requires the managed account channel')
    const captured = await sharedSessions.captureReport(input, channel)
    if ('index' in captured && !nativeOnly && store.consentState().enabled) {
      try {
        const previous = (await sessionTextStates(store.dataDir, captured.identity))[textStateKey('icode', captured.index.sessionId)]
        if (previous?.version !== undefined && previous.watermark === captured.index.contentHash &&
            previous.outcome !== 'retryable' && previous.outcome !== 'failed-permanent') return captured
        const file = await locateSessionFile(input.sessionsRoot, input.sessionId, input.directory)
        if (!file) throw new Error('会话文件已移除')
        await publishIcode(channel, captured.index.sessionId, file, captured.raw(), captured.identity)
      } catch (error) {
        logger.warn('data.client.icode-text.failed', { sessionId: input.sessionId, reason: String(error) })
      }
    }
    return captured
  }

  const admitCapturedUnits = async (units: EnqueueRequest[]): Promise<{ accepted: number; rejected: number; sideQuestionRejected: number; skipped: number }> => {
    if (!units.length) return { accepted: 0, rejected: 0, sideQuestionRejected: 0, skipped: 0 }
    const { accepted, rejected, skipped } = await store.enqueue(units)
    const deliveredKeys = [...accepted.map(unit => unit.idempotencyKey), ...skipped]
    await capture.confirmDeliveries(deliveredKeys)
    await capture.confirmSideQuestions(deliveredKeys)
    let sideQuestionRejected = 0
    if (rejected.length) {
      const rejectedKeys = rejected.map(item => item.idempotencyKey)
      capture.deferSessionDelivery(rejectedKeys)
      const deferred = await capture.deferAgentConfig(rejectedKeys)
      if (deferred) emitClientEvent(ctx, 'capture.agentConfig.deferred', { sessions: deferred })
      sideQuestionRejected = await capture.deferSideQuestions(rejectedKeys)
      if (sideQuestionRejected) emitClientEvent(ctx, 'capture.sideQuestion.deferred', { units: sideQuestionRejected })
    }
    if (accepted.length > 0) nudgeBackgroundDrain()
    return { accepted: accepted.length, rejected: rejected.length, sideQuestionRejected, skipped: skipped.length }
  }

  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const workers = new Map<string, Promise<LaneReport>>()
  const wakeRequested = new Set<string>()

  const runAgentSessionTask = async (
    task: TaskEnvelope,
    channel: ManagedCall | undefined,
    deadline: number,
    sourceKey: string,
  ): Promise<SliceOutcome> => {
    const started = Date.now()
    if (!store.consentState().enabled) return { outcome: 'blocked', gate: 'gate', blockedBy: 'consent', executedMs: 0 }
    const call = channel ?? backgroundCall
    if (!call) return { outcome: 'blocked', gate: 'gate', blockedBy: 'background-channel', executedMs: 0 }
    if (deps.agentInventory === undefined) {
      return { outcome: 'failed', retriable: false, reason: 'Agent 会话来源不可用', executedMs: 0 }
    }
    let resolved: { source: import('../contract.js').SessionSource; target: AgentTarget }
    try {
      resolved = await deps.agentInventory.resolve(call, sourceKey)
    } catch (error) {
      return {
        outcome: 'failed', retriable: true,
        reason: error instanceof Error ? error.message : String(error),
        executedMs: Date.now() - started,
      }
    }
    const { source, target } = resolved
    if (!source.canSync) return { outcome: 'failed', retriable: false, reason: '此 Agent 不支持会话上报', executedMs: Date.now() - started }
    const sessionId = task.checkpoint.payload.sessionId
    if (typeof sessionId !== 'string' || !sessionId) return { outcome: 'failed', retriable: false, reason: 'Agent 会话任务缺少会话 ID', executedMs: Date.now() - started }
    try {
      const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
      const layer = task.checkpoint.payload.layer === 'native' || task.checkpoint.payload.layer === 'text' ? task.checkpoint.payload.layer : undefined
      let rejected = 0
      let accepted = 0
      const { watermark, updatedAtMs, cwd } = task.checkpoint.payload
      const result = await multiAgentCapture.runPass({
        call, identity, layer,
        ...(typeof watermark === 'string' && typeof updatedAtMs === 'number' ? {
          listed: { items: [{ sessionId, watermark, updatedAtMs, ...(typeof cwd === 'string' ? { cwd } : {}) }] },
        } : {}),
        deadline,
        target: { source: target.adapter, sessionIds: [sessionId] },
        ...(typeof task.checkpoint.payload.bridgeHash === 'string'
          ? { pendingBridges: new Map([[sessionId, task.checkpoint.payload.bridgeHash]]) } : {}),
        admitUnits: async units => {
          const admitted = await admitCapturedUnits(units)
          rejected += admitted.rejected
          accepted += admitted.accepted + admitted.skipped
          return admitted.rejected === 0
        },
      })
      if (result.failures.length) throw new Error(result.failures.map(failure => failure.reason).join('、'))
      if (!result.captured && !result.bridgedSessions.length) throw new Error('未完成目标 Agent 会话采集')
      if (rejected > 0) return { outcome: 'failed', retriable: true, reason: '会话上报单元被拒绝', executedMs: Date.now() - started }
      if (result.captured) wakeSharedSessions?.()
      if (result.bridgedSessions.length) {
        const report = await domainBridge.bridgeExtractedSessions({ call, identity, retryFailed: true, sessions: result.bridgedSessions })
        if (report.failed || report.skippedConsent) throw new Error(report.failures[0]?.reason ?? '会话采集授权已撤销')
      }
      emitClientEvent(ctx, 'capture.completed', { outcome: 'captured', sessions: result.captured, units: accepted, rejected, skipped: result.skipped })
      return { outcome: 'done', executedMs: Date.now() - started }
    } catch (error) {
      return {
        outcome: 'failed', retriable: true,
        reason: error instanceof Error ? error.message : String(error),
        executedMs: Date.now() - started,
      }
    }
  }

  const runSessionTask = async (task: TaskEnvelope, channel: ManagedCall | undefined, deadline: number): Promise<SliceOutcome> => {
    const started = Date.now()
    if (!store.consentState().enabled) return { outcome: 'blocked', gate: 'gate', blockedBy: 'consent', executedMs: 0 }
    const scope = task.checkpoint.payload.inventoryScope
    if (scope && (await inventoryAccess(boundary, channel ?? backgroundCall)).scope !== scope) {
      return { outcome: 'failed', retriable: false, reason: '会话采集账号已变更', executedMs: 0 }
    }
    const agentSourceKey = task.checkpoint.payload.sourceKey
    if (typeof agentSourceKey === 'string') return await runAgentSessionTask(task, channel, deadline, agentSourceKey)
    const suppliedRoot = task.checkpoint.payload.sessionsRoot
    const layout = typeof suppliedRoot === 'string' ? undefined : await resolveLayout(undefined)
    const sessionsRoot = typeof suppliedRoot === 'string' ? suppliedRoot : layout?.rootError ? undefined : layout?.sessionsRoot
    if (sessionsRoot === undefined) return { outcome: 'blocked', gate: 'gate', blockedBy: 'sessionsRoot', executedMs: 0 }
    if (task.checkpoint.payload.layer === 'text') {
      const call = channel ?? backgroundCall
      if (!call) throw new Error('Agent 管理通道不可用')
      const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
      if (scope && inventoryScope(identity) !== scope) throw new Error('会话采集账号已变更')
      const payload = task.checkpoint.payload
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : task.subject
      const file = await locateSessionFile(sessionsRoot, sessionId)
      if (!file) throw new Error('未找到 iCode 会话')
      const local = await localSourceFile(await realpath(file))
      if (payload.file && payload.file !== local.path) throw new Error('项目会话来源已更换')
      const exporter = stagedFileExport(local, () => !backgroundStopping && store.consentState().enabled)
      async function* read() {
        const { handle } = await exporter.open()
        try {
          let offset = 0
          while (offset < local.size) {
            const page = await exporter.read(handle, offset)
            yield page.bytes
            offset += page.bytes.length
          }
        } finally { await exporter.close(handle) }
      }
      await publishIcode(call, sessionId, local.path, read(), identity, typeof payload.projectId === 'string' ? payload.projectId : undefined)
      return { outcome: 'done', executedMs: Date.now() - started, checkpoint: { ...task.checkpoint, payload: { textSynced: true, sessionId } } }
    }
    if (task.checkpoint.stage === SIDE_QUESTION_STAGE) {
      const { directory } = task.checkpoint.payload
      const result = await capture.captureSideQuestions(sessionsRoot, task.subject, typeof directory === 'string' ? directory : undefined)
      if (!store.consentState().enabled) {
        await capture.deferSideQuestions(result.units.map(unit => unit.idempotencyKey))
        return { outcome: 'blocked', gate: 'gate', blockedBy: 'consent', executedMs: Date.now() - started }
      }
      if (result.failure !== undefined) {
        logger.warn('data.client.sideQuestions.failed', { sessionId: task.subject, reason: result.failure })
        return { outcome: 'done', executedMs: Date.now() - started }
      }
      const admitted = await admitCapturedUnits(result.units)
      if (result.units.length) {
        emitClientEvent(ctx, 'capture.sideQuestions.scanned', {
          units: admitted.accepted, deferred: admitted.sideQuestionRejected, skipped: admitted.skipped,
        })
      }
      return { outcome: 'done', executedMs: Date.now() - started }
    }
    if (task.checkpoint.stage !== SESSION_CAPTURE_STAGE) {
      try {
        await ensureTurnRepositories(task.subject, sessionsRoot)
      } catch (error) {
        logger.warn('data.client.repositories.turn-register-failed', { reason: error instanceof Error ? error.message : String(error) })
      }
      return {
        outcome: 'yield', executedMs: Date.now() - started,
        checkpoint: { stage: SESSION_CAPTURE_STAGE, cursor: '', payload: { ...task.checkpoint.payload, sessionsRoot } },
      }
    }
    const directory = await locateSessionDirectory(sessionsRoot, task.subject)
    if (directory) {
      const { size } = await stat(join(directory, 'session.json'))
      deadline = Math.min(deadline, started + Math.min(300_000, Math.max(10_000, 5_000 + Math.ceil(size / (1024 * 1024)) * 1_000)))
    }
    const result = await capture.captureSessionsByIds(sessionsRoot, [task.subject], deadline, captureSourceOf(channel, task.checkpoint.payload.layer === 'native'))
    const admitted = await admitCapturedUnits(result.units)
    emitClientEvent(ctx, 'capture.completed', { outcome: 'captured', sessions: result.captured.length, units: admitted.accepted, rejected: admitted.rejected, skipped: admitted.skipped })
    if (admitted.rejected > admitted.sideQuestionRejected) return { outcome: 'failed', retriable: true, reason: '会话上报单元被拒绝', executedMs: Date.now() - started }
    if (result.captured.includes(task.subject)) {
      const session = result.units.find(unit => unit.kind === 'session' && unit.sessionId === task.subject)
      const noop = session === undefined ? result.noopSessions?.find(item => item.sessionId === task.subject) : undefined
      return {
        outcome: 'done',
        executedMs: Date.now() - started,
        checkpoint: {
          ...task.checkpoint,
          payload: {
            sessionUnitId: session ? unitIdFor(session.idempotencyKey) : noop?.unitId,
            ...(noop !== undefined ? { sessionNoop: true } : {}),
          },
        },
      }
    }
    const failure = result.failures.find(item => item.sessionId === task.subject)?.reason
    if (failure !== undefined) return { outcome: 'failed', retriable: true, reason: failure, executedMs: Date.now() - started }
    if (!store.consentState().enabled) return { outcome: 'blocked', gate: 'gate', blockedBy: 'consent', executedMs: Date.now() - started }
    return {
      outcome: 'yield', executedMs: Date.now() - started,
      checkpoint: { stage: SESSION_CAPTURE_STAGE, cursor: '', payload: { ...task.checkpoint.payload, sessionsRoot } },
    }
  }

  const runOtherTask = async (task: TaskEnvelope, deadline: number): Promise<SliceOutcome> => {
    const started = Date.now()
    if (!store.consentState().enabled) return { outcome: 'blocked', gate: 'gate', blockedBy: 'consent', executedMs: 0 }
    if (task.checkpoint.stage === OTHER_WORKSPACE_STAGE) {
      const separator = task.subject.lastIndexOf(':')
      if (separator <= 0 || separator === task.subject.length - 1) {
        return { outcome: 'failed', retriable: false, reason: `工作区镜像任务的主体无法解析：${task.subject}`, executedMs: 0 }
      }
      const sessionId = task.subject.slice(0, separator)
      const repositoryIdentity = task.subject.slice(separator + 1)
      try {
        const mirrored = await capture.captureWorkspaceFor({ sessionId, repositoryIdentity, deadline })
        const admitted = await admitCapturedUnits([mirrored.unit])
        if (admitted.rejected) throw new Error('工作区采样上报单元被拒绝')
        emitClientEvent(ctx, 'workspace.captured', { units: admitted.accepted, rejected: admitted.rejected, skipped: admitted.skipped })
        return { outcome: 'done', executedMs: Date.now() - started }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        capture.noteWorkspaceFailure({ sessionId, repositoryIdentity, reason })
        return { outcome: 'failed', retriable: false, reason, executedMs: Date.now() - started }
      }
    }
    if (task.checkpoint.stage === 'session-batch') {
      const { sessionIds, sessionsRoot } = task.checkpoint.payload
      if (typeof sessionsRoot !== 'string' || !Array.isArray(sessionIds) || !sessionIds.every(id => typeof id === 'string')) throw new Error('批量会话清单损坏')
      const offset = Number(task.checkpoint.cursor)
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= sessionIds.length) throw new Error('批量会话游标无效')
      const page = sessionIds.slice(offset, offset + MAX_LOCAL_SYNC_BATCH)
      for (const subject of page) {
        const receipt = await admitTask({ category: 'session', subject, source: '批量上报', stage: SESSION_REGISTER_STAGE, waitForCapacity: true,
          checkpoint: { stage: SESSION_REGISTER_STAGE, cursor: '', payload: { sessionsRoot } } })
        if (receipt.outcome === 'rejected') throw new Error(receipt.reason)
      }
      await wakeRunner('session')
      return offset + page.length === sessionIds.length ? { outcome: 'done', executedMs: Date.now() - started }
        : { outcome: 'yield', executedMs: Date.now() - started, checkpoint: { ...task.checkpoint, cursor: String(offset + page.length) } }
    }
    if (task.checkpoint.stage === OTHER_SCAN_SIDE_QUESTIONS_STAGE) {
      const sessionsRoot = store.collectionConfig().sessionsRoot
      if (sessionsRoot === undefined) return { outcome: 'blocked', gate: 'gate', blockedBy: 'sessionsRoot', executedMs: 0 }
      let active = await activeSessionTaskCount()
      if (active >= SIDE_QUESTION_SCAN_QUEUE_LIMIT) {
        scanSnapshotCache = undefined
        return { outcome: 'done', executedMs: Date.now() - started }
      }
      const snapshot = await scanSnapshot(task, sessionsRoot)
      const existingTasks = await tasks.sessionUploadTasks(sessionsRoot)
      let cursor = task.checkpoint.cursor
      let checkedStats = 0
      let checkedChanged = 0
      for (const stamp of snapshot.stamps) {
        if (cursor && stamp.directory <= cursor) continue
        if (checkedChanged >= SIDE_QUESTION_SCAN_BATCH || checkedStats >= SIDE_QUESTION_SCAN_STAT_BATCH || Date.now() >= deadline - 500) {
          return {
            outcome: 'yield', executedMs: Date.now() - started,
            checkpoint: { stage: OTHER_SCAN_SIDE_QUESTIONS_STAGE, cursor, payload: { sessionsRoot } },
          }
        }
        checkedStats += 1
        cursor = stamp.directory
        const projection = snapshot.byDirectory.get(stamp.directory)
        if (projection === undefined || projection.source === undefined || stamp.size === undefined || stamp.mtimeMs === undefined) continue
        if (projection.source.size !== stamp.size || projection.source.mtimeMs !== stamp.mtimeMs) continue
        let changed: boolean
        try {
          changed = await sideQuestionFileChanged(dataDir, projection.sessionId, join(sessionsRoot, stamp.directory))
        } catch (error) {
          logger.warn('data.client.sideQuestions.scan-failed', {
            sessionId: projection.sessionId, reason: error instanceof Error ? error.message : String(error),
          })
          continue
        }
        if (!changed) continue
        checkedChanged += 1
        const existing = existingTasks.get(projection.sessionId)
        if (existing !== undefined && existing.state !== 'failed') continue
        if (active >= SIDE_QUESTION_SCAN_QUEUE_LIMIT) {
          scanSnapshotCache = undefined
          return { outcome: 'done', executedMs: Date.now() - started }
        }
        const receipt = await admitTask({
          category: 'session', subject: projection.sessionId, source: '侧问扫描', stage: SIDE_QUESTION_STAGE, scan: true,
          checkpoint: { stage: SIDE_QUESTION_STAGE, cursor: '', payload: { sessionsRoot, directory: stamp.directory } },
        })
        if (receipt.outcome === 'rejected' && receipt.code === 'queue_full') {
          scanSnapshotCache = undefined
          return { outcome: 'done', executedMs: Date.now() - started }
        }
        if (receipt.outcome === 'rejected') throw new Error(receipt.reason)
        existingTasks.set(projection.sessionId, { state: 'queued' })
        active += 1
      }
      scanSnapshotCache = undefined
      return { outcome: 'done', executedMs: Date.now() - started }
    }
    if (task.checkpoint.stage !== OTHER_SCAN_STAGE) {
      return { outcome: 'failed', retriable: false, reason: `未知的其他任务阶段：${task.checkpoint.stage}`, executedMs: 0 }
    }
    const sessionsRoot = store.collectionConfig().sessionsRoot
    if (sessionsRoot === undefined) return { outcome: 'blocked', gate: 'gate', blockedBy: 'sessionsRoot', executedMs: 0 }
    const { directory, updatedMs, autoCollectSinceMs: rawBaseline } = task.checkpoint.payload
    const after = typeof directory === 'string' && typeof updatedMs === 'number' ? { directory, updatedMs } : undefined
    const autoCollectSinceMs = typeof rawBaseline === 'number' && Number.isFinite(rawBaseline) ? rawBaseline : undefined
    const snapshot = await scanSnapshot(task, sessionsRoot)
    const ordered = orderSessionStamps(sessionsRoot, snapshot.stamps, after)
    const failures = [...ordered.failures]
    const existingTasks = await tasks.sessionUploadTasks(sessionsRoot)
    const hasAgentConfigRoot = await capture.hasAgentConfigRoot()
    const MAX_SCAN_READ_BYTES = 256 * 1024 * 1024
    let acceptedThrough = task.checkpoint
    let lastCursor = task.checkpoint
    let processed = 0
    let admittedCount = 0
    let readBytes = 0
    for (let index = ordered.startIndex; index < ordered.candidates.length; index += 1) {
      const candidate = ordered.candidates[index]!
      if (processed > 0 && (admittedCount >= MAX_LOCAL_SYNC_BATCH || readBytes >= MAX_SCAN_READ_BYTES || Date.now() >= deadline - 500)) {
        if (failures.length) {
          scanSnapshotCache = undefined
          throw new Error(failures[0]!.reason)
        }
        return { outcome: 'yield', executedMs: Date.now() - started, checkpoint: lastCursor }
      }
      const candidateCursor = {
        stage: OTHER_SCAN_STAGE,
        cursor: candidate.directory,
        payload: {
          directory: candidate.directory,
          updatedMs: candidate.updatedMs,
          ...(autoCollectSinceMs === undefined ? {} : { autoCollectSinceMs }),
        },
      }
      const projection = snapshot.byDirectory.get(candidate.directory)
      if (autoCollectSinceMs !== undefined && projection === undefined && candidate.updatedMs <= autoCollectSinceMs) {
        processed += 1
        lastCursor = candidateCursor
        acceptedThrough = candidateCursor
        continue
      }
      const statUnchanged = projection !== undefined
        && projection.contentHash !== undefined
        && projection.source !== undefined
        && projection.source.size === candidate.size
        && projection.source.mtimeMs === candidate.mtimeMs
      if (statUnchanged) {
        const sessionId = projection.sessionId
        const existing = existingTasks.get(sessionId)
        if (existing !== undefined && existing.state !== 'failed') {
          processed += 1
          lastCursor = candidateCursor
          acceptedThrough = candidateCursor
          continue
        }
        const scanState = await capture.sessionScanState(sessionId)
        const delivered = scanState?.deliveredContentHash === projection.contentHash
        const pendingAgentConfig = hasAgentConfigRoot && scanState?.agentConfigSettled !== true
        if (delivered && existing === undefined && !pendingAgentConfig) {
          processed += 1
          lastCursor = candidateCursor
          acceptedThrough = candidateCursor
          continue
        }
        const result = await admitTask({ category: 'session', subject: sessionId, source: '增量扫描', stage: SESSION_REGISTER_STAGE, scan: true,
          checkpoint: { stage: SESSION_REGISTER_STAGE, cursor: '', payload: { sessionsRoot } } })
        if (result.outcome === 'rejected' && result.code === 'queue_full') {
          return { outcome: 'yield', executedMs: Date.now() - started, checkpoint: acceptedThrough }
        }
        if (result.outcome === 'rejected') throw new Error(result.reason)
        existingTasks.set(sessionId, { state: 'queued' })
        admittedCount += 1
        processed += 1
        lastCursor = candidateCursor
        acceptedThrough = candidateCursor
        continue
      }
      readBytes += candidate.size
      let session
      try {
        session = await summarizeSessionCandidate(sessionsRoot, candidate)
      } catch (error) {
        failures.push({ directory: candidate.directory, reason: error instanceof Error ? error.message : String(error) })
        processed += 1
        lastCursor = candidateCursor
        continue
      }
      const resolvedProjection = projection ?? snapshot.byDirectory.get(session.sessionId) ?? snapshot.byDirectory.get(shortSessionDirectory(session.sessionId))
      const unchanged = resolvedProjection?.contentHash === session.contentHash
        && resolvedProjection.source !== undefined
        && resolvedProjection.source.size === candidate.size
        && resolvedProjection.source.mtimeMs === candidate.mtimeMs
      if (unchanged) {
        const existing = existingTasks.get(session.sessionId)
        if (existing !== undefined && existing.state !== 'failed') {
          processed += 1
          lastCursor = candidateCursor
          acceptedThrough = candidateCursor
          continue
        }
        const scanState = await capture.sessionScanState(session.sessionId)
        const delivered = scanState?.deliveredContentHash === resolvedProjection.contentHash
        const pendingAgentConfig = hasAgentConfigRoot && scanState?.agentConfigSettled !== true
        if (delivered && existing === undefined && !pendingAgentConfig) {
          processed += 1
          lastCursor = candidateCursor
          acceptedThrough = candidateCursor
          continue
        }
      }
      const result = await admitTask({ category: 'session', subject: session.sessionId, source: '增量扫描', stage: SESSION_REGISTER_STAGE, scan: true,
        checkpoint: { stage: SESSION_REGISTER_STAGE, cursor: '', payload: { sessionsRoot } } })
      if (result.outcome === 'rejected' && result.code === 'queue_full') {
        return { outcome: 'yield', executedMs: Date.now() - started, checkpoint: acceptedThrough }
      }
      if (result.outcome === 'rejected') throw new Error(result.reason)
      existingTasks.set(session.sessionId, { state: 'queued' })
      admittedCount += 1
      processed += 1
      lastCursor = candidateCursor
      acceptedThrough = candidateCursor
    }
    if (failures.length) {
      scanSnapshotCache = undefined
      throw new Error(failures[0]!.reason)
    }
    return {
      outcome: 'yield', executedMs: Date.now() - started,
      checkpoint: { stage: OTHER_SCAN_SIDE_QUESTIONS_STAGE, cursor: '', payload: { sessionsRoot } },
    }
  }

  const runTaskSegment = async (task: TaskEnvelope, channel: ManagedCall | undefined, sliceDeadline: number): Promise<SliceOutcome> => {
    const remainingBudget = Math.max(1, task.budget.currentMs - task.consumedMs)
    const deadline = Math.min(sliceDeadline, Date.now() + remainingBudget)
    const started = Date.now()
    try {
      if (task.category === 'session') {
        const agentTask = typeof task.checkpoint.payload.sourceKey === 'string'
        return await runSessionTask(task, channel, agentTask && backgroundCall ? started + remainingBudget : deadline)
      }
      return await runOtherTask(task, deadline)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.warn('data.tasks.segment-failed', { category: task.category, reason })
      return { outcome: 'failed', retriable: true, reason, executedMs: Date.now() - started }
    }
  }

  const runLane = (category: TaskCategory, channel: ManagedCall | undefined, deadline = Infinity): Promise<LaneReport> => {
    const running = workers.get(category)
    if (running) {
      wakeRequested.add(category)
      if (Number.isFinite(deadline)) return Promise.resolve({ segments: 0, discarded: 0, completedSessions: [] })
      return running
    }
    const work = (async () => {
      const report: LaneReport = { segments: 0, discarded: 0, completedSessions: [] }
      const deferred = new Map<string, number>()
      do {
        wakeRequested.delete(category)
        let task: TaskEnvelope | undefined
        while (!backgroundStopping && Date.now() < deadline && (task = await tasks.poll(category, undefined, item =>
          deferred.get(item.id) !== item.admittedSeq)) !== undefined) {
          report.segments++
          const outcome = await runTaskSegment(task, channel, Math.min(deadline, Date.now() + task.budget.currentMs))
          const result = await tasks.settle(task, outcome)
          if (!result.accepted) continue
          if (result.task?.availableAt && result.task.stats.retries > task.stats.retries && backgroundCall && !backgroundStopping) {
            clearTimeout(retryTimers.get(task.id))
            const id = task.id
            const timer = setTimeout(() => {
              retryTimers.delete(id)
              void wakeRunner(category)
            }, Math.max(0, result.task.availableAt - Date.now()))
            timer.unref()
            retryTimers.set(id, timer)
          }
          if (result.discarded) report.discarded++
          const sessionUnitId = outcome.checkpoint?.payload.sessionUnitId
          const sessionNoop = outcome.checkpoint?.payload.sessionNoop === true
          if (outcome.outcome === 'done' && category === 'session' && outcome.checkpoint?.payload.textSynced === true) {
            const sessionId = outcome.checkpoint.payload.sessionId
            report.completedSessions.push({ sessionId: typeof sessionId === 'string' ? sessionId : task.subject, textSynced: true })
          }
          if (outcome.outcome === 'done' && category === 'session' && typeof sessionUnitId === 'string') {
            report.completedSessions.push({ sessionId: task.subject, unitId: sessionUnitId, ...(sessionNoop ? { noop: true } : {}) })
          }
          if (outcome.outcome === 'failed') report.lastError = outcome.reason
          if (outcome.outcome === 'blocked') report.blockedBy = outcome.blockedBy
          if (outcome.outcome === 'failed' || (outcome.outcome === 'yield'
            && outcome.checkpoint?.stage === task.checkpoint.stage
            && outcome.checkpoint?.cursor === task.checkpoint.cursor)) deferred.set(task.id, task.admittedSeq)
        }
      } while (!backgroundStopping && Date.now() < deadline && wakeRequested.has(category))
      return report
    })().finally(() => workers.delete(category))
    workers.set(category, work)
    return work
  }

  const wakeRunner = async (category: TaskCategory): Promise<void> => {
    if (!backgroundCall) {
      logger.info('data.client.sync.trigger-only', { reason: 'no-managed-background-call' })
      return
    }
    void runLane(category, backgroundCall).catch(error => {
      logger.warn('data.client.sync.trigger-failed', { reason: error instanceof Error ? error.message : String(error) })
    })
  }

  const runReadyTasks = async (channel: ManagedCall | undefined, budgetMs: number): Promise<LaneReport> => {
    const deadline = Date.now() + Math.min(8_000, budgetMs)
    const reports = await Promise.all(TASK_CATEGORIES.map(category => runLane(category, channel, deadline)))
    reports.push(await runLane('session', channel, deadline))
    return {
      segments: reports.reduce((sum, report) => sum + report.segments, 0),
      discarded: reports.reduce((sum, report) => sum + report.discarded, 0),
      completedSessions: reports.flatMap(report => report.completedSessions),
      lastError: reports.find(report => report.lastError)?.lastError,
      blockedBy: reports.find(report => report.blockedBy)?.blockedBy,
    }
  }

  const pruneLocalHistory = async (): Promise<void> => {
    await capture.prune()
    const pruned = await tasks.prune(7 * 24 * 60 * 60_000)
    if (pruned.tasks + pruned.discarded + pruned.temporaries > 0) {
      emitClientEvent(ctx, 'tasks.pruned', pruned)
      logger.info('data.tasks.pruned', pruned)
    }
  }

  const flushCore = async (
    channel: ManagedCall | undefined,
    budgetMs: number,
    scan = false,
  ): Promise<FlushResult> => {
    const pending = () => { const counts = store.counts(); return counts.prepared + counts.sending }
    const local = store.state()
    if (local.storage === 'corrupt') {
      const reason = `本地队列损坏，拒绝 drain：${local.corruption ?? '原因未知'}`
      store.recordError(reason)
      logger.error('data.client.flush.refused', { reason: 'storage-corrupt' })
      return { outcome: 'blocked', uploaded: 0, pending: pending(), budgetMs, lastError: reason, blockedBy: 'storage' }
    }
    if (!store.consentState().enabled) {
      const reason = CONSENT_GATE_ERRORS[0]
      store.recordError(reason)
      return { outcome: 'blocked', uploaded: 0, pending: pending(), budgetMs, lastError: reason, blockedBy: 'consent' }
    }
    const auth = await boundary.auth(channel)
    if (auth.state !== 'ready') {
      const reason = auth.detail ?? `身份状态为 ${auth.state}`
      store.recordError(reason)
      return { outcome: 'blocked', uploaded: 0, pending: pending(), budgetMs, lastError: reason, blockedBy: 'account-access' }
    }
    const drained = await serializedDrain(async () => {
      if (backgroundCall) await tasks.resumeBlocked('background-channel')
      await tasks.resumeBlocked('sessionsRoot')
      await tasks.resumeBlocked('consent')
      if (scan && store.collectionConfig().sessionsRoot !== undefined) {
        await capture.deliverRecaptures(async sessionId => {
          const receipt = await admitTask({ category: 'session', subject: sessionId, source: '补采', stage: SESSION_REGISTER_STAGE, scan: true })
          if (receipt.outcome === 'rejected' && receipt.code === 'queue_full') return false
          if (receipt.outcome === 'rejected') throw new Error(receipt.reason)
          return true
        })
        const activeScan = await tasks.readTask('other', taskIdFor('other', 'scan'))
        const sessions = (await tasks.status()).categories.session
        if (!activeScan && sessions.queued + sessions.running + (sessions.waiting ?? 0) === 0) {
          await admitTask({
            category: 'other',
            subject: 'scan',
            stage: OTHER_SCAN_STAGE,
            checkpoint: { stage: OTHER_SCAN_STAGE, cursor: '', payload: {} },
          })
        }
      }
      if (scan && store.consentState().enabled) {
        if (backgroundCall) scanStarted = true
        const multiAgentDeadline = backgroundCall ? undefined : Date.now() + Math.min(budgetMs, 12_000)
        const captureCall = backgroundCall ?? channel
        if (captureCall) {
          const { identity } = await inventoryAccess(boundary, captureCall)
          const multiResult = await multiAgentCapture.runPass({
            identity,
            ...(identity ? { pendingBridges: await domainBridge.pendingExtracted(identity) } : {}),
            call: captureCall,
            admitUnits: async units => (await admitCapturedUnits(units)).rejected === 0,
            deadline: multiAgentDeadline,
            forceRefreshSources: true,
            configuredRoot: store.collectionConfig().codexSessionsRoot,
          })
          if (multiResult.bridgedSessions.length > 0) {
            try {
              const bridgeResult = await domainBridge.bridgeExtractedSessions({
                call: captureCall,
                sessions: multiResult.bridgedSessions,
                identity,
                deadline: multiAgentDeadline,
              })
              if (bridgeResult.bridged > 0 || bridgeResult.unbound > 0 || bridgeResult.filtered > 0 || bridgeResult.failed > 0) {
                logger.info('data.client.domain-bridge.completed', bridgeResult)
              }
            } catch (error) {
              logger.warn('data.client.domain-bridge.failed', {
                reason: error instanceof Error ? error.message : String(error),
              })
            }
          }
        }
      }
      if (!backgroundCall && scan) await pruneLocalHistory()
      const slice = await runReadyTasks(channel, budgetMs)
      if (channel && await sharedSessions.hasAnyPendingWork()) {
        await sharedSessions.drainScheduled(channel, { deadline: Date.now() + Math.min(budgetMs, 12000) })
      }
      const round = await drainQueue(channel, Date.now() + budgetMs)
      const collected = await store.collect()
      return { slice, round, collected }
    })
    const uploaded = drained.round.uploaded
    const finalError = drained.round.lastError ?? drained.slice.lastError
      ?? (!uploaded && !drained.round.backoff && store.state().backoff === undefined && pending() > 0
        ? '上行无进展：预算耗尽或通道不可用（本轮没有任何单元被服务端确认，队列中仍有待上报单元）'
        : undefined)
    if (uploaded) store.recordSuccess(new Date().toISOString())
    else if (finalError) store.recordError(finalError, drained.round.backoff)
    const remaining = pending()
    const resolvedBlock = drained.round.blockedBy ?? drained.slice.blockedBy ?? (finalError === undefined ? undefined : 'upload')
    const outcome: FlushResult['outcome'] = uploaded && remaining ? 'partial'
      : uploaded ? 'uploaded'
        : resolvedBlock ? (resolvedBlock === SERVER_COMPONENT_ID || resolvedBlock === 'obs-endpoint' ? 'unavailable' : 'blocked')
          : 'nothing-pending'
    if (outcome === 'uploaded' && remaining === 0) syncLog.lastCompleteUploadAt = new Date().toISOString()
    logger.info('data.client.flush.completed', { outcome, uploaded, remaining, collected: drained.collected.units, blockedBy: resolvedBlock ?? 'none' })
    return {
      outcome, uploaded, pending: remaining, budgetMs,
      ...(finalError === undefined ? {} : { lastError: finalError }),
      ...(resolvedBlock === undefined ? {} : { blockedBy: resolvedBlock }),
    }
  }

  const manualFlush = async (channel: ManagedCall | undefined, budgetMs: number, scan = false): Promise<FlushResult> => {
    if (!backgroundCall) return flushCore(channel, budgetMs, scan)
    let round = manualRounds.get(scan)
    if (!round || (scan && scanStarted)) {
      const previous = round
      if (scan) scanStarted = false
      const run = async () => {
        if (previous) await previous
        if (backgroundStopping) throw new Error('会话同步正在停止')
        return flushCore(backgroundCall, scan ? Math.max(budgetMs, BACKGROUND_BUDGET_MS) : budgetMs, scan)
      }
      const current = run().finally(() => {
        if (manualRounds.get(scan) === current) manualRounds.delete(scan)
      })
      round = current
      manualRounds.set(scan, current)
      void round.catch(error => logger.error('data.client.flush.failed', { reason: String(error) }))
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const waiting = new Promise<FlushResult>(resolve => {
        timer = setTimeout(() => {
          const counts = store.counts()
          resolve({ outcome: 'running', uploaded: 0, pending: counts.prepared + counts.sending, budgetMs })
        }, budgetMs)
      })
      const result = await Promise.race([round, waiting])
      return { ...result, budgetMs }
    } finally {
      clearTimeout(timer)
    }
  }

  const flush = async (command: Extract<DataPlatformCommand, { action: 'flush' }>, callPlugin: CallClientPlugin | undefined): Promise<FlushResult> =>
    await manualFlush(callPlugin, Math.min(command.budgetMs ?? DEFAULT_FLUSH_BUDGET_MS, MAX_FLUSH_BUDGET_MS), true)

  const syncTrigger = async (
    command: Extract<DataPlatformCommand, { action: 'sync.trigger' }>,
    callPlugin: CallClientPlugin | undefined,
  ): Promise<SyncTriggerResult> => {
    const source = command.source ?? 'manual'
    syncLog.lastTriggerAt = new Date().toISOString()
    syncLog.lastTriggerSource = source
    if (!store.consentState().enabled) {
      const reason = CONSENT_GATE_ERRORS[1]
      store.recordError(reason)
      lastSyncReplacedValue = false
      return { outcome: 'blocked', uploaded: 0, pending: await pendingTaskCount(), running: false, lastError: reason, blockedBy: 'consent' }
    }
    if (command.sessionId !== undefined || store.collectionConfig().sessionsRoot !== undefined) {
      const admitted = command.sessionId === undefined
        ? await admitTask({ category: 'other', subject: 'scan', stage: OTHER_SCAN_STAGE })
        : await admitTask({ category: 'session', subject: command.sessionId, source, stage: SESSION_REGISTER_STAGE })
      lastSyncReplacedValue = admitted.outcome === 'queued' ? admitted.replaced === true : false
      if (admitted.outcome === 'rejected') {
        return {
          outcome: 'blocked', uploaded: 0, pending: await pendingTaskCount(), running: false,
          lastError: `${admitted.code}：${admitted.reason}`, blockedBy: admitted.code,
        }
      }
    } else {
      lastSyncReplacedValue = false
    }
    const result = await manualFlush(callPlugin, SYNC_BUDGET_MS, command.sessionId === undefined)
    const pending = await pendingTaskCount()
    if (result.outcome === 'running') return { outcome: 'running', uploaded: 0, pending, running: true }
    const lastSyncedAt = result.uploaded > 0 ? new Date().toISOString() : undefined
    if (lastSyncedAt !== undefined) syncLog.lastSyncedAt = lastSyncedAt
    const blocked = result.outcome === 'blocked' || result.outcome === 'unavailable'
    const manual = source !== 'hook'
    const review = manual && !blocked && store.consentState().enabled && store.collectionConfig().sessionsRoot !== undefined
      ? await syncInventory(callPlugin, { onlyIcode: true }) : undefined
    const nativeVerification = review?.nativeVerification
    const incomplete = pending > 0 || result.pending > 0 || !!result.lastError
      || !!review && (!nativeVerification || nativeVerification.changed > 0 || nativeVerification.unknown > 0 || nativeVerification.unreported > 0)
    return {
      outcome: blocked ? 'blocked' : !manual ? 'synced' : incomplete ? 'partial' : 'drained',
      ...(manual ? { pendingUnits: result.pending } : {}),
      ...(nativeVerification ? { nativeVerification } : {}),
      ...(review?.failures.length ? { lastError: review.failures[0]!.reason } : {}),
      uploaded: result.uploaded, pending, running: false,
      ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
      ...(result.lastError === undefined ? {} : { lastError: result.lastError }),
      ...(result.blockedBy === undefined ? {} : { blockedBy: result.blockedBy }),
    }
  }

  let hostScheduleRegistered = false
  let hostScheduleChain: Promise<void> = Promise.resolve()

  const syncHostBackgroundSchedule = async (enabled: boolean): Promise<void> => {
    if (!schedules) return
    const previous = hostScheduleChain
    let release!: () => void
    hostScheduleChain = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      if (enabled) {
        if (hostScheduleRegistered) return
        await schedules.register({
          id: BACKGROUND_DRAIN_SCHEDULE_ID,
          intervalMs: BACKGROUND_INTERVAL_MS,
          action: BACKGROUND_DRAIN_ACTION,
        })
        hostScheduleRegistered = true
        return
      }
      if (!hostScheduleRegistered && !(await schedules.list()).some(entry => entry.id === BACKGROUND_DRAIN_SCHEDULE_ID)) return
      await schedules.unregister(BACKGROUND_DRAIN_SCHEDULE_ID)
      hostScheduleRegistered = false
    } finally {
      release()
    }
  }

  const runBackgroundRound = async (startup = false): Promise<void> => {
    if (backgroundRoundRunning || backgroundStopping) return
    if (!store.consentState().enabled) {
      await syncHostBackgroundSchedule(false).catch(error => {
        logger.warn('data.client.drain.schedule-sync-failed', { reason: error instanceof Error ? error.message : String(error) })
      })
      return
    }
    backgroundRoundRunning = true
    try {
      const now = Date.now()
      if (startup) lastInventorySyncAt = 0
      const shouldMaintain = lastPassiveScanAt === 0 || now - lastPassiveScanAt >= BACKGROUND_INTERVAL_MS
      if (shouldMaintain) {
        lastPassiveScanAt = now
        await serializedDrain(pruneLocalHistory)
      }
      const full = lastInventorySyncAt === 0 || now - lastInventorySyncAt >= SESSION_INVENTORY_SYNC_INTERVAL_MS
      if (deps.sessionCache !== undefined && (full || now - lastTextScanAt >= BACKGROUND_ACTIVE_INTERVAL_MS - 1_000)) {
        if (inventorySyncPromise === undefined && !backgroundStopping) {
          if (full) lastInventorySyncAt = now
          lastTextScanAt = now
          inventorySyncPromise = (async () => {
            try {
              const synced = await syncInventory(backgroundCall, { submitTasks: true, source: '定期同步', minute: !full })
              logger.info('data.client.session-inventory.background', {
                sources: synced.sources, sessions: synced.sessions, queued: synced.queued, failures: synced.failures.length,
              })
              const { sessionsRoot } = store.collectionConfig()
              if (full && store.consentState().enabled && sessionsRoot !== undefined) {
                await capture.deliverRecaptures(async sessionId => {
                  const receipt = await admitTask({
                    category: 'session', subject: sessionId, source: '补采', stage: SESSION_REGISTER_STAGE, scan: true,
                    checkpoint: { stage: SESSION_REGISTER_STAGE, cursor: '', payload: { sessionsRoot } },
                  })
                  if (receipt.outcome === 'rejected' && receipt.code === 'queue_full') return false
                  if (receipt.outcome === 'rejected') throw new Error(receipt.reason)
                  return true
                })
              }
            } catch (error) {
              logger.warn('data.client.session-inventory.background-failed', { reason: error instanceof Error ? error.message : String(error) })
            } finally {
              inventorySyncPromise = undefined
            }
          })().finally(() => {
            if (!backgroundStopping && store.consentState().enabled) {
              void runBackgroundRound()
                .catch(error => logger.warn('data.client.drain.background-failed', { reason: String(error) }))
                .finally(() => { void scheduleBackground() })
            }
          })
        }
      }
      const result = await flushCore(backgroundCall, BACKGROUND_BUDGET_MS)
      logger.info('data.client.drain.background', { outcome: result.outcome, uploaded: result.uploaded, pending: result.pending, scan: false, blockedBy: result.blockedBy ?? 'none' })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logger.error('data.client.drain.background-failed', { reason })
      store.recordError(`后台上行轮失败：${reason}`)
    } finally {
      backgroundRoundRunning = false
    }
  }

  const clearBackgroundTimer = (): void => {
    if (backgroundTimer !== undefined) {
      clearTimeout(backgroundTimer)
      backgroundTimer = undefined
    }
    backgroundScheduledIdle = false
  }

  const armBackgroundTimer = (delayMs: number, idle: boolean): void => {
    if (backgroundStopping) return
    clearBackgroundTimer()
    backgroundScheduledIdle = idle
    backgroundTimer = setTimeout(() => {
      backgroundTimer = undefined
      backgroundScheduledIdle = false
      periodicRound = runBackgroundRound().finally(() => { void scheduleBackground() })
    }, delayMs + Math.floor(Math.random() * BACKGROUND_JITTER_MS))
    backgroundTimer.unref()
  }

  const nudgeBackgroundDrain = (): void => {
    if (!backgroundScheduled || backgroundStopping || backgroundRoundRunning || !store.consentState().enabled) return
    if (schedules !== undefined) {
      if (backgroundTimer === undefined) armBackgroundTimer(BACKGROUND_ACTIVE_INTERVAL_MS, false)
      return
    }
    if (!backgroundScheduledIdle) return
    armBackgroundTimer(BACKGROUND_ACTIVE_INTERVAL_MS, false)
  }

  const scheduleBackground = async (): Promise<void> => {
    if (backgroundStopping) return
    if (!store.consentState().enabled) {
      clearBackgroundTimer()
      return
    }
    let hasPending = store.counts().prepared + store.counts().sending > 0
    if (!hasPending) {
      try { hasPending = await runnableTaskCount() > 0 } catch { hasPending = false }
    }
    if (backgroundStopping || !store.consentState().enabled) {
      clearBackgroundTimer()
      return
    }
    if (schedules !== undefined) {
      if (hasPending) armBackgroundTimer(BACKGROUND_ACTIVE_INTERVAL_MS, false)
      else clearBackgroundTimer()
      return
    }
    const remainingToScan = lastPassiveScanAt === 0
      ? BACKGROUND_INTERVAL_MS
      : Math.max(BACKGROUND_ACTIVE_INTERVAL_MS, BACKGROUND_INTERVAL_MS - (Date.now() - lastPassiveScanAt))
    const baseDelay = hasPending ? BACKGROUND_ACTIVE_INTERVAL_MS : remainingToScan
    armBackgroundTimer(baseDelay, !hasPending && baseDelay > BACKGROUND_ACTIVE_INTERVAL_MS)
  }

  const onConsentChanged = async (enabled: boolean): Promise<void> => {
    if (!enabled) {
      clearBackgroundTimer()
      for (const timer of retryTimers.values()) clearTimeout(timer)
      retryTimers.clear()
      scanSnapshotCache = undefined
      invalidateSourcesCache()
      await syncHostBackgroundSchedule(false)
      return
    }
    if (backgroundScheduled) {
      await syncHostBackgroundSchedule(true)
      void scheduleBackground()
    }
  }

  const startBackgroundLoop = (effectCtx: Context): void => {
    if (backgroundScheduled) {
      let initialInventorySyncTimer: ReturnType<typeof setTimeout> | undefined
      effectCtx.effect(() => async () => {
        backgroundStopping = true
        clearBackgroundTimer()
        if (initialInventorySyncTimer !== undefined) clearTimeout(initialInventorySyncTimer)
        for (const timer of retryTimers.values()) clearTimeout(timer)
        retryTimers.clear()
        await Promise.allSettled(manualRounds.values())
        await periodicRound
        await inventorySyncPromise
        await Promise.allSettled([...workers.values()])
      })
      void syncHostBackgroundSchedule(store.consentState().enabled).catch(error => {
        logger.warn('data.client.drain.schedule-sync-failed', { reason: error instanceof Error ? error.message : String(error) })
      })
      void scheduleBackground()
      if (deps.sessionCache !== undefined && store.consentState().enabled) {
        initialInventorySyncTimer = setTimeout(() => {
          initialInventorySyncTimer = undefined
          periodicRound = runBackgroundRound(true).finally(() => { void scheduleBackground() })
        }, 15_000)
        initialInventorySyncTimer.unref()
      }
      logger.info('data.client.drain.scheduled', {
        intervalMs: BACKGROUND_INTERVAL_MS,
        activeIntervalMs: BACKGROUND_ACTIVE_INTERVAL_MS,
        jitterMs: BACKGROUND_JITTER_MS,
        budgetMs: BACKGROUND_BUDGET_MS,
        hostScheduler: schedules !== undefined,
      })
    } else {
      logger.warn('data.client.drain.unavailable', { reason: '宿主未提供 config.dependencies.call（hostApi 5 受管后台调用），后台调度不可用：drain 为 trigger-only' })
    }
  }

  const syncAgent: SyncRunner['syncAgent'] = (call, sourceKey, ids, budgetMs, layer) => serializedDrain(async () => {
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    if (!deps.agentInventory) throw new Error('Agent 会话来源不可用')
    const { source, target } = await deps.agentInventory.resolve(call, sourceKey)
    if (!source.canSync) throw new Error('此 Agent 不支持会话上报')
    const deadline = Date.now() + budgetMs
    const queued = new Set<string>()
    const admit = async (units: EnqueueRequest[]): Promise<void> => {
      if (!store.consentState().enabled) throw new Error('会话采集授权已撤销')
      if ((await admitCapturedUnits(units)).rejected) throw new Error('会话队列容量不足')
      const unitIds = units.filter(unit => unit.kind === 'session' || unit.kind === 'event_batch').map(unit => unitIdFor(unit.idempotencyKey))
      if (await store.retry(unitIds)) nudgeBackgroundDrain()
      for (const unit of units) if (unit.kind === 'session' && unit.sessionId) queued.add(unit.sessionId)
    }
    if (!store.consentState().enabled) throw new Error('会话采集授权已撤销')
    const result = await multiAgentCapture.runPass({
      call, identity, layer, deadline, target: { source: target.adapter, sessionIds: ids },
      admitUnits: async units => {
        await admit(units)
        return true
      },
    })
    if (result.failures.length) throw new Error(result.failures.map(failure => failure.reason).join('、'))
    if (result.captured) wakeSharedSessions?.()
    if (result.bridgedSessions.length) {
      const report = await domainBridge.bridgeExtractedSessions({ call, identity, retryFailed: true, sessions: result.bridgedSessions, deadline })
      if (report.failed || report.skippedConsent) throw new Error(report.failures[0]?.reason ?? '会话采集授权已撤销')
      if (layer === 'text') for (const session of result.bridgedSessions) queued.add(session.sessionId)
    }
    if (!backgroundCall && queued.size) await drainQueue(call, Date.now() + budgetMs)
    if (Date.now() >= deadline && queued.size < ids.length) throw new Error('会话上报超时，请重试未完成的会话')
    return [...queued]
  })

  return {
    syncAgent,
    syncInventory,
    admitTask,
    wakeRunner,
    serializedDrain,
    drainQueue,
    runReadyTasks,
    flush,
    syncTrigger,
    syncStatus,
    lastSyncReplaced: () => lastSyncReplacedValue,
    invalidateSourcesCache,
    runBackgroundRound,
    onConsentChanged,
    isStopping: () => backgroundStopping,
    startBackgroundLoop,
  }
}
