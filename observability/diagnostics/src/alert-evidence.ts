// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AgentExecutionLifecycle, AgentExecutionLifecycleQuery, AgentExecutionLifecycleReport } from '../../../console/contracts/agent-inventory.js'
import type { DiagnosticProblem, ObservationRecordReader } from '../../telemetry/contracts/evidence.js'
import type { DomainEvidenceCompleteness, EntryWindowSummary } from '../contracts/alerts-and-tools.js'
import type { FeatureHistoryRow, FeatureVersionQualityRow, VersionQualityComparisonResult } from '../contracts/history.js'
import type { ObservationHealthView } from '../contracts/observation-health.js'
import { alertHistoryWindow, compareVersionStrings, entryHistoryComplete, historyFreshnessIssue } from './alert-engine.js'
import { reconcileEntries, type EntryLedger } from './entry-ledger.js'
import { deadline, quarterHour } from './entry-slo.js'
import type { FeatureCatalog } from './feature-analysis.js'
import type { FeatureHistoryProjection } from './history-projection.js'
import { diagnosticProblems, executionKey } from './observability/problems.js'

const isNodeVisible = (nodeId: string, visible: ReadonlySet<string>) => nodeId === 'server' || visible.has(nodeId)
const ALERT_PROBLEM_SCAN_LIMIT = 5_000
const ALERT_LIFECYCLE_EXECUTION_LIMIT = 5_000
const ALERT_READ_MAX_BYTES = 8 * 1024 * 1024

export interface ObservabilityAlertInputSources {
  entryLedger?: EntryLedger
  observation: ObservationRecordReader
  catalog: FeatureCatalog
  history?: Pick<FeatureHistoryProjection, 'query' | 'versionQuality' | 'versionComparison' | 'health'>
  minSamples: number
  concentratedFaultWindowMinutes: number
  readAgentLifecycle(query: AgentExecutionLifecycleQuery & { visibleNodeIds?: readonly string[]; crossNode?: boolean }): Promise<AgentExecutionLifecycleReport>
  readObservationHealth(options?: { refresh?: boolean }): Promise<ObservationHealthView>
}

export interface ObservabilityAlertInputs {
  entryWindows?: EntryWindowSummary[]
  nowMs: number
  recentHistoryRows15m: FeatureHistoryRow[]
  problems: DiagnosticProblem[]
  executions: AgentExecutionLifecycle[]
  health: ObservationHealthView
  releaseComparisons: VersionQualityComparisonResult[]
  releaseVersions24h: FeatureVersionQualityRow[]
  completeness: DomainEvidenceCompleteness
}

export async function collectObservabilityAlertInputs(
  sources: ObservabilityAlertInputSources,
  currentMs: number,
  scopeNodes: ReadonlySet<string>,
): Promise<ObservabilityAlertInputs> {
  const { observation, catalog, history, minSamples, concentratedFaultWindowMinutes, readAgentLifecycle, readObservationHealth } = sources
  const health = await readObservationHealth({ refresh: false })
  const historyReasons: string[] = []
  const releaseReasons: string[] = []
  let recentHistoryRows15m: FeatureHistoryRow[] = []
  let releaseVersions24h: FeatureVersionQualityRow[] = []
  const releaseComparisons: VersionQualityComparisonResult[] = []

  if (!history) {
    historyReasons.push('history-unavailable')
    releaseReasons.push('history-unavailable')
  } else {
    const freshnessIssue = historyFreshnessIssue(history.health(), currentMs)
    if (freshnessIssue) {
      historyReasons.push(freshnessIssue)
      releaseReasons.push(freshnessIssue)
    }
    try {
      const recent = await history.query({
        resolution: '5m',
        ...alertHistoryWindow(currentMs),
        nowMs: currentMs,
      }, { refresh: false })
      recentHistoryRows15m = recent.rows
      for (const gap of recent.completeness.gaps) {
        historyReasons.push(`history-gap:${gap.resolution}:${gap.reason}`)
      }
    } catch (error) {
      historyReasons.push(`history-read-failed:${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const versions24h = await history.versionQuality({
        resolution: '1h',
        sinceMs: currentMs - 24 * 3_600_000,
        untilMs: currentMs,
        nowMs: currentMs,
      }, { refresh: false })
      releaseVersions24h = versions24h.versions
      for (const gap of versions24h.completeness.gaps) {
        releaseReasons.push(`history-gap:${gap.resolution}:${gap.reason}`)
      }
      const versionsByComponent = new Map<string, Set<string>>()
      const confirmedByVersion = new Map<string, Map<string, number>>()
      for (const row of versions24h.versions) {
        const set = versionsByComponent.get(row.componentId) ?? new Set<string>()
        set.add(row.version)
        versionsByComponent.set(row.componentId, set)
        const confirmed = confirmedByVersion.get(row.componentId) ?? new Map<string, number>()
        confirmed.set(row.version, (confirmed.get(row.version) ?? 0) + row.confirmed)
        confirmedByVersion.set(row.componentId, confirmed)
      }
      for (const [componentId, versionSet] of versionsByComponent) {
        if (versionSet.size < 2) continue
        const ordered = [...versionSet].sort(compareVersionStrings)
        const baselineVersion = ordered[ordered.length - 2]!
        const candidateVersion = ordered[ordered.length - 1]!
        const confirmed = confirmedByVersion.get(componentId)
        if ((confirmed?.get(baselineVersion) ?? 0) < minSamples) continue
        if ((confirmed?.get(candidateVersion) ?? 0) < minSamples) continue
        const comparison = await history.versionComparison({
          resolution: '1h',
          sinceMs: currentMs - 24 * 3_600_000,
          untilMs: currentMs,
          nowMs: currentMs,
          componentId,
          baselineVersion,
          candidateVersion,
        }, { refresh: false })
        releaseComparisons.push(comparison)
      }
    } catch (error) {
      releaseReasons.push(`history-read-failed:${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const faultWindowMs = concentratedFaultWindowMinutes * 60_000
  const bounds = { since: new Date(currentMs - faultWindowMs).toISOString(), until: new Date(currentMs).toISOString() }
  const scoped = (record: { kind?: string; nodeId: string }) => record.kind !== 'snapshot' && isNodeVisible(record.nodeId, scopeNodes)
  const problemReasons = new Set<string>()
  const rawErrors = await observation.readWindow(
    {
      ...bounds,
      status: 'error',
      maxBytes: ALERT_READ_MAX_BYTES,
      onTruncated: reason => {
        if (reason === 'byte-budget') problemReasons.add('problems-error-byte-budget')
      },
    },
    record => record.status === 'error' && scoped(record),
    ALERT_PROBLEM_SCAN_LIMIT + 1,
  )
  if (rawErrors.length > ALERT_PROBLEM_SCAN_LIMIT) problemReasons.add('problems-error-scan-limit')
  const errors = rawErrors.slice(0, ALERT_PROBLEM_SCAN_LIMIT)
  let problemRecords = errors
  if (errors.length > 0) {
    const affected = new Set(errors.map(executionKey))
    const rawRecoveries = await observation.readWindow(
      {
        ...bounds,
        status: 'ok',
        maxBytes: ALERT_READ_MAX_BYTES,
        onTruncated: reason => {
          if (reason === 'byte-budget') problemReasons.add('problems-recovery-byte-budget')
        },
      },
      record => record.status === 'ok' && scoped(record) && affected.has(executionKey(record)),
      ALERT_PROBLEM_SCAN_LIMIT + 1,
    )
    if (rawRecoveries.length > ALERT_PROBLEM_SCAN_LIMIT) problemReasons.add('problems-recovery-scan-limit')
    problemRecords = errors.concat(rawRecoveries.slice(0, ALERT_PROBLEM_SCAN_LIMIT))
  }
  const problemReport = diagnosticProblems(problemRecords, false, { catalog }, { limit: null })
  if (problemReport.truncated) problemReasons.add('problems-group-limit')
  const problems = problemReport.items

  const lifecycleReport = await readAgentLifecycle({
    visibleNodeIds: [...scopeNodes],
    crossNode: true,
    limit: ALERT_LIFECYCLE_EXECUTION_LIMIT,
  })
  const executionReasons: string[] = []
  if (lifecycleReport.evidenceTruncated) executionReasons.push('lifecycle-scan-limit')
  else if (lifecycleReport.truncated) executionReasons.push('lifecycle-result-limit')

  const entryWindows = sources.entryLedger && currentMs >= 2 * quarterHour + deadline
    ? await reconcileEntries(sources.entryLedger, observation, scopeNodes, currentMs, (start, end) =>
      Boolean(history) && !historyReasons.some(reason => reason.startsWith('history-read-failed:')) && entryHistoryComplete(health, start, end))
    : undefined
  return {
    ...(entryWindows && { entryWindows }),
    nowMs: currentMs,
    recentHistoryRows15m,
    problems,
    executions: lifecycleReport.executions,
    health,
    releaseComparisons,
    releaseVersions24h,
    completeness: {
      history: { complete: historyReasons.length === 0, reasons: [...new Set(historyReasons)] },
      release: { complete: releaseReasons.length === 0, reasons: [...new Set(releaseReasons)] },
      problems: { complete: problemReasons.size === 0, reasons: [...problemReasons] },
      executions: { complete: executionReasons.length === 0, reasons: executionReasons },
    },
  }
}
