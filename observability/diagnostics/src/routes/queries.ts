// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { diagnosticVisibility, evidenceNodeVisible, telemetryNodeVisible, type DiagnosticActor, type DiagnosticVisibility } from '../diagnostic-visibility.js'
import { readTelemetryScope } from '../telemetry-selection.js'
import { unarchivedImportant } from '../../../telemetry/contracts/evidence.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import { exactTraceSources, evidenceItemLimit, telemetryBucketLimit, type EvidenceEnvelope, type EvidenceOperation, type EvidenceProblem, type EvidenceStatus, type ObservationRecordReader, type TelemetryAggregateResult, type TelemetryBucket, type TelemetryBucketDuration, type TelemetryCompleteness, type TelemetryExportResult, type TelemetryQueryResult, type TelemetryReadWindow, type TelemetryRecord, type TelemetryScope } from '../../../telemetry/contracts/evidence.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError, object } from '../../../../framework/shared/http/request-contract.js'
import { businessOperations, evidenceOperations } from '../observability/index.js'
import { diagnosticEvidence, diagnosticPackage, diagnosticProblems, executionKey, problemFingerprintsByRecord, problemsFromRecords, problemTraceIds, telemetryRecordKey, type DiagnosticPackageRawLogEntry, type ProblemContext } from '../observability/problems.js'
import type { ProblemTriageStore, ProblemTriageUpdateInput } from '../problem-triage-store.js'
import { clientRequestIdPattern, matchesClientRequest, problemDiagnosisId, type ProblemReport } from '../../../telemetry/contracts/evidence.js'
import { analyzeBusinessInstances, checkedFeatureCatalog, matchesFeatureComponent, summarizeFeatures, type FeatureCatalog } from '../feature-analysis.js'
import type { FeatureBusinessEnvelope, FeatureBusinessScope, FeatureOutcome } from '../../contracts/feature-analysis.js'
import { telemetryMetricPoint } from '../../../telemetry/src/metric-facts.js'

const isEvidenceStatus = (value: string | undefined): value is EvidenceStatus | undefined => value === undefined || value === 'completed' || value === 'failed' || value === 'recovered'

const maxBatchNodeIds = 50
const parseNodeIdsParam = (raw: string | null): string[] | undefined => {
  if (raw === null) return undefined
  const items = raw.split(',').map(item => item.trim())
  if (!items.length || items.some(item => !item) || items.length > maxBatchNodeIds) {
    throw new HttpError(400, 'invalid nodeIds')
  }
  const unique = new Set(items)
  if (unique.size !== items.length) throw new HttpError(400, 'duplicate nodeIds')
  return items
}

const parseNodeScope = (
  url: URL,
  visible: DiagnosticVisibility,
  checkVisible: (nodeId: string, visible: DiagnosticVisibility) => boolean,
): { nodeId?: string; nodeIds?: string[]; scope: { fleet: boolean; nodeId?: string; nodeIds?: string[] } } => {
  const nodeId = url.searchParams.get('nodeId') || undefined
  const nodeIds = parseNodeIdsParam(url.searchParams.get('nodeIds'))
  if (nodeId && nodeIds) throw new HttpError(400, 'nodeId and nodeIds are mutually exclusive')
  if (nodeId) {
    if (!checkVisible(nodeId, visible)) throw new HttpError(403, 'node is not visible')
    return { nodeId, scope: { fleet: false, nodeId } }
  }
  if (nodeIds) {
    for (const id of nodeIds) {
      if (!checkVisible(id, visible)) throw new HttpError(403, 'node is not visible')
    }
    return { nodeIds, scope: { fleet: false, nodeIds } }
  }
  return { scope: { fleet: true } }
}

const telemetryScopeKeys = ['nodeId', 'componentId', 'version', 'traceId', 'action', 'extensionType'] as const
type TelemetryWindow = { since: string; until: string }

const telemetryBucketMinMs = 10_000
const telemetryBucketMaxMs = 86_400_000

const retainedCompletenessReason = (health?: ObservationHealth): TelemetryCompleteness => {
  const missingImportant = health && unarchivedImportant(health)
  const gaps = [
    health?.evidenceGap ? '采集存在缺口' : '',
    health?.dropped ? `丢弃 ${health.dropped} 条` : '',
    missingImportant ? `重要证据淘汰 ${missingImportant} 条` : '',
    health?.saveFailures ? `保存失败 ${health.saveFailures} 条` : '',
    health?.restoreFailures ? `恢复失败 ${health.restoreFailures} 次` : '',
    health?.archiveDropped ? `归档丢弃 ${health.archiveDropped} 条` : '',
    health?.archiveFlushFailures ? `归档写入失败 ${health.archiveFlushFailures} 次` : '',
  ].filter(Boolean)
  return {
    status: 'retained-records-only',
    reason: `仅统计观测存储当前保留的记录，更早记录可能已被驱逐。${gaps.length ? `${gaps.join('，')}；窗口不是完整历史。` : '当前未记录采集缺口；仍不代表完整历史。'}`,
  }
}

interface ObservationHealth {
  archiveDropped?: number
  archiveFlushFailures?: number
  archiveEnabled?: boolean
  archiveRetentionHours?: number
  archiveOldestAt?: string | null
  archiveAllOldestAt?: string | null
  archivePrunedChunks?: number
  evidenceGap?: boolean
  dropped?: number
  evicted?: number
  evictedImportant?: number
  archivedImportant?: number
  expiredImportant?: number
  saveFailures?: number
  restoreFailures?: number
  lastReceivedAt?: string | null
  lastSavedAt?: string | null
}

const assertUniqueParams = (url: URL, allowed: readonly string[], message: string) => {
  if ([...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) throw new HttpError(400, message)
}

const telemetryScope = (url: URL): TelemetryScope => {
  const scope: TelemetryScope = {}
  for (const key of telemetryScopeKeys) {
    const value = url.searchParams.get(key)
    if (value) scope[key] = value
  }
  return scope
}

const structuredScope = (url: URL): TelemetryScope => {
  const scope = telemetryScope(url)
  if (url.searchParams.has('traceId')) {
    if (!scope.traceId || !/^[a-f0-9]{32}$/i.test(scope.traceId)) throw new HttpError(400, 'invalid trace ID')
    scope.traceId = scope.traceId.toLowerCase()
  }
  return scope
}

const isoInstant = (value: string | null, message: string): string | undefined => {
  if (value === null) return undefined
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new HttpError(400, message)
  return value
}

const telemetryWindowBounds = (url: URL, message: string) => ({ since: isoInstant(url.searchParams.get('since'), message), until: isoInstant(url.searchParams.get('until'), message) })

const requiredTelemetryWindow = (url: URL, message: string): TelemetryWindow => {
  const { since, until } = telemetryWindowBounds(url, message)
  if (since === undefined || until === undefined || Date.parse(since) >= Date.parse(until)) throw new HttpError(400, message)
  return { since, until }
}

const optionalTelemetryWindow = (url: URL, message: string): Partial<TelemetryWindow> => {
  const { since, until } = telemetryWindowBounds(url, message)
  if (since === undefined && until === undefined) return {}
  if (since === undefined || until === undefined || Date.parse(since) >= Date.parse(until)) throw new HttpError(400, message)
  return { since, until }
}

const optionalTelemetryStatus = (url: URL, message: string): 'ok' | 'error' | undefined => {
  const value = url.searchParams.get('status')
  if (value === null) return undefined
  if (value !== 'ok' && value !== 'error') throw new HttpError(400, message)
  return value
}

const defaultBucketMs = (windowMs: number) => Math.min(telemetryBucketMaxMs, Math.max(60_000, Math.ceil(windowMs / telemetryBucketLimit)))

const telemetryBucketWidth = (raw: string | null, windowMs: number) => {
  const bucketMs = raw === null ? defaultBucketMs(windowMs) : Number(raw)
  if (!Number.isInteger(bucketMs) || bucketMs < telemetryBucketMinMs || bucketMs > telemetryBucketMaxMs
    || Math.ceil(windowMs / bucketMs) > telemetryBucketLimit) throw new HttpError(400, 'invalid telemetry bucket')
  return bucketMs
}

const nearestRank = (sorted: readonly number[], percentile: number) => sorted[Math.min(sorted.length - 1, Math.ceil(percentile * sorted.length) - 1)]!

const durationSummary = (durations: readonly number[]): TelemetryBucketDuration | undefined => {
  if (!durations.length) return undefined
  const sorted = [...durations].sort((left, right) => left - right)
  return { p50: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95), max: sorted[sorted.length - 1]! }
}

const telemetryBuckets = (
  points: Iterable<ReturnType<typeof telemetryMetricPoint>>,
  windowStartMs: number,
  windowEndMs: number,
  bucketWidthMs: number,
  includeExemplar = false,
): TelemetryBucket[] => {
  const buckets = Array.from({ length: Math.ceil((windowEndMs - windowStartMs) / bucketWidthMs) }, (_, index) => ({
    startMs: windowStartMs + index * bucketWidthMs,
    endMs: Math.min(windowStartMs + (index + 1) * bucketWidthMs, windowEndMs),
    count: 0, errors: 0, durations: [] as number[],
    exemplarTraceId: undefined as string | undefined,
    exemplarIsError: false,
    exemplarDurationMs: -1,
  }))
  for (const point of points) {
    const bucket = buckets[Math.floor((point.startedAtMs - windowStartMs) / bucketWidthMs)]
    if (!bucket) continue
    bucket.count++
    if (point.error) bucket.errors++
    if (point.durationMs !== undefined) bucket.durations.push(point.durationMs)
    if (includeExemplar && point.traceId) {
      const duration = point.durationMs ?? -1
      const better = !bucket.exemplarTraceId
        || (point.error && !bucket.exemplarIsError)
        || (point.error === bucket.exemplarIsError && duration > bucket.exemplarDurationMs)
      if (better) {
        bucket.exemplarTraceId = point.traceId
        bucket.exemplarIsError = point.error
        bucket.exemplarDurationMs = duration
      }
    }
  }
  return buckets.map(({ startMs, endMs, count, errors, durations, exemplarTraceId }) => {
    const durationMs = durationSummary(durations)
    return {
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      count, errors,
      ...(durationMs ? { durationMs } : {}),
      ...(includeExemplar && exemplarTraceId ? { exemplarTraceId } : {}),
    }
  })
}

const telemetryDataCutoff = (records: readonly TelemetryRecord[], fallbackMs: number) => {
  let newest = Number.NaN
  for (const record of records) {
    const startedAt = Date.parse(record.startedAt)
    if (Number.isFinite(startedAt) && !(startedAt <= newest)) newest = startedAt
  }
  return new Date(Number.isFinite(newest) ? newest : fallbackMs).toISOString()
}

export interface DiagnosticExportEvent {
  actor: AdminActor
  action: string
  path: string
  returnedCount: number
  target?: Record<string, string | number | boolean | null>
}

export interface ProblemTriageAuditEvent {
  actor: AdminActor
  fingerprint: string
  status: string
  linkedTaskId?: string
}

interface DiagnosticQueryCapabilities {
  sessionForAdmin(request: IncomingMessage): Promise<DiagnosticActor>
  authorizeExport?(request: IncomingMessage): Promise<DiagnosticActor>
  authorizeTriageWrite?(request: IncomingMessage): Promise<AdminActor>
  onExport?(event: DiagnosticExportEvent): Promise<unknown>
  onTriageUpdate?(event: ProblemTriageAuditEvent): Promise<unknown>
  authorizeAgentRead(request: IncomingMessage): Promise<DiagnosticActor | void>
  visibleNodeIds(): string[]
  observation: ObservationRecordReader
  requestTelemetry: { observe: ObserveService }
  featureCatalog?: FeatureCatalog
  observationHealth?(): ObservationHealth
  triageStore?: ProblemTriageStore
  readServerLogs?(filter: { traceId?: string; limit?: number }): Promise<{ items: DiagnosticPackageRawLogEntry[] }>
  now(): number
  onQueryRejected?(event: { status: number; reason: string }): void
}

export function createDiagnosticQueryRoutes(capabilities: DiagnosticQueryCapabilities) {
  const { sessionForAdmin, authorizeExport, authorizeTriageWrite, onExport, onTriageUpdate, authorizeAgentRead, visibleNodeIds, observation, requestTelemetry, featureCatalog, observationHealth, triageStore, readServerLogs, now } = capabilities
  const budgetExceeded = (message: string) => new HttpError(422, message)
  const completeness = (visible: DiagnosticVisibility): TelemetryCompleteness => visible.groupScoped
    ? { status: 'retained-records-only', reason: '仅包含授权设备当前保留的观测记录。' }
    : retainedCompletenessReason(observationHealth?.())
  const deferIndexRead = (request: IncomingMessage, response: ServerResponse, window: TelemetryReadWindow) => {
    if (request.headers.prefer !== 'respond-async' || !observation.pendingLookupChunks) return false
    const pendingChunks = observation.pendingLookupChunks(window)
    if (!pendingChunks) return false
    response.setHeader('Retry-After', '3')
    json(response, 202, { status: 'indexing', pendingChunks })
    return true
  }
  let validatedCatalog: FeatureCatalog | undefined
  const getValidatedCatalog = () => {
    if (!featureCatalog) throw new HttpError(500, 'feature catalog unavailable')
    return (validatedCatalog ??= checkedFeatureCatalog(featureCatalog))
  }
  const optionalCatalog = () => featureCatalog ? getValidatedCatalog() : undefined
  const readObservation = async (predicate?: (record: TelemetryRecord) => boolean, limit?: number) => {
    try { return await observation.readRecords(predicate, limit) }
    catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(503, 'observation storage unavailable')
    }
  }
  const readObservationWindow = async (window: TelemetryReadWindow, predicate?: (record: TelemetryRecord) => boolean, limit?: number,
    visitHotRecord?: (record: TelemetryRecord) => void) => {
    try {
      return await observation.readWindow(window, predicate, limit, visitHotRecord)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(503, 'observation storage unavailable')
    }
  }
  const evidenceRecords = (window: TelemetryReadWindow, predicate: (record: TelemetryRecord) => boolean, limit?: number) => {
    if (!window.since || !window.until) return readObservation(predicate, limit)
    const since = Date.parse(window.since)
    const until = Date.parse(window.until)
    return readObservationWindow(window, record => {
      const timestamp = Date.parse(record.startedAt)
      return timestamp >= since && timestamp < until && predicate(record)
    }, limit)
  }
  const budget = 10_000
  const observationGap = () => {
    const health = observationHealth?.()
    return Boolean(health && (health.evidenceGap || health.dropped || unarchivedImportant(health) || health.saveFailures || health.restoreFailures
      || health.archiveDropped || health.archiveFlushFailures))
  }
  const fullWindowEligible = (window: TelemetryReadWindow) => {
    if (observationGap()) return false
    const health = observationHealth?.()
    if (window.since && Number.isFinite(Date.parse(window.since)) && health?.archiveEnabled && typeof health.archiveRetentionHours === 'number') {
      const since = Date.parse(window.since)
      if (since < now() - health.archiveRetentionHours * 3600_000) return false
      if ((health.archivePrunedChunks ?? 0) > 0
        && (!health.archiveAllOldestAt || since < Date.parse(health.archiveAllOldestAt))) return false
    }
    if ((!window.since || !window.until) && (health?.evicted ?? 0) > 0) return false
    return true
  }
  const fullWindowContext = async (window: TelemetryReadWindow, visible: DiagnosticVisibility): Promise<ProblemContext | undefined> => {
    if (visible.groupScoped || !fullWindowEligible(window)) return undefined
    const predicate = (record: TelemetryRecord) => record.kind !== 'snapshot' && evidenceNodeVisible(record.nodeId, visible)
    try {
      const all = await evidenceRecords(window, predicate, budget + 1)
      return all.length <= budget ? { catalog: optionalCatalog(), windowRecords: all, windowComplete: true } : undefined
    } catch (error) {
      requestTelemetry.observe.event('control.problem.context.unavailable', { reason: error instanceof Error ? error.name : 'unknown' })
      return undefined
    }
  }
  const affectedRecords = async (bounds: TelemetryReadWindow, scoped: (record: TelemetryRecord) => boolean) => {
    const errors = await evidenceRecords({ ...bounds, status: 'error' }, record => record.status === 'error' && scoped(record), budget + 1)
    if (!errors.length) return []
    if (errors.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
    const affected = new Set(errors.map(executionKey))
    const successes = await evidenceRecords({ ...bounds, status: 'ok' },
      record => record.status === 'ok' && scoped(record) && affected.has(executionKey(record)), budget + 1 - errors.length)
    if (errors.length + successes.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
    return errors.concat(successes)
  }
  const handle = async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && (url.pathname === '/api/telemetry' || url.pathname === '/api/telemetry/query')) {
      const actor = await sessionForAdmin(request)
      const structured = url.pathname === '/api/telemetry/query'
      if (structured) assertUniqueParams(url, [...telemetryScopeKeys, 'nodeIds', 'limit', 'since', 'until', 'status'], 'invalid telemetry query')
      const limit = structured ? Number(url.searchParams.get('limit') ?? 1_000) : 1_000
      if (structured && (!Number.isInteger(limit) || limit < 1 || limit > 1_000)) throw new HttpError(400, 'invalid telemetry limit')
      const scope = structured ? structuredScope(url) : telemetryScope(url)
      const window = structured ? optionalTelemetryWindow(url, 'invalid telemetry window') : {}
      const status = structured ? optionalTelemetryStatus(url, 'invalid telemetry status') : undefined
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      const nodeScope = structured || visible.groupScoped
        ? parseNodeScope(url, visible, telemetryNodeVisible)
        : { nodeId: scope.nodeId, nodeIds: undefined as string[] | undefined }
      if (nodeScope.nodeIds) scope.nodeIds = nodeScope.nodeIds
      if (!visible.groupScoped && structured && scope.traceId && deferIndexRead(request, response, { ...window, traceId: scope.traceId })) return
      const { records } = await readTelemetryScope(
        structured ? readObservationWindow : (_window, predicate, count) => readObservation(predicate, count),
        { ...scope, ...window, status }, visible, 'query', structured ? limit + 1 : limit)
      const result = records.slice(-limit)
      requestTelemetry.observe.event('control.observation.read', { records: result.length })
      if (structured) return json(response, 200, {
        records: result,
        limit,
        truncated: records.length > limit,
        observedAt: new Date(now()).toISOString(),
        completeness: 'unknown',
        ...(scope.traceId ? { traceCoverage: { ...completeness(visible), sources: exactTraceSources } } : {}),
      } satisfies TelemetryQueryResult)
      return json(response, 200, result)
    }

    if (request.method === 'GET' && url.pathname === '/api/telemetry/aggregate') {
      const actor = await sessionForAdmin(request)
      assertUniqueParams(url, [...telemetryScopeKeys, 'since', 'until', 'bucketMs', 'denominator'], 'invalid telemetry aggregate query')
      const rawDenominator = url.searchParams.get('denominator')
      if (rawDenominator !== null && rawDenominator !== 'records' && rawDenominator !== 'spans') {
        throw new HttpError(400, 'invalid telemetry denominator')
      }
      const denominator: 'records' | 'spans' = rawDenominator ?? 'records'
      const spansOnly = denominator === 'spans'
      const scope = structuredScope(url)
      const window = requiredTelemetryWindow(url, 'invalid telemetry window')
      const windowStartMs = Date.parse(window.since)
      const windowEndMs = Date.parse(window.until)
      const bucketWidthMs = telemetryBucketWidth(url.searchParams.get('bucketMs'), windowEndMs - windowStartMs)
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      if (scope.nodeId && !telemetryNodeVisible(scope.nodeId, visible)) throw new HttpError(403, 'node is not visible')
      let scannedRecords: number, dataCutoff: string, buckets: TelemetryBucket[]
      if (scope.nodeId === 'server' && Object.keys(scope).length === 1 && observation.readServerMetrics) {
        try {
          const { facts, latestHotMs } = await observation.readServerMetrics(windowStartMs, windowEndMs)
          scannedRecords = facts.length
          let newest = Number.isFinite(latestHotMs) ? latestHotMs! : Number.NEGATIVE_INFINITY
          for (const fact of facts) newest = Math.max(newest, fact.startedAtMs)
          dataCutoff = new Date(Number.isFinite(newest) ? newest : windowStartMs).toISOString()
          const points = spansOnly ? facts.filter(fact => fact.kind !== 'event') : facts
          buckets = telemetryBuckets(points, windowStartMs, windowEndMs, bucketWidthMs, spansOnly)
        } catch (error) {
          if (error instanceof HttpError) throw error
          throw new HttpError(503, 'observation storage unavailable')
        }
      } else {
        let latestScoped: TelemetryRecord | undefined
        const { stored, records } = await readTelemetryScope((bounds, predicate, limit) => readObservationWindow(bounds, predicate, limit, record => {
          if (predicate?.(record)) latestScoped = record
        }), { ...scope, ...window }, visible, 'metrics')
        scannedRecords = stored.length
        dataCutoff = telemetryDataCutoff(latestScoped ? [...stored, latestScoped] : stored, windowStartMs)
        buckets = telemetryBuckets((function* () {
          for (const record of records) {
            const point = telemetryMetricPoint(record)
            if (spansOnly && point.kind === 'event') continue
            yield point
          }
        })(), windowStartMs, windowEndMs, bucketWidthMs, spansOnly)
      }
      const total = buckets.reduce((count, bucket) => count + bucket.count, 0)
      const errors = buckets.reduce((count, bucket) => count + bucket.errors, 0)
      requestTelemetry.observe.event('control.observation.read', { kind: 'aggregate', denominator, records: total, buckets: buckets.length })
      return json(response, 200, {
        windowStart: new Date(windowStartMs).toISOString(),
        windowEnd: new Date(windowEndMs).toISOString(),
        bucketWidthMs,
        generatedAt: new Date(now()).toISOString(),
        dataCutoff,
        scope,
        retainedRecords: visible.groupScoped ? scannedRecords : observation.count,
        scannedRecords,
        total,
        errors,
        errorRate: total === 0 ? null : errors / total,
        denominator,
        buckets,
        completeness: completeness(visible),
      } satisfies TelemetryAggregateResult)
    }

    if (request.method === 'GET' && url.pathname === '/api/telemetry/export') {
      const actor = await (authorizeExport ?? sessionForAdmin)(request)
      assertUniqueParams(url, [...telemetryScopeKeys, 'since', 'until', 'limit'], 'invalid telemetry export query')
      const scope = structuredScope(url)
      const window = requiredTelemetryWindow(url, 'invalid telemetry window')
      const limit = Number(url.searchParams.get('limit') ?? 1_000)
      if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new HttpError(400, 'invalid telemetry limit')
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      if (scope.nodeId && !telemetryNodeVisible(scope.nodeId, visible)) throw new HttpError(403, 'node is not visible')
      const { records } = await readTelemetryScope(readObservationWindow, { ...scope, ...window }, visible, 'metrics')
      const exported = records.slice(-limit)
      await onExport?.({
        actor,
        action: 'telemetry.export',
        path: url.pathname,
        returnedCount: exported.length,
        target: { since: window.since, until: window.until, ...(scope.nodeId ? { nodeId: scope.nodeId } : {}), ...(scope.componentId ? { componentId: scope.componentId } : {}) },
      })
      requestTelemetry.observe.event('control.observation.read', { kind: 'export', records: exported.length, total: records.length })
      return json(response, 200, {
        windowStart: new Date(window.since).toISOString(),
        windowEnd: new Date(window.until).toISOString(),
        generatedAt: new Date(now()).toISOString(),
        timezone: 'UTC',
        scope,
        limit,
        total: records.length,
        truncated: records.length > exported.length,
        records: exported,
        completeness: completeness(visible),
      } satisfies TelemetryExportResult)
    }

    if (url.pathname === '/api/evidence/problem-triage') {
      if (!triageStore) throw new HttpError(503, 'problem triage store unavailable')
      if (request.method === 'GET') {
        const actor = await sessionForAdmin(request)
        if (actor.scope?.groupIds) throw new HttpError(403, 'automation token is restricted to authorized groups')
        const fingerprint = url.searchParams.get('fingerprint') || undefined
        if (fingerprint) {
          if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new HttpError(400, 'invalid fingerprint')
          return json(response, 200, { item: triageStore.get(fingerprint) ?? null })
        }
        return json(response, 200, { items: triageStore.list() })
      }
      if (request.method === 'PATCH') {
        if (!authorizeTriageWrite) throw new HttpError(403, 'problem triage write permission is required')
        const actor = await authorizeTriageWrite(request)
        const payload = object(await jsonBody<unknown>(request, 16_384)) as Partial<ProblemTriageUpdateInput>
        const updated = await triageStore.update(payload as ProblemTriageUpdateInput, actor.userId)
        await onTriageUpdate?.({
          actor,
          fingerprint: updated.fingerprint,
          status: updated.status,
          ...(updated.linkedTaskId ? { linkedTaskId: updated.linkedTaskId } : {}),
        })
        requestTelemetry.observe.event('control.problem.triage.updated', { status: updated.status, hasTask: Boolean(updated.linkedTaskId) })
        return json(response, 200, updated)
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/evidence/problem-report') {
      const actor = await sessionForAdmin(request)
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      const report = (records: readonly TelemetryRecord[], scope: ProblemReport['scope'], context?: ProblemContext) => {
        if (records.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
        const result = diagnosticProblems(records, 'diagnosisId' in scope && clientRequestIdPattern.test(scope.diagnosisId), context)
        const items = triageStore && !visible.groupScoped
          ? result.items.map(item => {
            const triage = triageStore.get(item.fingerprint)
            return triage ? { ...item, triage } : item
          })
          : result.items
        return json(response, 200, {
          ...('diagnosisId' in scope ? { evidence: diagnosticEvidence(records) } : {}),
          ...result, items, scope,
          observedAt: new Date(now()).toISOString(), completeness: completeness(visible),
        } satisfies ProblemReport)
      }
      if (url.searchParams.has('diagnosisId')) {
        assertUniqueParams(url, ['diagnosisId'], 'invalid problem report query')
        const diagnosisId = problemDiagnosisId(url.searchParams.get('diagnosisId')!)
        if (!diagnosisId) throw new HttpError(400, 'invalid diagnosis ID')
        const trace = diagnosisId.length === 32
        const exactWindow = trace ? { traceId: diagnosisId } : { requestId: diagnosisId }
        if (!visible.groupScoped && deferIndexRead(request, response, exactWindow)) return
        let records = await readObservationWindow(exactWindow,
          record => evidenceNodeVisible(record.nodeId, visible) && record.kind !== 'snapshot'
            && (trace ? record.traceId === diagnosisId : matchesClientRequest(record, diagnosisId)), budget + 1)
        const first = records[0]
        const linked = first?.operationId?.toLowerCase()
        if (!trace && first && linked && linked !== diagnosisId && clientRequestIdPattern.test(linked)
          && records.length <= budget && records.every(record => record.nodeId === first.nodeId && record.operationId === first.operationId)) {
          records = await readObservationWindow({ requestId: linked, nodeIds: [first.nodeId] },
            record => record.nodeId === first.nodeId && record.operationId === first.operationId && record.kind !== 'snapshot', budget + 1)
        }
        return report(records, { fleet: true, diagnosisId })
      }
      assertUniqueParams(url, ['since', 'until', 'nodeId', 'componentId'], 'invalid problem report query')
      const window = requiredTelemetryWindow(url, 'invalid problem report window')
      if (Date.parse(window.until) - Date.parse(window.since) > 86_400_000) throw new HttpError(400, '诊断窗口最多为 24 小时')
      const nodeId = url.searchParams.get('nodeId') || undefined
      const componentId = url.searchParams.get('componentId') || undefined
      if (url.searchParams.has('nodeId') && !nodeId) throw new HttpError(400, 'invalid problem report query')
      if (url.searchParams.has('componentId') && !componentId) throw new HttpError(400, 'invalid problem report query')
      if (nodeId && !evidenceNodeVisible(nodeId, visible)) throw new HttpError(403, 'node is not visible')
      const scoped = (record: TelemetryRecord) => record.kind !== 'snapshot' && evidenceNodeVisible(record.nodeId, visible)
        && (!nodeId || record.nodeId === nodeId)
        && (!componentId || record.componentId === componentId || record.attributes?.componentId === componentId)
      const bounds = { ...window, ...(nodeId ? { nodeIds: [nodeId] } : {}) }
      const records = await affectedRecords(bounds, scoped)
      let context: ProblemContext | undefined
      if (records.length > 0 && records.length <= budget) context = await fullWindowContext(window, visible)
      return report(records, { fleet: !nodeId, ...window, ...(nodeId ? { nodeId } : {}), ...(componentId ? { componentId } : {}) }, context)
    }

    if (request.method === 'GET' && url.pathname === '/api/evidence/diagnostic-package') {
      const actor = await (authorizeExport ?? sessionForAdmin)(request)
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      assertUniqueParams(url, ['fingerprint', 'diagnosisId', 'since', 'until', 'nodeId', 'componentId'], 'invalid diagnostic package query')
      const fingerprint = url.searchParams.get('fingerprint')
      if (!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new HttpError(400, 'invalid diagnostic package query')
      let records: readonly TelemetryRecord[]
      let snapshots: readonly TelemetryRecord[]
      let scope: ProblemReport['scope']
      let context: ProblemContext | undefined
      if (url.searchParams.has('diagnosisId')) {
        if (url.searchParams.has('since') || url.searchParams.has('until') || url.searchParams.has('nodeId') || url.searchParams.has('componentId')) {
          throw new HttpError(400, 'invalid diagnostic package query')
        }
        const diagnosisId = problemDiagnosisId(url.searchParams.get('diagnosisId')!)
        if (!diagnosisId) throw new HttpError(400, 'invalid diagnosis ID')
        const trace = diagnosisId.length === 32
        const exactWindow = trace ? { traceId: diagnosisId } : { requestId: diagnosisId }
        let found = await readObservationWindow(exactWindow,
          record => evidenceNodeVisible(record.nodeId, visible) && record.kind !== 'snapshot'
            && (trace ? record.traceId === diagnosisId : matchesClientRequest(record, diagnosisId)), budget + 1)
        const first = found[0]
        const linked = first?.operationId?.toLowerCase()
        let snapshotRequestId = diagnosisId
        if (!trace && first && linked && linked !== diagnosisId && clientRequestIdPattern.test(linked)
          && found.length <= budget && found.every(record => record.nodeId === first.nodeId && record.operationId === first.operationId)) {
          found = await readObservationWindow({ requestId: linked, nodeIds: [first.nodeId] },
            record => record.nodeId === first.nodeId && record.operationId === first.operationId && record.kind !== 'snapshot', budget + 1)
          snapshotRequestId = linked
        }
        if (found.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
        records = found
        snapshots = await readObservationWindow(trace ? exactWindow : { requestId: snapshotRequestId },
          record => record.kind === 'snapshot' && evidenceNodeVisible(record.nodeId, visible)
            && (trace ? record.traceId === diagnosisId : matchesClientRequest(record, snapshotRequestId)), 101)
        scope = { fleet: true, diagnosisId }
      } else {
        assertUniqueParams(url, ['fingerprint', 'since', 'until', 'nodeId', 'componentId'], 'invalid diagnostic package query')
        const window = requiredTelemetryWindow(url, 'invalid diagnostic package window')
        if (Date.parse(window.until) - Date.parse(window.since) > 86_400_000) throw new HttpError(400, '诊断窗口最多为 24 小时')
        const nodeId = url.searchParams.get('nodeId') || undefined
        const componentId = url.searchParams.get('componentId') || undefined
        if (url.searchParams.has('nodeId') && !nodeId) throw new HttpError(400, 'invalid diagnostic package query')
        if (url.searchParams.has('componentId') && !componentId) throw new HttpError(400, 'invalid diagnostic package query')
        if (nodeId && !evidenceNodeVisible(nodeId, visible)) throw new HttpError(403, 'node is not visible')
        const scoped = (record: TelemetryRecord) => evidenceNodeVisible(record.nodeId, visible)
          && (!nodeId || record.nodeId === nodeId)
          && (!componentId || record.componentId === componentId || record.attributes?.componentId === componentId)
        const bounds = { ...window, ...(nodeId ? { nodeIds: [nodeId] } : {}) }
        const [all, errors] = await Promise.all([
          evidenceRecords(bounds, scoped, budget + 1),
          evidenceRecords({ ...bounds, status: 'error' }, scoped, budget + 1),
        ])
        const merged = new Map<string, TelemetryRecord>()
        for (const record of [...all, ...errors]) merged.set(telemetryRecordKey(record), record)
        const combined = [...merged.values()]
        if (combined.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
        records = combined.filter(record => record.kind !== 'snapshot')
        snapshots = combined.filter(record => record.kind === 'snapshot')
        scope = { fleet: !nodeId, ...window, ...(nodeId ? { nodeId } : {}), ...(componentId ? { componentId } : {}) }
        if (records.length > 0) {
          context = !nodeId && !componentId
            ? (!visible.groupScoped && fullWindowEligible(window) ? { catalog: optionalCatalog(), windowRecords: records, windowComplete: true } : undefined)
            : await fullWindowContext(window, visible)
        }
      }
      let logEntries: DiagnosticPackageRawLogEntry[] | undefined
      if (readServerLogs && !visible.groupScoped) {
        const traceIds = problemTraceIds(records, fingerprint).slice(0, 20)
        const collected: DiagnosticPackageRawLogEntry[] = []
        for (const traceId of traceIds) {
          const result = await readServerLogs({ traceId, limit: 20 })
          collected.push(...result.items)
          if (collected.length >= 100) break
        }
        logEntries = collected
      }
      const value = diagnosticPackage(records, fingerprint, {
        scope, generatedAt: new Date(now()).toISOString(), completeness: completeness(visible),
        context, snapshotRecords: snapshots, triage: visible.groupScoped ? undefined : triageStore?.get(fingerprint), logEntries,
      })
      if (!value) throw new HttpError(404, 'problem not found')
      await onExport?.({
        actor, action: 'diagnostic.package', path: url.pathname, returnedCount: value.timeline.length,
        target: { fingerprint, ...('diagnosisId' in scope ? { diagnosisId: scope.diagnosisId } : { since: scope.since, until: scope.until }) },
      })
      return json(response, 200, value)
    }

    if (request.method === 'GET' && url.pathname === '/api/evidence/operations') {
      const actor = await sessionForAdmin(request)
      const window = optionalTelemetryWindow(url, 'invalid evidence window')
      const componentId = url.searchParams.get('componentId') || undefined
      const operationId = url.searchParams.get('operationId') || undefined
      const status = url.searchParams.get('status') || undefined
      if (!isEvidenceStatus(status)) throw new HttpError(400, 'invalid evidence status')
      const order = url.searchParams.get('order')
      if (order !== null && order !== 'diagnosis') throw new HttpError(400, 'invalid evidence order')
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      const nodeScope = parseNodeScope(url, visible, evidenceNodeVisible)
      const scopedSet = nodeScope.nodeIds ? new Set(nodeScope.nodeIds) : undefined
      const key = (record: TelemetryRecord) => record.operationId ?? record.traceId
      const scoped = (record: TelemetryRecord) => evidenceNodeVisible(record.nodeId, visible)
        && (!nodeScope.nodeId || record.nodeId === nodeScope.nodeId)
        && (!scopedSet || scopedSet.has(record.nodeId))
        && (!operationId || key(record) === operationId)
      const keys = async (filter: (record: TelemetryRecord) => boolean, bounds: TelemetryReadWindow = window) => {
        const ids = new Set<string>()
        await evidenceRecords(bounds, record => {
          if (ids.size <= budget && scoped(record) && filter(record)) ids.add(key(record))
          return false
        })
        if (ids.size > budget) throw budgetExceeded('相关执行超过 10000 个，请缩小查询范围')
        return ids
      }
      const components = componentId ? await keys(record => record.componentId === componentId) : undefined
      const inComponent = (record: TelemetryRecord) => !components || components.has(key(record))
      const failuresOnly = status === 'failed' || status === 'recovered'
      const failures = status ? await keys(record => record.status === 'error' && record.kind !== 'snapshot'
        && inComponent(record), { ...window, status: 'error' }) : undefined
      const records = await evidenceRecords(window, record => scoped(record) && inComponent(record)
        && (!failures || failures.has(key(record)) === failuresOnly), budget + 1)
      if (records.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
      const matched = evidenceOperations(records).filter(operation => (!status || operation.status === status)
        && (!componentId || operation.components.some(component => component.id === componentId)))
      if (order === 'diagnosis') {
        const rank: Record<EvidenceOperation['status'], number> = { failed: 0, recovered: 0, 'pending-confirmation': 1, completed: 2 }
        matched.sort((left, right) => rank[left.status] - rank[right.status])
      }
      return json(response, 200, {
        items: matched.slice(0, evidenceItemLimit),
        total: matched.length,
        truncated: matched.length > evidenceItemLimit,
        observedAt: new Date(now()).toISOString(),
        scope: { ...nodeScope.scope, ...window, ...(componentId ? { componentId } : {}),
          ...(operationId ? { operationId } : {}), ...(status ? { status } : {}), ...(order ? { order } : {}) },
      } satisfies EvidenceEnvelope<EvidenceOperation>)
    }

    if (request.method === 'GET' && url.pathname === '/api/evidence/problems') {
      const actor = await sessionForAdmin(request)
      const window = optionalTelemetryWindow(url, 'invalid evidence window')
      const componentId = url.searchParams.get('componentId') || undefined
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      const nodeScope = parseNodeScope(url, visible, evidenceNodeVisible)
      const scopedSet = nodeScope.nodeIds ? new Set(nodeScope.nodeIds) : undefined
      const scoped = (record: TelemetryRecord) => record.kind !== 'snapshot' && evidenceNodeVisible(record.nodeId, visible)
        && (!nodeScope.nodeId || record.nodeId === nodeScope.nodeId)
        && (!scopedSet || scopedSet.has(record.nodeId))
        && (!componentId || record.componentId === componentId || record.attributes?.componentId === componentId)
      const records = await affectedRecords(window, scoped)
      const context = records.length > 0 && records.length <= budget ? await fullWindowContext(window, visible) : undefined
      const matched = problemsFromRecords(records, context).filter(problem => !componentId || problem.componentId === componentId)
      return json(response, 200, {
        items: matched.slice(0, evidenceItemLimit),
        total: matched.length,
        truncated: matched.length > evidenceItemLimit,
        observedAt: new Date(now()).toISOString(),
        scope: { ...nodeScope.scope, ...window, ...(componentId ? { componentId } : {}) },
      } satisfies EvidenceEnvelope<EvidenceProblem>)
    }

    if (request.method === 'GET' && (url.pathname === '/api/feature-analysis/businesses' || url.pathname === '/api/feature-analysis/features')) {
      const actor = await sessionForAdmin(request)
      const summary = url.pathname === '/api/feature-analysis/features'
      const invalid = 'invalid feature analysis query'
      if (summary) {
        assertUniqueParams(url, ['since', 'until', 'featureId', 'includeUnobserved', 'nodeId', 'componentId'], invalid)
        const include = url.searchParams.get('includeUnobserved')
        if (include !== null && include !== 'true' && include !== 'false') throw new HttpError(400, invalid)
      } else {
        assertUniqueParams(url, ['since', 'until', 'featureId', 'businessId', 'status', 'nodeId', 'componentId', 'version',
          'failureStageComponentId', 'failureStageName', 'limit', 'offset'], invalid)
      }
      const window = optionalTelemetryWindow(url, invalid)
      if (window.since && window.until && Date.parse(window.until) - Date.parse(window.since) > 86_400_000) {
        throw new HttpError(400, '功能分析窗口最多为 24 小时')
      }
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      const text = (name: string) => {
        const raw = url.searchParams.get(name)
        if (raw === null) return undefined
        if (!raw.trim()) throw new HttpError(400, invalid)
        return raw
      }
      const featureId = url.searchParams.get('featureId')
      const businessId = summary ? undefined : text('businessId')
      const status = summary ? undefined : text('status')
      if (status && !['completed', 'failed', 'recovered', 'pending', 'unmatched'].includes(status)) throw new HttpError(400, invalid)
      const nodeId = text('nodeId')
      if (nodeId && !evidenceNodeVisible(nodeId, visible)) throw new HttpError(403, 'node is not visible')
      const componentId = text('componentId')
      const version = summary ? undefined : text('version')
      const failureStageComponentId = summary ? undefined : text('failureStageComponentId')
      const failureStageName = summary ? undefined : text('failureStageName')
      if (Boolean(failureStageComponentId) !== Boolean(failureStageName)) throw new HttpError(400, invalid)
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw === null ? 50 : Number(limitRaw)
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, invalid)
      const offsetRaw = url.searchParams.get('offset')
      const offset = offsetRaw === null ? 0 : Number(offsetRaw)
      if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) throw new HttpError(400, invalid)
      const catalog = getValidatedCatalog()
      const records = await evidenceRecords(window, record => evidenceNodeVisible(record.nodeId, visible) && record.kind !== 'snapshot', budget + 1)
      if (records.length > budget) throw budgetExceeded('相关观测记录超过 10000 条，请缩小查询范围')
      const analyses = analyzeBusinessInstances(records, catalog)
      if (summary) {
        const include = url.searchParams.get('includeUnobserved')
        const scopedAnalyses = analyses.filter(analysis =>
          (!nodeId || analysis.nodeIds.includes(nodeId))
          && matchesFeatureComponent(analysis, componentId))
        const result = summarizeFeatures(scopedAnalyses, include === 'true' ? catalog.features : []).filter(row => !featureId || row.featureId === featureId)
        requestTelemetry.observe.event('control.feature-analysis.read', { kind: 'features', records: result.length })
        return json(response, 200, result)
      }
      const errorFingerprints = problemFingerprintsByRecord(records)
      const filtered = analyses.filter(analysis => {
        if (featureId && analysis.featureId !== featureId) return false
        if (businessId && analysis.businessId !== businessId) return false
        if (status && analysis.status !== status) return false
        if (nodeId && !analysis.nodeIds.includes(nodeId)) return false
        if (!matchesFeatureComponent(analysis, componentId, version)) return false
        if (failureStageComponentId && failureStageName
          && (!analysis.firstFailure || analysis.firstFailure.componentId !== failureStageComponentId || analysis.firstFailure.name !== failureStageName)) return false
        return true
      })
      const items = filtered.slice(offset, offset + limit).map(analysis => {
        if (!analysis.firstFailure?.traceId) return analysis
        const fp = errorFingerprints.get(`${analysis.firstFailure.traceId}\u0000${analysis.firstFailure.componentId}\u0000${analysis.firstFailure.name}\u0000${analysis.firstFailure.startedAt}`)
        return fp ? { ...analysis, problemFingerprint: fp } : analysis
      })
      const scope: FeatureBusinessScope = {
        ...(featureId ? { featureId } : {}), ...(businessId ? { businessId } : {}), ...(status ? { status: status as FeatureOutcome } : {}),
        ...(nodeId ? { nodeId } : {}), ...(componentId ? { componentId } : {}), ...(version ? { version } : {}),
        ...(failureStageComponentId && failureStageName ? { failureStage: { componentId: failureStageComponentId, name: failureStageName } } : {}),
        ...(window.since ? { since: window.since } : {}), ...(window.until ? { until: window.until } : {}),
      }
      const result: FeatureBusinessEnvelope = {
        items, total: filtered.length, limit, offset, truncated: offset + items.length < filtered.length,
        observedAt: new Date(now()).toISOString(), scope,
        completeness: completeness(visible),
      }
      requestTelemetry.observe.event('control.feature-analysis.read', { kind: 'businesses', records: items.length, total: filtered.length })
      return json(response, 200, result)
    }

    if (request.method === 'GET' && url.pathname === '/api/agent/operations') {
      const actor = await authorizeAgentRead(request)
      const nodeId = url.searchParams.get('nodeId')
      const operationId = url.searchParams.get('operationId')
      const status = url.searchParams.get('status')
      const action = url.searchParams.get('action')
      const limit = Number(url.searchParams.get('limit') ?? 20)
      if (status && !['completed', 'failed', 'recovered'].includes(status)) throw new HttpError(400, 'invalid operation status')
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'invalid limit')
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      if (nodeId && !evidenceNodeVisible(nodeId, visible)) throw new HttpError(403, 'node is not visible')
      const operations = businessOperations((await readObservation(record => evidenceNodeVisible(record.nodeId, visible)
        && (!nodeId || record.nodeId === nodeId) && (!operationId || record.operationId === operationId))))
        .filter(operation => (!status || operation.status === status) && (!action || operation.action === action)).slice(0, limit)
      return json(response, 200, { operations, observedAt: new Date(now()).toISOString() })
    }
    if (request.method === 'GET' && url.pathname === '/api/agent/problems') {
      const actor = await authorizeAgentRead(request)
      const nodeId = url.searchParams.get('nodeId')
      const status = url.searchParams.get('status')
      const limit = Number(url.searchParams.get('limit') ?? 20)
      if (status && !['open', 'recovered'].includes(status)) throw new HttpError(400, 'invalid problem status')
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'invalid limit')
      const visible = diagnosticVisibility(actor, visibleNodeIds)
      if (nodeId && !evidenceNodeVisible(nodeId, visible)) throw new HttpError(403, 'node is not visible')
      const all = await readObservation(record => evidenceNodeVisible(record.nodeId, visible))
      const records = all.filter(record => !nodeId || record.nodeId === nodeId)
      const problems = problemsFromRecords(records, {
        catalog: optionalCatalog(), windowRecords: all.filter(record => record.kind !== 'snapshot'),
        windowComplete: !visible.groupScoped && !observationGap() && (observationHealth?.()?.evicted ?? 0) === 0,
      }).filter(problem => !status || problem.status === status).slice(0, limit)
      return json(response, 200, { problems, observedAt: new Date(now()).toISOString() })
    }

  }
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    try { return await handle(request, response, url) }
    catch (error) {
      if (error instanceof HttpError && (error.status === 422 || error.status === 429)) {
        capabilities.onQueryRejected?.({ status: error.status, reason: error.message })
      }
      throw error
    }
  }
}
