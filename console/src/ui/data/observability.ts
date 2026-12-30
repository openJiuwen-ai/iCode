// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservabilityAlertEnvelope } from '../../../../observability/diagnostics/contracts/alerts-and-tools.js'
import type {
  FeatureHistoryDurationSummary, FeatureHistoryOutcomeCounts, FeatureHistoryResult, FeatureHistoryRow,
  FeatureVersionQualityResult, FeatureVersionQualityRow, VersionQualityComparisonResult, VersionQualityComparisonRow,
  VersionQualitySample,
} from '../../../../observability/diagnostics/contracts/history.js'
import {
  observationHealthIssueCodes,
  type BusinessConfirmationHealth, type ObservationHealthView, type ObservationServiceHealth, type ObservationStorageHealth,
  type QueryLimitHealth,
} from '../../../../observability/diagnostics/contracts/observation-health.js'
import type { ObservationArchiveState, ProblemTriageState, ProblemTriageStatus, ProcessRuntimeHealth, TelemetryHealth } from '../../../../observability/telemetry/contracts/evidence.js'
import type { SessionController } from '../shell/session.js'

export function readObservabilityAlerts(session: Pick<SessionController, 'request'>, signal?: AbortSignal) {
  return session.request<ObservabilityAlertEnvelope>('/api/observability/alerts', signal ? { signal } : undefined)
}

export async function readConfirmedAlerts(session: Pick<SessionController, 'request'>, signal?: AbortSignal) {
  const result = await session.request<ObservabilityAlertEnvelope>('/api/observability/alerts?view=confirmed', signal ? { signal } : undefined)
  if (result.view !== 'confirmed') throw new Error('未取得正式评估结果')
  return result
}

export function evaluateObservabilityAlerts(session: Pick<SessionController, 'request'>) {
  return session.request<ObservabilityAlertEnvelope>('/api/observability/alerts/evaluate', { method: 'POST' })
}

export function updateProblemTriage(
  session: Pick<SessionController, 'request'>,
  input: { fingerprint: string; status: ProblemTriageStatus; linkedTaskId?: string | null; note?: string | null },
) {
  return session.request<ProblemTriageState>('/api/evidence/problem-triage', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  })
}

const resolutions = ['5m', '1h', '1d'] as const
const evidenceStates = ['retained', 'partial', 'historical-only', 'unknown'] as const
const outcomes = ['completed', 'failed', 'recovered', 'pending', 'unmatched'] as const
const warningCodes = [
  'baseline-missing', 'candidate-missing', 'baseline-sample-insufficient', 'candidate-sample-insufficient',
  'baseline-confirmation-low', 'candidate-confirmation-low', 'new-in-candidate',
] as const
const gapReasons = ['read-budget', 'busy', 'observation-unavailable', 'backfill-pending', 'cardinality-limit'] as const

const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const isInstant = (value: unknown): value is string => isText(value) && Number.isFinite(Date.parse(value))
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0
const isMeasurement = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T => typeof value === 'string' && allowed.includes(value as T)

const optionalText = (value: unknown) => value === undefined || isText(value)
const optionalNullableText = (value: unknown) => value === null || value === undefined || isText(value)
const optionalInstant = (value: unknown) => value === null || value === undefined || isInstant(value)
const invalid = (message: string) => new Error(message)

const duration = (value: unknown): value is FeatureHistoryDurationSummary => hasObject(value)
  && isMeasurement(value.p50) && isMeasurement(value.p95) && isMeasurement(value.max) && isMeasurement(value.average)
  && isCount(value.samples) && value.samples > 0
  && value.p50 <= value.p95 && value.p95 <= value.max

const outcomeCounts = (value: unknown): value is FeatureHistoryOutcomeCounts => hasObject(value)
  && outcomes.every(key => isCount(value[key]))

const evidenceWindow = (value: unknown): boolean => hasObject(value)
  && optionalInstant(value.rawOldestAt) && optionalInstant(value.rawNewestAt)
  && optionalInstant(value.historyOnlyBefore)

const completeness = (value: unknown): boolean => hasObject(value)
  && value.status === 'projected-history' && isText(value.reason)
  && Array.isArray(value.gaps) && value.gaps.every(gap => hasObject(gap)
    && oneOf(gap.resolution, resolutions) && isInstant(gap.start) && isInstant(gap.end)
    && oneOf(gap.reason, gapReasons) && Date.parse(gap.start) < Date.parse(gap.end))

const ratesMatch = (row: Record<string, unknown>, outcomes: FeatureHistoryOutcomeCounts, observed: number, confirmed: number) => {
  const decided = outcomes.completed + outcomes.failed + outcomes.recovered
  if (confirmed !== decided || observed !== outcomes.completed + outcomes.failed + outcomes.recovered + outcomes.pending + outcomes.unmatched) return false
  const confirmationRate = observed ? confirmed / observed : null
  const completionRate = decided ? outcomes.completed / decided : null
  return row.confirmationRate === confirmationRate && row.completionRate === completionRate
}

const historyRow = (value: unknown): value is FeatureHistoryRow => hasObject(value)
  && isInstant(value.start) && isInstant(value.end) && Date.parse(value.start) < Date.parse(value.end)
  && isText(value.featureId) && isText(value.componentId) && isText(value.version)
  && isCount(value.observed) && isCount(value.confirmed) && outcomeCounts(value.outcomes)
  && ratesMatch(value, value.outcomes, value.observed, value.confirmed)
  && (value.durationMs === null || duration(value.durationMs))
  && oneOf(value.evidence, evidenceStates)

const validScope = (scope: unknown, keys: readonly string[]) => hasObject(scope) && Object.entries(scope).every(([key, value]) => keys.includes(key) && isText(value))

const historyResult = (value: unknown): value is FeatureHistoryResult => hasObject(value)
  && oneOf(value.resolution, resolutions) && isCount(value.bucketWidthMs) && value.bucketWidthMs > 0
  && isInstant(value.windowStart) && isInstant(value.windowEnd) && isInstant(value.generatedAt)
  && validScope(value.scope, ['featureId', 'componentId', 'version'])
  && Array.isArray(value.rows) && value.rows.every(historyRow)
  && evidenceWindow(value.evidence) && completeness(value.completeness)

const versionQualityRow = (value: unknown): value is FeatureVersionQualityRow => hasObject(value)
  && isText(value.featureId) && isText(value.componentId) && isText(value.version)
  && isCount(value.observed) && isCount(value.confirmed) && outcomeCounts(value.outcomes)
  && ratesMatch(value, value.outcomes, value.observed, value.confirmed)
  && (value.durationMs === null || duration(value.durationMs))
  && isInstant(value.firstObservedAt) && isInstant(value.lastObservedAt)
  && oneOf(value.evidence, evidenceStates)

const versionQualityResult = (value: unknown): value is FeatureVersionQualityResult => hasObject(value)
  && oneOf(value.resolution, resolutions) && isCount(value.bucketWidthMs) && value.bucketWidthMs > 0
  && isInstant(value.windowStart) && isInstant(value.windowEnd) && isInstant(value.generatedAt)
  && validScope(value.scope, ['featureId', 'componentId'])
  && Array.isArray(value.versions) && value.versions.every(versionQualityRow)
  && evidenceWindow(value.evidence) && completeness(value.completeness)

const qualitySample = (value: unknown): value is VersionQualitySample => hasObject(value)
  && isText(value.version) && isCount(value.observed) && isCount(value.confirmed) && outcomeCounts(value.outcomes)
  && ratesMatch(value, value.outcomes, value.observed, value.confirmed)
  && (value.durationMs === null || duration(value.durationMs))

const comparisonRow = (value: unknown): value is VersionQualityComparisonRow => hasObject(value)
  && isText(value.featureId) && isText(value.componentId)
  && (value.baseline === null || qualitySample(value.baseline))
  && (value.candidate === null || qualitySample(value.candidate))
  && (value.completionRateDelta === null || typeof value.completionRateDelta === 'number')
  && (value.confirmationRateDelta === null || typeof value.confirmationRateDelta === 'number')
  && (value.durationP95DeltaMs === null || typeof value.durationP95DeltaMs === 'number')
  && (value.durationP95Ratio === null || isMeasurement(value.durationP95Ratio))
  && typeof value.comparable === 'boolean' && typeof value.newInCandidate === 'boolean'
  && Array.isArray(value.warnings) && value.warnings.every(warning => oneOf(warning, warningCodes))
  && oneOf(value.evidence, evidenceStates)

const versionComparisonResult = (value: unknown): value is VersionQualityComparisonResult => hasObject(value)
  && isInstant(value.windowStart) && isInstant(value.windowEnd) && isInstant(value.generatedAt)
  && isText(value.baselineVersion) && isText(value.candidateVersion)
  && validScope(value.scope, ['featureId', 'componentId'])
  && hasObject(value.thresholds) && isCount(value.thresholds.minSample)
  && isMeasurement(value.thresholds.confirmationRate) && value.thresholds.confirmationRate <= 1
  && Array.isArray(value.rows) && value.rows.every(comparisonRow)
  && evidenceWindow(value.evidence) && completeness(value.completeness)

export interface HistoryQuery {
  since: string
  until: string
  resolution?: '5m' | '1h' | '1d'
  featureId?: string
  componentId?: string
  version?: string
}

export interface VersionQualityQuery {
  since: string
  until: string
  resolution?: '5m' | '1h' | '1d'
  featureId?: string
  componentId?: string
}

export interface VersionComparisonQuery extends VersionQualityQuery {
  baselineVersion: string
  candidateVersion: string
}

const queryString = (values: Record<string, string | undefined>) => {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, value)
  return params
}

export async function readFeatureHistory(session: Pick<SessionController, 'request'>, query: HistoryQuery, signal: AbortSignal) {
  const value = await session.request<unknown>('/api/feature-analysis/history?' + queryString({ ...query }), { signal })
  if (!historyResult(value)) throw invalid('历史统计结果格式不符')
  return value
}

export async function readVersionQuality(session: Pick<SessionController, 'request'>, query: VersionQualityQuery, signal: AbortSignal) {
  const value = await session.request<unknown>('/api/diagnostics/version-quality?' + queryString({ ...query }), { signal })
  if (!versionQualityResult(value)) throw invalid('版本运行质量结果格式不符')
  return value
}

export async function readVersionComparison(session: Pick<SessionController, 'request'>, query: VersionComparisonQuery, signal: AbortSignal) {
  const value = await session.request<unknown>('/api/diagnostics/version-comparison?' + queryString({ ...query }), { signal })
  if (!versionComparisonResult(value)) throw invalid('版本对比结果格式不符')
  return value
}

const telemetryHealth = (value: unknown): value is TelemetryHealth => hasObject(value)
  && typeof value.enabled === 'boolean' && isCount(value.queued) && isCount(value.inFlight) && isCount(value.dropped)
  && isCount(value.failed) && isCount(value.timedOut) && isCount(value.invalid) && isCount(value.delivered)
  && typeof value.closed === 'boolean' && optionalInstant(value.lastReportedAt) && optionalNullableText(value.lastError)

const runtimeHealth = (value: unknown): value is ProcessRuntimeHealth => hasObject(value)
  && isCount(value.uptimeSec) && isCount(value.rssBytes) && isCount(value.heapUsedBytes) && isCount(value.heapTotalBytes)
  && isMeasurement(value.eventLoopP99Ms)

const observationStorage = (value: unknown): value is ObservationStorageHealth => hasObject(value)
  && isInstant(value.startedAt) && optionalInstant(value.lastReceivedAt) && optionalInstant(value.lastSavedAt)
  && ['queued', 'queuedBytes', 'dropped', 'evicted', 'evictedImportant', 'duplicates', 'saveFailures', 'restoreFailures',
    'cleanupFailures', 'readFailures', 'stored'].every(key => isCount(value[key]))
  && typeof value.evidenceGap === 'boolean'

const archiveHealth = (value: unknown): value is ObservationArchiveState & { usageRatio: number | null } => hasObject(value)
  && typeof value.enabled === 'boolean' && isCount(value.maxBytes) && isMeasurement(value.retentionHours) && isMeasurement(value.errorsRetentionHours)
  && isCount(value.compressedBytes) && isCount(value.chunkCount) && isCount(value.errorChunkCount)
  && isCount(value.bufferedRecords) && isCount(value.bufferedBytes) && isCount(value.archivedRecords)
  && isCount(value.droppedRecords) && isCount(value.prunedChunks) && isCount(value.prunedBytes)
  && isCount(value.flushFailures) && isCount(value.readFailures)
  && optionalInstant(value.oldestAt) && optionalInstant(value.allOldestAt) && optionalInstant(value.newestAt)
  && optionalInstant(value.lastFlushedAt) && optionalNullableText(value.lastError)
  && (value.usageRatio === null || isMeasurement(value.usageRatio))

const queryLimits = (value: unknown): value is QueryLimitHealth => hasObject(value)
  && isCount(value.budgetRejected) && isCount(value.busy)
  && optionalInstant(value.lastRejectedAt) && optionalNullableText(value.lastReason)

const confirmationMetric = (value: unknown): boolean => hasObject(value)
  && outcomeCounts(value.outcomes) && isCount(value.observed) && isCount(value.confirmed)
  && ratesMatch(value, value.outcomes, value.observed, value.confirmed)

const businessConfirmation = (value: unknown): value is BusinessConfirmationHealth => hasObject(value)
  && (value.available === false ? isText(value.reason)
    : value.available === true && oneOf(value.resolution, resolutions)
      && isInstant(value.windowStart) && isInstant(value.windowEnd)
      && confirmationMetric(value)
      && Array.isArray(value.features) && value.features.every(feature => hasObject(feature) && isText(feature.featureId) && confirmationMetric(feature))
      && evidenceWindow(value.evidence) && completeness(value.completeness))

const serviceHealth = (value: unknown): value is ObservationServiceHealth | null => value === null || hasObject(value)
  && typeof value.configured === 'boolean' && optionalInstant(value.observedAt)
  && (value.dropped === undefined || isCount(value.dropped)) && (value.writeFailures === undefined || isCount(value.writeFailures))
  && optionalNullableText(value.lastError) && (value.observation === undefined || telemetryHealth(value.observation))
  && (value.runtime === undefined || runtimeHealth(value.runtime))

const observationHealthView = (value: unknown): value is ObservationHealthView => hasObject(value)
  && isInstant(value.observedAt) && isInstant(value.startedAt)
  && telemetryHealth(value.telemetry) && observationStorage(value.observationStorage)
  && (value.archive === null || archiveHealth(value.archive))
  && hasObject(value.nodeOtlpIngress) && ['accepted', 'limited', 'rejected', 'missing', 'unknown', 'revoked'].every(key => isCount((value.nodeOtlpIngress as Record<string, unknown>)[key]))
  && queryLimits(value.queryLimits)
  && hasObject(value.history) && typeof value.history.available === 'boolean'
  && optionalInstant(value.history.refreshedAt) && optionalInstant(value.history.rawOldestAt) && optionalInstant(value.history.rawNewestAt)
  && Array.isArray(value.history.gaps) && optionalText(value.history.unavailableReason)
  && optionalInstant(value.latestEvidenceAt) && businessConfirmation(value.businessConfirmation) && serviceHealth(value.service)
  && Array.isArray(value.issues) && value.issues.every(issue => hasObject(issue) && oneOf(issue.code, observationHealthIssueCodes)
    && (issue.severity === 'warning' || issue.severity === 'critical') && isText(issue.summary))

export async function readObservationHealth(session: Pick<SessionController, 'request'>, signal?: AbortSignal) {
  const value = await session.request<unknown>('/api/diagnostics/observation-health', signal ? { signal } : undefined)
  if (!observationHealthView(value)) throw invalid('观测健康结果格式不符')
  return value
}
