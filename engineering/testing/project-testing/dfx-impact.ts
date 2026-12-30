// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  DfxCaseRiskEntry,
  DfxCaseRiskStatus,
  DfxImpactAssessment,
  DfxSample,
  RunBrief,
  RunDfxMetricOutcome,
  TestRun,
  TestingPage,
} from './contracts/index.js'
import {
  checkedServiceOrigin,
  DEFAULT_API_TOKEN_ENV,
  type TestingTransportOptions,
} from './io.js'
import { runComponentGraphRanges, type ComponentGraphResult } from './impact.js'
import { projectPath, qualityConfig } from './quality-config.js'
import { commitExists } from './releases.js'

const execFileAsync = promisify(execFile)
const SHA40_RE = /^[0-9a-f]{40}$/i
const PER_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_FETCH_TOTAL_TIMEOUT_MS = 30_000
const FETCH_DETAIL_CONCURRENCY = 4
const DEFAULT_MAX_AGE_MINUTES = 1440

export interface DfxCatalogCaseDef {
  id: string
  dimension: string
  group: string
  title: string
  sourcePath: string
  assets: string[]
  rerunCommand: string
  components?: string[]
  watchPaths?: string[]
}

export interface DfxCatalogFile {
  schemaVersion: 1
  cases: DfxCatalogCaseDef[]
}

export interface DfxWatchRule {
  components: string[]
  paths: string[]
  rerunCommand?: (toCommit: string) => string
}

const KNOWN_DFX_WATCH_RULES: Record<string, DfxWatchRule> = {
  'dfx-perf-01-client-idle-budget': {
    components: ['client-daemon', 'client-core', 'client-web-gateway', 'client-ui'],
    paths: ['observability/telemetry/', 'framework/tests/system/client/client-idle-budget.test.ts'],
    rerunCommand: ref => `gh workflow run project-quality-sync.yml -f job=idle -f ref=${ref}`,
  },
  'dfx-perf-02-client-forwarding-lifecycle': {
    components: ['client-core', 'client-web-gateway', 'client-ui'],
    paths: ['framework/client/', 'observability/telemetry/', 'engineering/tests/integration/performance/client.test.ts'],
    rerunCommand: ref => `gh workflow run platform-performance.yml -f scenario=P11-P13 -f ref=${ref}`,
  },
  'dfx-perf-03-platform-perf-baselines': {
    components: ['client-daemon', 'client-cli', 'business-host', 'control-host', 'server-runtime'],
    paths: ['engineering/tests/integration/performance/'],
    rerunCommand: ref => `gh workflow run platform-performance.yml -f domain=all -f ref=${ref}`,
  },
  'dfx-perf-04-icode-launch-overhead': {
    components: ['agent-adapter-icode', 'agent-execution', 'agent-management', 'team-collaboration', 'client-core'],
    paths: ['business/tests/e2e/runner/evidence/perf-evaluator.ts'],
  },
  'dfx-perf-05-packaged-client-baseline': {
    components: ['client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-installer'],
    paths: ['engineering/testing/client-performance/'],
    rerunCommand: ref => `gh workflow run platform-performance.yml -f scenario=P10 -f ref=${ref}`,
  },
  'dfx-perf-06-business-pg-query-baseline': {
    components: [
      'business-host',
      'project-management-server',
      'team-collaboration-server',
      'collaboration-workflow-server',
    ],
    paths: ['business/tests/integration/performance/business-pg-baseline.test.ts'],
  },
  'dfx-perf-07-windows-client-baseline': {
    components: ['client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-installer'],
    paths: ['engineering/testing/client-performance/windows-baseline.ts', '.github/workflows/windows-client-performance.yml'],
    rerunCommand: ref => `gh workflow run windows-client-performance.yml -f profile=baseline -f ref=${ref}`,
  },
  'dfx-perf-08-control-prod-rollout-guard': {
    components: ['control-host', 'control-cli', 'server-deployment'],
    paths: [
      'operations/applications/deployment/',
      'engineering/release/src/',
      'console/src/assembly/',
      'console/tests/integration/capacity/prod-profile.ts',
      'console/tests/system/capacity/prod-reliability-perf-guard.test.ts',
    ],
  },
  'dfx-rel-01-container-upgrade-matrix': {
    components: [
      'client-installer', 'client-daemon', 'client-core', 'client-web-gateway', 'client-ui', 'client-cli',
      'control-cli', 'control-host', 'business-host', 'server-install', 'server-runtime', 'server-deployment',
    ],
    paths: ['operations/applications/deployment/', 'operations/tests/system/applications/deployment/'],
    rerunCommand: ref => `gh workflow run main-upgrade-lab.yml -f cases=all -f ref=${ref}`,
  },
  'dfx-rel-02-account-rotation-recovery': {
    components: ['account-access', 'account-access-server', 'auth-management', 'auth-management-server'],
    paths: ['business/tests/integration/account-access/rotation-recovery.test.ts'],
  },
  'dfx-sec-01-auth-permission-isolation': {
    components: [
      'account-access', 'account-access-server', 'auth-management', 'auth-management-server',
      'project-management-server', 'project-testing-server', 'business-host',
    ],
    paths: [
      'business/tests/integration/account-access/service-identity.test.ts',
      'business/tests/integration/project-management/project-roles.test.ts',
    ],
  },
  'dfx-sec-02-credential-sanitization': {
    components: ['agent-resources', 'agent-resources-server', 'mcp-market', 'skill-market'],
    paths: ['framework/shared/security/', 'business/tests/integration/agent-resources/mcp-market.test.ts'],
  },
  'dfx-sec-03-supply-chain-and-code-security': {
    components: [],
    paths: ['engineering/security/', 'package.json', 'package-lock.json'],
    rerunCommand: () => 'npm run test:focus -- engineering/tests/unit/security/security-dfx.test.ts',
  },
}

export interface DfxRunDetail {
  runId?: string
  sourceId: string
  target: { kind: string; identity: string; label: string; revision?: string }
  environment: { name: string }
  report?: { title: string; url: string }
  startedAt?: string
  finishedAt?: string
  importedAt?: string
  caseOutcomes?: Array<{
    caseId: string
    status: 'passed' | 'failed' | 'error' | 'skipped'
    dfxMetrics?: RunDfxMetricOutcome[]
  }>
}

export interface DfxEvidenceSnapshot {
  samples: DfxSample[]
  runs: DfxRunDetail[]
}

export interface CommitRangeDiffInfo {
  commitCount: number | null
  graphDiff?: ComponentGraphResult
}

export interface EvaluateDfxImpactInput {
  catalog: DfxCatalogFile
  toCommit: string
  evaluatedAt: string
  maxAgeMinutes: number
  sourceAvailable: boolean
  notice?: string
  evidence?: DfxEvidenceSnapshot
  rangeDiffs?: Record<string, CommitRangeDiffInfo>
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '')
}

function inferWatchRuleForCase(item: DfxCatalogCaseDef): DfxWatchRule {
  const known = KNOWN_DFX_WATCH_RULES[item.id]
  const components = new Set<string>([...(known?.components ?? []), ...(item.components ?? [])])
  const paths = new Set<string>([
    ...(known?.paths ?? []),
    ...(item.watchPaths ?? []),
    ...(item.sourcePath ? [normalizePath(item.sourcePath)] : []),
    ...item.assets.map(normalizePath),
  ])

  for (const file of [item.sourcePath, ...item.assets].map(normalizePath)) {
    const bizIntegration = /^business\/tests\/integration\/([^/]+)\//.exec(file)
    if (bizIntegration) {
      components.add(bizIntegration[1]!)
      components.add(`${bizIntegration[1]!}-server`)
    }
    if (file.startsWith('engineering/security/')) {
      paths.add('engineering/security/')
      paths.add('package.json')
      paths.add('package-lock.json')
    }
    if (file.startsWith('framework/client/') || file.startsWith('framework/tests/system/client/')) {
      components.add('client-core')
      components.add('client-daemon')
      components.add('client-web-gateway')
      components.add('client-ui')
    }
    if (file.startsWith('console/')) {
      components.add('control-host')
    }
  }

  return {
    components: [...components].sort(),
    paths: [...paths].sort(),
    rerunCommand: known?.rerunCommand,
  }
}

function formatCaseRerunCommand(item: DfxCatalogCaseDef, rule: DfxWatchRule, toCommit: string): string {
  if (rule.rerunCommand) return rule.rerunCommand(toCommit)
  return item.rerunCommand
}

function matchesWatchedPath(changedFile: string, watchEntry: string): boolean {
  const file = normalizePath(changedFile)
  const watch = normalizePath(watchEntry)
  if (!watch) return false
  if (watch.endsWith('/')) return file.startsWith(watch)
  return file === watch || file.startsWith(`${watch}/`)
}

function measuredInstant(input: { finishedAt?: string; startedAt?: string }): string | undefined {
  const raw = input.finishedAt ?? input.startedAt
  if (!raw) return undefined
  return Number.isFinite(Date.parse(raw)) ? raw : undefined
}

interface MetricObservation {
  caseId: string
  metricKey: string
  metric: RunDfxMetricOutcome
  measuredAt: string
  measuredMs: number
  runId: string
  measuredCommit?: string
  environment?: string
  reportUrl?: string
}

function collectLatestMetricObservations(evidence?: DfxEvidenceSnapshot): Map<string, MetricObservation[]> {
  const byRunId = new Map<string, DfxRunDetail>()
  for (const run of evidence?.runs ?? []) {
    if (run.runId) byRunId.set(run.runId, run)
  }

  const bestByMetric = new Map<string, MetricObservation>()
  const consider = (obs: MetricObservation) => {
    const composite = `${obs.caseId}\x00${obs.metricKey}`
    const existing = bestByMetric.get(composite)
    if (!existing || obs.measuredMs > existing.measuredMs || (obs.measuredMs === existing.measuredMs && obs.runId > existing.runId)) {
      bestByMetric.set(composite, obs)
    }
  }

  for (const sample of evidence?.samples ?? []) {
    const measuredAt = measuredInstant(sample)
    if (!measuredAt) continue
    const linkedRun = byRunId.get(sample.runId)
    const revision = linkedRun?.target.revision
    consider({
      caseId: sample.caseId,
      metricKey: sample.metric.key ? `k:${sample.metric.key}` : `l:${sample.metric.label}`,
      metric: sample.metric,
      measuredAt,
      measuredMs: Date.parse(measuredAt),
      runId: sample.runId,
      ...(revision && SHA40_RE.test(revision) ? { measuredCommit: revision } : {}),
      environment: sample.environment || linkedRun?.environment.name,
      reportUrl: linkedRun?.report?.url,
    })
  }

  for (let idx = 0; idx < (evidence?.runs ?? []).length; idx += 1) {
    const run = evidence!.runs[idx]!
    const measuredAt = measuredInstant(run)
    if (!measuredAt) continue
    const runId = run.runId ?? `run-${idx}`
    const revision = run.target.revision && SHA40_RE.test(run.target.revision) ? run.target.revision : undefined
    for (const outcome of run.caseOutcomes ?? []) {
      if (outcome.status !== 'passed' && outcome.status !== 'failed') continue
      for (const metric of outcome.dfxMetrics ?? []) {
        consider({
          caseId: outcome.caseId,
          metricKey: metric.key ? `k:${metric.key}` : `l:${metric.label}`,
          metric,
          measuredAt,
          measuredMs: Date.parse(measuredAt),
          runId,
          ...(revision ? { measuredCommit: revision } : {}),
          environment: run.environment.name,
          reportUrl: run.report?.url,
        })
      }
    }
  }

  const grouped = new Map<string, MetricObservation[]>()
  for (const obs of bestByMetric.values()) {
    const list = grouped.get(obs.caseId) ?? []
    list.push(obs)
    grouped.set(obs.caseId, list)
  }
  return grouped
}

export function extractDistinctDfxCommits(evidence?: DfxEvidenceSnapshot): string[] {
  const byCase = collectLatestMetricObservations(evidence)
  const commits = new Set<string>()
  for (const list of byCase.values()) {
    for (const obs of list) {
      if (obs.measuredCommit && SHA40_RE.test(obs.measuredCommit)) {
        commits.add(obs.measuredCommit)
      }
    }
  }
  return [...commits].sort()
}

export function evaluateDfxImpact(input: EvaluateDfxImpactInput): DfxImpactAssessment {
  const evaluatedMs = Date.parse(input.evaluatedAt)
  const maxAgeMs = input.maxAgeMinutes * 60_000
  const observationsByCase = collectLatestMetricObservations(input.evidence)
  const cases: DfxCaseRiskEntry[] = []

  for (const item of input.catalog.cases) {
    const rule = inferWatchRuleForCase(item)
    const rerunCommand = formatCaseRerunCommand(item, rule, input.toCommit)
    const obs = observationsByCase.get(item.id) ?? []

    if (!obs.length) {
      cases.push({
        caseId: item.id,
        dimension: item.dimension,
        group: item.group,
        title: item.title,
        status: 'unverified',
        expired: false,
        affectedComponents: [],
        affectedFiles: [],
        zeroDrift: false,
        driftSummary: input.sourceAvailable ? '无实测基线 SHA（尚未实测）' : '未连接质量服务（未验证）',
        rerunCommand,
      })
      continue
    }

    const sortedByRecency = [...obs].sort((a, b) => b.measuredMs - a.measuredMs || b.runId.localeCompare(a.runId))
    const latest = sortedByRecency[0]!
    const oldestMs = Math.min(...obs.map(o => o.measuredMs))
    const expired = Number.isFinite(evaluatedMs) && (evaluatedMs - oldestMs) > maxAgeMs

    const failedMetrics = obs.filter(o => o.metric.status === 'failed').map(o => o.metric.label)
    const warnMetrics = obs.filter(o => o.metric.status === 'warn').map(o => o.metric.label)
    const rawStatus: 'passed' | 'failed' | 'warn' = failedMetrics.length
      ? 'failed'
      : warnMetrics.length
        ? 'warn'
        : 'passed'
    const status: DfxCaseRiskStatus = rawStatus === 'failed'
      ? 'failed'
      : expired
        ? 'stale'
        : rawStatus

    const measuredCommit = latest.measuredCommit
    let commitsSinceMeasured: number | null = null
    let affectedComponents: string[] = []
    let affectedFiles: string[] = []
    let zeroDrift = false
    let driftSummary: string

    if (!measuredCommit) {
      driftSummary = '实测未记录提交 SHA（无法计算增量漂移）'
    } else if (measuredCommit.toLowerCase() === input.toCommit.toLowerCase()) {
      commitsSinceMeasured = 0
      zeroDrift = true
      driftSummary = '零增量漂移（同提交）'
    } else {
      const range = input.rangeDiffs?.[measuredCommit]
      if (!range || range.commitCount === null || !range.graphDiff) {
        driftSummary = `实测提交 ${measuredCommit.slice(0, 8)} 不可比对（请人工确认）`
      } else {
        commitsSinceMeasured = range.commitCount
        const watchedCompSet = new Set(rule.components)
        affectedComponents = range.graphDiff.changedComponents
          .map(c => c.componentId)
          .filter(id => watchedCompSet.has(id))
          .sort()
        affectedFiles = range.graphDiff.changedFiles
          .filter(file => rule.paths.some(watch => matchesWatchedPath(file, watch)))
          .sort()
        if (affectedComponents.length === 0 && affectedFiles.length === 0) {
          zeroDrift = true
          driftSummary = commitsSinceMeasured === 0
            ? '零增量漂移'
            : `零增量漂移（期间仓库 +${commitsSinceMeasured} 提交，无影响本专项改动）`
        } else {
          zeroDrift = false
          const detailParts: string[] = []
          if (affectedComponents.length) {
            detailParts.push(`受影响组件: ${affectedComponents.join(', ')}`)
          } else {
            const preview = affectedFiles.slice(0, 3).join(', ')
            const suffix = affectedFiles.length > 3 ? ` 等 ${affectedFiles.length} 个文件` : ''
            detailParts.push(`受影响路径: ${preview}${suffix}`)
          }
          driftSummary = `存在增量漂移（+${commitsSinceMeasured} 提交；${detailParts.join('；')}）`
        }
      }
    }

    cases.push({
      caseId: item.id,
      dimension: item.dimension,
      group: item.group,
      title: item.title,
      status,
      rawStatus,
      expired,
      measuredAt: latest.measuredAt,
      ...(measuredCommit ? { measuredCommit } : {}),
      ...(latest.environment ? { environment: latest.environment } : {}),
      ...(latest.reportUrl ? { reportUrl: latest.reportUrl } : {}),
      ...(failedMetrics.length ? { failedMetrics } : {}),
      ...(warnMetrics.length ? { warnMetrics } : {}),
      commitsSinceMeasured,
      affectedComponents,
      affectedFiles,
      zeroDrift,
      driftSummary,
      rerunCommand,
    })
  }

  return {
    schemaVersion: 1,
    toCommit: input.toCommit,
    evaluatedAt: input.evaluatedAt,
    maxAgeMinutes: input.maxAgeMinutes,
    sourceAvailable: input.sourceAvailable,
    ...(input.notice ? { notice: input.notice } : {}),
    cases,
  }
}

export async function loadRepositoryDfxCatalog(
  root = process.cwd(),
  configPath?: string,
): Promise<{ catalog: DfxCatalogFile; maxAgeMinutes: number }> {
  const resolvedRoot = resolve(root)
  const resolvedConfig = configPath ? resolve(configPath) : projectPath(resolvedRoot, '.agents/teams/quality.json')
  const cfg = qualityConfig(JSON.parse(await readFile(resolvedConfig, 'utf8')))
  if (!cfg.dfx) {
    throw new Error(`DFX catalog is not configured in ${resolvedConfig}`)
  }
  const catalogPath = projectPath(resolvedRoot, cfg.dfx.catalog)
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8')) as DfxCatalogFile
  if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.cases)) {
    throw new Error(`Invalid DFX catalog schema at ${catalogPath}`)
  }
  return {
    catalog,
    maxAgeMinutes: cfg.dfx.maxAgeMinutes ?? DEFAULT_MAX_AGE_MINUTES,
  }
}

async function callQualityHttp(
  serviceUrl: string,
  tokenEnv: string,
  projectId: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<unknown> {
  const origin = checkedServiceOrigin(serviceUrl)
  const token = env[tokenEnv]?.trim()
  if (!token || !token.startsWith('ict_')) {
    throw new Error(`API token environment variable ${tokenEnv} with prefix ict_ is required`)
  }
  const response = await fetch(new URL('/business/project-testing-server/call', origin), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ input: { projectId, ...payload } }),
  })
  const raw = await response.text()
  const parsed = raw ? JSON.parse(raw) : undefined
  if (!response.ok) {
    const detail = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
      ? `: ${(parsed as { error: string }).error}`
      : ''
    throw new Error(`Quality HTTP ${String(payload.action)} failed (${response.status})${detail}`)
  }
  return parsed
}

async function callQualityCli(client: string, projectId: string, args: string[], timeoutMs: number): Promise<unknown> {
  if (!isAbsolute(client)) throw new Error('--client must be an absolute path')
  const { stdout } = await execFileAsync(client, ['business', ...args, '--project', projectId, '--json'], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  })
  const parsed = JSON.parse(stdout) as { status?: string; value?: unknown; error?: { message?: string } }
  if (parsed.status !== 'ok') throw new Error(parsed.error?.message ?? 'Quality CLI request failed')
  return parsed.value
}

export async function fetchLatestDfxEvidence(
  options: TestingTransportOptions & { sourceId?: string; maxRuns?: number; totalTimeoutMs?: number },
): Promise<DfxEvidenceSnapshot> {
  const env = options.env ?? process.env
  const maxRuns = Math.max(1, Math.min(options.maxRuns ?? 30, 100))
  const totalTimeoutMs = Math.max(50, options.totalTimeoutMs ?? DEFAULT_FETCH_TOTAL_TIMEOUT_MS)
  const deadlineMs = Date.now() + totalTimeoutMs
  const remainingTimeout = (): number => {
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0) {
      throw new Error(`DFX evidence fetch exceeded total timeout budget (${totalTimeoutMs}ms)`)
    }
    return Math.min(PER_REQUEST_TIMEOUT_MS, remaining)
  }

  const isHttp = Boolean(options.serviceUrl)
  if (!isHttp && !options.client) {
    throw new Error('fetchLatestDfxEvidence requires either serviceUrl or client')
  }
  const tokenEnv = options.tokenEnv ?? DEFAULT_API_TOKEN_ENV

  const listPage = (isHttp
    ? await callQualityHttp(options.serviceUrl!, tokenEnv, options.projectId, {
        action: 'quality.run.list',
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        dfxOnly: true,
        includeOutcomes: true,
        hasCaseOutcomes: true,
        offset: 0,
        limit: maxRuns,
      }, env, remainingTimeout())
    : await callQualityCli(options.client!, options.projectId, [
        'quality', 'run', 'list',
        ...(options.sourceId ? ['--source', options.sourceId] : []),
        '--dfx-only',
        '--include-outcomes',
        '--has-case-outcomes',
        '--offset', '0',
        '--limit', String(maxRuns),
      ], remainingTimeout())) as TestingPage<RunBrief>

  const briefs = Array.isArray(listPage?.items) ? listPage.items : []
  const orderedRuns: Array<DfxRunDetail | undefined> = Array.from({ length: briefs.length })
  let nextIndex = 0
  const workerCount = Math.min(FETCH_DETAIL_CONCURRENCY, briefs.length)
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = nextIndex
      if (idx >= briefs.length) return
      nextIndex += 1
      const brief = briefs[idx]!
      const timeoutMs = remainingTimeout()
      const full = (isHttp
        ? await callQualityHttp(options.serviceUrl!, tokenEnv, options.projectId, {
            action: 'quality.run.get',
            runId: brief.runId,
          }, env, timeoutMs)
        : await callQualityCli(options.client!, options.projectId, [
            'quality', 'run', 'get',
            '--run', brief.runId,
          ], timeoutMs)) as TestRun | null
      if (!full) continue
      orderedRuns[idx] = {
        runId: full.runId,
        sourceId: full.sourceId,
        target: full.target,
        environment: { name: full.environment.name },
        report: full.report,
        startedAt: full.startedAt,
        finishedAt: full.finishedAt,
        importedAt: full.importedAt,
        caseOutcomes: full.caseOutcomes?.map(c => ({
          caseId: c.caseId,
          status: c.status,
          ...(c.dfxMetrics ? { dfxMetrics: c.dfxMetrics } : {}),
        })),
      }
    }
  }))

  return { samples: [], runs: orderedRuns.filter((run): run is DfxRunDetail => run !== undefined) }
}

async function gitCommitCountBetween(root: string, fromSha: string, toSha: string): Promise<number | null> {
  if (!SHA40_RE.test(fromSha) || !SHA40_RE.test(toSha)) return null
  if (!(await commitExists(root, fromSha)) || !(await commitExists(root, toSha))) return null
  const { stdout } = await execFileAsync(
    'git',
    ['rev-list', '--count', '--end-of-options', `${fromSha}..${toSha}`],
    { cwd: root, maxBuffer: 4 * 1024 * 1024, timeout: 15_000 },
  )
  const parsed = Number(stdout.trim())
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

export async function evaluateDfxImpactForCommit(options: {
  root?: string
  configPath?: string
  toCommit: string
  evaluatedAt?: string
  sourceAvailable: boolean
  notice?: string
  evidence?: DfxEvidenceSnapshot
  noGraph?: boolean
}): Promise<DfxImpactAssessment> {
  const root = resolve(options.root ?? process.cwd())
  const evaluatedAt = options.evaluatedAt ?? new Date().toISOString()
  const { catalog, maxAgeMinutes } = await loadRepositoryDfxCatalog(root, options.configPath)

  const distinctCommits = extractDistinctDfxCommits(options.evidence)
    .filter(sha => sha.toLowerCase() !== options.toCommit.toLowerCase())

  const rangeDiffs: Record<string, CommitRangeDiffInfo> = {}
  const validRanges: Array<{ id: string; from: string; to: string }> = []
  for (const sha of distinctCommits) {
    const count = await gitCommitCountBetween(root, sha, options.toCommit)
    if (count === null) {
      rangeDiffs[sha] = { commitCount: null }
    } else {
      rangeDiffs[sha] = { commitCount: count }
      validRanges.push({ id: sha, from: sha, to: options.toCommit })
    }
  }

  if (validRanges.length) {
    const graphByRange = await runComponentGraphRanges({
      root,
      ranges: validRanges,
      noGraph: options.noGraph === true,
    })
    for (const range of validRanges) {
      rangeDiffs[range.id] = {
        commitCount: rangeDiffs[range.id]!.commitCount,
        graphDiff: graphByRange[range.id],
      }
    }
  }

  return evaluateDfxImpact({
    catalog,
    toCommit: options.toCommit,
    evaluatedAt,
    maxAgeMinutes,
    sourceAvailable: options.sourceAvailable,
    notice: options.notice,
    evidence: options.evidence,
    rangeDiffs,
  })
}
