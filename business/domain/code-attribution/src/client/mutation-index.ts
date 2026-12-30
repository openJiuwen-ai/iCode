// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { effectiveTEnd, type MutationIndex, type MutationIndexEntry } from './adoption.js'
import { relativeToRoot, resolveRepository, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { mapContainingRepositories, RepositoryIdentityError } from '@icode-teams/internal-data-tools/repository-discovery'
import { captureSession, listSessionDirectories, locateSessionFile, shortSessionDirectory, type MutationCandidate, type SourceCapture } from '@icode-teams/internal-data-tools/icode-session'

const MAX_SESSIONS_PER_ROUND = 16
const ROUND_BUDGET_MS = 10_000
const MAX_FAILED_RETRIES_PER_ROUND = 4

export interface LazyIndexLogger {
  warn(message: string, detail?: unknown): void
}

export interface IndexCoverage {
  pending: number
  failed: number
  evicted: number
  indexed: number
  removed: number
}

export interface LazyIndexInput {
  captureSource?: SourceCapture
  dataDir: string
  sessionsRoot: string
  index: MutationIndex
  logger?: LazyIndexLogger
  now?: () => number
  budgetMs?: number
  maxSessions?: number
  consent?: () => boolean
}

export type CoverageSnapshot = Pick<IndexCoverage, 'pending' | 'failed' | 'evicted'>

export async function buildSessionEntries(input: {
  sessionId: string
  sessionCreatedAt: number
  mutations: MutationCandidate[]
  repositoryOfPath: Map<string, RepositoryIdentity>
}): Promise<{ repositories: Array<{ repository: RepositoryIdentity; entries: MutationIndexEntry[] }>; skipped: number }> {
  const byRepository = new Map<string, { repository: RepositoryIdentity; entries: MutationIndexEntry[] }>()
  let skipped = 0
  for (const mutation of input.mutations) {
    if (!mutation.afterHash) { skipped += 1; continue }
    const repository = input.repositoryOfPath.get(mutation.path)
    if (!repository) { skipped += 1; continue }
    const relative = await relativeToRoot(repository.root, mutation.path)
    if (!relative) { skipped += 1; continue }
    const { tEnd, timePrecision } = effectiveTEnd({ ...mutation, path: relative }, input.sessionCreatedAt)
    const entry: MutationIndexEntry = { ...mutation, path: relative, tEnd, timePrecision }
    const group = byRepository.get(repository.root) ?? { repository, entries: [] }
    group.entries.push(entry)
    byRepository.set(repository.root, group)
  }
  return { repositories: [...byRepository.values()], skipped }
}

async function orderByRecency(sessionsRoot: string, sessionIds: string[]): Promise<string[]> {
  const scored: Array<{ id: string; mtime: number }> = []
  for (const id of sessionIds) {
    const info = await stat(join(sessionsRoot, id, 'session.json')).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    scored.push({ id, mtime: info?.mtimeMs ?? 0 })
  }
  return scored.sort((left, right) => right.mtime - left.mtime || left.id.localeCompare(right.id)).map(item => item.id)
}

function directoryNamesOfSession(sessionId: string, directory?: string): string[] {
  return [...new Set([sessionId, shortSessionDirectory(sessionId), ...(directory === undefined ? [] : [directory])])]
}

function coveredDirectoryNames(projections: Iterable<{ sessionId: string; directory?: string }>): Set<string> {
  const covered = new Set<string>()
  for (const projection of projections) {
    for (const name of directoryNamesOfSession(projection.sessionId, projection.directory)) covered.add(name)
  }
  return covered
}

function failedMarkerIsLive(id: string, directories: string[]): boolean {
  return directoryNamesOfSession(id).some(name => directories.includes(name))
}

const STAT_SUSPECTS_BATCH = 32

export async function sourceStatSuspects(input: {
  sessionsRoot: string
  projections: Array<{ sessionId: string; directory?: string; source?: { mtimeMs: number; size: number } }>
}): Promise<Array<{ id: string; directory?: string }>> {
  const candidates = input.projections.filter(projection => projection.source !== undefined)
  const suspects: Array<{ id: string; directory?: string }> = []
  for (let offset = 0; offset < candidates.length; offset += STAT_SUSPECTS_BATCH) {
    const slice = candidates.slice(offset, offset + STAT_SUSPECTS_BATCH)
    const results = await Promise.all(slice.map(async projection => {
      const expected = projection.source!
      const directFile = projection.directory === undefined
        ? undefined
        : join(input.sessionsRoot, projection.directory, 'session.json')
      if (directFile !== undefined) {
        const directInfo = await stat(directFile).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        })
        if (directInfo !== undefined && directInfo.mtimeMs === expected.mtimeMs && directInfo.size === expected.size) {
          return undefined
        }
      }
      const canonical = await locateSessionFile(input.sessionsRoot, projection.sessionId)
      if (canonical !== undefined && canonical !== directFile) {
        const canonicalInfo = await stat(canonical).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        })
        if (canonicalInfo !== undefined && canonicalInfo.mtimeMs === expected.mtimeMs && canonicalInfo.size === expected.size) {
          return undefined
        }
      }
      return { id: projection.sessionId, ...(projection.directory === undefined ? {} : { directory: projection.directory }) }
    }))
    for (const item of results) {
      if (item !== undefined) suspects.push(item)
    }
  }
  return suspects
}

export async function ensureIndexCoverage(input: LazyIndexInput): Promise<IndexCoverage> {
  const clock = input.now ?? Date.now
  const deadline = clock() + (input.budgetMs ?? ROUND_BUDGET_MS)
  const maxSessions = input.maxSessions ?? MAX_SESSIONS_PER_ROUND
  const index = input.index
  const projections = await index.sessionProjections()
  const directories = await listSessionDirectories(input.sessionsRoot)
  const covered = coveredDirectoryNames(projections)

  const removed = await index.removeSessions(projections
    .filter(projection => !directoryNamesOfSession(projection.sessionId, projection.directory).some(name => directories.includes(name)))
    .map(projection => projection.sessionId))
  if (removed) input.logger?.warn('code-attribution.index.sessions-removed', { removed })

  const markerProjection = (ids: string[]): { ids: string[]; names: Set<string> } => {
    const live: string[] = []
    const names = new Set<string>()
    for (const id of ids) {
      if (!failedMarkerIsLive(id, directories)) continue
      live.push(id)
      for (const name of directoryNamesOfSession(id)) names.add(name)
    }
    return { ids: live, names }
  }
  const rawFailed = await index.failedSessions()
  const { ids: failed, names: failedNames } = markerProjection(rawFailed)
  if (failed.length !== rawFailed.length) {
    for (const id of rawFailed) if (!failedMarkerIsLive(id, directories)) await index.clearSessionFailed(id)
  }
  const evictedNames = new Set<string>()
  for (const record of await index.evictedRecords()) {
    for (const name of directoryNamesOfSession(record.id, record.directory)) evictedNames.add(name)
  }

  const repositoryCache = new Map<string, RepositoryIdentity | undefined>()
  const repositoryOfPath = new Map<string, RepositoryIdentity>()
  const pending = await orderByRecency(input.sessionsRoot, directories.filter(id => !covered.has(id) && !evictedNames.has(id)))
  const coveredFailed = projections
    .filter(projection => directoryNamesOfSession(projection.sessionId, projection.directory).some(name => failedNames.has(name)))
    .map(projection => ({ id: projection.sessionId, directory: projection.directory ?? projection.sessionId }))
  const coveredFailedIds = new Set(coveredFailed.map(item => item.id))
  const statSuspects = await sourceStatSuspects({
    sessionsRoot: input.sessionsRoot,
    projections: projections.filter(projection => !coveredFailedIds.has(projection.sessionId)),
  })
  let processed = 0
  let retries = 0
  const queued = new Set<string>()
  for (const work of [
    ...statSuspects.map(item => ({ id: item.id, directory: item.directory ?? item.id, retry: false })),
    ...pending.map(id => ({ id, directory: id, retry: failedNames.has(id) })),
    ...coveredFailed.map(item => ({ ...item, retry: true })),
  ]) {
    if (queued.has(work.id)) continue
    queued.add(work.id)
    if (processed >= maxSessions || clock() >= deadline) break
    if (input.consent?.() === false) break
    if (work.retry) {
      if (retries >= MAX_FAILED_RETRIES_PER_ROUND) continue
      retries += 1
    }
    processed += 1
    try {
      const captured = await (input.captureSource ?? captureSession)({
        sessionsRoot: input.sessionsRoot,
        sessionId: work.id,
        generation: 0,
        directory: work.directory,
        ...(input.consent === undefined ? {} : { consent: input.consent }),
      })
      if ('pending' in captured) continue
      if ('revoked' in captured) break
      if ('failure' in captured) throw new Error(captured.failure)
      const { index: session } = captured
      const createdAt = Date.parse(session.meta.createdAt)
      const sessionCreatedAt = Number.isFinite(createdAt) ? createdAt : 0
      const mapped = await mapContainingRepositories(session.mutations.map(mutation => mutation.path))
      for (const root of mapped.roots) {
        if (!repositoryCache.has(root)) {
          let resolved: RepositoryIdentity | undefined
          try {
            resolved = await resolveRepository(root)
          } catch (error) {
            if (!(error instanceof RepositoryIdentityError)) throw error
            resolved = undefined
          }
          repositoryCache.set(root, resolved ?? undefined)
          if (!resolved) input.logger?.warn('code-attribution.index.repository-unresolved', { root })
        }
      }
      for (const [path, root] of mapped.byPath) {
        const repository = repositoryCache.get(root)
        if (repository) repositoryOfPath.set(path, repository)
      }
      const { repositories } = await buildSessionEntries({
        sessionId: session.sessionId,
        sessionCreatedAt,
        mutations: session.mutations,
        repositoryOfPath,
      })
      const replaced = await index.replaceSession({
        sessionId: session.sessionId,
        directory: work.directory,
        contentHash: session.contentHash,
        ...(session.source === undefined ? {} : { source: session.source }),
        sessionCreatedAt,
        repositories,
      }, { ...(input.consent === undefined ? {} : { authorize: input.consent }) })
      if (replaced.revoked) break
      await index.clearSessionFailed(work.id)
      if (work.directory !== work.id && work.directory !== shortSessionDirectory(work.id)) {
        await index.clearSessionFailed(work.directory)
      }
    } catch (error) {
      const authorization = { ...(input.consent === undefined ? {} : { authorize: input.consent }) }
      await index.markSessionFailed(work.id, authorization)
      if (work.directory !== work.id && work.directory !== shortSessionDirectory(work.id)) {
        await index.markSessionFailed(work.directory, authorization)
      }
      input.logger?.warn('code-attribution.index.session-failed', { sessionId: work.id, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  const finalProjections = await index.sessionProjections()
  const { ids: finalFailed, names: finalFailedNames } = markerProjection(await index.failedSessions())
  const finalCovered = coveredDirectoryNames(finalProjections)
  const initialIds = new Set(projections.map(projection => projection.sessionId))
  const finalAccountable = finalProjections.filter(projection =>
    !directoryNamesOfSession(projection.sessionId, projection.directory).some(name => finalFailedNames.has(name)))
  const revoked = input.consent?.() === false
  const finalStatSuspects = revoked ? [] : await sourceStatSuspects({ sessionsRoot: input.sessionsRoot, projections: finalAccountable })
  return {
    pending: directories.filter(id => !finalCovered.has(id) && !finalFailedNames.has(id) && !evictedNames.has(id)).length + finalStatSuspects.length,
    failed: finalFailed.length,
    evicted: directories.filter(id => evictedNames.has(id)).length,
    indexed: finalProjections.filter(projection => !initialIds.has(projection.sessionId)).length,
    removed,
  }
}

export async function indexCoverageSnapshot(input: { dataDir: string; sessionsRoot: string; index: MutationIndex }): Promise<IndexCoverage> {
  const [projections, directories, rawFailed, evictedRecords] = await Promise.all([
    input.index.sessionProjections(),
    listSessionDirectories(input.sessionsRoot).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
      throw error
    }),
    input.index.failedSessions(),
    input.index.evictedRecords(),
  ])
  const failedIds = rawFailed.filter(id => failedMarkerIsLive(id, directories))
  const failedNames = new Set<string>()
  for (const id of failedIds) for (const name of directoryNamesOfSession(id)) failedNames.add(name)
  const evictedNames = new Set<string>()
  for (const record of evictedRecords) {
    for (const name of directoryNamesOfSession(record.id, record.directory)) evictedNames.add(name)
  }
  const covered = coveredDirectoryNames(projections)
  const accountable = projections.filter(projection =>
    !directoryNamesOfSession(projection.sessionId, projection.directory).some(name => failedNames.has(name)))
  const statSuspects = await sourceStatSuspects({ sessionsRoot: input.sessionsRoot, projections: accountable })
  return {
    pending: directories.filter(id => !covered.has(id) && !failedNames.has(id) && !evictedNames.has(id)).length + statSuspects.length,
    failed: failedIds.length,
    evicted: directories.filter(id => evictedNames.has(id)).length,
    indexed: projections.length,
    removed: 0,
  }
}

export async function indexStatusProjection(input: { dataDir: string; sessionsRoot?: string; index: MutationIndex }): Promise<{
  entryCount: number
  entryBudget: number
  evictedSessions: number
  evictedEntries: number
  overBudget: boolean
  indexedSessions: number
  pendingSessions: number
  failedSessions: number
  excludedSessions: number
  sizeBytes: number
}> {
  const [coverage, sizeBytes] = await Promise.all([
    input.sessionsRoot === undefined
      ? input.index.failedSessions().then(list => ({ indexed: 0, pending: 0, failed: list.length, evicted: 0 }))
      : indexCoverageSnapshot({ dataDir: input.dataDir, sessionsRoot: input.sessionsRoot, index: input.index }),
    input.index.sizeBytes(),
  ])
  const stats = input.index.stats()
  return {
    entryCount: stats.entryCount,
    entryBudget: stats.entryBudget,
    evictedSessions: stats.evictedSessions,
    evictedEntries: stats.evictedEntries,
    overBudget: stats.overBudget,
    indexedSessions: coverage.indexed,
    pendingSessions: coverage.pending,
    failedSessions: coverage.failed,
    excludedSessions: coverage.evicted,
    sizeBytes,
  }
}
