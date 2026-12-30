// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { createObservationStore } from '../observation-store.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'

import { nodeOtlpWindow } from '../node-otlp-budget.js'
import { setupTelemetry } from '../telemetry.js'
import { controlBrowserObservationNodeId, type ProcessRuntimeHealth, type TelemetryRecord } from '../../contracts/evidence.js'
import { decodeTeamsOtlp, OtlpBodyError, readOtlpJsonBody } from '../otlp.js'

import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { telemetryRecords } from '../record-contract.js'
import { decodeOtlpMetrics } from '../metrics/otlp.js'
import type { MetricsSnapshotStore } from '../metrics/snapshots.js'

export interface BrowserObservationRateLimit {
  limit: number
  windowMs: number
  maxKeys?: number
}

export function createSlidingWindowRateLimiter(options: BrowserObservationRateLimit & { now?: () => number }) {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1) throw new Error('invalid rate limit')
  if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) throw new Error('invalid rate limit window')
  const maxKeys = options.maxKeys ?? 128
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new Error('invalid rate limit key capacity')
  const now = options.now ?? Date.now
  const windows = new Map<string, { start: number; count: number }>()
  return {
    allow(key: string) {
      const at = now()
      for (const [entryKey, entry] of windows) {
        if (at - entry.start < options.windowMs) break
        windows.delete(entryKey)
      }
      const window = windows.get(key)
      if (window && at - window.start < options.windowMs) {
        if (window.count >= options.limit) return false
        window.count++
        return true
      }
      if (window) windows.delete(key)
      if (windows.size >= maxKeys) {
        const oldest = windows.keys().next().value
        if (oldest !== undefined) windows.delete(oldest)
      }
      windows.set(key, { start: at, count: 1 })
      return true
    },
    get size() { return windows.size },
  }
}

export const createBrowserObservationRateLimiter = createSlidingWindowRateLimiter

interface TelemetryCapabilities {
  nodeOtlpIngress: Record<'missing' | 'unknown' | 'revoked' | 'limited' | 'accepted', number>
  requestTelemetry: Pick<ReturnType<typeof setupTelemetry>, 'observe'>
  observationStorage: { startedAt: string; lastReceivedAt: string | null; lastSavedAt: string | null; restoreFailures: number; saveFailures: number; evidenceGap: boolean; evidenceGapSince?: string | null; queued: number; dropped: number; evicted?: number; evictedImportant?: number; duplicates: number; }
  observation: Pick<Awaited<ReturnType<typeof createObservationStore>>, 'count'> & Partial<Pick<Awaited<ReturnType<typeof createObservationStore>>, 'archiveState'>>
  logs: { state: () => { queued: number; dropped: number; invalid: number; recentEvicted: number; failed: boolean; inFlight: boolean; closed: boolean; shutdownIncomplete: boolean; flushTimeouts: number; error: string | undefined; }; recent: () => string[]; redact: (text: string) => string; flush: () => Promise<void>; close: () => Promise<void>; retry(): Promise<void>; }
  telemetry: Pick<ReturnType<typeof setupTelemetry>, 'state'>
  runtimeHealth?: () => ProcessRuntimeHealth
  clientLogStorageHealth?: () => Record<string, unknown>
  artifactStorageHealth?: () => Record<string, unknown>
  authorizeBusiness: (request: IncomingMessage) => void
  authorizeControlBrowser: (request: IncomingMessage) => Promise<string>
  browserRateLimit?: BrowserObservationRateLimit
  nodeOtlpRateLimit?: BrowserObservationRateLimit
  checkObservationCapacity?: (estimatedBytes?: number) => void
  appendObservations: (records: TelemetryRecord[]) => Promise<void>
  appendEntryFact?: (nodeId: string, fact: unknown) => Promise<void>
  readStore: <T>(work: () => Promise<T>) => Promise<T>
  recordIdentity: (request: IncomingMessage, denied?: (reason: 'missing' | 'unknown' | 'revoked') => void) => string
  metricsSnapshots?: MetricsSnapshotStore
}

export function createTelemetryRoutes(capabilities: TelemetryCapabilities) {
  const { requestTelemetry, observationStorage, observation, logs, telemetry, runtimeHealth, clientLogStorageHealth, artifactStorageHealth, authorizeBusiness, authorizeControlBrowser, checkObservationCapacity, appendObservations, readStore, recordIdentity, metricsSnapshots } = capabilities
  const browserRateLimiter = createSlidingWindowRateLimiter(capabilities.browserRateLimit ?? { limit: 600, windowMs: 60_000 })
  const nodeOtlpRateLimit = capabilities.nodeOtlpRateLimit ?? nodeOtlpWindow
  const { nodeOtlpIngress } = capabilities
  const nodeRateLimiter = createSlidingWindowRateLimiter(nodeOtlpRateLimit)
  const entryRateLimiter = createSlidingWindowRateLimiter({ limit: 1200, windowMs: 60_000, maxKeys: 4096 })
  const estimatedBodyBytes = (request: IncomingMessage): number => {
    const raw = request.headers['content-length']
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return 0
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, 1_048_576) : 0
  }
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/health') {
      requestTelemetry.observe.event('control.health.read', { startedAt: observationStorage.startedAt, lastReceivedAt: observationStorage.lastReceivedAt ?? '', lastSavedAt: observationStorage.lastSavedAt ?? '', ok: true, restoreFailures: observationStorage.restoreFailures, stored: observation.count, queued: observationStorage.queued, dropped: observationStorage.dropped, evicted: observationStorage.evicted ?? 0, evictedImportant: observationStorage.evictedImportant ?? 0, saveFailures: observationStorage.saveFailures, duplicates: observationStorage.duplicates, evidenceGap: observationStorage.evidenceGap })
      return json(response, 200, {
        ok: true,
        logging: logs.state(),
        observation: telemetry.state(),
        nodeOtlpIngress: { rejected: nodeOtlpIngress.missing + nodeOtlpIngress.unknown + nodeOtlpIngress.revoked + nodeOtlpIngress.limited },
        observationStorage: { ...observationStorage, stored: observation.count },
        ...(observation.archiveState ? { observationArchive: observation.archiveState } : {}),
        ...(runtimeHealth ? { runtime: runtimeHealth() } : {}),
        ...(clientLogStorageHealth ? { clientLogStorage: clientLogStorageHealth() } : {}),
        ...(artifactStorageHealth ? { artifactStorage: artifactStorageHealth() } : {}),
      })
    }
    if (request.method === 'POST' && url.pathname === '/api/node/entry-facts') {
      if (!capabilities.appendEntryFact) throw new HttpError(503, 'entry ledger unavailable')
      const nodeId = await readStore(async () => recordIdentity(request))
      if (!entryRateLimiter.allow(nodeId)) throw new HttpError(429, 'session entry rate limit exceeded')
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON is required')
      let fact: unknown
      try { fact = await jsonBody(request, 512) }
      catch { throw new HttpError(400, 'invalid entry fact') }
      await capabilities.appendEntryFact(nodeId, fact)
      return json(response, 200, { accepted: true })
    }
    const browserOtlp = url.pathname.match(/^\/api\/otlp\/v1\/(traces|logs)$/)
    if (request.method === 'POST' && browserOtlp) {
      const actor = await authorizeControlBrowser(request)
      if (!browserRateLimiter.allow(actor)) throw new HttpError(429, 'browser observation rate limit exceeded')
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'OTLP HTTP/JSON is required')
      checkObservationCapacity?.(estimatedBodyBytes(request))
      let records: TelemetryRecord[]
      try {
        records = telemetryRecords(decodeTeamsOtlp(await readOtlpJsonBody<unknown>(request, 1_048_576), browserOtlp[1] as 'traces' | 'logs', controlBrowserObservationNodeId), controlBrowserObservationNodeId)
          .map(record => {
            const attributes = { ...record.attributes }
            delete attributes.componentId
            delete attributes.version
            return { ...record, componentId: controlBrowserObservationNodeId, ...(Object.keys(attributes).length ? { attributes } : {}) }
          })
      } catch (error) {
        if (error instanceof OtlpBodyError) throw new HttpError(error.status, error.message)
        throw new HttpError(400, error instanceof Error ? error.message : 'invalid OTLP request')
      }
      await appendObservations(records)
      return json(response, 200, { partialSuccess: {} })
    }
    const internalOtlp = url.pathname.match(/^\/api\/internal\/business\/otlp\/v1\/(traces|logs)$/)
    if (request.method === 'POST' && internalOtlp) {
      authorizeBusiness(request)
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'OTLP HTTP/JSON is required')
      checkObservationCapacity?.(estimatedBodyBytes(request))
      let records: TelemetryRecord[]
      try { records = telemetryRecords(decodeTeamsOtlp(await readOtlpJsonBody<unknown>(request, 1_048_576), internalOtlp[1] as 'traces' | 'logs', 'server'), 'server') }
      catch (error) {
        if (error instanceof OtlpBodyError) throw new HttpError(error.status, error.message)
        throw new HttpError(400, error instanceof Error ? error.message : 'invalid OTLP request')
      }
      await appendObservations(records)
      return json(response, 200, { partialSuccess: {} })
    }
    const nodeOtlp = url.pathname.match(/^\/api\/node\/otlp\/v1\/(traces|logs)$/)
    if (request.method === 'POST' && nodeOtlp) {
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'OTLP HTTP/JSON is required')
      checkObservationCapacity?.(estimatedBodyBytes(request))
      let payload: unknown
      try { payload = await readOtlpJsonBody<unknown>(request, 1_048_576) }
      catch (error) {
        if (error instanceof OtlpBodyError) throw new HttpError(error.status, error.message)
        throw new HttpError(400, error instanceof Error ? error.message : 'invalid OTLP request')
      }
      const nodeId = await readStore(async () => recordIdentity(request, reason => { nodeOtlpIngress[reason]++ }))
      if (!nodeRateLimiter.allow(nodeId)) {
        nodeOtlpIngress.limited++
        response.setHeader('Retry-After', String(Math.max(1, Math.ceil(nodeOtlpRateLimit.windowMs / 1000))))
        throw new HttpError(429, 'node telemetry rate limit exceeded')
      }
      let records: TelemetryRecord[]
      try { records = telemetryRecords(decodeTeamsOtlp(payload, nodeOtlp[1] as 'traces' | 'logs', nodeId), nodeId) }
      catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid OTLP request') }
      await appendObservations(records)
      nodeOtlpIngress.accepted++
      return json(response, 200, { partialSuccess: {} })
    }
    const metricsIngress = url.pathname === '/api/internal/business/otlp/v1/metrics' ? 'business' : url.pathname === '/api/node/otlp/v1/metrics' ? 'node' : undefined
    if (request.method === 'POST' && metricsIngress) {
      if (!metricsSnapshots) {
        json(response, 503, { error: 'metrics ingest is unavailable' })
        return
      }
      if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'OTLP HTTP/JSON is required')
      if (metricsIngress === 'business') authorizeBusiness(request)
      let payload: unknown
      try { payload = await readOtlpJsonBody<unknown>(request, 1_048_576) }
      catch (error) { if (error instanceof OtlpBodyError) throw new HttpError(error.status, error.message); throw new HttpError(400, 'invalid OTLP metrics request') }
      let nodeId = 'server'
      if (metricsIngress === 'node') {
        nodeId = await readStore(async () => recordIdentity(request, reason => { nodeOtlpIngress[reason]++ }))
        if (!nodeRateLimiter.allow(nodeId)) {
          nodeOtlpIngress.limited++
          response.setHeader('Retry-After', String(Math.max(1, Math.ceil(nodeOtlpRateLimit.windowMs / 1000))))
          throw new HttpError(429, 'node telemetry rate limit exceeded')
        }
      }
      let decoded: ReturnType<typeof decodeOtlpMetrics>
      try { decoded = decodeOtlpMetrics(payload) }
      catch { throw new HttpError(400, 'invalid OTLP metrics payload') }
      if (metricsSnapshots.upsert({ nodeId, componentId: decoded.componentId, series: decoded.series, histograms: decoded.histograms }) !== 'stored') {
        throw new HttpError(400, 'metrics snapshot exceeds limits')
      }
      if (metricsIngress === 'node') nodeOtlpIngress.accepted++
      return json(response, 200, { partialSuccess: {} })
    }
  }
}
