// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { displayBudget, projectPath, qualityConfig, type CatalogBudget } from './quality-config.js'
import { distribution, linearSlope } from '../performance-shared/stats.js'
import { checkedRun, instant } from './contracts/index.js'
import type {
  RunDfxMetricOutcome,
  RunDfxViolation,
  RunInput,
} from './contracts/index.js'

export interface ClientPerfMemorySnapshotSummary {
  totalMiB: number | null
  clientMiB: number | null
  coreMiB: number
  daemonMiB: number
  gatewayMiB: number
  browserMiB: number | null
  browserMainMiB: number
  browserRendererMiB: number
  coreThreads: number
}

export interface ClientPerfReport {
  schemaVersion: 1
  measuredAt: string
  profile: string
  diagnostic: boolean
  diagnosticNotice?: string
  environment: {
    commit: string
    nodeBinary: string
    nodeVersion: string
    chromiumBinary: string
    networkDomainEnabled: false
    platform: string
    arch: string
    productVersion: string
    platformComponents: Array<{ componentId: string; version: string; sha256: string }>
    defaultPluginCount: number
  }
  startup: {
    coreReadyMs: number
    gatewayReadyMs: number
    pageFirstRenderMs: number
  }
  initialActiveWorkers: string[]
  afterStaticActiveWorkers: string[]
  afterPageActiveWorkers: string[]
  memory: {
    coldBackground: ClientPerfMemorySnapshotSummary
    settledBackground: ClientPerfMemorySnapshotSummary
    afterStatic: ClientPerfMemorySnapshotSummary | null
    emptyBrowser: ClientPerfMemorySnapshotSummary
    pageOpened: ClientPerfMemorySnapshotSummary
    pageIdleEnd: ClientPerfMemorySnapshotSummary
    postClose: ClientPerfMemorySnapshotSummary
    afterBrowserExit: ClientPerfMemorySnapshotSummary
    afterPluginBench: ClientPerfMemorySnapshotSummary | null
  }
  rendererCheckpoints: Array<{ label: string; documents: number; nodes: number; jsEventListeners: number; jsHeapUsedMiB: number; jsHeapTotalMiB: number }>
  staticLatency: Array<{ name: string; status: number; bytes: number; stats: { n: number; minMs: number; p50Ms: number; p95Ms: number; maxMs: number; avgMs: number } }>
  pluginLatency: Array<{ id: string; label: string; coldStatus: number; coldMs: number; warmStatus: number; warm: { n: number; minMs: number; p50Ms: number; p95Ms: number; maxMs: number; avgMs: number }; newlyWoken: string[]; coreThreadsBefore: number; coreThreadsAfter: number; corePssBeforeMiB: number; corePssAfterMiB: number }>
  eviction: {
    idleTimeoutMs: number
    baseline: ClientPerfMemorySnapshotSummary
    baseActiveWorkers: string[]
    wakeCalls: Array<{ id: string; status: number; ms: number }>
    peak: ClientPerfMemorySnapshotSummary
    peakActiveWorkers: string[]
    evicted: boolean
    evictionElapsedSec: number
    afterEvict: ClientPerfMemorySnapshotSummary
    afterEvictActiveWorkers: string[]
    corePssDropMiB: number
    coreThreadDrop: number
    reWake: { id: string; status: number; ms: number }
  } | null
  idleLeakAnalysis: {
    totalIdleMinutes: number
    tailWindowMinutes: number
    tailSampleCount: number
    buckets: Array<{ minuteStart: number; minuteEnd: number; sampleCount: number; clientP10MiB: number; coreAnonP10MiB: number; daemonAnonP10MiB: number; gatewayAnonP10MiB: number; browserP10MiB: number; browserMainAnonP10MiB: number; browserRendererAnonP10MiB: number }>
    slopesMiBPerHour: { client: number | null; core: number | null; browser: number | null; browserRenderer: number | null }
    leakSuspected: boolean
    leakThresholdMiBPerHour: number
  } | null
  diagnostics: unknown
}

export interface DfxOutcome {
  id: string
  title: string
  status: 'PASS' | 'FAIL'
  dfxMetrics: RunDfxMetricOutcome[]
  violations?: RunDfxViolation[]
}

export interface DfxSummary {
  schema: 1
  runId: string
  jobId?: string
  attempt?: number
  startedAt?: string
  finishedAt?: string
  reportUrl?: string
  cases: DfxOutcome[]
}

export interface DfxReportMeta {
  runId?: string
  jobId?: string
  attempt?: number
  startedAt?: string
  finishedAt?: string
  reportUrl?: string
}

interface Definition {
  id: string
  title: string
  assets: string[]
  budgets: CatalogBudget[]
}

const DATA_LOSS_ERROR_RE = /\b(?:user data changed|plugin data changed or disappeared|lost pre\/post-upgrade PG rows|re-upgrade lost PG rows|PG rows corrupted|baseline PG row missing|account-access login lost|client-configuration saved state lost|owner-delivery-client lost|skill-teams-collaboration missing|nodeId changed across upgrade|over legacy lost nodeId|local plugin provenance lost|queue\.json not empty after drain)\b/i
const CONVERGENCE_ERROR_RE = /\b(?:did not settle|did not apply|did not upgrade|did not auto-rollback|did not roll back|did not reach readiness|did not complete upgrade|did not become healthy|differs from|versions differ|durable terminal result|failed to apply|unexpectedly applied|unexpectedly upgraded)\b/i
const PENDING_BASELINE_DELTA = '待定基线'

const round1 = (value: number) => Number(value.toFixed(1))
const round2 = (value: number) => Number(value.toFixed(2))

function sanitizeViolationText(value: string, max: number): string | undefined {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > max ? cleaned.slice(0, max).trimEnd() : cleaned
}

function sanitizeViolations(violations?: RunDfxViolation[]): RunDfxViolation[] | undefined {
  if (!violations?.length) return undefined
  const normalized: RunDfxViolation[] = []
  for (const item of violations) {
    const label = sanitizeViolationText(item.label, 256)
    if (!label) continue
    const detail = item.detail !== undefined ? sanitizeViolationText(item.detail, 1024) : undefined
    normalized.push(detail ? { label, detail } : { label })
  }
  return normalized.length ? normalized : undefined
}

export function dfxRun(run: RunInput, row: DfxOutcome): RunInput {
  const status = row.status === 'PASS' ? 'passed' : 'failed'
  const violations = sanitizeViolations(row.violations)
  return checkedRun({
    ...run,
    profile: 'dfx',
    external: { ...run.external, jobId: `${run.external.jobId}-dfx` },
    scope: { capabilityKeys: [], selectors: [row.id], limits: ['仅评价本次有实测值的指标。'] },
    outcome: status,
    summary: `${row.title} · ${row.dfxMetrics.length} 项实测`,
    counts: { unit: 'case', total: 1, passed: Number(status === 'passed'), failed: Number(status === 'failed'), error: 0, skipped: 0, missing: 0 },
    caseOutcomes: [{
      caseId: row.id,
      title: row.title,
      status,
      dfxMetrics: row.dfxMetrics,
      ...(violations ? { violations } : {}),
    }],
  })
}

function definition(id: string): Definition {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const { dfx } = qualityConfig(JSON.parse(readFileSync(projectPath(root, '.agents/teams/quality.json'), 'utf8')))
  if (!dfx) throw new Error('iCode DFX catalog is not configured')
  const catalog = JSON.parse(readFileSync(projectPath(root, dfx.catalog), 'utf8')) as { cases: Definition[] }
  const item = catalog.cases.find(c => c.id === id)
  if (!item) throw new Error(`Missing DFX case: ${id}`)
  return item
}

function specOf(item: Definition, key: string): CatalogBudget {
  const spec = item.budgets.find(b => b.key === key)
  if (!spec) throw new Error(`Missing DFX budget: ${item.id}/${key}`)
  return spec
}

function outcome(item: Definition, dfxMetrics: RunDfxMetricOutcome[], violations?: RunDfxViolation[]): DfxOutcome {
  const normalized = sanitizeViolations(violations)
  return {
    id: item.id,
    title: item.title,
    status: dfxMetrics.some(m => m.status === 'failed') ? 'FAIL' : 'PASS',
    dfxMetrics,
    ...(normalized ? { violations: normalized } : {}),
  }
}

function numericMetric(
  item: Definition,
  key: string,
  value: number,
  options?: { allowNegative?: boolean; forceFailed?: boolean },
): RunDfxMetricOutcome {
  const spec = specOf(item, key)
  if (typeof spec.budget === 'string' || !Number.isFinite(value) || (!options?.allowNegative && value < 0)) {
    throw new Error(`Invalid DFX sample or budget: ${item.id}/${key}`)
  }
  const { budget } = displayBudget(spec)
  const { operator, value: threshold } = spec.budget
  const withinBudget = operator === '≤' ? value <= threshold : operator === '≥' ? value >= threshold : value === threshold
  const passed = !options?.forceFailed && withinBudget
  return {
    key,
    label: spec.label,
    budget,
    actual: `${value} ${spec.unit}`,
    status: passed ? 'passed' : 'failed',
  }
}

function descriptiveMetric(
  item: Definition,
  key: string,
  value: number | null,
  options?: { allowNegative?: boolean; failed?: boolean; delta?: string; failedActual?: string },
): RunDfxMetricOutcome {
  const spec = specOf(item, key)
  const { budget } = displayBudget(spec)
  if (value === null) {
    if (!options?.failed) throw new Error(`Invalid DFX sample: ${item.id}/${key}`)
    return {
      key,
      label: spec.label,
      budget,
      actual: options.failedActual ?? '执行失败',
      ...(options.delta ? { delta: options.delta } : {}),
      status: 'failed',
    }
  }
  if (!Number.isFinite(value) || (!options?.allowNegative && value < 0)) {
    throw new Error(`Invalid DFX sample: ${item.id}/${key}`)
  }
  const unitSuffix = spec.unit ? ` ${spec.unit}` : ''
  return {
    key,
    label: spec.label,
    budget,
    actual: `${value}${unitSuffix}`,
    delta: options?.delta ?? (options?.failed ? '执行失败' : PENDING_BASELINE_DELTA),
    status: options?.failed ? 'failed' : 'warn',
  }
}

function measured(id: string, samples: Record<string, number | null>): DfxOutcome | undefined {
  const item = definition(id)
  const metrics: RunDfxMetricOutcome[] = []
  for (const [key, value] of Object.entries(samples)) {
    if (value === null) continue
    metrics.push(numericMetric(item, key, value))
  }
  return metrics.length ? outcome(item, metrics) : undefined
}

function assertNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}: expected non-negative integer`)
  }
  return value
}

function requireValidTimestamp(value: unknown, label: string): string {
  instant(value)
  return value as string
}

type LaunchMetric = 'localOverheadMs' | 'bootstrapCreateMs' | 'postOpenLinkMs' | 'statusPollP75Ms'
export interface LaunchPerformance {
  launchCount: number
  metrics: Record<LaunchMetric, { count: number; max: number | null }>
  maxLlmCyclesTask?: number
}

export function launchOutcome(performance: LaunchPerformance): DfxOutcome | undefined {
  if (!performance.launchCount) return
  const { metrics } = performance
  const max = (key: LaunchMetric) => metrics[key].count > 0 ? metrics[key].max : null
  return measured('dfx-perf-04-icode-launch-overhead', {
    localOverheadMs: max('localOverheadMs'),
    bootstrapCreateMs: max('bootstrapCreateMs'),
    postOpenLinkMs: max('postOpenLinkMs'),
    statusPollP75Ms: max('statusPollP75Ms'),
    maxLlmCyclesTask: performance.maxLlmCyclesTask ?? null,
  })
}

export function idleSummary(report: {
  violations?: string[]
  idleMs: number; windowStartedAt: string; windowEndedAt: string
  metrics: {
    daemonStateRequests: number; accountPollingRequests: number; teamPollingRequests: number; projectPollingRequests: number
    idleReactCommits: number; steadyStateProbeTraces: number
    otlpTracePostsCount: number; otlpLogPostsCount: number; traceMedianIntervalMs: number; logMedianIntervalMs: number
  }
}): DfxSummary {
  if (report.idleMs !== 60_000) throw new Error('DFX idle budget requires a 60s window')
  const m = report.metrics
  const intervals: number[] = []
  if (m.otlpTracePostsCount >= 2) intervals.push(m.traceMedianIntervalMs)
  if (m.otlpLogPostsCount >= 2) intervals.push(m.logMedianIntervalMs)
  const row = measured('dfx-perf-01-client-idle-budget', {
    daemonStateRequestsMax: m.daemonStateRequests,
    businessPollingRequestsMax: m.accountPollingRequests + m.teamPollingRequests + m.projectPollingRequests,
    idleReactCommitsMax: m.idleReactCommits,
    steadyStateProbeTracesMax: m.steadyStateProbeTraces,
    otlpSignalPostsMax: Math.max(m.otlpTracePostsCount, m.otlpLogPostsCount),
    otlpMergeWindowMinIntervalMs: intervals.length ? Math.min(...intervals) : null,
  })!
  const violations = sanitizeViolations(report.violations?.map(label => ({ label })))
  return {
    schema: 1 as const,
    runId: `idle-${Date.parse(report.windowStartedAt)}`,
    jobId: 'client-idle-budget',
    startedAt: report.windowStartedAt,
    finishedAt: report.windowEndedAt,
    cases: [{
      ...row,
      ...(violations ? { violations } : {}),
    }],
  }
}

export interface UpgradeMatrixEntry {
  id: string
  status: string
  stage?: string
  error?: string
  captureError?: string
  cleanupErrors?: unknown[]
  containers?: string[]
  resourceIdentity?: string
  startedAt?: string
  finishedAt?: string
  dataLossCount?: number
  unconvergedNodes?: number
}

export interface UpgradeMatrixEvidence {
  pending?: UpgradeLabReport['notRun']
  notRun?: number
  rollbackDataLoss?: number
  convergenceFailedNodes?: number
}

export interface UpgradeLabReport {
  schema: 1
  results: UpgradeMatrixEntry[]
  notRun?: Array<{ id?: string; status?: string }>
  rollbackDataLoss?: number
  convergenceFailedNodes?: number
}

export interface UpgradeScenarioSpec {
  id: string
  code: string
  name?: string
  requiresClientContainers: boolean
}

export interface UpgradeOutcomeOptions {
  expectedScenarios?: readonly UpgradeScenarioSpec[]
  expectedCount?: number
}

const UPGRADE_SCENARIO_CODE_RE = /^U\d{2,}$/

export function loadUpgradeScenarioSpecs(root?: string): UpgradeScenarioSpec[] {
  const repoRoot = root ?? fileURLToPath(new URL('../../../', import.meta.url))
  const labScript = join(repoRoot, 'operations/tests/system/applications/deployment/container_upgrade_lab.py')
  const stdout = execFileSync('python3', [labScript, 'list'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  })
  const parsed = JSON.parse(stdout) as unknown
  if (!Array.isArray(parsed) || !parsed.length) {
    throw new Error('Upgrade lab scenario list returned no scenarios')
  }
  const seen = new Set<string>()
  const specs: UpgradeScenarioSpec[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid upgrade lab scenario metadata entry')
    }
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || !row.id.trim()) {
      throw new Error('Upgrade lab scenario metadata missing id')
    }
    const code = row.id.split('-')[0]!
    if (!UPGRADE_SCENARIO_CODE_RE.test(code) || seen.has(code)) {
      throw new Error(`Invalid or duplicate upgrade lab scenario code: ${row.id}`)
    }
    if (typeof row.clients !== 'number' || !Number.isSafeInteger(row.clients) || row.clients < 0) {
      throw new Error(`Upgrade lab scenario "${row.id}" missing non-negative integer clients count`)
    }
    seen.add(code)
    specs.push({
      id: row.id,
      code,
      ...(typeof row.name === 'string' && row.name.trim() ? { name: row.name } : {}),
      requiresClientContainers: row.clients > 0,
    })
  }
  return specs
}

function checkedUpgradeCode(id: string): string {
  const code = typeof id === 'string' && /^(U[0-9]{2,})(?:-[A-Za-z0-9_-]+)?$/.exec(id)?.[1]
  if (!code || !Number.isSafeInteger(Number(code.slice(1))) || Number(code.slice(1)) < 1) {
    throw new Error(`Invalid upgrade matrix entry: ${id}`)
  }
  return code
}

function upgradeContainerGroup(clientless: boolean, { containers, resourceIdentity }: UpgradeMatrixEntry): string | undefined {
  if (!Array.isArray(containers) || !containers.length || new Set(containers).size !== containers.length) return
  const group = typeof containers[0] === 'string' && /^(teams-ul-[a-f0-9]{12})-/.exec(containers[0])?.[1]
  if (!group || (resourceIdentity !== undefined && resourceIdentity !== group)) return
  if (!containers.every(name => typeof name === 'string' && name.startsWith(group + '-'))) return
  const roles = containers.map(name => name.slice(group.length + 1))
  if (clientless) {
    const required = ['pg', 'server', 'exporter', 'airgap-importer']
    return roles.length === required.length && required.every(role => roles.includes(role)) ? group : undefined
  }
  const clients = roles.filter(role => /^client[1-9]\d*$/.test(role))
  if (clients.length && (clients.length === roles.length
    || (clients.length + 2 === roles.length && roles.includes('pg') && roles.includes('server')))) return group
}

export function upgradeOutcome(
  results: UpgradeMatrixEntry[],
  evidence?: UpgradeMatrixEvidence,
  options?: UpgradeOutcomeOptions,
): DfxOutcome | undefined {
  if (!Array.isArray(results) || (evidence !== undefined && (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)))) {
    throw new Error('Invalid upgrade matrix input')
  }
  if (
    options?.expectedCount !== undefined
    && (!Number.isSafeInteger(options.expectedCount) || options.expectedCount < 1)
  ) {
    throw new Error('Invalid upgrade expectedCount: expected positive integer')
  }
  let expectedByCode: Map<string, UpgradeScenarioSpec> | undefined
  let denominator: number
  if (options?.expectedScenarios !== undefined) {
    if (!options.expectedScenarios.length) {
      throw new Error('Upgrade expectedScenarios must be non-empty')
    }
    if (options.expectedCount !== undefined && options.expectedScenarios.length !== options.expectedCount) {
      throw new Error('Upgrade expectedScenarios length conflicts with expectedCount')
    }
    expectedByCode = new Map<string, UpgradeScenarioSpec>()
    for (const spec of options.expectedScenarios) {
      if (!UPGRADE_SCENARIO_CODE_RE.test(spec.code) || expectedByCode.has(spec.code)) {
        throw new Error(`Invalid or duplicate expected upgrade scenario: ${spec.id || spec.code}`)
      }
      expectedByCode.set(spec.code, spec)
    }
    denominator = expectedByCode.size
  } else if (options?.expectedCount !== undefined) {
    denominator = options.expectedCount
  } else {
    const specs = loadUpgradeScenarioSpecs()
    expectedByCode = new Map(specs.map(spec => [spec.code, spec]))
    denominator = expectedByCode.size
  }

  const seen = new Set<string>()
  let passed = 0
  let explicitLossRows = 0
  let explicitLossTotal = 0
  let explicitUnconvergedRows = 0
  let explicitUnconvergedTotal = 0
  const violations: RunDfxViolation[] = []

  const pending = new Set<string>()
  if (evidence?.pending !== undefined && !Array.isArray(evidence.pending)) throw new Error('Invalid upgrade matrix pending list')
  for (const entry of evidence?.pending ?? []) {
    const code = checkedUpgradeCode(entry?.id ?? '')
    if (pending.has(code) || entry.status !== 'not-run' || (expectedByCode && !expectedByCode.has(code))) {
      throw new Error('Invalid upgrade matrix pending entry')
    }
    pending.add(code)
  }
  const notRunCount = evidence?.notRun === undefined ? pending.size : assertNonNegativeInteger(evidence.notRun, 'upgradeEvidence.notRun')
  if (evidence?.pending && pending.size !== notRunCount) throw new Error('Invalid upgrade matrix pending count')
  const explicitSummaryLoss = evidence?.rollbackDataLoss === undefined
    ? undefined
    : assertNonNegativeInteger(evidence.rollbackDataLoss, 'upgradeEvidence.rollbackDataLoss')
  const explicitSummaryUnconverged = evidence?.convergenceFailedNodes === undefined
    ? undefined
    : assertNonNegativeInteger(evidence.convergenceFailedNodes, 'upgradeEvidence.convergenceFailedNodes')

  const groups = new Set<string>()
  let inferredDataLossFailures = 0
  let inferredConvergenceFailures = 0

  for (const entry of results) {
    const code = checkedUpgradeCode(entry?.id)
    if (pending.has(code)) throw new Error('Invalid upgrade matrix: repeated pending scenario')
    const { id, status } = entry
    if (seen.has(code) || typeof status !== 'string' || !status.trim()
      || (entry.error !== undefined && typeof entry.error !== 'string')
      || (entry.captureError !== undefined && typeof entry.captureError !== 'string')
      || (entry.cleanupErrors !== undefined && !Array.isArray(entry.cleanupErrors))
      || (status === 'passed' && (entry.error || entry.captureError || entry.cleanupErrors?.length))) {
      throw new Error(`Invalid upgrade matrix entry: ${id}`)
    }
    if (expectedByCode && !expectedByCode.has(code)) {
      throw new Error(`Invalid upgrade matrix entry: Unexpected upgrade matrix scenario not in authoritative list: ${id}`)
    }
    seen.add(code)
    if (status === 'passed') {
      const group = upgradeContainerGroup(expectedByCode?.get(code)?.requiresClientContainers === false || (!expectedByCode && code === 'U18'), entry)
      if (group && !groups.has(group)) {
        groups.add(group)
        passed++
      } else {
        violations.push({ label: `${id} missing, invalid or duplicate container evidence` })
      }
    }

    if (entry.dataLossCount !== undefined) {
      const loss = assertNonNegativeInteger(entry.dataLossCount, `${id}.dataLossCount`)
      explicitLossRows++
      explicitLossTotal += loss
      if (loss > 0) violations.push({ label: `${id} rollbackDataLoss=${loss}`, ...(entry.error ? { detail: entry.error.slice(0, 500) } : {}) })
    }
    if (entry.unconvergedNodes !== undefined) {
      const unconverged = assertNonNegativeInteger(entry.unconvergedNodes, `${id}.unconvergedNodes`)
      explicitUnconvergedRows++
      explicitUnconvergedTotal += unconverged
      if (unconverged > 0) violations.push({ label: `${id} unconvergedNodes=${unconverged}`, ...(entry.error ? { detail: entry.error.slice(0, 500) } : {}) })
    }

    if (status === 'failed' && typeof entry.error === 'string' && entry.error.trim()) {
      if (DATA_LOSS_ERROR_RE.test(entry.error)) {
        if (entry.dataLossCount === 0) throw new Error('Invalid upgrade matrix: conflicting evidence counters')
        inferredDataLossFailures++
        violations.push({ label: `${id} data loss`, detail: entry.error.slice(0, 500) })
      }
      if (CONVERGENCE_ERROR_RE.test(entry.error)) {
        if (entry.unconvergedNodes === 0) throw new Error('Invalid upgrade matrix: conflicting evidence counters')
        inferredConvergenceFailures++
        violations.push({ label: `${id} convergence failure`, detail: entry.error.slice(0, 500) })
      }
    }
  }

  if (seen.size + notRunCount > denominator) throw new Error('Invalid upgrade matrix: excess scenario count')
  if ((explicitSummaryLoss !== undefined && (explicitSummaryLoss < explicitLossTotal
      || (explicitLossRows === seen.size && seen.size > 0 && explicitSummaryLoss !== explicitLossTotal)))
    || (explicitSummaryUnconverged !== undefined && (explicitSummaryUnconverged < explicitUnconvergedTotal
      || (explicitUnconvergedRows === seen.size && seen.size > 0 && explicitSummaryUnconverged !== explicitUnconvergedTotal)))
    || (explicitSummaryLoss === 0 && inferredDataLossFailures > 0)
    || (explicitSummaryUnconverged === 0 && inferredConvergenceFailures > 0)) {
    throw new Error('Invalid upgrade matrix: conflicting evidence counters')
  }
  if (!seen.size) return
  const item = definition('dfx-rel-01-container-upgrade-matrix')
  const passSpec = specOf(item, 'matrixPassRate')
  const allExpectedPassed = seen.size === denominator && passed === denominator && notRunCount === 0
  const metrics: RunDfxMetricOutcome[] = [{
    key: passSpec.key,
    label: passSpec.label,
    budget: `100%（${denominator}/${denominator}）`,
    actual: `${Number((passed * 100 / denominator).toFixed(2))}%（${passed}/${denominator}）`,
    status: allExpectedPassed ? 'passed' : 'failed',
  }]

  let rollbackDataLoss: number | undefined
  if (explicitSummaryLoss !== undefined) {
    rollbackDataLoss = explicitSummaryLoss
  } else if (explicitLossTotal > 0 || (explicitLossRows === denominator && notRunCount === 0)) {
    rollbackDataLoss = explicitLossTotal
  } else if (inferredDataLossFailures > 0) {
    rollbackDataLoss = inferredDataLossFailures
  } else if (allExpectedPassed) {
    rollbackDataLoss = 0
  }

  if (rollbackDataLoss !== undefined) {
    metrics.push(numericMetric(item, 'rollbackDataLoss', rollbackDataLoss))
  }

  let convergenceFailedNodes: number | undefined
  if (explicitSummaryUnconverged !== undefined) {
    convergenceFailedNodes = explicitSummaryUnconverged
  } else if (explicitUnconvergedTotal > 0 || (explicitUnconvergedRows === denominator && notRunCount === 0)) {
    convergenceFailedNodes = explicitUnconvergedTotal
  } else if (inferredConvergenceFailures > 0) {
    convergenceFailedNodes = inferredConvergenceFailures
  } else if (allExpectedPassed) {
    convergenceFailedNodes = 0
  }

  if (convergenceFailedNodes !== undefined) {
    metrics.push(numericMetric(item, 'convergenceFailedNodes', convergenceFailedNodes))
  }

  return outcome(item, metrics, violations.length ? violations : undefined)
}

export function upgradeSummary(report: UpgradeLabReport, meta?: DfxReportMeta, options?: UpgradeOutcomeOptions): DfxSummary {
  if (!report || typeof report !== 'object' || report.schema !== 1 || !Array.isArray(report.results)
    || (report.notRun !== undefined && !Array.isArray(report.notRun))) {
    throw new Error('Unsupported container upgrade lab report')
  }
  const evidence: UpgradeMatrixEvidence = {
    pending: report.notRun,
    rollbackDataLoss: report.rollbackDataLoss,
    convergenceFailedNodes: report.convergenceFailedNodes,
  }
  const row = upgradeOutcome(report.results, evidence, options)
  if (!row) throw new Error('Container upgrade lab report contains no scenario results')
  const startTimes = report.results.map(r => r.startedAt).filter((v): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)))
  const endTimes = report.results.map(r => r.finishedAt).filter((v): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)))
  const startedAt = meta?.startedAt ?? (startTimes.length ? startTimes.sort((a, b) => Date.parse(a) - Date.parse(b))[0] : undefined)
  const finishedAt = meta?.finishedAt ?? (endTimes.length ? endTimes.sort((a, b) => Date.parse(b) - Date.parse(a))[0] : undefined)
  if (!startedAt && !finishedAt) {
    throw new Error('Upgrade lab DFX report requires startedAt or finishedAt timestamp')
  }
  if (startedAt) requireValidTimestamp(startedAt, 'startedAt')
  if (finishedAt) requireValidTimestamp(finishedAt, 'finishedAt')
  const anchorMs = Date.parse(finishedAt ?? startedAt!)
  return {
    schema: 1,
    runId: meta?.runId ?? `upgrade-lab-${anchorMs}`,
    jobId: meta?.jobId ?? 'upgrade-lab-dfx',
    ...(meta?.attempt !== undefined ? { attempt: meta.attempt } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(meta?.reportUrl ? { reportUrl: meta.reportUrl } : {}),
    cases: [row],
  }
}

export function clientPerformanceOutcome(report: ClientPerfReport): DfxOutcome | undefined {
  if (!report || typeof report !== 'object' || report.schemaVersion !== 1) {
    throw new Error('Unsupported client-performance report schema')
  }
  if (report.diagnostic !== false) {
    throw new Error('Diagnostic client-performance report cannot be submitted as formal DFX measurement')
  }
  if (typeof report.profile !== 'string' || !report.profile.trim()) {
    throw new Error('client-performance report requires a valid profile')
  }
  requireValidTimestamp(report.measuredAt, 'measuredAt')
  if (!report.startup || typeof report.startup !== 'object' || !report.memory || typeof report.memory !== 'object') {
    throw new Error('client-performance report is missing startup or memory measurements')
  }

  const item = definition('dfx-perf-05-packaged-client-baseline')
  const metrics: RunDfxMetricOutcome[] = []
  const violations: RunDfxViolation[] = []

  if (typeof report.startup.coreReadyMs === 'number') {
    metrics.push(descriptiveMetric(item, 'coreReadyMs', round2(report.startup.coreReadyMs)))
  }
  if (typeof report.startup.pageFirstRenderMs === 'number') {
    metrics.push(descriptiveMetric(item, 'pageFirstRenderMs', round2(report.startup.pageFirstRenderMs)))
  }
  if (report.memory.settledBackground && typeof report.memory.settledBackground.clientMiB === 'number') {
    metrics.push(descriptiveMetric(item, 'settledClientPssMiB', round1(report.memory.settledBackground.clientMiB)))
  }
  if (report.eviction !== null && report.eviction !== undefined) {
    if (typeof report.eviction.evicted !== 'boolean' || typeof report.eviction.corePssDropMiB !== 'number') {
      throw new Error('Invalid eviction check result in client-performance report')
    }
    const evicted = report.eviction.evicted
    metrics.push(descriptiveMetric(item, 'evictionCorePssDropMiB', round1(report.eviction.corePssDropMiB), {
      allowNegative: true,
      failed: !evicted,
      delta: evicted ? PENDING_BASELINE_DELTA : '驱逐未完成',
    }))
    if (!evicted) {
      violations.push({
        label: 'Idle worker eviction did not complete within timeout',
        detail: `elapsed=${report.eviction.evictionElapsedSec}s, remainingWorkers=${report.eviction.afterEvictActiveWorkers.join(',')}`,
      })
    }
  }
  if (report.idleLeakAnalysis !== null && report.idleLeakAnalysis !== undefined) {
    const leak = report.idleLeakAnalysis
    if (typeof leak.tailSampleCount !== 'number' || !leak.slopesMiBPerHour || typeof leak.slopesMiBPerHour !== 'object') {
      throw new Error('Invalid idleLeakAnalysis in client-performance report')
    }
    const clientSlope = leak.slopesMiBPerHour.client
    if (clientSlope !== null && clientSlope !== undefined) {
      if (leak.tailSampleCount < 2) {
        throw new Error('idle30 client slope requires at least 2 tail samples')
      }
      metrics.push(numericMetric(item, 'idle30ClientSlopeMiBPerHour', round2(clientSlope), { allowNegative: true }))
    }
    if (leak.leakSuspected) {
      const exceeded = Object.entries(leak.slopesMiBPerHour)
        .filter(([, slope]) => typeof slope === 'number' && slope > leak.leakThresholdMiBPerHour)
        .map(([role, slope]) => `${role}=${slope} MiB/h`)
      violations.push({
        label: `idle30 memory leak suspected (> ${leak.leakThresholdMiBPerHour} MiB/h)`,
        ...(exceeded.length ? { detail: exceeded.join(', ') } : {}),
      })
    }
  }

  return metrics.length ? outcome(item, metrics, violations.length ? violations : undefined) : undefined
}

export function clientPerformanceSummary(report: ClientPerfReport, meta?: DfxReportMeta): DfxSummary {
  const row = clientPerformanceOutcome(report)
  if (!row) throw new Error('client-performance report produced no DFX metrics')
  const finishedAt = meta?.finishedAt ? requireValidTimestamp(meta.finishedAt, 'finishedAt') : report.measuredAt
  const startedAt = meta?.startedAt ? requireValidTimestamp(meta.startedAt, 'startedAt') : undefined
  return {
    schema: 1,
    runId: meta?.runId ?? `client-perf-${report.profile}-${Date.parse(report.measuredAt)}`,
    jobId: meta?.jobId ?? `client-performance-${report.profile}`,
    ...(meta?.attempt !== undefined ? { attempt: meta.attempt } : {}),
    ...(startedAt ? { startedAt } : {}),
    finishedAt,
    ...(meta?.reportUrl ? { reportUrl: meta.reportUrl } : {}),
    cases: [row],
  }
}

export interface PlatformPerfDistribution {
  count?: number
  min?: number
  p50?: number
  p95: number
  p99?: number
  max?: number
  avg?: number
}

export interface PlatformPerfMeasureReport<T = Record<string, unknown>> {
  schema: 1
  id: string
  status: 'measured' | 'failed' | 'diagnostic'
  result?: T
  error?: string
  elapsedMs?: number
  rssPeakBytes?: number
  lastSamples?: Array<{ at?: number; rssBytes: number }>
}

export interface P11ForwardingResult {
  latencyMs?: PlatformPerfDistribution
}

export interface P12DownloadInterferenceResult {
  foregroundLatencyMs?: PlatformPerfDistribution
}

export interface P13LifecycleResult {
  cycles?: number
  rssBytesPerSecond?: number
  lastSettledSamples?: Array<{ at?: number; rssBytes: number }>
}

export interface P13DaemonRescueResult {
  cycles?: number
  lastSettledSamples?: Array<{ cycle?: number; parent?: { rssBytes: number } }>
}

export interface P15ColdCliResult {
  latencyMs?: PlatformPerfDistribution
}

export interface P05RpcResult {
  latencyMs?: PlatformPerfDistribution
}

export interface P01MixedResult {
  heartbeatMs?: PlatformPerfDistribution
  firstWindowMs?: PlatformPerfDistribution
  previewAndStartMs?: PlatformPerfDistribution
  throughput?: number
  recoveryMs?: number
}

export interface PlatformPerfRunManifest {
  profile?: string
  domain?: string
  startedAt?: string
  finishedAt?: string
  complete?: boolean
  sourceStable?: boolean
  passed?: boolean
}

export interface ClientForwardingPerfInputs {
  p11Forwarding?: PlatformPerfMeasureReport<P11ForwardingResult>
  p12DownloadInterference?: PlatformPerfMeasureReport<P12DownloadInterferenceResult>
  p13Lifecycle?: PlatformPerfMeasureReport<P13LifecycleResult>
}

export interface PlatformBaselinesPerfInputs {
  daemonRescue?: PlatformPerfMeasureReport<P13DaemonRescueResult>
  cliColdStart?: PlatformPerfMeasureReport<P15ColdCliResult>
  serviceRpc?: PlatformPerfMeasureReport<P05RpcResult>
  controlMixed?: Array<PlatformPerfMeasureReport<P01MixedResult>>
}

export interface PlatformPerformanceBundleInputs extends ClientForwardingPerfInputs, PlatformBaselinesPerfInputs {
  run?: PlatformPerfRunManifest
}

function validateMeasureReport(
  report: PlatformPerfMeasureReport<unknown>,
  expectedId: string | RegExp,
): void {
  if (!report || typeof report !== 'object' || report.schema !== 1 || typeof report.id !== 'string') {
    throw new Error('Unsupported platform-performance measure report')
  }
  const matches = typeof expectedId === 'string' ? report.id === expectedId : expectedId.test(report.id)
  if (!matches) {
    throw new Error(`Unexpected platform-performance report id "${report.id}"`)
  }
  if (report.status === 'diagnostic') {
    throw new Error(`Diagnostic platform-performance report "${report.id}" cannot be submitted as formal DFX measurement`)
  }
  if (report.status !== 'measured' && report.status !== 'failed') {
    throw new Error(`Unsupported platform-performance status "${String(report.status)}" for "${report.id}"`)
  }
}

function lifecycleRssSlopeKiBPerCycle(report: PlatformPerfMeasureReport<P13LifecycleResult>): number | null {
  const result = report.result
  if (!result) return null
  if (Array.isArray(result.lastSettledSamples) && result.lastSettledSamples.length >= 2) {
    const stable = result.lastSettledSamples.length >= 3 ? result.lastSettledSamples.slice(1) : result.lastSettledSamples
    if (stable.every(sample => typeof sample?.rssBytes === 'number' && Number.isFinite(sample.rssBytes))) {
      const slopeKiB = linearSlope(stable.map((sample, index) => ({ x: index, y: sample.rssBytes / 1024 })))
      return round2(slopeKiB)
    }
  }
  if (
    typeof result.rssBytesPerSecond === 'number'
    && Number.isFinite(result.rssBytesPerSecond)
    && typeof report.elapsedMs === 'number'
    && Number.isFinite(report.elapsedMs)
    && report.elapsedMs > 0
    && typeof result.cycles === 'number'
    && Number.isFinite(result.cycles)
    && result.cycles > 0
  ) {
    const secondsPerCycle = (report.elapsedMs / 1000) / result.cycles
    return round2((result.rssBytesPerSecond * secondsPerCycle) / 1024)
  }
  return null
}

function daemonSteadyRssMiB(report: PlatformPerfMeasureReport<P13DaemonRescueResult>): number | null {
  const settled = report.result?.lastSettledSamples
  if (Array.isArray(settled) && settled.length > 0) {
    const values = settled
      .map(sample => sample?.parent?.rssBytes)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    if (values.length > 0) {
      return round1(distribution(values).p50 / (1024 * 1024))
    }
  }
  if (Array.isArray(report.lastSamples) && report.lastSamples.length > 0) {
    const last = report.lastSamples.at(-1)?.rssBytes
    if (typeof last === 'number' && Number.isFinite(last) && last >= 0) {
      return round1(last / (1024 * 1024))
    }
  }
  return null
}

export function clientForwardingOutcome(inputs: ClientForwardingPerfInputs): DfxOutcome | undefined {
  const item = definition('dfx-perf-02-client-forwarding-lifecycle')
  const metrics: RunDfxMetricOutcome[] = []
  const violations: RunDfxViolation[] = []

  if (inputs.p11Forwarding) {
    validateMeasureReport(inputs.p11Forwarding, 'P11-forwarding')
    const p95 = inputs.p11Forwarding.result?.latencyMs?.p95
    const failed = inputs.p11Forwarding.status === 'failed'
    if (typeof p95 === 'number') {
      metrics.push(descriptiveMetric(item, 'p11ForwardingP95Ms', round2(p95), { failed }))
    } else if (failed) {
      metrics.push(descriptiveMetric(item, 'p11ForwardingP95Ms', null, { failed: true }))
    } else {
      throw new Error('P11-forwarding report is missing result.latencyMs.p95')
    }
    if (failed) {
      violations.push({ label: 'P11-forwarding failed', ...(inputs.p11Forwarding.error ? { detail: inputs.p11Forwarding.error.slice(0, 500) } : {}) })
    }
  }

  if (inputs.p12DownloadInterference) {
    validateMeasureReport(inputs.p12DownloadInterference, 'P12-download-interference')
    const p95 = inputs.p12DownloadInterference.result?.foregroundLatencyMs?.p95
    const failed = inputs.p12DownloadInterference.status === 'failed'
    if (typeof p95 === 'number') {
      metrics.push(descriptiveMetric(item, 'p12DownloadInterference', round2(p95), { failed }))
    } else if (failed) {
      metrics.push(descriptiveMetric(item, 'p12DownloadInterference', null, { failed: true }))
    } else {
      throw new Error('P12-download-interference report is missing result.foregroundLatencyMs.p95')
    }
    if (failed) {
      violations.push({
        label: 'P12-download-interference failed',
        ...(inputs.p12DownloadInterference.error ? { detail: inputs.p12DownloadInterference.error.slice(0, 500) } : {}),
      })
    }
  }

  if (inputs.p13Lifecycle) {
    validateMeasureReport(inputs.p13Lifecycle, 'P13-lifecycle')
    const slopeKiB = lifecycleRssSlopeKiBPerCycle(inputs.p13Lifecycle)
    const failed = inputs.p13Lifecycle.status === 'failed'
    if (slopeKiB !== null) {
      metrics.push(descriptiveMetric(item, 'p13RssSlopeKbPerCycle', slopeKiB, { allowNegative: true, failed }))
    } else if (failed) {
      metrics.push(descriptiveMetric(item, 'p13RssSlopeKbPerCycle', null, { failed: true }))
    } else {
      throw new Error('P13-lifecycle report is missing settled RSS slope samples')
    }
    if (failed) {
      violations.push({
        label: 'P13-lifecycle failed',
        ...(inputs.p13Lifecycle.error ? { detail: inputs.p13Lifecycle.error.slice(0, 500) } : {}),
      })
    }
  }

  return metrics.length ? outcome(item, metrics, violations.length ? violations : undefined) : undefined
}

export function platformBaselinesOutcome(inputs: PlatformBaselinesPerfInputs): DfxOutcome | undefined {
  const item = definition('dfx-perf-03-platform-perf-baselines')
  const metrics: RunDfxMetricOutcome[] = []
  const violations: RunDfxViolation[] = []

  if (inputs.daemonRescue) {
    validateMeasureReport(inputs.daemonRescue, 'P13-daemon-rescue')
    const rssMiB = daemonSteadyRssMiB(inputs.daemonRescue)
    const failed = inputs.daemonRescue.status === 'failed'
    if (rssMiB !== null) {
      metrics.push(descriptiveMetric(item, 'daemonRssMb', rssMiB, { failed }))
    } else if (failed) {
      metrics.push(descriptiveMetric(item, 'daemonRssMb', null, { failed: true }))
    } else {
      throw new Error('P13-daemon-rescue report is missing settled parent RSS samples')
    }
    if (failed) {
      violations.push({
        label: 'P13-daemon-rescue failed',
        ...(inputs.daemonRescue.error ? { detail: inputs.daemonRescue.error.slice(0, 500) } : {}),
      })
    }
  }

  if (inputs.cliColdStart) {
    validateMeasureReport(inputs.cliColdStart, 'P15-cold-cli')
    const p95 = inputs.cliColdStart.result?.latencyMs?.p95
    const failed = inputs.cliColdStart.status === 'failed'
    if (typeof p95 === 'number') {
      metrics.push(descriptiveMetric(item, 'cliColdStartMs', round2(p95), { failed }))
    } else if (failed) {
      metrics.push(descriptiveMetric(item, 'cliColdStartMs', null, { failed: true }))
    } else {
      throw new Error('P15-cold-cli report is missing result.latencyMs.p95')
    }
    if (failed) {
      violations.push({
        label: 'P15-cold-cli failed',
        ...(inputs.cliColdStart.error ? { detail: inputs.cliColdStart.error.slice(0, 500) } : {}),
      })
    }
  }

  if (inputs.serviceRpc) {
    validateMeasureReport(inputs.serviceRpc, 'P05-rpc')
    const p95 = inputs.serviceRpc.result?.latencyMs?.p95
    const failed = inputs.serviceRpc.status === 'failed'
    if (typeof p95 === 'number') {
      metrics.push(descriptiveMetric(item, 'serviceCallP95Ms', round2(p95), { failed }))
    } else if (failed) {
      metrics.push(descriptiveMetric(item, 'serviceCallP95Ms', null, { failed: true }))
    } else {
      throw new Error('P05-rpc report is missing result.latencyMs.p95')
    }
    if (failed) {
      violations.push({
        label: 'P05-rpc failed',
        ...(inputs.serviceRpc.error ? { detail: inputs.serviceRpc.error.slice(0, 500) } : {}),
      })
    }
  }

  if (inputs.controlMixed?.length) {
    const seenIds = new Set<string>()
    let maxP95: number | null = null
    let anyFailed = false
    for (const report of inputs.controlMixed) {
      validateMeasureReport(report, /^P01-mixed-(?:off|on|fault)$/)
      if (seenIds.has(report.id)) throw new Error(`Duplicate Control mixed-load report: ${report.id}`)
      seenIds.add(report.id)
      const p95 = report.result?.heartbeatMs?.p95
      if (report.status === 'failed') {
        anyFailed = true
        violations.push({
          label: `${report.id} failed`,
          ...(report.error ? { detail: report.error.slice(0, 500) } : {}),
        })
      } else if (typeof p95 !== 'number' || !Number.isFinite(p95) || p95 < 0) {
        throw new Error(`${report.id} report is missing result.heartbeatMs.p95`)
      }
      if (typeof p95 === 'number' && Number.isFinite(p95) && p95 >= 0) {
        maxP95 = maxP95 === null ? p95 : Math.max(maxP95, p95)
      }
    }
    if (maxP95 !== null) {
      metrics.push(numericMetric(item, 'controlMixedP95Ms', round2(maxP95), { forceFailed: anyFailed }))
    } else if (anyFailed) {
      const spec = specOf(item, 'controlMixedP95Ms')
      metrics.push({
        key: spec.key,
        label: spec.label,
        budget: displayBudget(spec).budget,
        actual: '执行失败',
        status: 'failed',
      })
    }
  }

  return metrics.length ? outcome(item, metrics, violations.length ? violations : undefined) : undefined
}

export function platformPerformanceSummary(
  inputs: PlatformPerformanceBundleInputs,
  meta?: DfxReportMeta,
): DfxSummary {
  if (inputs.run?.sourceStable === false) {
    throw new Error('Platform performance run source tree changed during execution; cannot submit as DFX measurement')
  }
  const cases = [clientForwardingOutcome(inputs), platformBaselinesOutcome(inputs)]
    .filter((row): row is DfxOutcome => Boolean(row))
  if (!cases.length) {
    throw new Error('Platform performance inputs produced no DFX metrics')
  }
  const startedAt = meta?.startedAt ?? inputs.run?.startedAt
  const finishedAt = meta?.finishedAt ?? inputs.run?.finishedAt
  if (!startedAt && !finishedAt) {
    throw new Error('Platform performance DFX report requires startedAt or finishedAt timestamp')
  }
  if (startedAt) requireValidTimestamp(startedAt, 'startedAt')
  if (finishedAt) requireValidTimestamp(finishedAt, 'finishedAt')
  const profileTag = inputs.run?.profile ?? 'daily'
  const anchorMs = Date.parse(finishedAt ?? startedAt!)
  return {
    schema: 1,
    runId: meta?.runId ?? `platform-perf-${profileTag}-${anchorMs}`,
    jobId: meta?.jobId ?? `platform-performance-${profileTag}`,
    ...(meta?.attempt !== undefined ? { attempt: meta.attempt } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(meta?.reportUrl ? { reportUrl: meta.reportUrl } : {}),
    cases,
  }
}

export interface TestRunnerScenarioRecord {
  name: string
  line?: number
  column?: number
  nesting?: number
  status: 'passed' | 'failed' | 'skipped' | 'todo'
  durationMs?: number
  category?: string
  contract?: string
}

export interface TestRunnerFileRecord {
  file: string
  started: boolean
  complete: boolean
  status: 'passed' | 'failed' | 'incomplete'
  counts?: {
    tests: number
    passed: number
    failed: number
    cancelled: number
    skipped: number
    todo: number
  }
  durationMs?: number
  scenarios: TestRunnerScenarioRecord[]
}

export interface TestRunnerResultsReport {
  schema: 1
  invocation: string
  startedAt: string
  finishedAt?: string
  platform?: string
  runtime?: string
  selected: string[]
  options?: string[]
  filtered: boolean
  complete: boolean
  streamComplete?: boolean
  exitCode?: number | null
  signal?: string | null
  files: TestRunnerFileRecord[]
  source?: {
    sha?: string | null
    base?: string | null
    run?: string | null
    attempt?: string | null
  }
}

const DETERMINISTIC_DFX_CASE_IDS = [
  'dfx-rel-02-account-rotation-recovery',
  'dfx-sec-01-auth-permission-isolation',
  'dfx-sec-02-credential-sanitization',
] as const

const normalizeRepoFile = (file: string) => file.replaceAll('\\', '/').replace(/^\.\//, '')

function assertCompleteTargetFile(record: TestRunnerFileRecord): { tests: number; passed: number; failed: number; failedNames: string[] } {
  const counts = record.counts
  if (
    record.started !== true
    || record.complete !== true
    || !counts
    || typeof counts.tests !== 'number'
    || counts.tests <= 0
    || counts.skipped !== 0
    || counts.todo !== 0
    || counts.cancelled !== 0
    || counts.passed + counts.failed !== counts.tests
    || (record.status !== 'passed' && record.status !== 'failed')
    || !Array.isArray(record.scenarios)
    || record.scenarios.length === 0
  ) {
    throw new Error(`Incomplete or skipped test execution for DFX target file: ${record.file}`)
  }
  if (record.scenarios.some(s => s.status === 'skipped' || s.status === 'todo')) {
    throw new Error(`Skipped or todo scenario found in DFX target file: ${record.file}`)
  }
  const failedScenarios = record.scenarios.filter(s => s.status === 'failed')
  if (record.status === 'passed') {
    if (counts.failed !== 0 || counts.passed !== counts.tests || failedScenarios.length > 0) {
      throw new Error(`Passing DFX target file has failing counts or scenarios: ${record.file}`)
    }
  } else if (counts.failed <= 0 && failedScenarios.length === 0) {
    throw new Error(`Failing DFX target file lacks failure evidence: ${record.file}`)
  }
  return {
    tests: counts.tests,
    passed: counts.passed,
    failed: Math.max(counts.failed, failedScenarios.length),
    failedNames: failedScenarios.map(s => s.name),
  }
}

function validateTestResultsReport(report: TestRunnerResultsReport): void {
  if (!report || typeof report !== 'object' || report.schema !== 1 || typeof report.invocation !== 'string' || !report.invocation.trim()) {
    throw new Error('Unsupported test-results.json schema')
  }
  requireValidTimestamp(report.startedAt, 'startedAt')
  if (report.finishedAt !== undefined) requireValidTimestamp(report.finishedAt, 'finishedAt')
  if (report.filtered !== false) {
    throw new Error('Filtered test-results.json cannot be submitted as formal DFX measurement')
  }
  if (report.complete !== true || (report.signal !== null && report.signal !== undefined)) {
    throw new Error('Incomplete or signal-terminated test-results.json cannot be submitted as formal DFX measurement')
  }
  if (!Array.isArray(report.selected) || !Array.isArray(report.files)) {
    throw new Error('test-results.json requires selected and files arrays')
  }
}

function zeroCountOrFailureMetric(item: Definition, key: string, failedCount: number): RunDfxMetricOutcome {
  if (failedCount === 0) {
    return numericMetric(item, key, 0)
  }
  const spec = specOf(item, key)
  return {
    key: spec.key,
    label: spec.label,
    budget: displayBudget(spec).budget,
    actual: `${failedCount} 项用例失败`,
    status: 'failed',
  }
}

export function testResultsOutcomes(input: TestRunnerResultsReport | TestRunnerResultsReport[]): DfxOutcome[] {
  const reports = Array.isArray(input) ? input : [input]
  if (!reports.length) throw new Error('At least one test-results.json report is required')

  const mergedFiles = new Map<string, TestRunnerFileRecord>()
  for (const report of reports) {
    validateTestResultsReport(report)
    const selectedSet = new Set(report.selected.map(normalizeRepoFile))
    for (const fileRecord of report.files) {
      const normalized = normalizeRepoFile(fileRecord.file)
      if (!selectedSet.has(normalized)) {
        throw new Error(`Executed test file not in selected list: ${normalized}`)
      }
      const existing = mergedFiles.get(normalized)
      if (existing) {
        if (existing.status !== fileRecord.status || existing.counts?.tests !== fileRecord.counts?.tests || existing.counts?.failed !== fileRecord.counts?.failed) {
          throw new Error(`Conflicting duplicate test-results entry for file: ${normalized}`)
        }
        continue
      }
      mergedFiles.set(normalized, { ...fileRecord, file: normalized })
    }
  }

  const outcomes: DfxOutcome[] = []
  for (const caseId of DETERMINISTIC_DFX_CASE_IDS) {
    const item = definition(caseId)
    const targetFiles = item.assets.map(normalizeRepoFile)
    const matched = targetFiles.map(file => mergedFiles.get(file))
    for (const found of matched) {
      if (found) assertCompleteTargetFile(found)
    }
    if (matched.some(found => !found)) continue

    const statsByFile = new Map(
      targetFiles.map((file, idx) => [file, assertCompleteTargetFile(matched[idx]!)]),
    )
    const allStats = [...statsByFile.values()]
    const totalTests = allStats.reduce((sum, s) => sum + s.tests, 0)
    const totalPassed = allStats.reduce((sum, s) => sum + s.passed, 0)
    const totalFailed = allStats.reduce((sum, s) => sum + s.failed, 0)
    const violations: RunDfxViolation[] = allStats
      .flatMap(s => s.failedNames)
      .map(name => ({ label: name.slice(0, 256) }))

    if (caseId === 'dfx-rel-02-account-rotation-recovery') {
      const rateSpec = specOf(item, 'recoverySuccessRate')
      const rate = Number(((totalPassed * 100) / totalTests).toFixed(2))
      outcomes.push(outcome(item, [
        {
          key: rateSpec.key,
          label: rateSpec.label,
          budget: displayBudget(rateSpec).budget,
          actual: `${rate}%（${totalPassed}/${totalTests}）`,
          status: totalFailed === 0 ? 'passed' : 'failed',
        },
        zeroCountOrFailureMetric(item, 'staleTokenAccepted', totalFailed),
      ], violations.length ? violations : undefined))
    } else if (caseId === 'dfx-sec-01-auth-permission-isolation') {
      const rolesStats = statsByFile.get('business/tests/integration/project-management/project-roles.test.ts')
      const replayFailed = rolesStats ? rolesStats.failed : totalFailed
      outcomes.push(outcome(item, [
        zeroCountOrFailureMetric(item, 'unauthorizedBypassCount', totalFailed),
        zeroCountOrFailureMetric(item, 'revokedReplayAccepted', replayFailed),
      ], violations.length ? violations : undefined))
    } else if (caseId === 'dfx-sec-02-credential-sanitization') {
      outcomes.push(outcome(item, [
        zeroCountOrFailureMetric(item, 'leakedSecretCount', totalFailed),
        zeroCountOrFailureMetric(item, 'unsafeUrlAccepted', totalFailed),
      ], violations.length ? violations : undefined))
    }
  }

  return outcomes
}

export function testResultsSummary(
  input: TestRunnerResultsReport | TestRunnerResultsReport[],
  meta?: DfxReportMeta,
): DfxSummary {
  const reports = Array.isArray(input) ? input : [input]
  const cases = testResultsOutcomes(reports)
  if (!cases.length) {
    throw new Error('No complete DFX target test files matched in test-results.json')
  }
  const starts = reports.map(r => r.startedAt).sort((a, b) => Date.parse(a) - Date.parse(b))
  const finishes = reports.map(r => r.finishedAt).filter((v): v is string => typeof v === 'string').sort((a, b) => Date.parse(b) - Date.parse(a))
  const startedAt = meta?.startedAt ?? starts[0]
  const finishedAt = meta?.finishedAt ?? finishes[0]
  if (startedAt) requireValidTimestamp(startedAt, 'startedAt')
  if (finishedAt) requireValidTimestamp(finishedAt, 'finishedAt')
  const invocations = [...new Set(reports.map(r => r.invocation))].sort()
  const defaultRunId = invocations.length === 1
    ? `test-results-${invocations[0]}`
    : `test-results-${createHash('sha256').update(invocations.join(',')).digest('hex').slice(0, 16)}`
  return {
    schema: 1,
    runId: meta?.runId ?? defaultRunId,
    jobId: meta?.jobId ?? 'deterministic-dfx-tests',
    ...(meta?.attempt !== undefined ? { attempt: meta.attempt } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(meta?.reportUrl ? { reportUrl: meta.reportUrl } : {}),
    cases,
  }
}
