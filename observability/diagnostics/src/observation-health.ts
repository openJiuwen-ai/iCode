// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservationArchiveState, TelemetryHealth } from '../../telemetry/contracts/evidence.js'
import type { FeatureHistoryOutcomeCounts, FeatureHistoryResult, FeatureHistoryProjectionHealth } from '../contracts/history.js'
import type {
  BusinessConfirmationHealth, FeatureConfirmationMetric, NodeOtlpIngressHealth, ObservationArchiveHealth,
  ObservationHealthIssue, ObservationHealthView, ObservationServiceHealth, ObservationStorageHealth, QueryLimitHealth,
} from '../contracts/observation-health.js'
import { unarchivedImportant } from '../../telemetry/contracts/evidence.js'
import type { AlertDeliveryHealth } from '../contracts/alerts-and-tools.js'

const emptyOutcomes = (): FeatureHistoryOutcomeCounts => ({ completed: 0, failed: 0, recovered: 0, pending: 0, unmatched: 0 })

const addOutcomes = (target: FeatureHistoryOutcomeCounts, source: FeatureHistoryOutcomeCounts) => {
  target.completed += source.completed
  target.failed += source.failed
  target.recovered += source.recovered
  target.pending += source.pending
  target.unmatched += source.unmatched
}

const rates = (observed: number, outcomes: FeatureHistoryOutcomeCounts) => {
  const confirmed = outcomes.completed + outcomes.failed + outcomes.recovered
  return {
    observed,
    confirmed,
    outcomes,
    confirmationRate: observed ? confirmed / observed : null,
    completionRate: confirmed ? outcomes.completed / confirmed : null,
  }
}

export function summarizeBusinessConfirmation(result: FeatureHistoryResult): BusinessConfirmationHealth {
  const outcomes = emptyOutcomes()
  const featureMap = new Map<string, { observed: number; outcomes: FeatureHistoryOutcomeCounts }>()
  let observed = 0
  for (const row of result.rows) {
    observed += row.observed
    addOutcomes(outcomes, row.outcomes)
    const feature = featureMap.get(row.featureId) ?? { observed: 0, outcomes: emptyOutcomes() }
    feature.observed += row.observed
    addOutcomes(feature.outcomes, row.outcomes)
    featureMap.set(row.featureId, feature)
  }
  const features: Array<FeatureConfirmationMetric & { featureId: string }> = [...featureMap]
    .map(([featureId, value]) => ({ featureId, ...rates(value.observed, value.outcomes) }))
    .sort((left, right) => right.observed - left.observed || left.featureId.localeCompare(right.featureId))
  return {
    available: true,
    windowStart: result.windowStart,
    windowEnd: result.windowEnd,
    resolution: result.resolution,
    ...rates(observed, outcomes),
    features,
    evidence: result.evidence,
    completeness: result.completeness,
  }
}

export interface ObservationHealthInputs {
  nowMs: number
  telemetry: TelemetryHealth
  observationStorage: ObservationStorageHealth
  archive?: ObservationArchiveState | null
  nodeOtlpIngress: { missing: number; unknown: number; revoked: number; limited: number; accepted: number }
  queryLimits: QueryLimitHealth
  history: FeatureHistoryProjectionHealth
  businessConfirmation: BusinessConfirmationHealth
  service?: ObservationServiceHealth | null
  alertDelivery?: AlertDeliveryHealth | null
}

const latestInstant = (...values: Array<string | null | undefined>) => {
  let newest: string | null = null
  for (const value of values) {
    if (!value || !Number.isFinite(Date.parse(value))) continue
    if (!newest || Date.parse(value) > Date.parse(newest)) newest = value
  }
  return newest
}

export function buildObservationHealth(inputs: ObservationHealthInputs): ObservationHealthView {
  const { observationStorage, telemetry, queryLimits, history } = inputs
  const issues: ObservationHealthIssue[] = []
  const issue = (code: ObservationHealthIssue['code'], severity: ObservationHealthIssue['severity'], summary: string) => {
    issues.push({ code, severity, summary })
  }
  if (!history.available) issue('history-unavailable', 'critical', `历史统计不可用：${history.unavailableReason ?? '存储不可读'}`)
  else if (history.gaps.length) issue('history-gaps', 'warning', `历史统计有 ${history.gaps.length} 段投影缺口，相关趋势不代表完整覆盖。`)
  if (observationStorage.evidenceGap) {
    issue('evidence-gap', 'critical', observationStorage.evidenceGapSince
      ? `观测存储记录了证据缺口（首次观察 ${observationStorage.evidenceGapSince}），确认前持续有效；当前统计或查询结果可能不完整。`
      : '观测存储记录了证据缺口，当前统计或查询结果可能不完整。')
  }
  const storageFailures = observationStorage.restoreFailures + observationStorage.saveFailures + observationStorage.cleanupFailures + observationStorage.readFailures
  if (storageFailures > 0) {
    issue('storage-failures', 'critical', `观测存储失败：恢复 ${observationStorage.restoreFailures}，保存 ${observationStorage.saveFailures}，清理 ${observationStorage.cleanupFailures}，读取 ${observationStorage.readFailures}。`)
  }
  const missingImportant = unarchivedImportant(observationStorage)
  if (observationStorage.dropped > 0 || missingImportant > 0) {
    issue('observation-dropped', 'warning', `观测存储丢弃 ${observationStorage.dropped} 条，重要证据淘汰 ${missingImportant} 条。`)
  }
  const archive: ObservationArchiveHealth | null = inputs.archive
    ? { ...inputs.archive, usageRatio: inputs.archive.maxBytes > 0 ? inputs.archive.compressedBytes / inputs.archive.maxBytes : null }
    : null
  if (!archive || !archive.enabled) issue('archive-unavailable', 'warning', '历史归档未启用，原始证据仅保留热存储窗口。')
  if (archive?.droppedRecords) issue('archive-dropped', 'warning', `归档丢弃 ${archive.droppedRecords} 条记录。`)
  if (archive?.flushFailures || archive?.readFailures) {
    issue('archive-flush-failed', 'warning', `归档写入失败 ${archive.flushFailures} 次，读取失败 ${archive.readFailures} 次。`)
  }
  const telemetryLoss = telemetry.dropped + telemetry.failed + telemetry.timedOut + telemetry.invalid
  if (telemetryLoss > 0) {
    issue('telemetry-drops', 'warning', `遥测发送丢弃 ${telemetry.dropped}、失败 ${telemetry.failed}、超时 ${telemetry.timedOut}、无效 ${telemetry.invalid}。`)
  }
  const nodeIngress: NodeOtlpIngressHealth = {
    accepted: inputs.nodeOtlpIngress.accepted,
    limited: inputs.nodeOtlpIngress.limited,
    rejected: inputs.nodeOtlpIngress.missing + inputs.nodeOtlpIngress.unknown + inputs.nodeOtlpIngress.revoked,
    missing: inputs.nodeOtlpIngress.missing,
    unknown: inputs.nodeOtlpIngress.unknown,
    revoked: inputs.nodeOtlpIngress.revoked,
  }
  if (nodeIngress.limited > 0 || nodeIngress.rejected > 0) {
    issue('otlp-rejected', 'warning', `节点 OTLP 限流 ${nodeIngress.limited} 次，认证拒绝 ${nodeIngress.rejected} 次。`)
  }
  if (queryLimits.budgetRejected > 0 || queryLimits.busy > 0) {
    issue('query-limit', 'warning', `观测查询超限 ${queryLimits.budgetRejected} 次，繁忙拒绝 ${queryLimits.busy} 次。`)
  }
  if (inputs.businessConfirmation.available && inputs.businessConfirmation.observed > 0
    && inputs.businessConfirmation.confirmationRate !== null && inputs.businessConfirmation.confirmationRate < 0.95) {
    issue('low-confirmation', 'warning', `业务结果确认率 ${(inputs.businessConfirmation.confirmationRate * 100).toFixed(1)}% 低于 95%，完成率只反映已确认结果。`)
  }
  const service = inputs.service ?? null
  if (service?.configured && ((service.dropped ?? 0) > 0 || (service.writeFailures ?? 0) > 0 || service.lastError)) {
    issue('service-telemetry', 'warning', service.lastError
      ? `Service 诊断读取异常：${service.lastError}`
      : `Service 遥测丢弃 ${service.dropped ?? 0} 条，写入失败 ${service.writeFailures ?? 0} 次。`)
  }
  const alertDelivery = inputs.alertDelivery ?? null
  if (alertDelivery?.enabled && (alertDelivery.failed > 0 || alertDelivery.lastError)) {
    issue('alert-delivery-failed', 'warning', alertDelivery.lastError
      ? `告警通知投递失败：${alertDelivery.lastError}`
      : `告警通知投递失败 ${alertDelivery.failed} 次，累计送达 ${alertDelivery.delivered} 次。`)
  }
  return {
    observedAt: new Date(inputs.nowMs).toISOString(),
    startedAt: observationStorage.startedAt,
    telemetry,
    observationStorage,
    archive,
    nodeOtlpIngress: nodeIngress,
    queryLimits: { ...queryLimits },
    history,
    latestEvidenceAt: latestInstant(observationStorage.lastReceivedAt, observationStorage.lastSavedAt, archive?.newestAt),
    businessConfirmation: inputs.businessConfirmation,
    service,
    ...(alertDelivery ? { alertDelivery } : {}),
    issues,
  }
}
