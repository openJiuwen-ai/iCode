// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { buildRollbackUnitFromFiles } from './archive-stream.js'
import type { SourceCapture } from './session.js'
import type { Stats } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import type { CaptureOutcome, CursorStatus, EnqueueRequest, JournalState, WorkspaceCaptureStatus } from '../contract.js'
import { WORKSPACE_ORIGIN_MAX_SESSIONS, WORKSPACE_ORIGIN_TTL_MS } from '../contract.js'
import { sha256Hex } from './hash.js'
import { agentConfigUnit, AgentConfigError, buildAgentConfigSnapshot, resolveWorkspaceKind, type AgentConfigFacts, type AgentConfigSnapshot } from './agent-config.js'
import { buildArchiveUnit, buildRollbackUnit, writePreRollbackCache, stagePreRollbackCacheRaw, preRollbackCachePath } from './archive.js'
import { codeChangeGeneratedAt, generateCodeChange } from './code-change.js'
import { relativeToRoot, resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { InboxReader } from './journal.js'
import { InboxWriter } from '@icode-teams/internal-data-tools/journal'
import { MAX_DISCOVERED_REPOSITORIES, mapContainingRepositories, RepositoryIdentityError } from '@icode-teams/internal-data-tools/repository-discovery'
import { captureSession, listSessionDirectories, locateSessionDirectory, locateSessionFile, type MutationCandidate } from '@icode-teams/internal-data-tools/icode-session'
import {
  confirmPendingSideQuestion, mergeSideQuestionRejections, parseSideQuestionBytes, pendingSideQuestionEntries,
  readSideQuestionCursor, readSideQuestionSnapshot, recordSideQuestionFailure, sideQuestionEntryFingerprint,
  sideQuestionUnits, writeSideQuestionCursor,
  type PendingSideQuestionUnit,
} from './side-questions.js'
import { unitIdFor } from './store.js'
import { checkedCursor, extractTurnIndex, initialCursor, MAX_PAGE_EVENTS, readTrajectoryWindow, type TrajectoryCursor } from './trajectory.js'
import { MAX_INLINE_BYTES } from './transport.js'
import { captureWorkspaceState } from './workspace-state.js'

export interface CaptureLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface CaptureOptions {
  dataDir: string
  logger: CaptureLogger
  maxSessionsPerPass?: number
  icodeConfigRoot?: () => Promise<string | undefined>
  consent?: () => boolean
}

interface CursorFile {
  sessionId: string
  cursor: TrajectoryCursor
  repositoryIdentities?: string[]
  agentConfig?: AgentConfigCursorState
  agentConfigSkipped?: 'non_git' | 'no_repo'
  deliveredSession?: DeliveredSessionCursorState
}

interface DeliveredSessionCursorState {
  contentHash: string
  generation: number
  branchId?: string
  directory?: string
  source?: { mtimeMs: number; size: number }
}

interface AgentConfigCursorState {
  contentHash: string
  size: number
  workspaceKind: 'git' | 'non_git' | 'no_repo'
  capturedAt: string
}

interface SessionDeliveryPending {
  sessionId: string
  delivery: DeliveredSessionCursorState
}

function trajectoryCursorEquals(left: TrajectoryCursor, right: TrajectoryCursor): boolean {
  if (left.lastByteOffset !== right.lastByteOffset
    || left.lineNumber !== right.lineNumber
    || left.lastSequence !== right.lastSequence
    || left.prefixDigest !== right.prefixDigest
    || left.size !== right.size
    || left.mtimeMs !== right.mtimeMs
    || left.generation !== right.generation
    || left.branchId !== right.branchId
    || left.coveredRanges.length !== right.coveredRanges.length) {
    return false
  }
  for (let index = 0; index < left.coveredRanges.length; index += 1) {
    const a = left.coveredRanges[index]!
    const b = right.coveredRanges[index]!
    if (a[0] !== b[0] || a[1] !== b[1]) return false
  }
  return true
}

function parseCursorObject(sessionId: string, parsed: CursorFile): CursorFile {
  const skipped = parsed.agentConfigSkipped === 'non_git' || parsed.agentConfigSkipped === 'no_repo'
    ? parsed.agentConfigSkipped
    : undefined
  const rawDelivered = parsed.deliveredSession
  const rawSource = rawDelivered && typeof rawDelivered === 'object' ? rawDelivered.source : undefined
  const source = rawSource && typeof rawSource === 'object'
    && typeof rawSource.mtimeMs === 'number' && Number.isFinite(rawSource.mtimeMs)
    && typeof rawSource.size === 'number' && Number.isSafeInteger(rawSource.size) && rawSource.size >= 0
    ? { mtimeMs: rawSource.mtimeMs, size: rawSource.size }
    : undefined
  const deliveredSession = rawDelivered && typeof rawDelivered === 'object'
    && typeof rawDelivered.contentHash === 'string' && rawDelivered.contentHash.length > 0
    && typeof rawDelivered.generation === 'number' && Number.isInteger(rawDelivered.generation) && rawDelivered.generation >= 0
    ? {
        contentHash: rawDelivered.contentHash,
        generation: rawDelivered.generation,
        ...(typeof rawDelivered.branchId === 'string' && rawDelivered.branchId ? { branchId: rawDelivered.branchId } : {}),
        ...(typeof rawDelivered.directory === 'string' && rawDelivered.directory ? { directory: rawDelivered.directory } : {}),
        ...(source === undefined ? {} : { source }),
      }
    : undefined
  return {
    sessionId,
    cursor: checkedCursor(parsed.cursor, parsed.cursor?.generation ?? 0),
    ...(Array.isArray(parsed.repositoryIdentities) ? { repositoryIdentities: parsed.repositoryIdentities.filter(item => typeof item === 'string') } : {}),
    ...(parsed.agentConfig && typeof parsed.agentConfig === 'object' ? { agentConfig: parsed.agentConfig } : {}),
    ...(skipped === undefined ? {} : { agentConfigSkipped: skipped }),
    ...(deliveredSession === undefined ? {} : { deliveredSession }),
  }
}

function parseCursorFile(sessionId: string, text: string): CursorFile {
  return parseCursorObject(sessionId, JSON.parse(text) as CursorFile)
}

interface AgentConfigPending {
  sessionId: string
  state: CursorFile
  observation: AgentConfigCursorState
}

async function snapshotFor(
  cache: Map<string, Promise<AgentConfigSnapshot>>,
  configRoot: string,
  factsKey: string,
  facts: AgentConfigFacts,
  repositoryRoots: readonly string[],
): Promise<AgentConfigSnapshot> {
  const key = `${configRoot}\u0000${factsKey}\u0000${repositoryRoots.join('\u0000')}`
  const pending = cache.get(key)
  if (pending !== undefined) return await pending
  const built = buildAgentConfigSnapshot({ configRoot, facts, repositoryRoots })
  cache.set(key, built)
  return await built
}

export interface SessionOrigin {
  cwd: string
  startedAt?: string
  discoveredAt: string
  repositories: Array<{ root: string; commonDir: string; identity: string }>
}

interface SessionOriginFile {
  schema: 1
  sessions: Record<string, SessionOrigin>
}

export interface CapturePassInput {
  captureSource?: SourceCapture
  sessionsRoot?: string
  scan: boolean
  journalLimit?: number
  deadline?: number
}

export interface CaptureSessionsResult {
  discoveredRepositories?: RepositoryIdentity[]
  units: EnqueueRequest[]
  failures: { sessionId: string; reason: string }[]
  captured: string[]
  noopSessions?: Array<{ sessionId: string; unitId: string }>
  budgetSkipped?: string[]
}

export interface SessionProjectionRecord {
  sessionId: string
  directory?: string
  contentHash?: string
  source?: { mtimeMs: number; size: number }
}

export class CapturePipeline {
  private readonly dataDir: string
  private readonly logger: CaptureLogger
  private readonly maxSessionsPerPass: number
  private readonly journalReader: InboxReader
  private readonly consent?: () => boolean
  private journalCounts = { inbox: 0, claimed: 0, failed: 0, overflow: 0, unsupportedKinds: 0 }
  private observedSessions = 0
  private observedRepositories = 0
  private captureFailures = 0
  private cursors: CursorStatus = { sessions: 0, lastSequence: 0, gaps: 0, unparsed: 0, resets: 0 }
  private workspace: WorkspaceCaptureStatus = { captured: 0, omitted: 0, failures: 0 }
  private readonly writeTails = new Map<string, Promise<unknown>>()

  private serializedWrite<T>(name: string, run: () => Promise<T>): Promise<T> {
    const result = (this.writeTails.get(name) ?? Promise.resolve()).then(run, run)
    this.writeTails.set(name, result.then(() => undefined, () => undefined))
    return result
  }

  constructor(options: CaptureOptions) {
    this.dataDir = options.dataDir
    this.logger = options.logger
    this.maxSessionsPerPass = options.maxSessionsPerPass ?? 50
    this.journalReader = new InboxReader({ root: join(options.dataDir, 'journal') })
    this.consent = options.consent
    this.icodeConfigRoot = options.icodeConfigRoot
  }

  private readonly icodeConfigRoot?: () => Promise<string | undefined>

  private readonly pendingSessionDelivery = new Map<string, SessionDeliveryPending>()

  private readonly pendingAgentConfig = new Map<string, AgentConfigPending>()

  private readonly cursorCache = new Map<string, CursorFile>()
  private repositoriesCache: { value: RepositoryIdentity[]; present: boolean; mtimeMs?: number; size?: number } | undefined

  private readonly pendingSideQuestions = new Map<string, PendingSideQuestionUnit>()

  sessionProjections(): SessionProjectionRecord[] {
    const projections: SessionProjectionRecord[] = []
    for (const state of this.cursorCache.values()) {
      const delivered = state.deliveredSession
      if (delivered === undefined) continue
      projections.push({
        sessionId: state.sessionId,
        contentHash: delivered.contentHash,
        ...(delivered.directory === undefined ? {} : { directory: delivered.directory }),
        ...(delivered.source === undefined ? {} : { source: { ...delivered.source } }),
      })
    }
    return projections
  }

  async hasAgentConfigRoot(): Promise<boolean> {
    return this.icodeConfigRoot !== undefined && (await this.icodeConfigRoot()) !== undefined
  }

  async sessionScanState(sessionId: string): Promise<{ deliveredContentHash?: string; agentConfigSettled: boolean } | undefined> {
    let state = this.cursorCache.get(sessionId)
    if (state === undefined) {
      const text = await optionalRead(this.cursorFile(sessionId))
      if (text === undefined) return undefined
      try {
        state = parseCursorFile(sessionId, text)
      } catch (error) {
        throw new Error(`会话状态文件损坏：${error instanceof Error ? error.message : String(error)}`)
      }
      this.cursorCache.set(sessionId, state)
    }
    return {
      ...(state.deliveredSession === undefined ? {} : { deliveredContentHash: state.deliveredSession.contentHash }),
      agentConfigSettled: state.agentConfig !== undefined || state.agentConfigSkipped !== undefined,
    }
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.journalReader.initialize(),
      mkdir(join(this.dataDir, 'state', 'cursors'), { recursive: true }),
      mkdir(join(this.dataDir, 'state', 'side-questions'), { recursive: true }),
    ])
    await Promise.all([
      this.refreshCursors(),
      this.refreshJournalCounts(),
    ])
  }

  journalState(): JournalState {
    return {
      state: 'counted',
      inbox: this.journalCounts.inbox, claimed: this.journalCounts.claimed, failed: this.journalCounts.failed,
      overflow: this.journalCounts.overflow, unsupportedKinds: this.journalCounts.unsupportedKinds,
    }
  }

  async refreshJournalCounts(): Promise<void> {
    this.journalCounts = await this.journalReader.counts()
  }

  async deliverRecaptures(accept: (sessionId: string) => Promise<boolean>): Promise<void> {
    await this.journalReader.deliver(100,
      record => record.kind === 'session-recapture' && typeof record.sessionId === 'string',
      record => accept(record.sessionId as string),
      name => name.startsWith('recapture_'))
  }

  async prune(): Promise<number> {
    return await this.journalReader.pruneHistory(7 * 24 * 60 * 60_000) + await this.journalReader.pruneFailed()
  }

  evidence(): { observedSessions: number; observedRepositories: number; captureFailures: number } {
    return { observedSessions: this.observedSessions, observedRepositories: this.observedRepositories, captureFailures: this.captureFailures }
  }

  workspaceStats(): WorkspaceCaptureStatus {
    return { ...this.workspace }
  }

  cursorStatus(): CursorStatus {
    return this.cursors
  }

  async capture(input: CapturePassInput): Promise<CaptureOutcome> {
    await this.refreshJournalCounts()
    this.pendingSessionDelivery.clear()
    this.pendingAgentConfig.clear()
    this.pendingSideQuestions.clear()
    const sessionIds = new Set(await this.claimJournal(input.journalLimit ?? 200))
    if (!sessionIds.size && input.scan && input.sessionsRoot) {
      for (const name of await this.scanSessions(input.sessionsRoot)) sessionIds.add(name)
    }
    const units: EnqueueRequest[] = []
    const failures: string[] = []
    if (sessionIds.size) {
      const outcome = await this.captureSessions(input.sessionsRoot, [...sessionIds], input.deadline, input.captureSource)
      units.push(...outcome.units)
      failures.push(...outcome.failures.map(item => `${item.sessionId}: ${item.reason}`))
    }
    await this.refreshCursors()
    await this.refreshJournalCounts()
    if (failures.length) this.logger.warn('data.capture.partial', { failures: failures.length, detail: failures[0] })
    if (!input.sessionsRoot) return { outcome: 'unconfigured', reason: '未配置采集范围（iCode 会话根），不猜测路径' }
    return { outcome: 'captured', units, sessions: sessionIds.size, repositories: this.observedRepositories }
  }

  async confirmDeliveries(idempotencyKeys: readonly string[]): Promise<{ sessions: number; agentConfigs: number }> {
    const updates = new Map<string, { delivery?: DeliveredSessionCursorState; agentConfig?: AgentConfigCursorState }>()
    let sessions = 0
    let agentConfigs = 0
    for (const key of idempotencyKeys) {
      const pendingDelivery = this.pendingSessionDelivery.get(key)
      if (pendingDelivery !== undefined) {
        this.pendingSessionDelivery.delete(key)
        const entry = updates.get(pendingDelivery.sessionId) ?? {}
        entry.delivery = pendingDelivery.delivery
        updates.set(pendingDelivery.sessionId, entry)
        sessions += 1
      }
      const pendingConfig = this.pendingAgentConfig.get(key)
      if (pendingConfig !== undefined) {
        this.pendingAgentConfig.delete(key)
        const entry = updates.get(pendingConfig.sessionId) ?? {}
        entry.agentConfig = pendingConfig.observation
        updates.set(pendingConfig.sessionId, entry)
        agentConfigs += 1
      }
    }
    for (const [sessionId, update] of updates) {
      await this.serializedWrite(`cursor:${sessionId}`, async () => {
        const current = await this.readSessionFile(sessionId)
        const next: CursorFile = {
          ...current,
          ...(update.delivery === undefined ? {} : { deliveredSession: update.delivery }),
          ...(update.agentConfig === undefined ? {} : { agentConfig: update.agentConfig }),
        }
        if (update.agentConfig !== undefined) delete next.agentConfigSkipped
        await this.writeSessionFile(next)
      })
    }
    return { sessions, agentConfigs }
  }

  deferSessionDelivery(idempotencyKeys: readonly string[]): number {
    let deferred = 0
    for (const key of idempotencyKeys) {
      if (!this.pendingSessionDelivery.delete(key)) continue
      deferred += 1
    }
    return deferred
  }

  async deferAgentConfig(idempotencyKeys: readonly string[]): Promise<number> {
    let deferred = 0
    for (const key of idempotencyKeys) {
      const pending = this.pendingAgentConfig.get(key)
      if (pending === undefined) continue
      this.pendingAgentConfig.delete(key)
      this.logger.warn('data.client.agentConfig.deferred', { sessionId: pending.sessionId, size: pending.observation.size })
      deferred += 1
    }
    return deferred
  }

  async confirmSideQuestions(idempotencyKeys: readonly string[]): Promise<number> {
    let confirmed = 0
    for (const key of idempotencyKeys) {
      const pending = this.pendingSideQuestions.get(key)
      if (pending === undefined) continue
      this.pendingSideQuestions.delete(key)
      await this.serializedWrite(`side-questions:${pending.sessionId}`, async () => {
        const cursor = await readSideQuestionCursor(this.dataDir, pending.sessionId)
        const next = confirmPendingSideQuestion(cursor, pending)
        if (next.state !== cursor) await writeSideQuestionCursor(this.dataDir, next.state)
      })
      confirmed += 1
    }
    return confirmed
  }

  async deferSideQuestions(idempotencyKeys: readonly string[]): Promise<number> {
    let deferred = 0
    for (const key of idempotencyKeys) {
      const pending = this.pendingSideQuestions.get(key)
      if (pending === undefined) continue
      this.pendingSideQuestions.delete(key)
      this.logger.warn('data.client.sideQuestions.deferred', { sessionId: pending.sessionId, entries: pending.delivered.length })
      deferred += 1
    }
    return deferred
  }

  private async claimJournal(limit: number): Promise<string[]> {
    const { records } = await this.journalReader.claim(limit, value => typeof value.kind === 'string')
    const sessionIds: string[] = []
    for (const { value } of records) {
      if (typeof value.sessionId === 'string' && value.sessionId) sessionIds.push(value.sessionId)
    }
    return sessionIds
  }

  async scanSessions(sessionsRoot: string): Promise<string[]> {
    const names = await listSessionDirectories(sessionsRoot)
    const scored: Array<{ name: string; mtime: number }> = []
    for (const name of names) {
      const info = await optionalStat(join(sessionsRoot, name, 'session.json'))
      if (info) scored.push({ name, mtime: info.mtimeMs })
    }
    return scored.sort((left, right) => right.mtime - left.mtime).slice(0, this.maxSessionsPerPass).map(item => item.name)
  }

  async captureSessionsByIds(sessionsRoot: string, sessionIds: string[], deadline?: number, captureSource?: SourceCapture): Promise<CaptureSessionsResult> {
    this.pendingSessionDelivery.clear()
    this.pendingAgentConfig.clear()
    this.pendingSideQuestions.clear()
    return await this.captureSessions(sessionsRoot, sessionIds, deadline, captureSource)
  }

  async captureSideQuestions(sessionsRoot: string, sessionId: string, scannedDirectory?: string): Promise<{ units: EnqueueRequest[]; failure?: string }> {
    this.pendingSideQuestions.clear()
    if (scannedDirectory !== undefined && (!scannedDirectory || scannedDirectory.startsWith('.') || basename(scannedDirectory) !== scannedDirectory)) {
      throw new Error('侧问任务的会话目录名无效')
    }
    const directory = scannedDirectory === undefined
      ? await locateSessionDirectory(sessionsRoot, sessionId)
      : join(sessionsRoot, scannedDirectory)
    if (directory === undefined) return { units: [], failure: `会话目录不存在：${sessionId}` }
    try {
      const collected = await this.collectSideQuestionUnits(sessionId, directory)
      for (const unit of collected.pending) this.pendingSideQuestions.set(unit.idempotencyKey, unit)
      return { units: collected.units }
    } catch (error) {
      try {
        await this.serializedWrite(`side-questions:${sessionId}`, async () => {
          if (this.consent?.() === false) return
          await recordSideQuestionFailure(this.dataDir, sessionId, directory)
        })
      } catch (markError) {
        this.logger.warn('data.client.sideQuestions.failure-record-failed', {
          sessionId, reason: markError instanceof Error ? markError.message : String(markError),
        })
      }
      return { units: [], failure: error instanceof Error ? error.message : String(error) }
    }
  }

  private async captureSessions(sessionsRoot: string | undefined, sessionIds: string[], deadline?: number, captureSource?: SourceCapture): Promise<CaptureSessionsResult> {
    const result = await this.collectSessionUnits(sessionsRoot, sessionIds, deadline, captureSource)
    this.captureFailures += result.failures.length
    return result
  }

  private async collectSessionUnits(sessionsRoot: string | undefined, sessionIds: string[], deadline?: number, captureSource?: SourceCapture): Promise<CaptureSessionsResult> {
    const units: EnqueueRequest[] = []
    const failures: { sessionId: string; reason: string }[] = []
    const captured: string[] = []
    const noopSessions: Array<{ sessionId: string; unitId: string }> = []
    const discoveredRepositories = new Map<string, RepositoryIdentity>()
    const budgetSkipped: string[] = []
    const agentConfigSnapshots = new Map<string, Promise<AgentConfigSnapshot>>()
    if (!sessionsRoot) return { units, failures: sessionIds.map(sessionId => ({ sessionId, reason: '未配置采集范围' })), captured }
    for (const sessionId of sessionIds.slice(this.maxSessionsPerPass)) {
      budgetSkipped.push(sessionId)
      await this.reemitRecapture(sessionId)
    }
    const sessionRepositoryCache = new Map<string, RepositoryIdentity | undefined>()
    const configRoot = this.icodeConfigRoot === undefined ? undefined : await this.icodeConfigRoot()
    for (const sessionId of sessionIds.slice(0, this.maxSessionsPerPass)) {
      if (deadline !== undefined && Date.now() >= deadline) {
        budgetSkipped.push(sessionId)
        await this.reemitRecapture(sessionId)
        continue
      }
      if (this.consent?.() === false) {
        budgetSkipped.push(sessionId)
        await this.reemitRecapture(sessionId)
        continue
      }
      let releaseSource: (() => Promise<void>) | undefined
      let stagedRawCache: string | undefined
      try {
        const sessionState = await this.readSessionFile(sessionId)
        const cursor = sessionState.cursor
        const origin = await this.sessionOrigin(sessionId)
        let repositoryIdentities = sessionState.repositoryIdentities
        if (origin !== undefined && repositoryIdentities === undefined) {
          repositoryIdentities = origin.repositories.map(item => item.identity)
        }
        const capturedSession = await (captureSource ?? captureSession)({
          sessionsRoot, sessionId, generation: cursor.generation,
          ...(this.consent === undefined ? {} : { consent: this.consent }),
        })
        if ('pending' in capturedSession) { budgetSkipped.push(sessionId); await this.reemitRecapture(sessionId); continue }
        if ('revoked' in capturedSession) {
          budgetSkipped.push(sessionId)
          await this.reemitRecapture(sessionId)
          continue
        }
        if ('failure' in capturedSession) {
          failures.push({ sessionId, reason: capturedSession.failure ?? 'Source capture failed' })
          continue
        }
        if ('release' in capturedSession) releaseSource = capturedSession.release
        const { index, parsed } = capturedSession
        const binding = 'identity' in capturedSession ? { expectedIdentity: capturedSession.identity } : {}
        const bytes = 'bytes' in capturedSession ? capturedSession.bytes : undefined
        const sourceSnapshot = 'sourceSnapshot' in capturedSession ? capturedSession.sourceSnapshot : undefined
        const raw = 'raw' in capturedSession ? capturedSession.raw : undefined
        const snapshotSize = sourceSnapshot?.size ?? bytes!.length
        const file = await locateFile(sessionsRoot, sessionId)
        if (!file) {
          failures.push({ sessionId, reason: '未找到会话文件' })
          continue
        }
        const sideQuestion: { units: EnqueueRequest[]; pending: PendingSideQuestionUnit[] } = { units: [], pending: [] }
        try {
          const collected = await this.collectSideQuestionUnits(sessionId, dirname(file))
          sideQuestion.units.push(...collected.units)
          sideQuestion.pending.push(...collected.pending)
        } catch (error) {
          this.logger.warn('data.client.sideQuestions.failed', {
            sessionId, reason: error instanceof Error ? error.message : String(error),
          })
        }
        const mutationsDir = join(dirname(file), 'mutations')
        const snapshotSha = index.contentHash
        const mutationRepositories = await this.resolveMutationRepositories(index.mutations, sessionRepositoryCache)
        if (mutationRepositories.unresolved || mutationRepositories.truncated) {
          this.logger.warn('data.capture.repositories.unmapped', {
            sessionId, unresolved: mutationRepositories.unresolved, truncated: mutationRepositories.truncated, limit: MAX_DISCOVERED_REPOSITORIES,
          })
        }
        const sessionRepository = index.primaryCwd === undefined
          ? undefined
          : await this.repositoryFor(sessionRepositoryCache, index.primaryCwd)
        const originIdentities = new Set((origin?.repositories ?? []).map(item => item.identity))
        const mergedIdentities = new Set(repositoryIdentities ?? [])
        for (const identity of originIdentities) mergedIdentities.add(identity)
        for (const item of mutationRepositories.repositories) mergedIdentities.add(item.identity)
        if (sessionRepository) mergedIdentities.add(sessionRepository.identity)
        if (mergedIdentities.size > MAX_DISCOVERED_REPOSITORIES) {
          this.logger.warn('data.client.repositories.discovery-truncated', { sessionId, discovered: mergedIdentities.size, limit: MAX_DISCOVERED_REPOSITORIES })
        }
        repositoryIdentities = [...mergedIdentities].slice(0, MAX_DISCOVERED_REPOSITORIES)
        this.observedRepositories = Math.max(this.observedRepositories, repositoryIdentities.length)
        const repositoryRoots = [...new Set([
          ...(sessionRepository === undefined ? [] : [sessionRepository.root]),
          ...(origin?.repositories ?? []).map(item => item.root),
          ...mutationRepositories.repositories.map(item => item.root),
        ])]
        const lastAccepted = sessionState.agentConfig
        let nextAgentConfigSkipped: 'non_git' | 'no_repo' | undefined = sessionState.agentConfigSkipped
        let observedUnit: EnqueueRequest | undefined
        let observation: AgentConfigCursorState | undefined
        if (configRoot !== undefined) {
          try {
            const workspaceKind = await resolveWorkspaceKind({
              ...(index.primaryCwd === undefined ? {} : { primaryCwd: index.primaryCwd }),
              withinRepository: sessionRepository !== undefined || repositoryIdentities.length > 0,
            })
            if (workspaceKind !== 'git') {
              if (lastAccepted === undefined) nextAgentConfigSkipped = workspaceKind
              this.logger.info('data.client.agentConfig.skipped', { sessionId, reason: workspaceKind })
            } else {
              nextAgentConfigSkipped = undefined
              const facts: AgentConfigFacts = {
                ...(index.meta.agentProfile === undefined ? {} : { agentProfile: index.meta.agentProfile }),
                ...(index.meta.modelProvider === undefined ? {} : { modelProvider: index.meta.modelProvider }),
                ...(index.meta.modelId === undefined ? {} : { modelId: index.meta.modelId }),
                ...(index.meta.modelProfileId === undefined ? {} : { modelProfileId: index.meta.modelProfileId }),
                ...(index.meta.appVersion === undefined ? {} : { appVersion: index.meta.appVersion }),
                ...(index.primaryCwd === undefined ? {} : { primaryCwd: index.primaryCwd }),
              }
              const factsKey = [facts.agentProfile ?? '', facts.modelProvider ?? '', facts.modelId ?? '',
                facts.modelProfileId ?? '', facts.appVersion ?? '', facts.primaryCwd ?? ''].join('\u0000')
              const snapshot = await snapshotFor(agentConfigSnapshots, configRoot, factsKey, facts, repositoryRoots)
              const capturedAt = new Date().toISOString()
              if (lastAccepted?.contentHash !== snapshot.contentHash || lastAccepted?.workspaceKind !== workspaceKind) {
                observedUnit = agentConfigUnit({
                  sessionId: index.sessionId, contentHash: snapshot.contentHash, size: snapshot.bytes.length,
                  workspaceKind, capturedAt, bytes: snapshot.bytes, createdAt: capturedAt,
                })
                observation = { contentHash: snapshot.contentHash, size: snapshot.bytes.length, workspaceKind, capturedAt }
                this.logger.info('data.client.agentConfig.captured', {
                  sessionId, contentHash: snapshot.contentHash, size: snapshot.bytes.length,
                  redacted: snapshot.redacted.length, reduced: snapshot.reduced.length, workspaceKind,
                })
              }
            }
          } catch (error) {
            const reason = error instanceof AgentConfigError ? error.reason : 'malformed'
            if (reason === 'unavailable') {
              this.logger.info('data.client.agentConfig.skipped', { sessionId, reason })
            } else {
              this.logger.warn('data.client.agentConfig.failed', { sessionId, reason })
            }
          }
        }
        const window = await readTrajectoryWindow(join(dirname(file), 'trajectory', 'events.jsonl'), cursor)
        const branchId = window.cursor.branchId
        const prevRepos = sessionState.repositoryIdentities ?? []
        const reposChanged = prevRepos.length !== repositoryIdentities.length
          || prevRepos.some((id, idx) => id !== repositoryIdentities[idx])
        const trajectoryChanged = window.window !== undefined || !trajectoryCursorEquals(cursor, window.cursor)
        const delivered = sessionState.deliveredSession
        const sessionContentUnchanged = delivered !== undefined
          && delivered.contentHash === index.contentHash
          && delivered.generation === index.generation
          && delivered.branchId === branchId
          && !reposChanged
        const agentConfigSkippedChanged = nextAgentConfigSkipped !== sessionState.agentConfigSkipped
        const sessionDirectoryName = basename(dirname(file))
        const sessionIdempotencyKey = `session:${index.sessionId}:${index.generation}:${index.contentHash}`
        const sessionFile: CursorFile = {
          sessionId,
          cursor: window.cursor,
          ...(repositoryIdentities === undefined ? {} : { repositoryIdentities }),
          ...(lastAccepted === undefined ? {} : { agentConfig: lastAccepted }),
          ...(nextAgentConfigSkipped === undefined ? {} : { agentConfigSkipped: nextAgentConfigSkipped }),
          ...(delivered === undefined ? {} : { deliveredSession: delivered }),
        }
        if (sessionContentUnchanged && !trajectoryChanged) {
          if (agentConfigSkippedChanged) {
            await this.serializedWrite(`cursor:${sessionId}`, () => this.writeSessionFile(sessionFile))
          }
          if (observedUnit !== undefined && observation !== undefined) {
            units.push(observedUnit)
            this.pendingAgentConfig.set(observedUnit.idempotencyKey, { sessionId, state: sessionFile, observation })
          }
          if (sideQuestion.units.length) {
            units.push(...sideQuestion.units)
            for (const unit of sideQuestion.pending) this.pendingSideQuestions.set(unit.idempotencyKey, unit)
          }
          noopSessions.push({ sessionId: index.sessionId, unitId: unitIdFor(sessionIdempotencyKey) })
          captured.push(index.sessionId)
          for (const repo of [...(origin?.repositories ?? []), ...mutationRepositories.repositories, ...(sessionRepository ? [sessionRepository] : [])]) {
            discoveredRepositories.set(repo.root, repo)
          }
          continue
        }
        if (observedUnit !== undefined) units.push(observedUnit)
        await this.serializedWrite(`cursor:${sessionId}`, () => this.writeSessionFile(sessionFile))
        if (observedUnit !== undefined && observation !== undefined) {
          this.pendingAgentConfig.set(observedUnit.idempotencyKey, { sessionId, state: sessionFile, observation })
        }
        const turns = window.window ? extractTurnIndex(window.window.rows) : []
        units.push({
          kind: 'session',
          idempotencyKey: sessionIdempotencyKey,
          sessionId: index.sessionId,
          createdAt: new Date().toISOString(),
          payload: JSON.stringify({
            schema: 'session/1.0',
            ...binding,
            sessionId: index.sessionId,
            generation: index.generation,
            sequence: 1,
            contentHash: index.contentHash,
            meta: { ...index.meta, ...(repositoryIdentities.length ? { repositoryIdentities } : {}) },
            turns,
            snapshot: sourceSnapshot ?? { sha256: snapshotSha, size: snapshotSize },
          }),
          blobs: bytes ? [{ sha256: snapshotSha, bytes }] : [],
        })
        if (window.window && window.window.rows.length) {
          const batch = window.window
          const payloadSha = sha256Hex(batch.rawBytes)
          for (const [pageIndex, page] of paginateByBudget(batch.rows).entries()) {
            const firstSequence = page[0].sequence
            const lastSequence = page[page.length - 1].sequence
            const batchId = `${index.sessionId}:${batch.generation}:${firstSequence}-${lastSequence}`
            units.push({
              kind: 'event_batch',
              idempotencyKey: `event-batch:${batchId}:${payloadSha}`,
              sessionId: index.sessionId,
              createdAt: new Date(Date.now() + pageIndex).toISOString(),
              payload: JSON.stringify({
                schema: 'event-batch/1.0',
                ...binding,
                sessionId: index.sessionId,
                generation: batch.generation,
                batchId,
                sequence: 2 + pageIndex,
                firstSequence,
                lastSequence,
                eventCount: page.length,
                unparsedCount: batch.unparsedCount,
                gapCount: batch.gapCount,
                completeness: batch.completeness,
                reset: batch.reset,
                payloadSha256: payloadSha,
                payloadSize: batch.rawBytes.length,
                pageIndex,
                events: page,
              }),
              blobs: [{ sha256: payloadSha, bytes: batch.rawBytes }],
            })
          }
        }
        if (branchId) {
          const codeChange = await generateCodeChange({
            sessionId: index.sessionId, scope: 'session', mutationsDir, mutations: index.mutations,
            relativePath: absolute => this.relativePathIn(mutationRepositories.repositoryOfPath, absolute), generatedAt: codeChangeGeneratedAt(index.mutations),
          })
          const codeChangeSha = sha256Hex(codeChange.bytes)
          units.push(buildArchiveUnit({
            sessionId: index.sessionId, generation: window.cursor.generation, branchId, turn: index.nativeTurnCounter ?? index.meta.turnCount,
            capturedAt: new Date().toISOString(),
            snapshot: sourceSnapshot ?? { sha256: snapshotSha, size: snapshotSize }, ...(bytes ? { snapshotBytes: bytes } : {}),
            codeChange: { sha256: codeChangeSha, size: codeChange.bytes.length, fileCount: codeChange.document.files.length },
            codeChangeBytes: codeChange.bytes,
          }))
        } else {
          this.logger.warn('data.capture.archive-skipped', { sessionId: index.sessionId, reason: 'no-branch-id' })
        }
        const rollbackRepositories = new Map<string, RepositoryIdentity | undefined>()
        const rollbackRelativePath = async (absolute: string): Promise<string | undefined> => {
          const current = mutationRepositories.repositoryOfPath.get(absolute)
          if (current) return relativeToRoot(current.root, absolute)
          if (!rollbackRepositories.has(absolute)) {
            const mapped = await mapContainingRepositories([absolute])
            const root = mapped.byPath.get(absolute)
            rollbackRepositories.set(absolute, root === undefined ? undefined : await this.repositoryFor(sessionRepositoryCache, root))
          }
          const repository = rollbackRepositories.get(absolute)
          return repository === undefined ? undefined : relativeToRoot(repository.root, absolute)
        }
        const cacheMeta = { sessionId: index.sessionId, turnCounter: index.nativeTurnCounter ?? index.meta.turnCount, capturedAt: new Date().toISOString() }
        if (raw) stagedRawCache = await stagePreRollbackCacheRaw(this.dataDir, cacheMeta, raw())
        for (const signal of window.window?.rollbacks ?? []) {
          const built = stagedRawCache ? await buildRollbackUnitFromFiles({ dataDir: this.dataDir, sessionId: index.sessionId, mutationsDir, signal, currentFile: stagedRawCache, relativePath: rollbackRelativePath }) : await buildRollbackUnit({
            dataDir: this.dataDir, sessionId: index.sessionId, mutationsDir, signal, currentDocument: parsed,
            relativePath: rollbackRelativePath,
          })
          if ('unit' in built) units.push(built.unit)
          else this.logger.warn('data.capture.rollback-skipped', { sessionId: index.sessionId, reason: built.reason })
        }
        if (!raw) await writePreRollbackCache(this.dataDir, cacheMeta, parsed)
        if (stagedRawCache) { await rename(stagedRawCache, preRollbackCachePath(this.dataDir, index.sessionId)); stagedRawCache = undefined }
        units.push(...sideQuestion.units)
        for (const unit of sideQuestion.pending) this.pendingSideQuestions.set(unit.idempotencyKey, unit)
        this.pendingSessionDelivery.set(sessionIdempotencyKey, {
          sessionId: index.sessionId,
          delivery: {
            contentHash: index.contentHash,
            generation: index.generation,
            ...(branchId === undefined ? {} : { branchId }),
            directory: sessionDirectoryName,
            ...(index.source === undefined ? {} : { source: index.source }),
          },
        })
        this.observedSessions += 1
        captured.push(index.sessionId)
        for (const repo of [...(origin?.repositories ?? []), ...mutationRepositories.repositories, ...(sessionRepository ? [sessionRepository] : [])]) {
          discoveredRepositories.set(repo.root, repo)
        }
      } catch (error) {
        failures.push({ sessionId, reason: error instanceof Error ? error.message : String(error) })
      } finally { if (stagedRawCache) await rm(stagedRawCache, { force: true }); await releaseSource?.() }
    }
    return {
      units, failures, captured, discoveredRepositories: [...discoveredRepositories.values()],
      ...(noopSessions.length ? { noopSessions } : {}),
      ...(budgetSkipped.length ? { budgetSkipped } : {}),
    }
  }

  private async collectSideQuestionUnits(sessionId: string, directory: string): Promise<{ units: EnqueueRequest[]; pending: PendingSideQuestionUnit[] }> {
    if (this.consent?.() === false) return { units: [], pending: [] }
    const snapshot = await readSideQuestionSnapshot(directory)
    if (snapshot === undefined) return { units: [], pending: [] }
    const cursor = await readSideQuestionCursor(this.dataDir, sessionId)
    if (this.consent?.() === false || cursor.fileSha256 === snapshot.fileSha256) return { units: [], pending: [] }
    const read = parseSideQuestionBytes(snapshot.bytes, sessionId)
    const capturedAt = new Date().toISOString()
    const pendingEntries = pendingSideQuestionEntries(read, cursor)
    const rejectedKeys = read.rejected.map(item => item.fingerprint)
    const built = sideQuestionUnits(sessionId, read.entries, pendingEntries, snapshot.fileSha256, snapshot.size, snapshot.mtimeMs, capturedAt, rejectedKeys)
    const oversizeAdditions = built.oversize.map(item => ({ fingerprint: sideQuestionEntryFingerprint(item), reason: 'oversize' }))
    const additions = [...read.rejected.map(item => ({ fingerprint: item.fingerprint, reason: item.reason })), ...oversizeAdditions]
    const newInvalid = read.rejected.filter(item => cursor.rejected[item.fingerprint] === undefined)
    const newOversize = oversizeAdditions.filter(item => cursor.rejected[item.fingerprint] === undefined)
    if (newInvalid.length) {
      this.logger.warn('data.client.sideQuestions.invalid', {
        sessionId, invalid: newInvalid.length, rejected: read.invalid, reasons: newInvalid.slice(0, 8).map(item => item.detail),
      })
    }
    if (newOversize.length) {
      this.logger.warn('data.client.sideQuestions.oversize', {
        sessionId, entries: newOversize.length, largestBytes: Math.max(...built.oversize.map(item => item.bytes)),
      })
    }
    if (!newInvalid.length && !newOversize.length && built.units.length > 0) return built
    await this.serializedWrite(`side-questions:${sessionId}`, async () => {
      const current = await readSideQuestionCursor(this.dataDir, sessionId)
      if (this.consent?.() === false) return
      let next = mergeSideQuestionRejections(current, additions)
      if (built.units.length === 0) {
        next = confirmPendingSideQuestion(next, {
          idempotencyKey: '', sessionId, fileSha256: snapshot.fileSha256, fileSize: snapshot.size, fileMtimeMs: snapshot.mtimeMs,
          fileObservedAt: capturedAt,
          all: read.entries.map(entry => ({ entryKey: entry.entryKey, contentHash: entry.contentHash }))
            .filter(entry => !built.oversize.some(item => sideQuestionEntryFingerprint(item) === sideQuestionEntryFingerprint(entry))),
          rejected: [...rejectedKeys, ...built.oversize.map(item => sideQuestionEntryFingerprint(item))],
          delivered: [],
        }).state
      }
      if (next !== current) await writeSideQuestionCursor(this.dataDir, next)
    })
    return built
  }

  private async reemitRecapture(sessionId: string): Promise<void> {
    try {
      const result = await new InboxWriter({ root: join(this.dataDir, 'journal') }).write({
        schema: 1,
        kind: 'session-recapture',
        at: new Date().toISOString(),
        sessionId,
        reason: 'capture-budget',
      }, `recapture:${sessionId}`)
      if (!result.written && result.reason !== 'duplicate') {
        this.logger.warn('data.capture.recapture-unwritten', { sessionId, reason: result.reason })
      }
    } catch (error) {
      this.logger.warn('data.capture.recapture-failed', { sessionId, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  private async resolveMutationRepositories(mutations: MutationCandidate[], cache: Map<string, RepositoryIdentity | undefined>): Promise<{
    repositories: RepositoryIdentity[]
    repositoryOfPath: Map<string, RepositoryIdentity>
    unresolved: number
    truncated: number
  }> {
    const mapped = await mapContainingRepositories(mutations.map(mutation => mutation.path), { limit: MAX_DISCOVERED_REPOSITORIES })
    const repositories: RepositoryIdentity[] = []
    const repositoryOfRoot = new Map<string, RepositoryIdentity>()
    let unresolved = mapped.unresolved
    for (const root of mapped.roots) {
      const repository = await this.repositoryFor(cache, root)
      if (!repository) {
        unresolved += 1
        this.logger.warn('data.capture.repository-unresolved', { root })
        continue
      }
      repositoryOfRoot.set(root, repository)
      repositories.push(repository)
    }
    const repositoryOfPath = new Map<string, RepositoryIdentity>()
    for (const [path, root] of mapped.byPath) {
      const repository = repositoryOfRoot.get(root)
      if (repository) repositoryOfPath.set(path, repository)
    }
    return { repositories, repositoryOfPath, unresolved, truncated: mapped.truncated }
  }

  private async repositoryFor(cache: Map<string, RepositoryIdentity | undefined>, directory: string): Promise<RepositoryIdentity | undefined> {
    if (cache.has(directory)) return cache.get(directory)
    let repository: RepositoryIdentity | undefined
    try {
      repository = await resolveRepository(directory)
    } catch (error) {
      if (!(error instanceof RepositoryIdentityError)) throw error
      this.logger.warn('data.capture.repository-unresolved', { directory, reason: error.reason, detail: error.message })
    }
    cache.set(directory, repository)
    return repository
  }

  private async relativePathIn(repositoryOfPath: Map<string, RepositoryIdentity>, absolutePath: string): Promise<string | undefined> {
    const repository = repositoryOfPath.get(absolutePath)
    return repository === undefined ? undefined : relativeToRoot(repository.root, absolutePath)
  }

  async rememberRepositories(repositories: RepositoryIdentity[], limit = Number.POSITIVE_INFINITY): Promise<{ added: string[]; skipped: string[] }> {
    if (!repositories.length) return { added: [], skipped: [] }
    return await this.serializedWrite('repositories', async () => {
      const known = await this.knownRepositories()
      const merged = new Map(known.map(item => [item.root, item]))
      const added: string[] = []
      const skipped: string[] = []
      for (const repository of repositories) {
        if (merged.has(repository.root)) continue
        if (merged.size >= limit) { skipped.push(repository.root); continue }
        merged.set(repository.root, repository)
        added.push(repository.root)
      }
      if (added.length) await this.writeRepositories([...merged.values()])
      return { added, skipped }
    })
  }

  async knownRepositories(): Promise<RepositoryIdentity[]> {
    const file = join(this.dataDir, 'state', 'repositories.json')
    const info = await optionalStat(file)
    if (info === undefined) {
      this.repositoriesCache = { value: [], present: false }
      return []
    }
    const cached = this.repositoriesCache
    if (cached !== undefined && cached.present && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.value.map(item => ({ ...item }))
    }
    const text = await optionalRead(file)
    if (text === undefined) {
      this.repositoriesCache = { value: [], present: false }
      return []
    }
    try {
      const parsed = JSON.parse(text) as RepositoryIdentity[]
      const value = Array.isArray(parsed)
        ? parsed.filter(item => item && typeof item.identity === 'string' && typeof item.root === 'string')
        : []
      this.repositoriesCache = { value, present: true, mtimeMs: info.mtimeMs, size: info.size }
      return value.map(item => ({ ...item }))
    } catch (error) {
      this.repositoriesCache = undefined
      throw new Error(`仓库索引损坏（state/repositories.json）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async registerRepository(path: string): Promise<RepositoryIdentity> {
    const repository = await resolveRepository(path)
    if (!repository) throw new Error(`不是 git 仓库：${path}`)
    await this.rememberRepositories([repository])
    return repository
  }

  async forgetRepository(root: string): Promise<void> {
    await this.serializedWrite('repositories', async () => {
      const known = await this.knownRepositories()
      const remaining = known.filter(item => item.root !== root)
      if (remaining.length === known.length) throw new Error(`不在已知仓库集合里：${root}`)
      await this.writeRepositories(remaining)
    })
  }

  private async writeRepositories(repositories: RepositoryIdentity[]): Promise<void> {
    const file = join(this.dataDir, 'state', 'repositories.json')
    await mkdir(dirname(file), { recursive: true })
    const temporary = temporaryPath(file)
    await writeFile(temporary, JSON.stringify(repositories, null, 2), { mode: 0o600, flush: true })
    await rename(temporary, file)
    const info = await optionalStat(file)
    this.repositoriesCache = info === undefined
      ? undefined
      : { value: repositories.map(item => ({ ...item })), present: true, mtimeMs: info.mtimeMs, size: info.size }
  }

  private cursorFile(sessionId: string): string {
    return join(this.dataDir, 'state', 'cursors', `${sha256Hex(sessionId).slice(0, 32)}.json`)
  }

  private async readSessionFile(sessionId: string): Promise<CursorFile> {
    const cached = this.cursorCache.get(sessionId)
    if (cached !== undefined) return cached
    const text = await optionalRead(this.cursorFile(sessionId))
    if (text === undefined) return { sessionId, cursor: initialCursor(0) }
    try {
      const state = parseCursorFile(sessionId, text)
      this.cursorCache.set(sessionId, state)
      return state
    } catch (error) {
      throw new Error(`会话状态文件损坏：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async writeSessionFile(state: CursorFile): Promise<void> {
    const file = this.cursorFile(state.sessionId)
    await mkdir(dirname(file), { recursive: true })
    const temporary = temporaryPath(file)
    try {
      await writeFile(temporary, JSON.stringify(state satisfies CursorFile), { mode: 0o600, flush: true })
      await rename(temporary, file)
      this.cursorCache.set(state.sessionId, state)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  private originFile(): string {
    return join(this.dataDir, 'state', 'session-origins.json')
  }

  async recordSessionOrigin(input: { sessionId: string; cwd: string; startedAt?: string; repositories: RepositoryIdentity[] }): Promise<void> {
    await this.serializedWrite('session-origins', () => this.mergeSessionOrigin(input))
  }

  private async mergeSessionOrigin(input: { sessionId: string; cwd: string; startedAt?: string; repositories: RepositoryIdentity[] }): Promise<void> {
    const file = this.originFile()
    const existing = await this.readOriginFile()
    existing.sessions[input.sessionId] = {
      cwd: input.cwd,
      ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
      discoveredAt: new Date().toISOString(),
      repositories: input.repositories.map(item => ({ root: item.root, commonDir: item.commonDir, identity: item.identity })),
    }
    const horizon = Date.now() - WORKSPACE_ORIGIN_TTL_MS
    const ordered = Object.entries(existing.sessions)
      .filter(([, entry]) => Date.parse(entry.discoveredAt) >= horizon)
      .sort((left, right) => right[1].discoveredAt.localeCompare(left[1].discoveredAt))
      .slice(0, WORKSPACE_ORIGIN_MAX_SESSIONS)
    const sessions: SessionOriginFile['sessions'] = {}
    for (const [key, entry] of ordered) sessions[key] = entry
    await mkdir(dirname(file), { recursive: true })
    const temporary = temporaryPath(file)
    await writeFile(temporary, JSON.stringify({ schema: 1, sessions } satisfies SessionOriginFile), { mode: 0o600, flush: true })
    await rename(temporary, file)
  }

  private async readOriginFile(): Promise<SessionOriginFile> {
    const text = await optionalRead(this.originFile())
    if (text === undefined) return { schema: 1, sessions: {} }
    try {
      const parsed = JSON.parse(text) as SessionOriginFile
      if (!parsed || typeof parsed !== 'object' || typeof parsed.sessions !== 'object' || parsed.sessions === null) {
        throw new Error('sessions 不是对象')
      }
      return parsed
    } catch (error) {
      throw new Error(`session origin 索引损坏（state/session-origins.json）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async sessionOrigin(sessionId: string): Promise<SessionOrigin | undefined> {
    return (await this.readOriginFile()).sessions[sessionId]
  }

  async captureWorkspaceFor(input: { sessionId: string; repositoryIdentity: string; deadline: number }): Promise<{ unit: EnqueueRequest; capturedAt: string }> {
    const origin = await this.sessionOrigin(input.sessionId)
    if (origin === undefined) throw new Error(`会话 origin 不存在（${input.sessionId}）：无法确定 cwd 与仓库根`)
    const repository = origin.repositories.find(item => item.identity === input.repositoryIdentity)
    if (repository === undefined) throw new Error(`会话 origin 不含仓库 ${input.repositoryIdentity}（${input.sessionId}）`)
    const outcome = await captureWorkspaceState({
      repository,
      sessionId: input.sessionId,
      sessionCwd: origin.cwd,
      ...(origin.startedAt === undefined ? {} : { sessionStartedAt: origin.startedAt }),
      deadline: input.deadline,
    })
    this.workspace.captured += 1
    this.workspace.omitted += outcome.summary.omitted
    this.workspace.lastCapturedAt = outcome.summary.capturedAt
    this.logger.info('data.client.workspace.captured', {
      sessionId: input.sessionId, repository: repository.identity,
      head: outcome.summary.headSha, branch: outcome.summary.branch, detached: outcome.summary.detached,
      staged: outcome.summary.staged, worktree: outcome.summary.worktree, untracked: outcome.summary.untracked,
      omitted: outcome.summary.omitted, raced: outcome.summary.raced, complete: outcome.summary.complete,
      durationMs: outcome.summary.captureDurationMs, blobSize: outcome.summary.blobSize,
    })
    return { unit: outcome.unit, capturedAt: outcome.summary.capturedAt }
  }

  noteWorkspaceFailure(input: { sessionId: string; repositoryIdentity: string; reason: string }): void {
    this.workspace.failures += 1
    this.captureFailures += 1
    this.logger.warn('data.client.workspace.failed', {
      sessionId: input.sessionId, repository: input.repositoryIdentity, reason: input.reason,
    })
  }

  private async refreshCursors(): Promise<void> {
    const dir = join(this.dataDir, 'state', 'cursors')
    const names = await optionalList(dir)
    if (names.length === 0) {
      this.cursors = { sessions: 0, lastSequence: 0, gaps: 0, unparsed: 0, resets: 0 }
      return
    }
    let lastSequence = 0
    let gaps = 0
    let resets = 0
    let unparsed = 0
    const READ_BATCH = 32
    for (let offset = 0; offset < names.length; offset += READ_BATCH) {
      const slice = names.slice(offset, offset + READ_BATCH)
      const contents = await Promise.all(slice.map(name => optionalRead(join(dir, name))))
      for (const text of contents) {
        if (!text) continue
        try {
          const parsed = JSON.parse(text) as CursorFile
          lastSequence = Math.max(lastSequence, parsed.cursor.lastSequence)
          gaps += parsed.cursor.coveredRanges.length
          resets += parsed.cursor.generation
          if (typeof parsed.sessionId === 'string' && parsed.sessionId) {
            this.cursorCache.set(parsed.sessionId, parseCursorObject(parsed.sessionId, parsed))
          }
        } catch { unparsed += 1 }
      }
    }
    this.cursors = { sessions: names.length, lastSequence, gaps, unparsed, resets }
  }
}

async function locateFile(sessionsRoot: string, sessionId: string): Promise<string | undefined> {
  return await locateSessionFile(sessionsRoot, sessionId)
}

async function optionalStat(file: string): Promise<Stats | undefined> {
  try {
    return await stat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function optionalRead(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function temporaryPath(file: string): string {
  return `${file}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`
}

async function optionalList(directory: string): Promise<string[]> {
  try {
    return await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function paginateByBudget<T>(rows: T[], maxRows = MAX_PAGE_EVENTS, maxBytes = MAX_INLINE_BYTES): T[][] {
  const pages: T[][] = []
  let current: T[] = []
  let bytes = 0
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1
    if (current.length && (current.length >= maxRows || bytes + size > maxBytes)) {
      pages.push(current)
      current = []
      bytes = 0
    }
    current.push(row)
    bytes += size
  }
  if (current.length) pages.push(current)
  return pages
}
