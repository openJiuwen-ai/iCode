// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { MAX_DISCOVERED_REPOSITORIES } from '@icode-teams/internal-data-tools/repository-discovery'
import { checkedClientRequestIdentity, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { SessionExportMetadata } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { captureWatermarks } from './capture-watermarks.js'
import { stageNativeReport } from './shared-session/client.js'
import { agentSessionKey, sessionsRootStorageKey, sessionSourceKey } from './session-source.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { SessionCaptureListResult, SessionCaptureSource, SessionCaptureTextResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import type { SessionSnapshotExtractDomainTurn, SessionSnapshotExtractEvent, SessionSnapshotExtractResult, SessionSnapshotExtractTurn } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { isValidSessionSnapshotFormat } from '@icode-teams/internal-session-ui/session-sharing'
import type { EnqueueRequest } from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { paginateByBudget, type CaptureLogger, type CapturePipeline } from './capture.js'
import type { ExtractedDomainBridgeSession } from './domain-session-bridge.js'
import { resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'

const DEFAULT_MAX_SESSIONS_PER_SOURCE = 200
const MAX_EXTRACT_PAGES = 64
const MAX_EXPORT_BYTES = 512 * 1024 * 1024
export const DEFAULT_SOURCES_CACHE_TTL_MS = 6 * 60 * 60_000
export const DEFAULT_IDLE_LIST_TTL_MS = 6 * 60 * 60_000
const MAX_LOCAL_STAT_DEPTH = 3
const MAX_LOCAL_STAT_ENTRIES = 2_000
const LOCAL_STAT_BATCH = 32

export interface MultiAgentCaptureOptions {
  dataDir: string
  capture: Pick<CapturePipeline, 'registerRepository'>
  logger: CaptureLogger
  consent: () => boolean
  maxSessionsPerSource?: number
  sourcesCacheTtlMs?: number
  idleListTtlMs?: number
  probeLocalRoots?: boolean
  now?: () => number
}

export interface MultiAgentCaptureRunOptions {
  call: ManagedCall
  identity?: ClientRequestIdentity
  layer?: 'native' | 'text'
  listed?: SessionCaptureListResult
  admitUnits: (units: EnqueueRequest[]) => Promise<boolean>
  deadline?: number
  target?: { source: SessionCaptureSource; sessionIds: string[] }
  pendingBridges?: ReadonlyMap<string, string>
  configuredRoot?: string
  passiveAutoScan?: boolean
  forceRefreshSources?: boolean
  autoCollectSinceMs?: number
}

export interface MultiAgentCaptureResult {
  captured: number
  skipped: number
  failures: Array<{ adapterId: string; sessionId: string; reason: string }>
  bridgedSessions: ExtractedDomainBridgeSession[]
  capturedAdapterIds: string[]
  sourcesProbed: boolean
  sourcesFromCache: boolean
  skippedByLocalStat: number
  skippedByIdleThrottle: number
  skippedByBaseline: number
}

interface CachedSourceState {
  localRoot?: string
  localRootProbed: boolean
  lastFingerprint?: string
  lastListAt: number
  lastCaptured: number
  listFailure?: { reason: string; until: number }
  denied?: Map<string, { watermark: string; reason: string; until: number }>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

async function fingerprintLocalSessionRoot(root: string): Promise<string | undefined> {
  let rootInfo
  try {
    rootInfo = await stat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'enoent'
    throw error
  }
  if (!rootInfo.isDirectory()) return undefined

  const records: string[] = []
  let entryCount = 0
  let exceeded = false

  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (exceeded) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const subdirs: Array<{ path: string; rel: string }> = []
    const files: Array<{ path: string; rel: string }> = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      entryCount += 1
      if (entryCount > MAX_LOCAL_STAT_ENTRIES) {
        exceeded = true
        return
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth >= MAX_LOCAL_STAT_DEPTH) {
          exceeded = true
          return
        }
        subdirs.push({ path: full, rel })
      } else if (entry.isFile()) {
        files.push({ path: full, rel })
      }
    }
    for (let offset = 0; offset < files.length; offset += LOCAL_STAT_BATCH) {
      const slice = files.slice(offset, offset + LOCAL_STAT_BATCH)
      const stats = await Promise.all(slice.map(async item => {
        try {
          const info = await stat(item.path)
          return `${item.rel}\0${info.size}\0${info.mtimeMs}`
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        }
      }))
      for (const line of stats) {
        if (line !== undefined) records.push(line)
      }
    }
    for (const subdir of subdirs) {
      records.push(`d:${subdir.rel}`)
      await walk(subdir.path, subdir.rel, depth + 1)
      if (exceeded) return
    }
  }

  await walk(root, '', 0)
  if (exceeded) return undefined
  records.sort()
  const hash = createHash('sha256')
  hash.update(`n:${records.length}\n`)
  for (const record of records) {
    hash.update(record)
    hash.update('\n')
  }
  return hash.digest('hex')
}

interface ExportedSnapshotFile {
  metadata: SessionExportMetadata
  filePath: string
  format: string
  schemaVersion: number
  sha256: string
  sizeBytes: number
}

async function streamExportToFile(
  call: ManagedCall,
  owner: SessionCaptureSource['owner'],
  sessionId: string,
  stagingDir: string,
  consent: (() => boolean) | 'local-inspection',
  logger: CaptureLogger,
): Promise<ExportedSnapshotFile> {
  const opened = await call('agent-management', {
    action: 'session.export.open',
    sessionId,
    mode: 'full-stream',
    expectedOwner: owner,
  })
  if (!isRecord(opened) || typeof opened.handle !== 'string' || !opened.handle) {
    throw new Error('Invalid session.export.open response')
  }
  const handle = opened.handle
  await mkdir(stagingDir, { recursive: true, mode: 0o700 })
  const filePath = join(stagingDir, `multi-agent-capture-${randomUUID()}.tmp`)
  let fileHandle: Awaited<ReturnType<typeof open>> | undefined
  try {
    fileHandle = await open(filePath, 'wx', 0o600)
    const hash = createHash('sha256')
    let offset = 0
    let done = false
    let metadata: Record<string, unknown> | undefined
    while (!done) {
      if (consent !== 'local-inspection' && consent() !== true) {
        throw new Error('capture-consent-revoked')
      }
      const page = await call('agent-management', {
        action: 'session.export.read',
        owner,
        handle,
        offset,
      })
      if (!isRecord(page) || page.offset !== offset || typeof page.data !== 'string' || typeof page.done !== 'boolean') {
        throw new Error('Invalid session.export.read page')
      }
      const chunk = Buffer.from(page.data, 'base64')
      if (chunk.length > 262144 || chunk.toString('base64') !== page.data || page.nextOffset !== offset + chunk.length) {
        throw new Error('Invalid session.export.read cursor')
      }
      if (offset + chunk.length > MAX_EXPORT_BYTES) {
        throw new Error('Exported session snapshot exceeds byte budget')
      }
      if (chunk.length > 0) {
        hash.update(chunk)
        await fileHandle.write(chunk, 0, chunk.length, offset)
        offset += chunk.length
      }
      done = page.done
      if (done) {
        if (!isRecord(page.metadata)) throw new Error('Missing metadata on final session.export.read page')
        metadata = page.metadata
      }
    }
    await fileHandle.sync()
    const closed = fileHandle
    fileHandle = undefined
    await closed.close()

    const computedSha = hash.digest('hex')
    const format = typeof metadata?.format === 'string' ? metadata.format : ''
    const schemaVersion = typeof metadata?.schemaVersion === 'number' ? metadata.schemaVersion : 0
    const claimedSha = typeof metadata?.sha256 === 'string' ? metadata.sha256 : ''
    const claimedBytes = typeof metadata?.bytes === 'number' ? metadata.bytes : -1
    if (!isValidSessionSnapshotFormat(format) || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
      throw new Error('Invalid exported snapshot format metadata')
    }
    if (claimedBytes !== offset || claimedSha !== computedSha) {
      throw new Error('Exported snapshot digest or size mismatch')
    }
    if (!metadata || metadata.sessionId !== sessionId || typeof metadata.checkpoint !== 'string' || !metadata.checkpoint
      || metadata.history !== 'current-saved-branch' || metadata.completeness !== 'saved-native-state' ||
      !Number.isSafeInteger(metadata.turnCounter) || Number(metadata.turnCounter) < 0) throw new Error('Invalid exported snapshot metadata')
    return {
      metadata: metadata as unknown as SessionExportMetadata,
      filePath,
      format,
      schemaVersion,
      sha256: computedSha,
      sizeBytes: offset,
    }
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(closeError => {
        logger.warn('data.client.multi-agent-capture.stage-close-failed', {
          sessionId,
          reason: closeError instanceof Error ? closeError.message : String(closeError),
        })
      })
    }
    await rm(filePath, { force: true })
    throw error
  } finally {
    await call('agent-management', { action: 'session.export.close', owner, handle }).catch(closeError => {
      logger.warn('data.client.multi-agent-capture.export-close-failed', {
        adapterId: owner.adapterId,
        sessionId,
        reason: closeError instanceof Error ? closeError.message : String(closeError),
      })
    })
  }
}

export type CaptureSource = SessionCaptureSource
export type CapturePage = SessionCaptureListResult

export function captureInstanceKey({ environment, adapterId, instanceId }: CaptureSource['owner']): string {
  return sessionSourceKey(environment, adapterId, instanceId)
}

export function captureStorageKey(source: CaptureSource): string {
  return source.sessionsRoot === undefined ? captureInstanceKey(source.owner) : sessionsRootStorageKey(source.canonicalToolId, source.sessionsRoot)
}

export async function discoverAgentSources(call: ManagedCall, configuredRoot?: string): Promise<CaptureSource[]> {
  const response = await call('agent-management', {
    action: 'session.capture.sources',
    ...(configuredRoot === undefined ? {} : { configuredRoot: { format: 'codex-rollout-jsonl', sessionsRoot: configuredRoot } }),
  })
  if (!isRecord(response) || !Array.isArray(response.sources)) throw new Error('Agent 会话来源清单无效')
  return response.sources as CaptureSource[]
}

export async function listAgentSessions(call: ManagedCall, source: CaptureSource, limit: number, cursor?: string, inspectId?: string): Promise<CapturePage> {
  return await call('agent-management', {
    action: 'session.capture.list', owner: source.owner, limit,
    ...(inspectId ? { targetSessionIds: [inspectId] } : {}), ...(cursor ? { cursor } : {}),
  }) as CapturePage
}

export async function inspectAgentSession(call: ManagedCall, dataDir: string, source: CaptureSource, sessionId: string, logger: CaptureLogger) {
  const file = await streamExportToFile(call, source.owner, sessionId, join(dataDir, 'staging'), 'local-inspection', logger)
  try {
    const { index, cwd } = await call('agent-management', {
      action: 'session.snapshot.extract', filePath: file.filePath, format: file.format, skipTurns: true, skipEvents: true,
    }) as SessionSnapshotExtractResult
    if (index.sessionId !== sessionId || index.agentTool !== source.canonicalToolId) throw new Error('快照与所选会话不一致')
    return { index, cwd, sha256: file.sha256, sizeBytes: file.sizeBytes }
  } finally {
    await rm(file.filePath, { force: true })
  }
}

async function extractFullSnapshot(
  call: ManagedCall,
  format: string,
  filePath: string,
  skipText: boolean,
): Promise<{
  base: SessionSnapshotExtractResult
  turns: SessionSnapshotExtractTurn[]
  events: SessionSnapshotExtractEvent[]
  unparsedCount: number
  gapCount: number
  completeness: 'complete' | 'gapped' | 'unknown'
  domainTurns: SessionSnapshotExtractDomainTurn[]
  touchedFiles: string[]
}> {
  let eventCursor: number | undefined
  let turnCursor: number | undefined
  let eventsDone = false
  let turnsDone = skipText
  let first: SessionSnapshotExtractResult | undefined
  const turns: SessionSnapshotExtractTurn[] = []
  const events: SessionSnapshotExtractEvent[] = []
  const domainTurns: SessionSnapshotExtractDomainTurn[] = []
  const touchedFiles = new Set<string>()
  let unparsedCount = 0
  let gapCount = 0
  let completeness: 'complete' | 'gapped' | 'unknown' = 'complete'

  for (let page = 0; page < MAX_EXTRACT_PAGES; page++) {
    const response = await call('agent-management', {
      action: 'session.snapshot.extract',
      format,
      filePath,
      ...(eventsDone ? { skipEvents: true } : eventCursor !== undefined ? { eventCursor } : {}),
      ...(turnsDone ? { skipTurns: true } : turnCursor !== undefined ? { turnCursor } : {}),
    }) as SessionSnapshotExtractResult
    if (!isRecord(response) || !isRecord(response.index) || typeof response.index.sessionId !== 'string' || typeof response.index.agentTool !== 'string' || typeof response.index.sourceFormat !== 'string') {
      throw new Error('Invalid session.snapshot.extract response')
    }
    if (!first) {
      first = response
      if (Array.isArray(response.turns)) turns.push(...response.turns)
    }
    if (!eventsDone) {
      if (isRecord(response.eventsPage)) {
        if (Array.isArray(response.eventsPage.events)) events.push(...response.eventsPage.events)
        if (typeof response.eventsPage.unparsedCount === 'number') unparsedCount += response.eventsPage.unparsedCount
        if (typeof response.eventsPage.gapCount === 'number') gapCount += response.eventsPage.gapCount
        if (response.eventsPage.completeness === 'gapped') completeness = 'gapped'
        else if (response.eventsPage.completeness === 'unknown' && completeness === 'complete') completeness = 'unknown'
        if (typeof response.eventsPage.nextCursor === 'number' && Number.isSafeInteger(response.eventsPage.nextCursor)) {
          if (eventCursor !== undefined && response.eventsPage.nextCursor <= eventCursor) {
            throw new Error('Non-monotonic session.snapshot.extract eventCursor')
          }
          eventCursor = response.eventsPage.nextCursor
        } else {
          eventCursor = undefined
          eventsDone = true
        }
      } else {
        eventCursor = undefined
        eventsDone = true
      }
    }
    if (!turnsDone) {
      if (isRecord(response.domainTurnsPage)) {
        if (Array.isArray(response.domainTurnsPage.turns)) domainTurns.push(...response.domainTurnsPage.turns)
        if (Array.isArray(response.domainTurnsPage.touchedFiles)) {
          for (const path of response.domainTurnsPage.touchedFiles) {
            if (typeof path === 'string' && path) touchedFiles.add(path)
          }
        }
        if (typeof response.domainTurnsPage.nextCursor === 'number' && Number.isSafeInteger(response.domainTurnsPage.nextCursor)) {
          if (turnCursor !== undefined && response.domainTurnsPage.nextCursor <= turnCursor) {
            throw new Error('Non-monotonic session.snapshot.extract turnCursor')
          }
          turnCursor = response.domainTurnsPage.nextCursor
        } else {
          turnCursor = undefined
          turnsDone = true
        }
      } else {
        turnCursor = undefined
        turnsDone = true
      }
    }
    if (eventsDone && turnsDone) break
  }

  if (!eventsDone || !turnsDone) {
    throw new Error(`session.snapshot.extract exceeded max pages (${MAX_EXTRACT_PAGES})`)
  }

  if (!first) {
    throw new Error('session.snapshot.extract returned no data')
  }
  return {
    base: first,
    turns,
    events,
    unparsedCount,
    gapCount,
    completeness,
    domainTurns,
    touchedFiles: [...touchedFiles],
  }
}

export class MultiAgentCaptureRunner {
  private readonly dataDir: string
  private readonly capture: Pick<CapturePipeline, 'registerRepository'>
  private readonly logger: CaptureLogger
  private readonly consent: () => boolean
  private readonly maxSessionsPerSource: number
  private readonly sourcesCacheTtlMs: number
  private readonly idleListTtlMs: number
  private readonly probeLocalRoots: boolean
  private readonly now: () => number
  private cachedSources: { configuredRoot?: string; fetchedAt: number; rawSources: SessionCaptureSource[] } | undefined
  private readonly sourceStates = new Map<string, CachedSourceState>()

  constructor(options: MultiAgentCaptureOptions) {
    this.dataDir = options.dataDir
    this.capture = options.capture
    this.logger = options.logger
    this.consent = options.consent
    this.maxSessionsPerSource = options.maxSessionsPerSource ?? DEFAULT_MAX_SESSIONS_PER_SOURCE
    this.sourcesCacheTtlMs = options.sourcesCacheTtlMs ?? DEFAULT_SOURCES_CACHE_TTL_MS
    this.idleListTtlMs = options.idleListTtlMs ?? DEFAULT_IDLE_LIST_TTL_MS
    this.probeLocalRoots = options.probeLocalRoots ?? false
    this.now = options.now ?? Date.now
  }

  invalidateSourcesCache(): void {
    this.cachedSources = undefined
    this.sourceStates.clear()
  }

  async runPass(options: MultiAgentCaptureRunOptions): Promise<MultiAgentCaptureResult> {
    const failures: MultiAgentCaptureResult['failures'] = []
    const bridgedSessions: ExtractedDomainBridgeSession[] = []
    const capturedAdapters = new Set<string>()
    let captured = 0
    let skipped = 0
    let skippedByLocalStat = 0
    let skippedByIdleThrottle = 0
    let skippedByBaseline = 0

    const emptyResult = (extra: Partial<MultiAgentCaptureResult> = {}): MultiAgentCaptureResult => ({
      captured,
      skipped,
      failures,
      bridgedSessions,
      capturedAdapterIds: [...capturedAdapters],
      sourcesProbed: false,
      sourcesFromCache: false,
      skippedByLocalStat,
      skippedByIdleThrottle,
      skippedByBaseline,
      ...extra,
    })

    if (this.consent() !== true) {
      return emptyResult()
    }

    const nowMs = this.now()
    let rawSources: SessionCaptureSource[]
    let sourcesFromCache = false
    if (options.target) {
      rawSources = [options.target.source]
    } else if (this.cachedSources !== undefined
      && this.cachedSources.configuredRoot === options.configuredRoot
      && options.forceRefreshSources !== true
      && (nowMs - this.cachedSources.fetchedAt) < this.sourcesCacheTtlMs) {
      rawSources = this.cachedSources.rawSources
      sourcesFromCache = true
    } else {
      try {
        rawSources = await discoverAgentSources(options.call, options.configuredRoot)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        this.logger.warn('data.client.multi-agent-capture.sources-failed', { reason })
        failures.push({ adapterId: 'agent-management', sessionId: '*', reason })
        return emptyResult({ sourcesProbed: false, sourcesFromCache: false })
      }
      this.cachedSources = { configuredRoot: options.configuredRoot, fetchedAt: nowMs, rawSources }
    }

    const sources = rawSources.filter(source =>
      source?.owner?.adapterId
      && source.supportsCaptureList !== false
      && !(Array.isArray(source.snapshotFormats) && source.snapshotFormats.includes('icode-session-json'))
      && source.supportsExport === true,
    )
    if (sources.length === 0) {
      return emptyResult({
        sourcesProbed: true,
        sourcesFromCache,
      })
    }

    const account = checkedClientRequestIdentity(options.identity ?? await options.call('account-access', { action: 'request-identity' }))
    const watermarks = await captureWatermarks(this.dataDir, account)
    const stagingDir = join(this.dataDir, 'staging')
    const repoCache = new Map<string, RepositoryIdentity | undefined>()

    const resolveRepo = async (cwd: string): Promise<RepositoryIdentity | undefined> => {
      if (repoCache.has(cwd)) return repoCache.get(cwd)
      const repo = await resolveRepository(cwd)
      repoCache.set(cwd, repo)
      return repo
    }

    try {
      for (const source of sources) {
        if (this.consent() !== true) break
        if (options.deadline !== undefined && Date.now() >= options.deadline) break

        const sourceKey = captureInstanceKey(source.owner)
        const storageKey = captureStorageKey(source)
        const cacheKey = `${watermarks.scope}:${sourceKey}`
        let sourceState = this.sourceStates.get(cacheKey)
        if (!sourceState) {
          sourceState = { localRootProbed: false, lastListAt: 0, lastCaptured: 0 }
          this.sourceStates.set(cacheKey, sourceState)
        }

        const previousFailure = sourceState.listFailure
        if (options.passiveAutoScan && !options.forceRefreshSources && previousFailure && nowMs < previousFailure.until) {
          failures.push({ adapterId: source.owner.adapterId, sessionId: '*', reason: previousFailure.reason })
          continue
        }

        if (!options.target && this.probeLocalRoots && !sourceState.localRootProbed) {
          sourceState.localRootProbed = true
          try {
            const capabilities = await options.call('agent-management', {
              action: 'session.export.capabilities',
              owner: source.owner,
            })
            const capSource = isRecord(capabilities) && isRecord(capabilities.source) ? capabilities.source : undefined
            const root = capSource && typeof capSource.sessionsRoot === 'string' ? capSource.sessionsRoot.trim() : ''
            if (root && isAbsolute(root)) sourceState.localRoot = root
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            this.logger.warn('data.client.multi-agent-capture.capabilities-failed', {
              adapterId: source.owner.adapterId,
              reason,
            })
          }
        }

        let currentFingerprint: string | undefined
        if (!options.target && sourceState.localRoot !== undefined) {
          try {
            currentFingerprint = await fingerprintLocalSessionRoot(sourceState.localRoot)
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            this.logger.warn('data.client.multi-agent-capture.local-stat-failed', {
              adapterId: source.owner.adapterId,
              reason,
            })
            currentFingerprint = undefined
          }
          if (!previousFailure && options.passiveAutoScan === true
            && currentFingerprint !== undefined
            && sourceState.lastFingerprint !== undefined
            && currentFingerprint === sourceState.lastFingerprint) {
            skippedByLocalStat += 1
            continue
          }
        } else if (!previousFailure && options.passiveAutoScan === true
          && sourceState.lastListAt > 0
          && sourceState.lastCaptured === 0
          && (nowMs - sourceState.lastListAt) < this.idleListTtlMs) {
          skippedByIdleThrottle += 1
          continue
        }

        let listed: SessionCaptureListResult
        try {
          listed = options.listed ?? await options.call('agent-management', {
            action: 'session.capture.list',
            owner: source.owner,
            limit: this.maxSessionsPerSource,
            ...(options.target ? { targetSessionIds: options.target.sessionIds } : {}),
            ...(options.autoCollectSinceMs !== undefined ? { modifiedAfterMs: Math.trunc(options.autoCollectSinceMs) } : {}),
          }) as SessionCaptureListResult
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          sourceState.listFailure = { reason, until: previousFailure?.reason === reason ? this.now() + 15 * 60_000 : 0 }
          this.logger.warn('data.client.multi-agent-capture.list-failed', { adapterId: source.owner.adapterId, reason })
          failures.push({ adapterId: source.owner.adapterId, sessionId: '*', reason })
          continue
        }

        sourceState.listFailure = undefined
        const items = Array.isArray(listed?.items) ? listed.items : []
        const denied = sourceState.denied
        sourceState.denied = new Map()
        let sourceCaptured = 0
        let sourceHadFailure = false
        let sourceAborted = false
        for (const item of items) {
          if (this.consent() !== true) { sourceAborted = true; break }
          if (options.deadline !== undefined && Date.now() >= options.deadline) { sourceAborted = true; break }

          if (options.target && !options.target.sessionIds.includes(item.sessionId)) continue
          const prev = watermarks.get(storageKey, item.sessionId)
          const pendingHash = options.pendingBridges?.get(item.sessionId)
          if (options.autoCollectSinceMs !== undefined
            && prev === undefined
            && typeof item.updatedAtMs === 'number'
            && Number.isFinite(item.updatedAtMs)
            && Math.floor(item.updatedAtMs) <= options.autoCollectSinceMs) {
            skipped += 1
            skippedByBaseline += 1
            continue
          }

          if (source.supportsCaptureText && options.layer !== 'native') {
            bridgedSessions.push({
              sessionId: item.sessionId, sourceKey, filePath: item.filePath, watermark: item.watermark, contentHash: item.watermark,
              turns: [], nativeOwner: source.owner, title: item.title, cwd: item.cwd, tool: source.canonicalToolId,
              readText: async cursor => await options.call('agent-management', {
                action: 'session.capture.text', owner: source.owner, sessionId: item.sessionId, ...(cursor ? { cursor } : {}),
              }) as SessionCaptureTextResult,
            })
          }
          if (options.layer === 'text') {
            if (!source.supportsCaptureText) failures.push({ adapterId: source.owner.adapterId, sessionId: item.sessionId, reason: '当前 Agent 不支持读取问答' })
            continue
          }
          if (!options.target && prev && prev.watermark === item.watermark && pendingHash !== prev.contentHash) {
            skipped += 1
            continue
          }
          const refusal = denied?.get(item.sessionId)
          if (options.passiveAutoScan && !options.forceRefreshSources && refusal && refusal.watermark === item.watermark && nowMs < refusal.until) {
            sourceState.denied.set(item.sessionId, refusal)
            failures.push({ adapterId: source.owner.adapterId, sessionId: item.sessionId, reason: refusal.reason })
            sourceHadFailure = true
            continue
          }
          let stagedPath: string | undefined
          try {
            const exported = await streamExportToFile(options.call, source.owner, item.sessionId, stagingDir, this.consent, this.logger)
            stagedPath = exported.filePath

            if (!options.target && pendingHash !== exported.sha256 && prev?.contentHash === exported.sha256) {
              watermarks.set(storageKey, item.sessionId, item.watermark, exported.sha256)
              skipped += 1
              continue
            }

            const extracted = await extractFullSnapshot(options.call, exported.format, stagedPath, source.supportsCaptureText === true || options.layer === 'native')
            const idx = extracted.base.index
            if (idx.sessionId !== item.sessionId || idx.agentTool !== source.canonicalToolId) {
              throw new Error('快照的会话 ID 或 Agent 与清单不一致')
            }
            let resolvedLocalFile = item.filePath
            if (source.supportsCaptureText) {
              const current = await listAgentSessions(options.call, source, 1, undefined, item.sessionId)
              const latest = current.items.find(entry => entry.sessionId === item.sessionId)
              if (latest?.watermark !== item.watermark) {
                throw new Error('会话在导出期间发生变化，请重新采集')
              }
              resolvedLocalFile = latest.filePath
            }
            const units: EnqueueRequest[] = []
            const repositoryIdentities: string[] = []
            const effectiveCwd = extracted.base.cwd ?? item.cwd
            const collectBridge = () => {
              if (source.supportsCaptureText || options.layer === 'native' || !extracted.domainTurns.length) return
              bridgedSessions.push({
                sessionId: idx.sessionId,
                watermark: item.watermark,
                contentHash: exported.sha256,
                ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
                ...(idx.title ? { title: idx.title } : {}),
                tool: idx.agentTool,
                adapterId: source.owner.adapterId,
                nativeOwner: source.owner,
                ...(resolvedLocalFile ? { filePath: resolvedLocalFile } : {}),
                turns: extracted.domainTurns,
                ...(extracted.touchedFiles.length > 0 ? { touchedFiles: extracted.touchedFiles } : {}),
              })
            }
            if (pendingHash === exported.sha256 && prev?.contentHash === pendingHash) {
              collectBridge()
              skipped++
              continue
            }
            const directories = new Set<string>()
            if (effectiveCwd && isAbsolute(effectiveCwd)) directories.add(effectiveCwd)
            for (const mutation of idx.mutations ?? []) {
              if (isAbsolute(mutation.path)) directories.add(dirname(mutation.path))
            }
            for (const directory of directories) {
              const repo = await resolveRepo(directory)
              if (!repo || repositoryIdentities.includes(repo.identity)) continue
              repositoryIdentities.push(repo.identity)
              await this.capture.registerRepository(repo.root)
              if (repositoryIdentities.length >= MAX_DISCOVERED_REPOSITORIES) break
            }

            const nowIso = new Date().toISOString()
            const meta = {
              ...(idx.title !== undefined ? { title: idx.title } : {}),
              ...(idx.agentProfile !== undefined ? { agentProfile: idx.agentProfile } : {}),
              ...(idx.modelProvider !== undefined ? { modelProvider: idx.modelProvider } : {}),
              ...(idx.modelId !== undefined ? { modelId: idx.modelId } : {}),
              ...(idx.modelProfileId !== undefined ? { modelProfileId: idx.modelProfileId } : {}),
              ...(idx.appVersion !== undefined ? { appVersion: idx.appVersion } : {}),
              ...(idx.parentSessionId !== undefined ? { parentSessionId: idx.parentSessionId } : {}),
              createdAt: idx.createdAt ?? nowIso,
              updatedAt: idx.updatedAt ?? nowIso,
              schemaVersion: idx.schemaVersion,
              turnCount: idx.turnCount,
              messageCount: idx.messageCount,
              totalTokens: idx.totalTokens,
              ...(repositoryIdentities.length > 0
                ? { repositoryIdentities }
                : {}),
            }

            const locator = await stageNativeReport({
              dataDir: this.dataDir, account, owner: source.owner, sourcePath: resolvedLocalFile,
              metadata: exported.metadata, content: stagedPath, watermark: item.watermark, cwd: effectiveCwd, title: idx.title, consent: this.consent,
            })
            units.push({
              kind: 'session',
              idempotencyKey: agentSessionKey(storageKey, idx.sessionId, 0, exported.sha256),
              sessionId: idx.sessionId,
              createdAt: nowIso,
              payload: JSON.stringify({
                schema: 'session/1.0',
                agentTool: idx.agentTool,
                storageKey,
                sourceFormat: idx.sourceFormat,
                sessionId: idx.sessionId,
                generation: 0,
                sequence: 1,
                contentHash: exported.sha256,
                meta,
                turns: extracted.turns,
                snapshot: { sha256: exported.sha256, size: exported.sizeBytes, source: locator },
                expectedIdentity: account,
              }),
            })

            if (extracted.events.length > 0) {
              for (const [pageIndex, page] of paginateByBudget(extracted.events).entries()) {
                const firstSequence = page[0]!.sequence
                const lastSequence = page[page.length - 1]!.sequence
                const batchId = `${idx.sessionId}:0:${firstSequence}-${lastSequence}`
                units.push({
                  kind: 'event_batch',
                  idempotencyKey: `event-batch:${storageKey}:${batchId}:${exported.sha256}`,
                  sessionId: idx.sessionId,
                  createdAt: new Date(Date.now() + pageIndex).toISOString(),
                  payload: JSON.stringify({
                    schema: 'event-batch/1.0',
                    agentTool: idx.agentTool, storageKey,
                    sessionId: idx.sessionId,
                    generation: 0,
                    batchId,
                    sequence: 2 + pageIndex,
                    firstSequence,
                    lastSequence,
                    eventCount: page.length,
                    unparsedCount: pageIndex === 0 ? extracted.unparsedCount : 0,
                    gapCount: pageIndex === 0 ? extracted.gapCount : 0,
                    completeness: extracted.completeness,
                    reset: false,
                    payloadSha256: exported.sha256,
                    payloadSize: exported.sizeBytes,
                    payloadSource: locator, expectedIdentity: account,
                    pageIndex,
                    events: page,
                  }),
                    })
              }
            }

            const admitted = await options.admitUnits(units)
            if (!admitted) {
              sourceAborted = true
              break
            }

            watermarks.set(storageKey, item.sessionId, item.watermark, exported.sha256)
            captured += 1
            sourceCaptured += 1
            capturedAdapters.add(source.owner.adapterId)

            collectBridge()
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            if (reason === 'capture-consent-revoked') { sourceAborted = true; break }
            if (/^(unsafe-path|permission-denied):/.test(reason)) {
              sourceState.denied.set(item.sessionId, { watermark: item.watermark, reason, until: nowMs + 15 * 60_000 })
            }
            this.logger.warn('data.client.multi-agent-capture.session-failed', {
              adapterId: source.owner.adapterId,
              sessionId: item.sessionId,
              reason,
            })
            failures.push({ adapterId: source.owner.adapterId, sessionId: item.sessionId, reason })
            sourceHadFailure = true
          } finally {
            if (stagedPath) await rm(stagedPath, { force: true })
          }
        }

        if (!options.target && !sourceHadFailure && !sourceAborted) {
          sourceState.lastListAt = nowMs
          sourceState.lastCaptured = sourceCaptured
          if (currentFingerprint !== undefined) {
            sourceState.lastFingerprint = currentFingerprint
          }
        }
      }
    } finally {
      await watermarks.flush()
    }

    return emptyResult({
      sourcesProbed: true,
      sourcesFromCache,
    })
  }
}
