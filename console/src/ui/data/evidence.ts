// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureAnalysisSummary } from '../../../../observability/diagnostics/contracts/feature-summary.js'
import type { BusinessAnalysis, FeatureBusinessEnvelope, FeatureBusinessQuery, FeatureBusinessScope } from '../../../../observability/diagnostics/contracts/feature-analysis.js'
import { exactTraceSources, evidenceItemLimit, type DiagnosticPackage, type EvidenceEnvelope, type EvidenceOperation, type EvidenceOperationEnvelope, type EvidenceProblem, type EvidenceProblemEnvelope, type EvidenceScope, type EvidenceStatus, type ProblemImpact, type ProblemLifecycle, type ProblemOutcome, type TelemetryAggregateResult, type TelemetryBucket, type TelemetryExportResult, type TelemetryQueryResult } from '../../../../observability/telemetry/contracts/evidence.js'
import type { SessionController } from '../shell/session.js'
import { clientRequestIdPattern, problemDiagnosisId, type DiagnosticProblem, type ProblemReport } from '../../../../observability/telemetry/contracts/evidence.js'

export interface TelemetryQuery {
  nodeId?: string
  nodeIds?: readonly string[]
  componentId?: string
  version?: string
  extensionType?: string
  action?: string
  traceId?: string
  status?: 'ok' | 'error'
  limit?: number
  since?: string
  until?: string
}

export interface TelemetryWindowQuery {
  since: string
  until: string
  nodeId?: string
  componentId?: string
  version?: string
  extensionType?: string
  action?: string
  traceId?: string
}

export interface TelemetryAggregateQuery extends TelemetryWindowQuery {
  bucketMs?: number
  denominator?: 'records' | 'spans'
}

export type ProblemReportQuery = Pick<TelemetryWindowQuery, 'since' | 'until' | 'nodeId' | 'componentId'> | { diagnosisId: string }

export interface TelemetryExportQuery extends TelemetryWindowQuery {
  limit?: number
}

export interface EvidenceApi {
  problems(nodeId: string, signal?: AbortSignal, filter?: EvidenceFilter): Promise<EvidenceProblemEnvelope>
  operations(nodeId: string, signal?: AbortSignal, filter?: EvidenceFilter & Pick<EvidenceScope, 'order'>): Promise<EvidenceOperationEnvelope>
  problemsBatch(nodeIds: readonly string[], signal?: AbortSignal, filter?: EvidenceFilter): Promise<EvidenceProblemEnvelope>
  operationsBatch(nodeIds: readonly string[], signal?: AbortSignal, filter?: EvidenceFilter & Pick<EvidenceScope, 'order'>): Promise<EvidenceOperationEnvelope>
  telemetry(query: TelemetryQuery, signal?: AbortSignal, onIndexing?: (pendingChunks: number) => void): Promise<TelemetryQueryResult>
  aggregate(query: TelemetryAggregateQuery, signal?: AbortSignal): Promise<TelemetryAggregateResult>
  export(query: TelemetryExportQuery, signal?: AbortSignal): Promise<TelemetryExportResult>
}

export type EvidenceFilter = Pick<TelemetryWindowQuery, 'since' | 'until' | 'componentId'>

const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const isInstant = (value: unknown): value is string => isText(value) && Number.isFinite(Date.parse(value))
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isMeasurement = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const problemLifecycles = ['new', 'ongoing', 'recovered', 'recurrence'] as const
const problemOutcomes = ['failed', 'recovered', 'unconfirmed'] as const
const isProblemLifecycle = (value: unknown): value is ProblemLifecycle => problemLifecycles.includes(value as ProblemLifecycle)
const isProblemOutcome = (value: unknown): value is ProblemOutcome => problemOutcomes.includes(value as ProblemOutcome)
const problemImpact = (value: unknown): value is ProblemImpact => hasObject(value)
  && isCount(value.affectedBusinessInstances) && isCount(value.affectedNodes)
  && (value.participatingNodes === null || isCount(value.participatingNodes))
  && (value.nodeRatio === null || (isMeasurement(value.nodeRatio) && value.nodeRatio <= 1))
  && Array.isArray(value.features) && value.features.every(feature => hasObject(feature)
    && isText(feature.featureId) && isCount(feature.affectedBusinessInstances) && isCount(feature.observedBusinessInstances)
    && (feature.failureRatio === null || (isMeasurement(feature.failureRatio) && feature.failureRatio <= 1)))
  && Array.isArray(value.versions) && value.versions.every(entry => hasObject(entry)
    && isText(entry.componentId) && isText(entry.version) && isCount(entry.affectedBusinessInstances) && isInstant(entry.firstSeenAt)
    && hasObject(entry.latest) && isText(entry.latest.nodeId) && isText(entry.latest.traceId)
    && (entry.latest.operationId === undefined || isText(entry.latest.operationId)) && isProblemOutcome(entry.latest.outcome))
  && (value.firstSeenVersion === undefined || (hasObject(value.firstSeenVersion)
    && isText(value.firstSeenVersion.componentId) && isText(value.firstSeenVersion.version)))
  && (value.recoveredAt === undefined || isInstant(value.recoveredAt)) && isCount(value.recurrenceCount)
const problem = (value: unknown): value is EvidenceProblem => hasObject(value)
  && isText(value.fingerprint) && isText(value.name) && isText(value.componentId) && isText(value.error)
  && Number.isSafeInteger(value.count) && Array.isArray(value.nodeIds) && Array.isArray(value.versions)
  && isInstant(value.firstSeenAt) && isInstant(value.lastSeenAt) && isText(value.latestOperationId) && isText(value.latestTraceId)
  && (value.status === 'open' || value.status === 'recovered')
  && isProblemLifecycle(value.lifecycle) && (value.status === 'recovered') === (value.lifecycle === 'recovered')
  && problemImpact(value.impact)
const operation = (value: unknown): value is EvidenceOperation => hasObject(value)
  && isText(value.operationId) && isText(value.nodeId) && isInstant(value.startedAt) && isInstant(value.endedAt)
  && (value.firstFailure === undefined || hasObject(value.firstFailure) && isInstant(value.firstFailure.startedAt))
  && ['completed', 'failed', 'recovered', 'pending-confirmation'].includes(String(value.status))
  && Array.isArray(value.traceIds) && Array.isArray(value.components) && Array.isArray(value.records)
const record = (value: unknown): boolean => hasObject(value)
  && isText(value.traceId) && isText(value.spanId) && isText(value.name) && isText(value.startedAt) && isText(value.endedAt)
  && (value.status === 'ok' || value.status === 'error') && isText(value.nodeId) && isText(value.componentId) && isText(value.version)
const telemetry = (value: unknown): value is TelemetryQueryResult => hasObject(value)
  && Array.isArray(value.records) && value.records.every(record) && Number.isSafeInteger(value.limit)
  && typeof value.truncated === 'boolean' && isText(value.observedAt) && value.completeness === 'unknown'
  && (value.traceCoverage === undefined || (hasObject(value.traceCoverage) && telemetryCompleteness(value.traceCoverage)
    && Array.isArray(value.traceCoverage.sources) && value.traceCoverage.sources.length === exactTraceSources.length
    && value.traceCoverage.sources.every((source, index) => source === exactTraceSources[index])))
const evidenceStatus = (value: unknown): value is EvidenceStatus => value === 'completed' || value === 'failed' || value === 'recovered'
const scope = (value: unknown): value is EvidenceScope => hasObject(value)
  && typeof value.fleet === 'boolean'
  && (value.nodeId === undefined || isText(value.nodeId))
  && (value.nodeIds === undefined || (Array.isArray(value.nodeIds) && value.nodeIds.every(isText)))
  && (value.operationId === undefined || isText(value.operationId))
  && (value.status === undefined || evidenceStatus(value.status))
const telemetryScope = (value: unknown): boolean => hasObject(value)
  && ['nodeId', 'componentId', 'version', 'traceId', 'action', 'extensionType'].every(key => value[key] === undefined || isText(value[key]))
const telemetryCompleteness = (value: unknown): boolean => hasObject(value) && value.status === 'retained-records-only' && isText(value.reason)
const bucket = (value: unknown): value is TelemetryBucket => hasObject(value)
  && isInstant(value.start) && isInstant(value.end) && isCount(value.count) && isCount(value.errors) && (value.errors as number) <= (value.count as number)
  && (value.exemplarTraceId === undefined || isText(value.exemplarTraceId))
  && (value.durationMs === undefined || (hasObject(value.durationMs)
    && isMeasurement(value.durationMs.p50) && isMeasurement(value.durationMs.p95) && isMeasurement(value.durationMs.max)
    && (value.durationMs.p50 as number) <= (value.durationMs.p95 as number) && (value.durationMs.p95 as number) <= (value.durationMs.max as number)))
const aggregate = (value: unknown): value is TelemetryAggregateResult => hasObject(value)
  && isInstant(value.windowStart) && isInstant(value.windowEnd) && isCount(value.bucketWidthMs) && (value.bucketWidthMs as number) > 0
  && isInstant(value.generatedAt) && isInstant(value.dataCutoff) && telemetryScope(value.scope)
  && isCount(value.retainedRecords) && isCount(value.scannedRecords) && isCount(value.total) && isCount(value.errors)
  && (value.errors as number) <= (value.total as number)
  && (value.errorRate === null || (isMeasurement(value.errorRate) && (value.errorRate as number) <= 1))
  && (value.denominator === 'records' || value.denominator === 'spans') && Array.isArray(value.buckets) && value.buckets.every(bucket)
  && value.buckets.reduce((sum, entry) => sum + (entry as TelemetryBucket).count, 0) === value.total
  && telemetryCompleteness(value.completeness)
const exported = (value: unknown): value is TelemetryExportResult => hasObject(value)
  && isInstant(value.windowStart) && isInstant(value.windowEnd) && isInstant(value.generatedAt) && value.timezone === 'UTC'
  && telemetryScope(value.scope) && isCount(value.limit) && isCount(value.total)
  && typeof value.truncated === 'boolean' && Array.isArray(value.records) && value.records.every(record)
  && value.records.length <= value.limit && value.records.length <= value.total
  && value.truncated === (value.total > value.records.length)
  && telemetryCompleteness(value.completeness)
const envelope = <T>(
  value: unknown,
  item: (entry: unknown) => entry is T,
  expectedScope: { nodeId?: string; nodeIds?: readonly string[] },
  filter?: EvidenceFilter & Pick<EvidenceScope, 'order'>,
): value is EvidenceEnvelope<T> => {
  if (!hasObject(value) || !Array.isArray(value.items) || !value.items.every(item)) return false
  if (!Number.isSafeInteger(value.total) || (value.total as number) < value.items.length || value.items.length > evidenceItemLimit) return false
  if (typeof value.truncated !== 'boolean' || value.truncated !== ((value.total as number) > value.items.length)) return false
  if (!isText(value.observedAt) || !Number.isFinite(Date.parse(value.observedAt))) return false
  const parsedScope = value.scope
  if (!scope(parsedScope)) return false
  const nodeMatch = expectedScope.nodeId !== undefined
    ? parsedScope.nodeId === expectedScope.nodeId && parsedScope.nodeIds === undefined
    : Array.isArray(parsedScope.nodeIds) && parsedScope.nodeIds.length === expectedScope.nodeIds?.length
      && parsedScope.nodeIds.every((id, index) => id === expectedScope.nodeIds![index])
      && parsedScope.nodeId === undefined
  return parsedScope.fleet === false && nodeMatch
    && parsedScope.operationId === undefined && parsedScope.status === undefined && parsedScope.order === filter?.order
    && parsedScope.since === filter?.since && parsedScope.until === filter?.until && parsedScope.componentId === filter?.componentId
}

const queryParams = (query: object) => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === '') continue
    if (Array.isArray(value)) {
      if (value.length) params.set(key, value.join(','))
      continue
    }
    params.set(key, String(value))
  }
  return params
}

function validStep(step: unknown): step is DiagnosticProblem['sample']['steps'][number] {
  return hasObject(step) && isText(step.name) && isText(step.componentId) && isText(step.version)
    && (step.action === undefined || isText(step.action))
    && isInstant(step.endedAt) && isText(step.traceId) && (step.status === 'ok' || step.status === 'error')
}

function diagnosticProblem(value: unknown): value is DiagnosticProblem {
  if (!hasObject(value) || !problem(value) || !hasObject(value.outcomes) || !hasObject(value.sample)) return false
  const { failed, unconfirmed, recovered } = value.outcomes
  const sample = value.sample
  return isText(value.stage) && isText(value.cause) && ['code', 'http', 'exception'].includes(String(value.category))
    && isCount(failed) && isCount(unconfirmed) && isCount(recovered)
    && failed + unconfirmed + recovered > 0 && failed + unconfirmed + recovered <= value.count
    && (value.status === 'recovered') === (failed + unconfirmed === 0)
    && isInstant(value.firstSeenAt) && isInstant(value.lastSeenAt)
    && value.nodeIds.every(isText) && value.versions.every(isText)
    && isText(sample.nodeId) && value.nodeIds.includes(sample.nodeId) && sample.traceId === value.latestTraceId
    && (sample.operationId === undefined || isText(sample.operationId))
    && (sample.operationId ?? sample.traceId) === value.latestOperationId
    && (sample.outcome === 'failed' || sample.outcome === 'unconfirmed' || sample.outcome === 'recovered')
    && Number(value.outcomes[sample.outcome]) > 0
    && isCount(sample.totalSteps) && Array.isArray(sample.steps) && sample.steps.length <= sample.totalSteps
    && sample.steps.every(validStep)
    && sample.steps.some(step => step.traceId === sample.traceId && step.status === 'error' && step.endedAt === value.lastSeenAt)
}

function validReportScope(scope: Record<string, unknown>, query: ProblemReportQuery): boolean {
  if ('diagnosisId' in query) return scope.fleet === true && scope.diagnosisId === query.diagnosisId && Object.keys(scope).length === 2
  const expectedKeys = 3 + (query.nodeId ? 1 : 0) + (query.componentId ? 1 : 0)
  return scope.fleet === !query.nodeId && scope.since === query.since && scope.until === query.until
    && scope.nodeId === query.nodeId && scope.componentId === query.componentId && Object.keys(scope).length === expectedKeys
}

function validExecutions(value: unknown, query: ProblemReportQuery) {
  if (!('diagnosisId' in query) || !clientRequestIdPattern.test(query.diagnosisId)) return value === undefined
  let count = 0
  return Array.isArray(value) && value.every(execution => {
    if (!hasObject(execution) || !isText(execution.nodeId)
      || (execution.operationId !== undefined && !isText(execution.operationId))
      || !Array.isArray(execution.steps) || !execution.steps.length) return false
    count += execution.steps.length
    return count <= 10_000 && execution.steps.every(step => hasObject(step)
      && (step.status === 'error' ? isText(step.error) : step.error === undefined) && validStep(step))
  })
}

function validEvidence(value: unknown, query: ProblemReportQuery, total: unknown) {
  if (!('diagnosisId' in query)) return value === undefined
  if (!hasObject(value)) return false
  if (total === 0) return (value.status === 'not-found' || value.status === 'no-errors') && value.firstFailure === undefined
  return value.status === 'errors' && validStep(value.firstFailure) && value.firstFailure.status === 'error'
}

function validReport(value: unknown, query: ProblemReportQuery): value is ProblemReport {
  return hasObject(value) && hasObject(value.scope) && validReportScope(value.scope, query)
    && validExecutions(value.executions, query) && validEvidence(value.evidence, query, value.total)
    && isInstant(value.observedAt) && telemetryCompleteness(value.completeness)
    && Array.isArray(value.items) && value.items.every(diagnosticProblem) && isCount(value.total)
    && value.items.length === Math.min(value.total, evidenceItemLimit) && value.truncated === (value.total > evidenceItemLimit)
}

async function readExact(session: Pick<SessionController, 'request'>, path: string, signal?: AbortSignal,
  onIndexing?: (pendingChunks: number) => void) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const result = await session.request<unknown>(path, { signal, headers: { Prefer: 'respond-async' } })
    signal?.throwIfAborted()
    if (!hasObject(result) || result.status !== 'indexing') return result
    if (!isCount(result.pendingChunks) || !result.pendingChunks) throw new Error('归档索引进度无效')
    if (attempt >= 200) throw new Error('归档索引尚未就绪，请稍后重新查询')
    onIndexing?.(result.pendingChunks)
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer)
        reject(signal?.reason)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort)
        resolve()
      }, 3000)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
  }
}

export async function readProblemReport(session: Pick<SessionController, 'request'>, query: ProblemReportQuery, signal?: AbortSignal,
  onIndexing?: (pendingChunks: number) => void): Promise<ProblemReport> {
  let normalized: ProblemReportQuery
  if ('diagnosisId' in query) {
    const diagnosisId = problemDiagnosisId(query.diagnosisId)
    if (!diagnosisId) throw new Error('请输入完整诊断 ID（UUID 或 32 位 Trace ID）')
    normalized = { diagnosisId }
  } else {
    normalized = {
      since: query.since,
      until: query.until,
      ...(query.nodeId?.trim() ? { nodeId: query.nodeId.trim() } : {}),
      ...(query.componentId?.trim() ? { componentId: query.componentId.trim() } : {}),
    }
  }
  const path = `/api/evidence/problem-report?${queryParams(normalized)}`
  const value = 'diagnosisId' in normalized ? await readExact(session, path, signal, onIndexing) : await session.request<unknown>(path, { signal })
  if (!validReport(value, normalized)) throw new Error('问题报告与查询范围或证据格式不符')
  return value
}

export function createEvidenceApi(session: Pick<SessionController, 'request'>): EvidenceApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  return {
    async problems(nodeId, signal, filter) {
      const value = await read<unknown>(`/api/evidence/problems?${queryParams({ nodeId, ...filter })}`, signal)
      if (!envelope(value, problem, { nodeId }, filter)) throw new Error('invalid evidence problems')
      return value
    },
    async operations(nodeId, signal, filter) {
      const value = await read<unknown>(`/api/evidence/operations?${queryParams({ nodeId, ...filter })}`, signal)
      if (!envelope(value, operation, { nodeId }, filter)) throw new Error('invalid operation evidence')
      return value
    },
    async problemsBatch(nodeIds, signal, filter) {
      const value = await read<unknown>(`/api/evidence/problems?${queryParams({ nodeIds, ...filter })}`, signal)
      if (!envelope(value, problem, { nodeIds }, filter)) throw new Error('invalid evidence problems')
      return value
    },
    async operationsBatch(nodeIds, signal, filter) {
      const value = await read<unknown>(`/api/evidence/operations?${queryParams({ nodeIds, ...filter })}`, signal)
      if (!envelope(value, operation, { nodeIds }, filter)) throw new Error('invalid operation evidence')
      return value
    },
    async telemetry(query, signal, onIndexing) {
      const path = `/api/telemetry/query?${queryParams(query).toString()}`
      const value = query.traceId ? await readExact(session, path, signal, onIndexing) : await read<unknown>(path, signal)
      if (!telemetry(value)) throw new Error('invalid telemetry query')
      return value
    },
    async aggregate(query, signal) {
      const value = await read<unknown>(`/api/telemetry/aggregate?${queryParams(query).toString()}`, signal)
      if (!aggregate(value)) throw new Error('invalid telemetry aggregate')
      return value
    },
    async export(query, signal) {
      const value = await read<unknown>(`/api/telemetry/export?${queryParams(query).toString()}`, signal)
      if (!exported(value)) throw new Error('invalid telemetry export')
      return value
    },
  }
}

export async function readFeatureSummaries(
  session: Pick<SessionController, 'request'>,
  window: Pick<TelemetryWindowQuery, 'since' | 'until'> & { nodeId?: string; componentId?: string },
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ since: window.since, until: window.until, includeUnobserved: 'true' })
  if (window.nodeId) params.set('nodeId', window.nodeId)
  if (window.componentId) params.set('componentId', window.componentId)
  const rows = await session.request<unknown>('/api/feature-analysis/features?' + params, { signal })
  const valid = (row: unknown): row is FeatureAnalysisSummary => {
    if (!hasObject(row) || !isText(row.featureId) || !isCount(row.observed) || !hasObject(row.outcomes)) return false
    const { completed, failed, pending, recovered, unmatched } = row.outcomes
    if (!isCount(completed) || !isCount(failed) || !isCount(pending) || !isCount(recovered) || !isCount(unmatched)) return false
    const decided = completed + failed + recovered
    const stages = (value: unknown) => Array.isArray(value) && value.every(stage => hasObject(stage)
      && isText(stage.componentId) && isText(stage.name) && isCount(stage.observed))
    return row.observed === decided + pending + unmatched && row.confirmed === decided
      && row.confirmationRate === (row.observed ? decided / row.observed : null)
      && row.completionRate === (decided ? completed / decided : null)
      && stages(row.failureStages) && stages(row.unmatchedStages)
  }
  if (!Array.isArray(rows) || !rows.every(valid)) throw new Error('功能分析结果格式不符')
  return rows
}

const featureOutcomes = ['completed', 'failed', 'recovered', 'pending', 'unmatched'] as const
const featureActors = ['user', 'admin', 'system'] as const
const featureTriggers = ['interactive', 'automatic', 'recovery'] as const

function validFeatureStep(step: unknown) {
  return hasObject(step) && isText(step.name) && isText(step.componentId) && isText(step.version)
    && (step.traceId === undefined || isText(step.traceId)) && (step.operationId === undefined || isText(step.operationId))
}

function validFeatureFailure(step: unknown) {
  if (!hasObject(step)) return false
  return validFeatureStep(step) && isInstant(step.startedAt)
    && (step.endedAt === undefined || isInstant(step.endedAt))
    && (step.error === undefined || hasObject(step.error) && isText(step.error.type) && isText(step.error.message))
}

function validBusinessAnalysis(value: unknown): value is BusinessAnalysis {
  if (!hasObject(value) || !isText(value.businessId) || !isText(value.identityKind)
    || !featureOutcomes.includes(String(value.status) as BusinessAnalysis['status'])
    || !isInstant(value.startedAt) || !isInstant(value.endedAt)) return false
  if (value.featureId !== undefined && !isText(value.featureId)) return false
  if (value.pathId !== undefined && !isText(value.pathId)) return false
  if (value.actor !== undefined && !featureActors.includes(String(value.actor) as typeof featureActors[number])) return false
  if (value.trigger !== undefined && !featureTriggers.includes(String(value.trigger) as typeof featureTriggers[number])) return false
  if (!Array.isArray(value.reachedCheckpoints) || !value.reachedCheckpoints.every(point => hasObject(point)
    && isText(point.name) && isText(point.event) && isText(point.componentId) && isInstant(point.at))) return false
  if (!Array.isArray(value.components) || !value.components.every(component => hasObject(component)
    && isText(component.id) && Array.isArray(component.versions) && component.versions.every(isText))) return false
  if (!Array.isArray(value.nodeIds) || !value.nodeIds.every(isText)) return false
  if (!Array.isArray(value.traceIds) || !value.traceIds.every(isText)) return false
  if (value.lastSuccess !== undefined && !(hasObject(value.lastSuccess) && validFeatureStep(value.lastSuccess) && isInstant(value.lastSuccess.endedAt))) return false
  if (value.firstFailure !== undefined && !validFeatureFailure(value.firstFailure)) return false
  if (value.problemFingerprint !== undefined && !isText(value.problemFingerprint)) return false
  if (value.unmatchedOperations !== undefined && !Array.isArray(value.unmatchedOperations)) return false
  if (Array.isArray(value.unmatchedOperations) && !value.unmatchedOperations.every(operation => hasObject(operation)
    && isText(operation.name) && isText(operation.componentId))) return false
  return true
}

function expectedFeatureScope(query: FeatureBusinessQuery): FeatureBusinessScope {
  return {
    ...(query.featureId ? { featureId: query.featureId } : {}),
    ...(query.businessId ? { businessId: query.businessId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.nodeId ? { nodeId: query.nodeId } : {}),
    ...(query.componentId ? { componentId: query.componentId } : {}),
    ...(query.version ? { version: query.version } : {}),
    ...(query.failureStageComponentId && query.failureStageName ? { failureStage: { componentId: query.failureStageComponentId, name: query.failureStageName } } : {}),
    ...(query.since ? { since: query.since } : {}),
    ...(query.until ? { until: query.until } : {}),
  }
}

function validFeatureBusinessEnvelope(value: unknown, query: FeatureBusinessQuery): value is FeatureBusinessEnvelope {
  if (!hasObject(value) || !Array.isArray(value.items) || !value.items.every(validBusinessAnalysis)) return false
  const limit = query.limit ?? 50, offset = query.offset ?? 0
  if (!isCount(value.total) || !isCount(value.limit) || !isCount(value.offset)
    || value.limit !== limit || value.offset !== offset || value.total < value.items.length) return false
  if (value.items.length > value.limit || (value.items.length > 0 && value.offset + value.items.length > value.total)) return false
  if (value.truncated !== (value.offset + value.items.length < value.total)) return false
  if (!isInstant(value.observedAt) || !telemetryCompleteness(value.completeness) || !hasObject(value.scope)) return false
  const expected = expectedFeatureScope(query)
  const scope = value.scope
  const keys = Object.keys(scope).filter(key => scope[key] !== undefined).sort()
  if (JSON.stringify(keys) !== JSON.stringify(Object.keys(expected).sort())) return false
  if (expected.featureId !== scope.featureId || expected.businessId !== scope.businessId || expected.status !== scope.status
    || expected.nodeId !== scope.nodeId || expected.componentId !== scope.componentId || expected.version !== scope.version
    || expected.since !== scope.since || expected.until !== scope.until) return false
  if (expected.failureStage) {
    const stage = scope.failureStage
    if (!hasObject(stage) || stage.componentId !== expected.failureStage.componentId || stage.name !== expected.failureStage.name) return false
  } else if (scope.failureStage !== undefined) return false
  return true
}

export async function readFeatureBusinesses(session: Pick<SessionController, 'request'>, query: FeatureBusinessQuery, signal: AbortSignal) {
  const params = queryParams({
    featureId: query.featureId, businessId: query.businessId, status: query.status, nodeId: query.nodeId,
    componentId: query.componentId, version: query.version, failureStageComponentId: query.failureStageComponentId,
    failureStageName: query.failureStageName, since: query.since, until: query.until,
    limit: query.limit, offset: query.offset,
  })
  const value = await session.request<unknown>('/api/feature-analysis/businesses?' + params.toString(), { signal })
  if (!validFeatureBusinessEnvelope(value, query)) throw new Error('功能业务实例结果与查询范围或证据格式不符')
  return value
}

function diagnosticPackageStep(value: unknown) {
  return hasObject(value) && isInstant(value.startedAt) && isInstant(value.endedAt) && isText(value.name)
    && isText(value.componentId) && isText(value.version) && isText(value.nodeId) && isText(value.traceId)
    && (value.status === 'ok' || value.status === 'error') && (value.operationId === undefined || isText(value.operationId))
    && (value.error === undefined || isText(value.error))
}

function validPackageScope(scope: Record<string, unknown>, query: DiagnosticPackageQuery): boolean {
  if (query.diagnosisId !== undefined) return scope.fleet === true && scope.diagnosisId === query.diagnosisId && Object.keys(scope).length === 2
  const expectedKeys = 3 + (query.nodeId ? 1 : 0) + (query.componentId ? 1 : 0)
  return scope.fleet === !query.nodeId && scope.since === query.since && scope.until === query.until
    && scope.nodeId === query.nodeId && scope.componentId === query.componentId && Object.keys(scope).length === expectedKeys
}

function diagnosticPackageValue(value: unknown, query: DiagnosticPackageQuery): value is DiagnosticPackage {
  if (!hasObject(value) || value.schemaVersion !== 1 || !isInstant(value.generatedAt) || !telemetryCompleteness(value.completeness)
    || !hasObject(value.scope) || !validPackageScope(value.scope, query)) return false
  if (!hasObject(value.problem) || !isText(value.problem.fingerprint) || !isText(value.problem.name)
    || !isText(value.problem.componentId) || !isText(value.problem.stage) || !isText(value.problem.cause) || !isText(value.problem.error)
    || !['code', 'http', 'exception'].includes(String(value.problem.category))
    || !isInstant(value.problem.firstSeenAt) || !isInstant(value.problem.lastSeenAt)
    || (value.problem.status !== 'open' && value.problem.status !== 'recovered') || !isProblemLifecycle(value.problem.lifecycle)
    || (value.problem.status === 'recovered') !== (value.problem.lifecycle === 'recovered')
    || !hasObject(value.problem.outcomes) || !hasObject(value.problem.impact) || !problemImpact(value.problem.impact)) return false
  const { failed, recovered, unconfirmed } = value.problem.outcomes
  if (!isCount(failed) || !isCount(recovered) || !isCount(unconfirmed)) return false
  if (!Array.isArray(value.businessInstances) || !value.businessInstances.every(entry => hasObject(entry)
    && isText(entry.businessId) && isText(entry.identityKind) && Array.isArray(entry.nodeIds) && entry.nodeIds.every(isText)
    && Array.isArray(entry.operationIds) && entry.operationIds.every(isText)
    && Array.isArray(entry.traceIds) && entry.traceIds.every(isText)
    && Array.isArray(entry.components) && entry.components.every(component => hasObject(component) && isText(component.id)
      && Array.isArray(component.versions) && component.versions.every(isText))
    && (entry.firstFailureAt === undefined || isInstant(entry.firstFailureAt))
    && (entry.lastSuccessAt === undefined || isInstant(entry.lastSuccessAt)))) return false
  if (!Array.isArray(value.components) || !value.components.every(component => hasObject(component) && isText(component.id)
    && Array.isArray(component.versions) && component.versions.every(isText))) return false
  if (value.firstFailure !== undefined && !diagnosticPackageStep(value.firstFailure)) return false
  if (value.lastSuccess !== undefined && !diagnosticPackageStep(value.lastSuccess)) return false
  if (!Array.isArray(value.timeline) || !value.timeline.every(diagnosticPackageStep) || typeof value.timelineTruncated !== 'boolean') return false
  if (!Array.isArray(value.traces) || !value.traces.every(isText)) return false
  if (!hasObject(value.snapshots) || !isCount(value.snapshots.count) || !Array.isArray(value.snapshots.items)
    || typeof value.snapshots.truncated !== 'boolean' || value.snapshots.items.length > value.snapshots.count
    || value.snapshots.truncated !== (value.snapshots.count > value.snapshots.items.length)
    || !value.snapshots.items.every(item => hasObject(item)
      && isText(item.name) && isText(item.componentId) && isText(item.version) && isInstant(item.endedAt) && isText(item.traceId))) return false
  if (!hasObject(value.logs)) return false
  if (value.logs.included === false) {
    if (!isText(value.logs.reason)) return false
  } else if (value.logs.included === true) {
    if (!isCount(value.logs.count) || typeof value.logs.truncated !== 'boolean'
      || !Array.isArray(value.logs.items) || value.logs.items.length > value.logs.count
      || !value.logs.items.every(item => hasObject(item) && isInstant(item.at) && isText(item.level)
        && isText(item.process) && isText(item.componentId) && typeof item.summary === 'string')) return false
  } else {
    return false
  }
  if (!Array.isArray(value.evidenceGaps) || !value.evidenceGaps.every(isText)) return false
  return hasObject(value.recovery) && isProblemLifecycle(value.recovery.status)
    && (value.recovery.recoveredAt === undefined || isInstant(value.recovery.recoveredAt))
    && isCount(value.recovery.recurrenceCount) && hasObject(value.recovery.executions)
    && isCount(value.recovery.executions.failed) && isCount(value.recovery.executions.recovered) && isCount(value.recovery.executions.unconfirmed)
    && value.recovery.executions.failed === failed && value.recovery.executions.recovered === recovered
    && value.recovery.executions.unconfirmed === unconfirmed
}

export interface DiagnosticPackageQuery {
  fingerprint: string
  diagnosisId?: string
  since?: string
  until?: string
  nodeId?: string
  componentId?: string
}

export async function readDiagnosticPackage(session: Pick<SessionController, 'request'>, query: DiagnosticPackageQuery, signal?: AbortSignal) {
  if (!/^[a-f0-9]{64}$/.test(query.fingerprint)) throw new Error('诊断证据包指纹无效')
  let normalized: DiagnosticPackageQuery
  if (query.diagnosisId !== undefined) {
    const diagnosisId = problemDiagnosisId(query.diagnosisId)
    if (!diagnosisId) throw new Error('请输入完整诊断 ID（UUID 或 32 位 Trace ID）')
    normalized = { fingerprint: query.fingerprint, diagnosisId }
  } else {
    if (!query.since || !query.until) throw new Error('导出诊断证据需要完整时间窗口')
    normalized = { fingerprint: query.fingerprint, since: query.since, until: query.until,
      ...(query.nodeId?.trim() ? { nodeId: query.nodeId.trim() } : {}),
      ...(query.componentId?.trim() ? { componentId: query.componentId.trim() } : {}) }
  }
  const value = await session.request<unknown>('/api/evidence/diagnostic-package?' + queryParams(normalized).toString(), signal ? { signal } : undefined)
  if (!diagnosticPackageValue(value, normalized) || value.problem.fingerprint !== normalized.fingerprint) throw new Error('诊断证据包格式不符')
  return value
}
