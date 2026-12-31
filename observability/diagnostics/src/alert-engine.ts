// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { atomicReadUtf8, atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import type { DiagnosticProblem } from '../../telemetry/contracts/evidence.js'
import type { AgentExecutionLifecycle } from '../../../console/contracts/agent-inventory.js'
import type { FeatureHistoryProjectionHealth, FeatureHistoryRow, FeatureVersionQualityRow, VersionQualityComparisonResult, VersionQualitySample } from '../contracts/history.js'
import type { ObservationHealthView } from '../contracts/observation-health.js'
import { unarchivedImportant } from '../../telemetry/contracts/evidence.js'
import { quarterHour, deadline } from './entry-slo.js'
import { historyBucketMs, historyDimensionKey } from './history.js'
import {
  alertRuleTypes,
  defaultAlertRuleConfig,
  type AlertRuleConfig,
  type AlertRuleType,
  type AlertSeverity,
  type DomainEvidenceCompleteness,
  type EntryWindowSummary,
  type EvidenceCompleteness,
  type ObservabilityAlert,
  type ObservabilityAlertEnvelope,
  type ObservabilityAlertEvidence,
} from '../contracts/alerts-and-tools.js'

const SCHEMA_VERSION = 1
const MAX_STORED_ALERTS = 500
const MAX_STREAK_KEYS = 1_000
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function compareVersionStrings(left: string, right: string): number {
  if (left === right) return 0
  const lm = SEMVER_RE.exec(left.trim())
  const rm = SEMVER_RE.exec(right.trim())
  if (lm && rm) {
    for (let i = 1; i <= 3; i++) {
      const diff = Number(lm[i]) - Number(rm[i])
      if (diff !== 0) return diff
    }
    const lPre = lm[4]
    const rPre = rm[4]
    if (lPre === undefined && rPre === undefined) return left.localeCompare(right, 'en', { numeric: true })
    if (lPre === undefined) return 1
    if (rPre === undefined) return -1
    const lParts = lPre.split('.')
    const rParts = rPre.split('.')
    const len = Math.max(lParts.length, rParts.length)
    for (let i = 0; i < len; i++) {
      const a = lParts[i]
      const b = rParts[i]
      if (a === undefined) return -1
      if (b === undefined) return 1
      const aNum = /^\d+$/.test(a)
      const bNum = /^\d+$/.test(b)
      if (aNum && bNum) {
        const diff = Number(a) - Number(b)
        if (diff !== 0) return diff
      } else if (aNum !== bNum) {
        return aNum ? -1 : 1
      } else if (a !== b) {
        return a < b ? -1 : 1
      }
    }
    return 0
  }
  return left.localeCompare(right, 'en', { numeric: true })
}

function parseEnvNumber(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim()
  if (!raw) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) throw new Error(`invalid ${key}`)
  return parsed
}

export function parseAlertRuleConfigEnv(env: NodeJS.ProcessEnv = process.env): Partial<AlertRuleConfig> {
  const overrides: Partial<AlertRuleConfig> = {}
  const setIfDefined = <K extends keyof AlertRuleConfig>(field: K, envKey: string) => {
    const value = parseEnvNumber(env, envKey)
    if (value !== undefined) overrides[field] = value as AlertRuleConfig[K]
  }
  setIfDefined('featureCompletionThreshold', 'ICODE_ALERT_FEATURE_COMPLETION_THRESHOLD')
  setIfDefined('minSamples', 'ICODE_ALERT_MIN_SAMPLES')
  setIfDefined('releaseRegressionDrop', 'ICODE_ALERT_RELEASE_REGRESSION_DROP')
  setIfDefined('concentratedFaultNodes', 'ICODE_ALERT_CONCENTRATED_FAULT_NODES')
  setIfDefined('concentratedFaultWindowMinutes', 'ICODE_ALERT_CONCENTRATED_FAULT_WINDOW_MINUTES')
  setIfDefined('confirmationThreshold', 'ICODE_ALERT_CONFIRMATION_THRESHOLD')
  setIfDefined('resourceRssBytesThreshold', 'ICODE_ALERT_RESOURCE_RSS_BYTES')
  setIfDefined('cooldownMs', 'ICODE_ALERT_COOLDOWN_MS')
  setIfDefined('consecutiveWindows', 'ICODE_ALERT_CONSECUTIVE_WINDOWS')
  setIfDefined('evaluateIntervalMs', 'ICODE_ALERT_EVALUATE_INTERVAL_MS')
  checkedAlertRuleConfig(overrides)
  return overrides
}

export function checkedAlertRuleConfig(overrides?: Partial<AlertRuleConfig>): AlertRuleConfig {
  const cfg: AlertRuleConfig = { ...defaultAlertRuleConfig, ...(overrides ?? {}) }
  const checkRatio = (name: string, value: number) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
      throw new Error(`invalid alert config ${name}: expected number in (0, 1]`)
    }
  }
  const checkInt = (name: string, value: number, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`invalid alert config ${name}: expected integer in [${min}, ${max}]`)
    }
  }
  checkRatio('featureCompletionThreshold', cfg.featureCompletionThreshold)
  checkInt('minSamples', cfg.minSamples, 1, 1_000_000)
  checkRatio('releaseRegressionDrop', cfg.releaseRegressionDrop)
  checkInt('concentratedFaultNodes', cfg.concentratedFaultNodes, 1, 100_000)
  checkInt('concentratedFaultWindowMinutes', cfg.concentratedFaultWindowMinutes, 1, 1_440)
  checkRatio('confirmationThreshold', cfg.confirmationThreshold)
  checkInt('resourceRssBytesThreshold', cfg.resourceRssBytesThreshold, 1, Number.MAX_SAFE_INTEGER)
  checkInt('cooldownMs', cfg.cooldownMs, 0, 7 * 24 * 3_600_000)
  checkInt('consecutiveWindows', cfg.consecutiveWindows, 1, 20)
  if (cfg.evaluateIntervalMs !== 0) {
    checkInt('evaluateIntervalMs', cfg.evaluateIntervalMs, 1_000, 24 * 3_600_000)
  }
  return cfg
}

export interface AlertCandidate {
  dedupKey: string
  rule: AlertRuleType
  severity: AlertSeverity
  title: string
  detail: string
  evidence: ObservabilityAlertEvidence
}

export interface TelemetryLossCounters {
  dropped: number
  evictedImportant: number
  saveFailures: number
  archiveDropped: number
  archiveFlushFailures: number
}

interface EntryCursor {
  endMs: number
  met: boolean
  gap?: { startMs: number; endMs: number }
}

export interface SustainedEvaluationState {
  entryCursor?: EntryCursor
  lastEvaluatedAtMs?: number
  lastHistoryWindowEndMs?: number
  lastLossCounters?: TelemetryLossCounters
  streaks: Record<string, number>
}

export interface AlertEvaluationInputs {
  entryWindows?: EntryWindowSummary[]
  nowMs: number
  recentHistoryRows15m: readonly FeatureHistoryRow[]
  problems: readonly DiagnosticProblem[]
  executions: readonly AgentExecutionLifecycle[]
  health: ObservationHealthView
  releaseComparisons?: readonly VersionQualityComparisonResult[]
  releaseVersions24h?: readonly FeatureVersionQualityRow[]
  completeness?: Partial<DomainEvidenceCompleteness>
  config?: Partial<AlertRuleConfig>
}

const completeDomain = (): EvidenceCompleteness => ({ complete: true, reasons: [] })

function mergeDomainCompleteness(
  base: EvidenceCompleteness | undefined,
  extraReasons: readonly string[] = [],
): EvidenceCompleteness {
  const reasons = [...new Set([...(base?.reasons ?? []), ...extraReasons])]
  const complete = (base?.complete ?? true) && reasons.length === 0
  return { complete, reasons }
}

export function alertHistoryWindow(nowMs: number) {
  const width = historyBucketMs['5m']
  const untilMs = Math.floor(nowMs / width) * width
  return { sinceMs: untilMs - 3 * width, untilMs }
}

export function historyFreshnessIssue(history: FeatureHistoryProjectionHealth, nowMs: number): string | undefined {
  if (!history.available) return `history-unavailable:${history.unavailableReason ?? 'unavailable'}`
  const refreshedAtMs = history.refreshedAt ? Date.parse(history.refreshedAt) : Number.NaN
  if (!Number.isFinite(refreshedAtMs)) return 'history-never-refreshed'
  if (refreshedAtMs < alertHistoryWindow(nowMs).untilMs) return `history-stale:${Math.round((nowMs - refreshedAtMs) / 1000)}s`
}

function historyGapReasons(health: ObservationHealthView, sinceMs: number, untilMs: number, fixedWindow = false): string[] {
  const reasons: string[] = []
  for (const gap of health.history.gaps) {
    if (Date.parse(gap.start) >= untilMs || Date.parse(gap.end) <= sinceMs) continue
    reasons.push(`history-gap:${gap.resolution}:${gap.reason}`)
  }
  if (storageGapOverlaps(health, sinceMs, fixedWindow ? untilMs : Infinity)) reasons.push('observation-storage-gap')
  return reasons
}

function storageGapOverlaps(health: ObservationHealthView, sinceMs: number, untilMs: number) {
  const storage = health.observationStorage
  if (!storage.evidenceGap) return false
  const first = Date.parse(storage.evidenceGapSince ?? '')
  const last = Date.parse(storage.evidenceGapLastAt ?? '')
  return !Number.isFinite(first) || !Number.isFinite(last) || last < first || last >= sinceMs && first < untilMs
}

export function entryHistoryComplete(health: ObservationHealthView, startMs: number, settledAt: number): boolean {
  return !historyFreshnessIssue(health.history, settledAt) && !historyGapReasons(health, startMs, settledAt, true).length
}

function resolveCompleteness(inputs: AlertEvaluationInputs, config: AlertRuleConfig): DomainEvidenceCompleteness {
  const { health, nowMs } = inputs
  const { sinceMs, untilMs } = alertHistoryWindow(nowMs)
  const hour = historyBucketMs['1h']
  const historyReasons = historyGapReasons(health, sinceMs, untilMs)
  const releaseReasons = historyGapReasons(health, Math.floor(nowMs / hour) * hour - 24 * hour, Math.ceil(nowMs / hour) * hour)
  const freshnessIssue = historyFreshnessIssue(health.history, nowMs)
  if (freshnessIssue) {
    historyReasons.push(freshnessIssue)
    releaseReasons.push(freshnessIssue)
  }
  for (const comparison of inputs.releaseComparisons ?? []) {
    for (const gap of comparison.completeness.gaps) {
      releaseReasons.push(`history-gap:${gap.resolution}:${gap.reason}`)
    }
  }
  return {
    history: mergeDomainCompleteness(inputs.completeness?.history, historyReasons),
    release: mergeDomainCompleteness(inputs.completeness?.release, releaseReasons),
    problems: mergeDomainCompleteness(inputs.completeness?.problems,
      storageGapOverlaps(health, nowMs - config.concentratedFaultWindowMinutes * 60_000, nowMs + 1) ? ['observation-storage-gap'] : []),
    executions: mergeDomainCompleteness(inputs.completeness?.executions),
  }
}

function canResolveAlert(alert: ObservabilityAlert, completeness: DomainEvidenceCompleteness, recovered: ReadonlySet<string>): boolean {
  if (alert.rule === 'entry_slo_breach' || alert.rule === 'entry_evidence_gap') return recovered.has(alert.dedupKey)
  if (alert.rule === 'feature_completion_drop' || alert.rule === 'incomplete_evidence' || alert.rule === 'release_regression') {
    return recovered.has(alert.dedupKey)
  }
  if (alert.rule === 'concentrated_fault') return completeness.problems.complete
  if (alert.rule === 'agent_stalled' || alert.rule === 'resource_anomaly') return completeness.executions.complete
  return true
}

function comparableSample(sample: VersionQualitySample | null | undefined, cfg: AlertRuleConfig): sample is VersionQualitySample & { completionRate: number } {
  return sample !== undefined && sample !== null && sample.confirmed >= cfg.minSamples && sample.completionRate !== null
    && sample.confirmationRate !== null && sample.confirmationRate >= cfg.confirmationThreshold
}

function versionCompletionDrop(baseline: VersionQualitySample, candidate: VersionQualitySample): number {
  return (baseline.outcomes.completed * candidate.confirmed - candidate.outcomes.completed * baseline.confirmed)
    / (baseline.confirmed * candidate.confirmed)
}

function extractLossCounters(health: ObservationHealthView): TelemetryLossCounters {
  return {
    dropped: health.observationStorage.dropped,
    evictedImportant: unarchivedImportant(health.observationStorage),
    saveFailures: health.observationStorage.saveFailures,
    archiveDropped: health.archive?.droppedRecords ?? 0,
    archiveFlushFailures: health.archive?.flushFailures ?? 0,
  }
}

function counterDelta(current: number, previous: number | undefined): number {
  if (previous === undefined) return current
  return current >= previous ? current - previous : current
}

function trailingConsecutiveHighRss(execution: AgentExecutionLifecycle, threshold: number): { currentRss: number; trailingStreak: number } {
  const samples = execution.evidence.resourceSamples
  if (!samples?.length) {
    return { currentRss: execution.evidence.resourcePeak?.rssBytes ?? 0, trailingStreak: 0 }
  }
  const currentRss = samples[samples.length - 1]!.rssBytes
  let trailingStreak = 0
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i]!.rssBytes >= threshold) trailingStreak++
    else break
  }
  return { currentRss, trailingStreak }
}

function evaluateWithSustainedState(
  inputs: AlertEvaluationInputs,
  cfg: AlertRuleConfig,
  completeness: DomainEvidenceCompleteness,
  previousState: SustainedEvaluationState,
  previousAlerts?: ReadonlyMap<string, ObservabilityAlert>,
): { candidates: AlertCandidate[]; recovered: Set<string>; nextState: SustainedEvaluationState } {
  const candidates: AlertCandidate[] = []
  const recovered = new Set<string>()
  let entryCursor = previousState.entryCursor
  const entryCandidates = new Map<string, AlertCandidate>()
  const settled = new Map(inputs.entryWindows?.filter(row => row.settledAt <= inputs.nowMs).map(row => [row.endMs, row]))
  for (const current of [...settled.values()].sort((a, b) => a.endMs - b.endMs)) {
    if (entryCursor && current.endMs < entryCursor.endMs) continue
    const previous = settled.get(current.startMs)
    const previousMet = previous ? previous.verdict === 'met' : entryCursor?.endMs === current.startMs && entryCursor.met
    const gap = entryCursor && entryCursor.endMs < current.startMs
      ? { startMs: entryCursor.endMs, endMs: current.startMs } : entryCursor?.gap
    entryCursor = { endMs: current.endMs, met: current.verdict === 'met', gap }
    const featureId = 'collab-icode-entry'
    const sloKey = `entry_slo_breach:${featureId}`
    const gapKey = `entry_evidence_gap:${featureId}`
    const evidence = { featureId, nodeIds: current.nodeIds, windowStartMs: current.startMs, windowEndMs: current.endMs }
    const window = new Date(current.startMs).toISOString()
    if (current.verdict === 'unverified') {
      if (current.valid >= 100 || current.extraInstances || current.duplicateInstances) {
        entryCandidates.set(gapKey, {
          dedupKey: gapKey, rule: 'entry_evidence_gap', severity: 'warning', title: '协作任务打开会话证据不完整',
          detail: `${window} 入口关联 ${current.associated}/${current.valid}，额外实例 ${current.extraInstances}，缺口 ${current.gaps.join('、')}。`, evidence,
        })
      }
    } else {
      entryCandidates.delete(gapKey)
      recovered.add(gapKey)
      if (current.verdict === 'breached') {
        entryCandidates.set(sloKey, {
          dedupKey: sloKey, rule: 'entry_slo_breach', severity: 'warning', title: '协作任务打开会话未达标',
          detail: `${window} 起 15 分钟内，60 秒内打开 ${current.onTime}/${current.valid}，按时打开 P95 ${current.p95Ms === null ? '无样本' : current.p95Ms + ' ms'}，其中超过 30 秒 ${current.slow} 次，涉及 ${current.affectedNodeIds.length} 个节点。`,
          evidence: { ...evidence, affectedIntents: current.valid - current.onTime + current.slow, affectedNodeIds: current.affectedNodeIds,
            ...(current.sample && { traceId: current.sample.traceId, sampleVersion: current.sample.version }) },
        })
      } else if (previousMet && current.startMs - quarterHour >= (previousAlerts?.get(sloKey)?.evidence.windowEndMs ?? 0)) recovered.add(sloKey)
    }
  }
  candidates.push(...entryCandidates.values())
  const isNewWindow = previousState.lastEvaluatedAtMs === undefined || inputs.nowMs > previousState.lastEvaluatedAtMs
  const nextStreaks: Record<string, number> = { ...previousState.streaks }

  const { sinceMs, untilMs } = alertHistoryWindow(inputs.nowMs)
  const lastEnd = previousState.lastHistoryWindowEndMs
  const evaluateHistory = completeness.history.complete && (lastEnd === undefined || untilMs >= lastEnd)
  const byFeature = new Map<string, { observed: number; confirmed: number; completed: number }>()
  for (const row of evaluateHistory ? inputs.recentHistoryRows15m : []) {
    if (!(Date.parse(row.start) >= sinceMs && Date.parse(row.end) <= untilMs)) continue
    const entry = byFeature.get(row.featureId) ?? { observed: 0, confirmed: 0, completed: 0 }
    entry.observed += row.observed
    entry.confirmed += row.confirmed
    entry.completed += row.outcomes.completed
    byFeature.set(row.featureId, entry)
  }
  const breachingConfirmationKeys = new Set<string>()
  for (const [featureId, stats] of byFeature) {
    if (stats.observed < cfg.minSamples) continue
    const confirmationRate = stats.confirmed / stats.observed
    if (stats.confirmed >= cfg.minSamples) {
      const rate = stats.completed / stats.confirmed
      const key = `feature_completion_drop:${featureId}`
      if (rate < cfg.featureCompletionThreshold) {
        candidates.push({
          dedupKey: key,
          rule: 'feature_completion_drop',
          severity: rate < cfg.featureCompletionThreshold - 0.1 ? 'critical' : 'warning',
          title: `功能完成率下降：${featureId}`,
          detail: `近 15 分钟完成率 ${(rate * 100).toFixed(1)}%（有效样本 ${stats.confirmed} 次），低于阈值 ${(cfg.featureCompletionThreshold * 100).toFixed(0)}%。`,
          evidence: { featureId },
        })
      } else if (confirmationRate >= cfg.confirmationThreshold) recovered.add(key)
    }
    const key = `incomplete_evidence:${featureId}`
    if (confirmationRate >= cfg.confirmationThreshold) {
      recovered.add(key)
      continue
    }
    breachingConfirmationKeys.add(key)
    const previous = previousState.streaks[key] ?? 0
    const streak = lastEnd === untilMs ? Math.max(1, previous)
      : lastEnd === untilMs - historyBucketMs['5m'] ? previous + 1 : 1
    nextStreaks[key] = streak
    if (streak >= cfg.consecutiveWindows) {
      candidates.push({
        dedupKey: key,
        rule: 'incomplete_evidence',
        severity: confirmationRate < 0.7 ? 'critical' : 'warning',
        title: `业务结果证据不完整：${featureId}`,
        detail: `连续 ${streak} 个 15 分钟窗口（每 5 分钟滑动）结果确认率低于 ${(cfg.confirmationThreshold * 100).toFixed(0)}%（当前 ${(confirmationRate * 100).toFixed(1)}%，观测 ${stats.observed} 次）。`,
        evidence: { featureId },
      })
    }
  }
  if (evaluateHistory) {
    for (const key of Object.keys(nextStreaks)) {
      if (key.startsWith('incomplete_evidence:') && !breachingConfirmationKeys.has(key)) {
        delete nextStreaks[key]
      }
    }
  }

  const evaluatedRegressions = new Set<string>()
  for (const comparison of completeness.release.complete ? inputs.releaseComparisons ?? [] : []) {
    for (const row of comparison.rows) {
      const key = `release_regression:${row.componentId}:${comparison.candidateVersion}:${row.featureId}`
      const existing = previousAlerts?.get(key)
      if (existing?.status === 'firing' && existing.evidence.baselineVersion !== undefined
        && existing.evidence.baselineVersion !== comparison.baselineVersion) continue
      evaluatedRegressions.add(key)
      if (!comparableSample(row.baseline, cfg) || !comparableSample(row.candidate, cfg) || row.completionRateDelta === null) continue
      const drop = versionCompletionDrop(row.baseline, row.candidate)
      if (drop >= cfg.releaseRegressionDrop) {
        candidates.push({
          dedupKey: key,
          rule: 'release_regression',
          severity: drop >= cfg.releaseRegressionDrop * 2 ? 'critical' : 'warning',
          title: `版本质量回退：${row.featureId}`,
          detail: `${row.componentId}@${comparison.candidateVersion} 相对 ${comparison.baselineVersion} 完成率下降 ${(drop * 100).toFixed(1)} 个百分点。`,
          evidence: { featureId: row.featureId, componentId: row.componentId, version: comparison.candidateVersion, baselineVersion: comparison.baselineVersion },
        })
      } else if (existing?.evidence.baselineVersion === comparison.baselineVersion) recovered.add(key)
    }
  }
  if (completeness.release.complete && previousAlerts && inputs.releaseVersions24h) {
    const outstanding = [...previousAlerts.values()].filter(alert =>
      alert.rule === 'release_regression' && alert.status === 'firing' && !evaluatedRegressions.has(alert.dedupKey))
    if (outstanding.length) {
      const versions = new Map(inputs.releaseVersions24h.map(row => [historyDimensionKey(row.featureId, row.componentId, row.version), row]))
      for (const alert of outstanding) {
        const { featureId, componentId, baselineVersion, version } = alert.evidence
        if (!featureId || !componentId || !baselineVersion || !version) continue
        const baseline = versions.get(historyDimensionKey(featureId, componentId, baselineVersion))
        const candidate = versions.get(historyDimensionKey(featureId, componentId, version))
        if (comparableSample(baseline, cfg) && comparableSample(candidate, cfg)
          && versionCompletionDrop(baseline, candidate) < cfg.releaseRegressionDrop) recovered.add(alert.dedupKey)
      }
    }
  }

  const faultCutoffMs = inputs.nowMs - cfg.concentratedFaultWindowMinutes * 60_000
  for (const problem of inputs.problems) {
    if (problem.status === 'recovered') continue
    const lastSeenMs = Date.parse(problem.lastSeenAt)
    if (!Number.isFinite(lastSeenMs) || lastSeenMs < faultCutoffMs) continue
    if (problem.impact.affectedNodes >= cfg.concentratedFaultNodes) {
      candidates.push({
        dedupKey: `concentrated_fault:${problem.fingerprint}`,
        rule: 'concentrated_fault',
        severity: problem.impact.affectedNodes >= cfg.concentratedFaultNodes * 2 ? 'critical' : 'warning',
        title: `集中故障：${problem.stage} · ${problem.cause}`,
        detail: `近 ${cfg.concentratedFaultWindowMinutes} 分钟影响 ${problem.impact.affectedNodes} 个节点、${problem.impact.affectedBusinessInstances} 个业务实例。`,
        evidence: {
          fingerprint: problem.fingerprint,
          traceId: problem.latestTraceId,
          nodeIds: problem.nodeIds.slice(0, 20),
          componentId: problem.componentId,
        },
      })
    }
  }

  const breachingResourceKeys = new Set<string>()
  for (const execution of inputs.executions) {
    if (execution.state === 'suspected_stalled') {
      candidates.push({
        dedupKey: `agent_stalled:${execution.executionId}`,
        rule: 'agent_stalled',
        severity: 'warning',
        title: `Agent 执行疑似停滞：${execution.executionId}`,
        detail: `已超过 ${Math.round((execution.stalledMs ?? 0) / 1000)} 秒无有效进度（当前阶段：${execution.currentPhase ?? '未知'}）。`,
        evidence: {
          executionId: execution.executionId,
          nodeIds: execution.nodeIds,
          ...(execution.evidence.traceIds[0] ? { traceId: execution.evidence.traceIds[0] } : {}),
        },
      })
    }
    const { currentRss, trailingStreak } = trailingConsecutiveHighRss(execution, cfg.resourceRssBytesThreshold)
    if (currentRss >= cfg.resourceRssBytesThreshold) {
      const key = `resource_anomaly:${execution.executionId}`
      breachingResourceKeys.add(key)
      const priorWindowStreak = previousState.streaks[key] ?? 0
      const windowStreak = isNewWindow ? priorWindowStreak + 1 : Math.max(1, priorWindowStreak)
      const effectiveStreak = Math.max(windowStreak, trailingStreak)
      nextStreaks[key] = effectiveStreak
      if (effectiveStreak >= cfg.consecutiveWindows) {
        const displayRss = Math.max(currentRss, execution.evidence.resourcePeak?.rssBytes ?? currentRss)
        candidates.push({
          dedupKey: key,
          rule: 'resource_anomaly',
          severity: currentRss >= cfg.resourceRssBytesThreshold * 1.5 ? 'critical' : 'warning',
          title: `Agent 资源异常：${execution.executionId}`,
          detail: `连续 ${effectiveStreak} 次采样/窗口内存达到 ${(displayRss / (1024 * 1024)).toFixed(0)} MiB，超过阈值 ${(cfg.resourceRssBytesThreshold / (1024 * 1024)).toFixed(0)} MiB。`,
          evidence: {
            executionId: execution.executionId,
            nodeIds: execution.nodeIds,
            ...(execution.evidence.traceIds[0] ? { traceId: execution.evidence.traceIds[0] } : {}),
          },
        })
      }
    }
  }
  if (isNewWindow && completeness.executions.complete) {
    for (const key of Object.keys(nextStreaks)) {
      if (key.startsWith('resource_anomaly:') && !breachingResourceKeys.has(key)) {
        delete nextStreaks[key]
      }
    }
  }

  const lossKey = 'telemetry_loss:control-pipeline'
  const currentLoss = extractLossCounters(inputs.health)
  const prevLoss = previousState.lastLossCounters
  const delta: TelemetryLossCounters = {
    dropped: counterDelta(currentLoss.dropped, prevLoss?.dropped),
    evictedImportant: counterDelta(currentLoss.evictedImportant, prevLoss?.evictedImportant),
    saveFailures: counterDelta(currentLoss.saveFailures, prevLoss?.saveFailures),
    archiveDropped: counterDelta(currentLoss.archiveDropped, prevLoss?.archiveDropped),
    archiveFlushFailures: counterDelta(currentLoss.archiveFlushFailures, prevLoss?.archiveFlushFailures),
  }
  const hasNewLoss = delta.dropped > 0 || delta.evictedImportant > 0 || delta.saveFailures > 0
    || delta.archiveDropped > 0 || delta.archiveFlushFailures > 0
  let lossStreak = previousState.streaks[lossKey] ?? 0
  if (isNewWindow) {
    lossStreak = hasNewLoss ? lossStreak + 1 : 0
    if (lossStreak > 0) nextStreaks[lossKey] = lossStreak
    else delete nextStreaks[lossKey]
  }
  if (lossStreak >= cfg.consecutiveWindows) {
    const severitySource = isNewWindow ? delta : currentLoss
    candidates.push({
      dedupKey: lossKey,
      rule: 'telemetry_loss',
      severity: severitySource.saveFailures > 0 || severitySource.evictedImportant > 0 || severitySource.archiveFlushFailures > 0 ? 'critical' : 'warning',
      title: '遥测采集或持久化持续丢失',
      detail: `连续 ${lossStreak} 个窗口出现丢弃或落盘失败（累计丢弃 ${currentLoss.dropped} 条、重要淘汰 ${currentLoss.evictedImportant} 条、写入失败 ${currentLoss.saveFailures} 次、归档丢弃 ${currentLoss.archiveDropped} 条）。`,
      evidence: {},
    })
  }

  const streakKeys = Object.keys(nextStreaks)
  if (streakKeys.length > MAX_STREAK_KEYS) {
    for (const staleKey of streakKeys.slice(0, streakKeys.length - MAX_STREAK_KEYS)) {
      delete nextStreaks[staleKey]
    }
  }

  return {
    candidates,
    recovered,
    nextState: {
      entryCursor,
      lastEvaluatedAtMs: isNewWindow ? inputs.nowMs : previousState.lastEvaluatedAtMs,
      lastHistoryWindowEndMs: evaluateHistory ? untilMs : lastEnd,
      lastLossCounters: isNewWindow ? currentLoss : (previousState.lastLossCounters ?? currentLoss),
      streaks: nextStreaks,
    },
  }
}

export function evaluateAlertCandidates(
  inputs: AlertEvaluationInputs,
  sustainedState: SustainedEvaluationState = { streaks: {} },
): AlertCandidate[] {
  const cfg = checkedAlertRuleConfig(inputs.config)
  const completeness = resolveCompleteness(inputs, cfg)
  return evaluateWithSustainedState(inputs, cfg, completeness, sustainedState).candidates
}

interface PersistedAlertsFile {
  entryCursor?: EntryCursor
  schemaVersion: 1
  lastEvaluatedAt?: string
  lastHistoryWindowEndMs?: number
  lastLossCounters?: TelemetryLossCounters
  streaks?: Record<string, number>
  alerts: ObservabilityAlert[]
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await atomicWrite(filePath, JSON.stringify(payload, null, 2), 0o600)
}

const alertIdFor = (dedupKey: string) => createHash('sha256').update(dedupKey).digest('hex').slice(0, 16)

const newAlertCycle = (dedupKey: string, startedAt: string, previous?: ObservabilityAlert) => ({
  id: alertIdFor(JSON.stringify([dedupKey, startedAt, previous?.firstTriggeredAt, previous?.cycle?.id])),
  startedAt,
})

function validateLossCounters(raw: unknown): TelemetryLossCounters | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('corrupted observability alert loss counters')
  const obj = raw as Record<string, unknown>
  for (const field of ['dropped', 'evictedImportant', 'saveFailures', 'archiveDropped', 'archiveFlushFailures'] as const) {
    if (typeof obj[field] !== 'number' || !Number.isSafeInteger(obj[field]) || (obj[field] as number) < 0) {
      throw new Error(`corrupted observability alert loss counter: ${field}`)
    }
  }
  return obj as unknown as TelemetryLossCounters
}

export async function createObservabilityAlertStore(options: {
  filePath: string
  config?: Partial<AlertRuleConfig>
  now?: () => number
}) {
  const now = options.now ?? (() => Date.now())
  const config = checkedAlertRuleConfig(options.config)
  const byKey = new Map<string, ObservabilityAlert>()
  let sustainedState: SustainedEvaluationState = { streaks: {} }
  let writeChain = Promise.resolve()
  let latest: { completeness: DomainEvidenceCompleteness; entryWindows?: EntryWindowSummary[] } | undefined

  try {
    const raw = JSON.parse(await atomicReadUtf8(options.filePath)) as Partial<PersistedAlertsFile>
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== SCHEMA_VERSION || !Array.isArray(raw.alerts)) {
      throw new Error('invalid observability alerts store schema')
    }
    for (const item of raw.alerts) {
      if (!item || typeof item !== 'object' || typeof item.dedupKey !== 'string'
        || !(alertRuleTypes as readonly string[]).includes(item.rule)) {
        throw new Error('corrupted observability alert record')
      }
      if (item.cycle !== undefined && (!item.cycle || typeof item.cycle.id !== 'string' || !/^[a-f0-9]{16}$/.test(item.cycle.id)
        || typeof item.cycle.startedAt !== 'string' || !Number.isFinite(Date.parse(item.cycle.startedAt))
        || new Date(item.cycle.startedAt).toISOString() !== item.cycle.startedAt)) {
        throw new Error('corrupted observability alert cycle')
      }
      byKey.set(item.dedupKey, item)
    }
    let lastEvaluatedAtMs: number | undefined
    if (raw.lastEvaluatedAt !== undefined) {
      if (typeof raw.lastEvaluatedAt !== 'string' || !Number.isFinite(Date.parse(raw.lastEvaluatedAt))) {
        throw new Error('corrupted observability alert lastEvaluatedAt')
      }
      lastEvaluatedAtMs = Date.parse(raw.lastEvaluatedAt)
    }
    const lastHistoryWindowEndMs = raw.lastHistoryWindowEndMs
    if (lastHistoryWindowEndMs !== undefined && (!Number.isSafeInteger(lastHistoryWindowEndMs)
      || lastHistoryWindowEndMs % historyBucketMs['5m'] !== 0 || lastEvaluatedAtMs === undefined || lastHistoryWindowEndMs > lastEvaluatedAtMs)) {
      throw new Error('corrupted observability alert lastHistoryWindowEndMs')
    }
    const lastLossCounters = validateLossCounters(raw.lastLossCounters)
    const streaks: Record<string, number> = {}
    if (raw.streaks !== undefined) {
      if (!raw.streaks || typeof raw.streaks !== 'object' || Array.isArray(raw.streaks)) {
        throw new Error('corrupted observability alert streaks')
      }
      for (const [k, v] of Object.entries(raw.streaks)) {
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
          throw new Error('corrupted observability alert streak value')
        }
        if (v > 0) streaks[k] = v
      }
    }
    const entryCursor = raw.entryCursor
    if (entryCursor !== undefined) {
      const boundary = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && ms % quarterHour === 0
      if (!entryCursor || !boundary(entryCursor.endMs) || typeof entryCursor.met !== 'boolean'
        || lastEvaluatedAtMs === undefined || entryCursor.endMs + deadline > lastEvaluatedAtMs
        || entryCursor.gap !== undefined && (!entryCursor.gap || !boundary(entryCursor.gap.startMs) || !boundary(entryCursor.gap.endMs)
          || entryCursor.gap.startMs >= entryCursor.gap.endMs || entryCursor.gap.endMs > entryCursor.endMs)) {
        throw new Error('corrupted observability entry cursor')
      }
    }
    sustainedState = { entryCursor, lastEvaluatedAtMs, lastHistoryWindowEndMs, lastLossCounters, streaks }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const persistSnapshot = async (
    stagedAlerts: ReadonlyMap<string, ObservabilityAlert>,
    stagedSustained: SustainedEvaluationState,
  ): Promise<Map<string, ObservabilityAlert>> => {
    const capped = new Map(stagedAlerts)
    if (capped.size > MAX_STORED_ALERTS) {
      const ordered = [...capped.values()].sort((a, b) =>
        Number(b.status === 'firing') - Number(a.status === 'firing')
        || Date.parse(b.resolvedAt ?? b.lastTriggeredAt) - Date.parse(a.resolvedAt ?? a.lastTriggeredAt))
      for (const stale of ordered.slice(MAX_STORED_ALERTS)) capped.delete(stale.dedupKey)
    }
    const payload: PersistedAlertsFile = {
      schemaVersion: SCHEMA_VERSION,
      ...(stagedSustained.lastEvaluatedAtMs !== undefined ? { lastEvaluatedAt: new Date(stagedSustained.lastEvaluatedAtMs).toISOString() } : {}),
      entryCursor: stagedSustained.entryCursor,
      lastHistoryWindowEndMs: stagedSustained.lastHistoryWindowEndMs,
      ...(stagedSustained.lastLossCounters ? { lastLossCounters: stagedSustained.lastLossCounters } : {}),
      ...(Object.keys(stagedSustained.streaks).length ? { streaks: stagedSustained.streaks } : {}),
      alerts: [...capped.values()],
    }
    await atomicWriteJson(options.filePath, payload)
    return capped
  }

  const computeNext = (
    source: ReadonlyMap<string, ObservabilityAlert>,
    sourceSustained: SustainedEvaluationState,
    inputs: Omit<AlertEvaluationInputs, 'config'>,
  ): {
    next: Map<string, ObservabilityAlert>
    nextSustained: SustainedEvaluationState
    changed: boolean
    currentIso: string
    completeness: DomainEvidenceCompleteness
  } => {
    const currentMs = inputs.nowMs ?? now()
    const currentIso = new Date(currentMs).toISOString()
    const completeness = resolveCompleteness(inputs, config)
    const { candidates, recovered, nextState: nextSustained } = evaluateWithSustainedState(
      { ...inputs, nowMs: currentMs, config },
      config,
      completeness,
      sourceSustained,
      source,
    )
    const activeKeys = new Set(candidates.map(item => item.dedupKey))
    const next = new Map(source)
    let changed = JSON.stringify(sourceSustained.entryCursor) !== JSON.stringify(nextSustained.entryCursor)
      || JSON.stringify(sourceSustained.streaks) !== JSON.stringify(nextSustained.streaks)
      || JSON.stringify(sourceSustained.lastLossCounters) !== JSON.stringify(nextSustained.lastLossCounters)
      || sourceSustained.lastEvaluatedAtMs !== nextSustained.lastEvaluatedAtMs
      || sourceSustained.lastHistoryWindowEndMs !== nextSustained.lastHistoryWindowEndMs

    for (const candidate of candidates) {
      const existing = next.get(candidate.dedupKey)
      if (!existing) {
        next.set(candidate.dedupKey, {
          id: alertIdFor(candidate.dedupKey),
          dedupKey: candidate.dedupKey,
          rule: candidate.rule,
          severity: candidate.severity,
          status: 'firing',
          title: candidate.title,
          detail: candidate.detail,
          firstTriggeredAt: currentIso,
          cycle: newAlertCycle(candidate.dedupKey, currentIso),
          lastTriggeredAt: currentIso,
          occurrences: 1,
          cooldownUntil: new Date(currentMs + config.cooldownMs).toISOString(),
          evidence: candidate.evidence,
        })
        changed = true
      } else if (existing.status === 'resolved') {
        next.set(candidate.dedupKey, {
          ...existing,
          severity: candidate.severity,
          status: 'firing',
          title: candidate.title,
          detail: candidate.detail,
          cycle: newAlertCycle(candidate.dedupKey, currentIso, existing),
          lastTriggeredAt: currentIso,
          resolvedAt: undefined,
          occurrences: existing.occurrences + 1,
          cooldownUntil: new Date(currentMs + config.cooldownMs).toISOString(),
          evidence: candidate.evidence,
        })
        changed = true
      } else {
        const cooldownEnd = Date.parse(existing.cooldownUntil)
        const sameWindow = candidate.evidence.windowStartMs !== undefined
          ? candidate.evidence.windowStartMs === existing.evidence.windowStartMs
          : (candidate.rule === 'feature_completion_drop' || candidate.rule === 'incomplete_evidence')
            && alertHistoryWindow(Date.parse(existing.lastTriggeredAt)).untilMs === alertHistoryWindow(currentMs).untilMs
        const cooled = !sameWindow && (!Number.isFinite(cooldownEnd) || currentMs >= cooldownEnd)
        const updated: ObservabilityAlert = {
          ...existing,
          severity: candidate.severity,
          title: candidate.title,
          detail: candidate.detail,
          evidence: candidate.evidence,
          ...(cooled ? {
            lastTriggeredAt: currentIso,
            occurrences: existing.occurrences + 1,
            cooldownUntil: new Date(currentMs + config.cooldownMs).toISOString(),
          } : {}),
        }
        if (cooled || updated.detail !== existing.detail || updated.severity !== existing.severity
          || updated.title !== existing.title || JSON.stringify(updated.evidence) !== JSON.stringify(existing.evidence)) {
          next.set(candidate.dedupKey, updated)
          changed = true
        }
      }
    }

    for (const [key, alert] of next) {
      if (alert.status === 'firing' && !activeKeys.has(key) && canResolveAlert(alert, completeness, recovered)) {
        next.set(key, { ...alert, status: 'resolved', resolvedAt: currentIso })
        changed = true
      }
    }

    return { next, nextSustained, changed, currentIso, completeness }
  }

  const toEnvelope = (
    map: ReadonlyMap<string, ObservabilityAlert>,
    currentIso: string,
    completeness: DomainEvidenceCompleteness,
    lastEvaluatedAtMs: number | undefined,
    visibleNodes?: ReadonlySet<string>,
    entryWindows?: EntryWindowSummary[],
  ): ObservabilityAlertEnvelope => {
    const isVisibleNode = (nodeId: string) => nodeId === 'server' || Boolean(visibleNodes?.has(nodeId))
    const alerts: ObservabilityAlert[] = []
    for (const alert of map.values()) {
      if (!visibleNodes || !alert.evidence.nodeIds?.length) {
        alerts.push(alert)
        continue
      }
      if (alert.evidence.nodeIds.every(isVisibleNode)) alerts.push(alert)
    }
    alerts.sort((a, b) =>
      (a.status === 'firing' ? 0 : 1) - (b.status === 'firing' ? 0 : 1)
      || (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1)
      || Date.parse(b.lastTriggeredAt) - Date.parse(a.lastTriggeredAt))
    return {
      observedAt: currentIso,
      ...(lastEvaluatedAtMs !== undefined ? { lastEvaluatedAt: new Date(lastEvaluatedAtMs).toISOString() } : {}),
      activeCount: alerts.filter(item => item.status === 'firing').length,
      resolvedCount: alerts.filter(item => item.status === 'resolved').length,
      ...(entryWindows && (!visibleNodes || entryWindows.every(report => report.nodeIds.every(isVisibleNode))) && { entryWindows }),
      completeness,
      config,
      alerts,
    }
  }

  const projectReadOnly = (
    inputs: Omit<AlertEvaluationInputs, 'config'>,
    visibleNodes?: ReadonlySet<string>,
  ): ObservabilityAlertEnvelope => {
    const { next, currentIso, completeness } = computeNext(byKey, sustainedState, inputs)
    return { ...toEnvelope(next, currentIso, completeness, sustainedState.lastEvaluatedAtMs, visibleNodes, inputs.entryWindows), view: 'preview' }
  }

  const snapshot = (
    completeness: DomainEvidenceCompleteness,
    visibleNodes?: ReadonlySet<string>,
  ): ObservabilityAlertEnvelope =>
    toEnvelope(byKey, new Date(now()).toISOString(), completeness, sustainedState.lastEvaluatedAtMs, visibleNodes)

  const confirmed = (visibleNodes: ReadonlySet<string>, unknown: DomainEvidenceCompleteness): ObservabilityAlertEnvelope => {
    const envelope = toEnvelope(byKey, new Date(now()).toISOString(), latest?.completeness ?? unknown,
      sustainedState.lastEvaluatedAtMs, visibleNodes, latest?.entryWindows)
    return { ...envelope, view: 'confirmed', entryReplayGap: sustainedState.entryCursor?.gap }
  }

  const reconcile = async (
    inputs: Omit<AlertEvaluationInputs, 'config'>,
    visibleNodes?: ReadonlySet<string>,
  ): Promise<ObservabilityAlertEnvelope> => {
    const run = writeChain.then(async () => {
      const { next, nextSustained, changed, currentIso, completeness } = computeNext(byKey, sustainedState, inputs)
      if (changed) {
        const committed = await persistSnapshot(next, nextSustained)
        byKey.clear()
        for (const [key, value] of committed) byKey.set(key, value)
        sustainedState = nextSustained
      }
      latest = { completeness, entryWindows: inputs.entryWindows }
      return { ...toEnvelope(byKey, currentIso, completeness, sustainedState.lastEvaluatedAtMs, visibleNodes, inputs.entryWindows),
        view: 'confirmed' as const, entryReplayGap: sustainedState.entryCursor?.gap }
    })
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  const close = () => writeChain

  return { projectReadOnly, snapshot, confirmed, reconcile, config, close }
}

export { completeDomain }
export type ObservabilityAlertStore = Awaited<ReturnType<typeof createObservabilityAlertStore>>
