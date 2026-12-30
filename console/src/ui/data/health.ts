// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservationArchiveState, ProcessRuntimeHealth, TelemetryHealth } from '../../../../observability/telemetry/contracts/evidence.js'
import type { SessionController } from '../shell/session.js'

export interface ObservationStorageHealth {
  startedAt?: string
  lastReceivedAt?: string | null
  lastSavedAt?: string | null
  readFailures?: number
  restoreFailures: number
  saveFailures: number
  cleanupFailures: number
  evidenceGap: boolean
  evidenceGapSince?: string | null
  queued: number
  dropped: number
  evicted?: number
  evictedImportant?: number
  archivedImportant?: number
  expiredImportant?: number
  duplicates: number
  stored?: number
}

export type ObservationArchiveHealth = ObservationArchiveState

export interface ControlHealthSnapshot {
  observationStorage: ObservationStorageHealth
  observationArchive?: ObservationArchiveHealth
  runtime?: ProcessRuntimeHealth
}

export interface ServerDatabasePressure {
  pools: number
  total: number
  idle: number
  waiting: number
  sessions: number
  inFlight: number
  maxConnectionsPerPool: number
  maxInFlightPerSession: number
  slowQueries?: number
  queryErrors?: number
  slotRejections?: number
  maxQueryMs?: number
  byPlugin?: Record<string, { slowQueries: number; queryErrors: number; slotRejections: number; maxQueryMs: number }>
}

export interface ServerRuntimeDiagnosticsSnapshot {
  configured: boolean
  observedAt: string
  diagnostics?: {
    dropped?: number
    writeFailures?: number
    lastError?: string | null
    observation?: TelemetryHealth
    runtime?: ProcessRuntimeHealth
    pluginDatabase?: ServerDatabasePressure
  }
}

export interface HealthApi {
  observationStorage(signal?: AbortSignal): Promise<ObservationStorageHealth>
  snapshot(signal?: AbortSignal): Promise<ControlHealthSnapshot>
  serverDiagnostics(signal?: AbortSignal): Promise<ServerRuntimeDiagnosticsSnapshot>
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const isMeasurement = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const optionalCount = (value: unknown): boolean => value === undefined || isCount(value)
const optionalTime = (value: unknown): boolean => value === undefined || value === null || typeof value === 'string'

const parseStorage = (value: unknown): ObservationStorageHealth => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid Control health')
  const storage = (value as { observationStorage?: unknown }).observationStorage
  if (!storage || typeof storage !== 'object' || Array.isArray(storage)) throw new Error('invalid observation storage health')
  const state = storage as Record<string, unknown>
  if (!optionalTime(state.startedAt) || !optionalTime(state.lastReceivedAt) || !optionalTime(state.lastSavedAt)
    || !isCount(state.restoreFailures) || !isCount(state.saveFailures) || !isCount(state.cleanupFailures)
    || typeof state.evidenceGap !== 'boolean' || !optionalTime(state.evidenceGapSince) || !isCount(state.queued) || !isCount(state.dropped) || !isCount(state.duplicates)
    || !optionalCount(state.readFailures) || !optionalCount(state.evicted) || !optionalCount(state.evictedImportant)
    || !optionalCount(state.archivedImportant) || !optionalCount(state.expiredImportant) || !optionalCount(state.stored)) {
    throw new Error('invalid observation storage health')
  }
  return {
    ...(typeof state.startedAt === 'string' ? { startedAt: state.startedAt } : {}),
    lastReceivedAt: state.lastReceivedAt as string | null | undefined ?? null,
    lastSavedAt: state.lastSavedAt as string | null | undefined ?? null,
    ...(typeof state.readFailures === 'number' ? { readFailures: state.readFailures } : {}),
    restoreFailures: state.restoreFailures,
    saveFailures: state.saveFailures,
    cleanupFailures: state.cleanupFailures,
    evidenceGap: state.evidenceGap,
    ...(typeof state.evidenceGapSince === 'string' || state.evidenceGapSince === null ? { evidenceGapSince: state.evidenceGapSince } : {}),
    queued: state.queued,
    dropped: state.dropped,
    ...(typeof state.evicted === 'number' ? { evicted: state.evicted } : {}),
    ...(typeof state.evictedImportant === 'number' ? { evictedImportant: state.evictedImportant } : {}),
    ...(typeof state.archivedImportant === 'number' ? { archivedImportant: state.archivedImportant } : {}),
    ...(typeof state.expiredImportant === 'number' ? { expiredImportant: state.expiredImportant } : {}),
    duplicates: state.duplicates,
    ...(typeof state.stored === 'number' ? { stored: state.stored } : {}),
  }
}

const parseArchive = (value: unknown): ObservationArchiveHealth | undefined => {
  const archive = (value as { observationArchive?: unknown }).observationArchive
  if (archive === undefined) return undefined
  if (!archive || typeof archive !== 'object' || Array.isArray(archive)) throw new Error('invalid observation archive health')
  const state = archive as Record<string, unknown>
  if (typeof state.enabled !== 'boolean' || !isCount(state.maxBytes) || !isCount(state.retentionHours) || !isCount(state.errorsRetentionHours)
    || !isCount(state.compressedBytes) || !isCount(state.chunkCount) || !isCount(state.errorChunkCount)
    || !isCount(state.bufferedRecords) || !isCount(state.bufferedBytes) || !isCount(state.archivedRecords)
    || !isCount(state.droppedRecords) || !isCount(state.prunedChunks) || !isCount(state.prunedBytes)
    || !isCount(state.flushFailures) || !isCount(state.readFailures)
    || !optionalTime(state.oldestAt) || !optionalTime(state.newestAt) || !optionalTime(state.lastFlushedAt) || !optionalTime(state.lastError)) {
    throw new Error('invalid observation archive health')
  }
  return archive as ObservationArchiveHealth
}

const parseRuntimeHealth = (value: unknown): ProcessRuntimeHealth | undefined => {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid process runtime health')
  const state = value as Record<string, unknown>
  if (!isCount(state.uptimeSec) || !isCount(state.rssBytes) || !isCount(state.heapUsedBytes)
    || !isCount(state.heapTotalBytes) || !isMeasurement(state.eventLoopP99Ms)) {
    throw new Error('invalid process runtime health')
  }
  return {
    uptimeSec: state.uptimeSec,
    rssBytes: state.rssBytes,
    heapUsedBytes: state.heapUsedBytes,
    heapTotalBytes: state.heapTotalBytes,
    eventLoopP99Ms: state.eventLoopP99Ms,
  }
}

const parseDatabasePressure = (value: unknown): ServerDatabasePressure | undefined => {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid server database pressure')
  const state = value as Record<string, unknown>
  if (!isCount(state.pools) || !isCount(state.total) || !isCount(state.idle) || !isCount(state.waiting)
    || !isCount(state.sessions) || !isCount(state.inFlight) || !isCount(state.maxConnectionsPerPool) || !isCount(state.maxInFlightPerSession)
    || !optionalCount(state.slowQueries) || !optionalCount(state.queryErrors) || !optionalCount(state.slotRejections) || !optionalCount(state.maxQueryMs)) {
    throw new Error('invalid server database pressure')
  }
  return state as unknown as ServerDatabasePressure
}

export function createHealthApi(session: Pick<SessionController, 'request'>): HealthApi {
  return {
    async observationStorage(signal) {
      const value = await session.request<unknown>('/health', signal ? { signal } : undefined)
      return parseStorage(value)
    },
    async snapshot(signal) {
      const value = await session.request<unknown>('/health', signal ? { signal } : undefined)
      const observationStorage = parseStorage(value)
      const observationArchive = parseArchive(value)
      const runtime = parseRuntimeHealth((value as { runtime?: unknown }).runtime)
      return { observationStorage, ...(observationArchive ? { observationArchive } : {}), ...(runtime ? { runtime } : {}) }
    },
    async serverDiagnostics(signal) {
      const value = await session.request<unknown>('/api/server-diagnostics', signal ? { signal } : undefined)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid server diagnostics')
      const record = value as Record<string, unknown>
      if (typeof record.configured !== 'boolean' || typeof record.observedAt !== 'string' || !Number.isFinite(Date.parse(record.observedAt))) {
        throw new Error('invalid server diagnostics')
      }
      if (!record.configured) return { configured: false, observedAt: record.observedAt }
      const diag = record.diagnostics
      if (!diag || typeof diag !== 'object' || Array.isArray(diag)) throw new Error('invalid server diagnostics')
      const details = diag as Record<string, unknown>
      const pluginDatabase = parseDatabasePressure(details.pluginDatabase)
      const runtime = parseRuntimeHealth(details.runtime)
      return {
        configured: true,
        observedAt: record.observedAt,
        diagnostics: {
          ...(typeof details.dropped === 'number' ? { dropped: details.dropped } : {}),
          ...(typeof details.writeFailures === 'number' ? { writeFailures: details.writeFailures } : {}),
          ...(details.lastError === null || typeof details.lastError === 'string' ? { lastError: details.lastError } : {}),
          ...(details.observation && typeof details.observation === 'object' ? { observation: details.observation as TelemetryHealth } : {}),
          ...(runtime ? { runtime } : {}),
          ...(pluginDatabase ? { pluginDatabase } : {}),
        },
      }
    },
  }
}
