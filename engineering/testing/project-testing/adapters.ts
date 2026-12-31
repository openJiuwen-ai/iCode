// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { LaunchPerformance, UpgradeMatrixEntry, UpgradeMatrixEvidence } from './dfx-results.js'
import { canonical, checkedCatalog, checkedDeliveryRelease, checkedPrImpact, checkedReleaseReadiness, checkedRun, record, safeTestingUrl } from './contracts/index.js'
import type {
  CatalogInput,
  DeliveryReleaseInput,
  PrImpactSummaryInput,
  QualityTarget,
  ReleaseReadinessSnapshotInput,
  RunCaseOutcome,
  RunCaseStepOutcome,
  RunDfxMetricOutcome,
  RunDfxViolation,
  RunEvidenceArtifactRef,
  RunInput,
} from './contracts/index.js'
export interface ImportContext {
  sourceId: string; profile: string; declaredAt?: string; target: QualityTarget; targetVersion?: string
  environment: RunInput['environment']; requiredItemKeys?: string[]; reportUrl?: string; mapId?: string; testRevision?: string
}
export interface TestingBundle {
  schemaVersion: 2
  catalog?: CatalogInput
  runs: RunInput[]
  prImpacts?: PrImpactSummaryInput[]
  readiness?: ReleaseReadinessSnapshotInput
  readinessList?: ReleaseReadinessSnapshotInput[]
  releases?: DeliveryReleaseInput[]
}
export interface CiUnit { key: string; platform: string; command: string[]; fingerprint: string }
export interface CiPlan { schema: number; protocol: number; planId: string; identity: { repository: string; head: string; candidate?: string; executor?: string; run: string; attempt: number }; units: CiUnit[] }
interface CiResult {
  status: 'passed' | 'failed' | 'incomplete'; complete: boolean; fingerprint: string
  execution: 'executed' | 'inherited' | 'retained'; source: { run: string; attempt: number }
  filtered?: boolean; scenarios?: Array<{ status: string }>
}
export interface CiGate { schema: number; protocol: number; planId: string; identity: CiPlan['identity']; status: 'passed' | 'failed'; missingOrFailed?: string[]; results: Record<string, CiResult> }
export interface BusinessSummaryLocalFrame {
  label: string
  localPath: string
  contentType?: 'image/webp' | 'image/png' | 'image/jpeg'
  targetBox?: { x: number; y: number; w: number; h: number; kind?: 'click' | 'focus' }
}
export interface BusinessSummaryStepInput extends Omit<RunCaseStepOutcome, 'frames'> {
  frames?: RunCaseStepOutcome['frames']
  localFrames?: BusinessSummaryLocalFrame[]
}
export interface BusinessSummary {
  tracks?: { performance?: LaunchPerformance }
  schema: 2; runId: string; startedAt: string; finishedAt: string; gateStatus: 'PASS' | 'FAIL' | 'INFRA'; reportUrl?: string
  useCases: Array<{
    id: string; title: string; gateStatus: 'PASS' | 'FAIL' | 'INFRA'; durationMs: number; error?: string
    businessReview?: { score: number }; uxReview?: { score: number }
    storyboard?: { path: string; frameCount?: number }
    stepOutcomes?: BusinessSummaryStepInput[]
    dfxMetrics?: RunDfxMetricOutcome[]
    violations?: RunDfxViolation[]
    artifacts?: RunEvidenceArtifactRef[]
  }>
}
export interface CodexRunnerSummary {
  runId: string
  startedAt?: string
  finishedAt?: string
  reportUrl?: string
  results: Array<{
    id: string; node: string; passed: boolean; detail: string; durationMs: number
    stepOutcomes?: RunCaseStepOutcome[]
    dfxMetrics?: RunDfxMetricOutcome[]
    violations?: RunDfxViolation[]
    artifacts?: RunEvidenceArtifactRef[]
  }>
}
export interface PlatformAcceptanceCaseOutcome {
  id: string
  title?: string
  status: 'PASS' | 'FAIL' | 'INFRA' | 'SKIP'
  durationMs?: number
  reportAnchor?: string
  stepOutcomes?: RunCaseStepOutcome[]
  dfxMetrics?: RunDfxMetricOutcome[]
  violations?: RunDfxViolation[]
  artifacts?: RunEvidenceArtifactRef[]
}
export interface PlatformAcceptanceSummary {
  upgradeMatrix?: UpgradeMatrixEntry[]
  upgradeEvidence?: UpgradeMatrixEvidence
  schema: 1
  runId: string
  jobId?: string
  attempt?: number
  startedAt?: string
  finishedAt?: string
  reportUrl?: string
  cases: PlatformAcceptanceCaseOutcome[]
}
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex')
function anchoredTarget(context: ImportContext): QualityTarget {
  const version = context.targetVersion?.trim()
  if (!version) return context.target
  const label = context.target.label.includes(version)
    ? context.target.label
    : `${version} · ${context.target.label}`
  return { ...context.target, label }
}
function summaryInput(catalog: CatalogInput | undefined, context: ImportContext, selectors: string[]): Pick<RunInput, 'schemaVersion' | 'sourceId' | 'catalogId' | 'mapId' | 'target' | 'testRevision' | 'profile' | 'environment' | 'scope'> {
  if (catalog) checkedCatalog(catalog)
  if (catalog && context.sourceId !== catalog.sourceId) throw new Error('Catalog source differs from context')
  const assets = selectors.map(key => key.startsWith('test:') ? key.slice(5) : key)
  return { schemaVersion: 2, sourceId: context.sourceId, ...(catalog ? {catalogId: hash(catalog), testRevision: catalog.revision} : context.testRevision ? {testRevision:context.testRevision} : {}), ...(catalog && context.mapId ? { mapId: context.mapId } : {}), target: anchoredTarget(context), profile: context.profile, environment: context.environment,
    scope: { capabilityKeys: catalog ? catalog.capabilities.filter(c => c.assets.some(asset => assets.includes(asset))).map(c => c.key) : [], selectors, limits: ['结果保留原系统的整批粒度，不推导逐能力通过或整个关注项已覆盖。'] } }
}
export function ciTestingBundle(catalog: CatalogInput, plan: CiPlan, gate: CiGate, context: ImportContext): TestingBundle {
  if (plan.schema !== 1 || gate.schema !== 1 || plan.protocol !== 11 || gate.protocol !== 11 || plan.planId !== gate.planId || canonical(plan.identity) !== canonical({ ...gate.identity, attempt: plan.identity.attempt }) || !Number.isSafeInteger(gate.identity.attempt) || gate.identity.attempt < plan.identity.attempt || !plan.units?.length) throw new Error('Mismatched or unsupported CI plan/report')
  const revision = plan.identity.candidate ?? plan.identity.head
  if (catalog.revision !== revision || (context.target.kind === 'source' && context.target.revision !== revision)) throw new Error('CI source differs from catalog or target')
  const planned = new Map(plan.units.map(u => [`${u.platform}:${u.key}`, u]))
  if (planned.size !== plan.units.length) throw new Error('Duplicate CI unit')
  const problems = gate.missingOrFailed ?? []
  if (!['passed', 'failed'].includes(gate.status) || !Array.isArray(problems) || problems.some(x => typeof x !== 'string') || (gate.status === 'passed' && problems.length)) throw new Error('Invalid CI gate failure reasons')
  const counts: NonNullable<RunInput['counts']> = { unit: 'check', total: plan.units.length, passed: 0, failed: 0, error: 0, skipped: 0, missing: plan.units.length - Object.keys(gate.results).length, executed: 0, inherited: 0 }
  for (const [key, result] of Object.entries(gate.results)) {
    const unit = planned.get(key)
    if (!unit || result.fingerprint !== unit.fingerprint || !['passed', 'failed', 'incomplete'].includes(result.status) || typeof result.complete !== 'boolean' || !['executed', 'inherited', 'retained'].includes(result.execution)) throw new Error(`Invalid CI result provenance: ${key}`)
    if (result.execution !== 'executed' && (!result.source?.run || !Number.isSafeInteger(result.source.attempt) || result.source.attempt < 1)) throw new Error('Inherited result requires provenance')
    if (result.status === 'passed' && (!result.complete || result.filtered || result.scenarios?.some(x => x.status !== 'passed'))) throw new Error('Incomplete CI result claims pass')
    counts[result.status === 'passed' ? 'passed' : result.status === 'failed' ? 'failed' : 'error']++
    if (result.execution === 'executed') counts.executed!++; else counts.inherited!++
  }
  const run = checkedRun({ ...summaryInput(catalog, context, plan.units.map(u => u.key).filter((x, i, all) => all.indexOf(x) === i)), external: { runId: gate.identity.run, jobId: 'ci-gate', attempt: gate.identity.attempt }, outcome: gate.status,
    summary: `CI ${gate.status}；按原 plan ${plan.planId} 汇总 ${counts.total} 个检查单元。`, counts,
    report: { title: '原 CI 报告', url: safeTestingUrl(context.reportUrl) }, ...(context.declaredAt ? {startedAt: context.declaredAt} : {}) })
  return { schemaVersion: 2, ...(catalog ? {catalog} : {}), runs: [run] }
}
export function businessE2eTestingBundle(catalog: CatalogInput | undefined, summary: BusinessSummary, context: ImportContext): TestingBundle {
  if (summary.schema !== 2 || !Array.isArray(summary.useCases) || !summary.runId) throw new Error('Unsupported business E2E summary')
  if (!context.requiredItemKeys?.length) throw new Error('Business E2E requires selected case scope')
  const required = new Set(context.requiredItemKeys), seen = new Set<string>()
  if (required.size !== context.requiredItemKeys.length) throw new Error('Duplicate selected E2E case')
  const counts: NonNullable<RunInput['counts']> = { unit: 'case', total: required.size, passed: 0, failed: 0, error: 0, skipped: 0, missing: required.size - summary.useCases.length }
  const caseOutcomes: RunCaseOutcome[] = []
  for (const row of summary.useCases) {
    const key = `e2e:${row.id}`
    if (!required.has(key) || seen.has(key) || !['PASS', 'FAIL', 'INFRA'].includes(row.gateStatus)) throw new Error(`Unexpected or duplicate E2E case: ${row.id}`)
    seen.add(key)
    const status = row.gateStatus === 'PASS' ? 'passed' : row.gateStatus === 'FAIL' ? 'failed' : 'error'
    counts[status]++
    const normalizedSteps: RunCaseStepOutcome[] | undefined = row.stepOutcomes?.length
      ? row.stepOutcomes.map(({ localFrames: _localFrames, ...rest }) => rest)
      : undefined
    caseOutcomes.push({
      caseId: row.id,
      status,
      ...(row.title ? { title: row.title } : {}),
      ...(typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0 ? { durationMs: Math.round(row.durationMs) } : {}),
      ...(normalizedSteps?.length ? { stepOutcomes: normalizedSteps } : {}),
      ...(row.dfxMetrics?.length ? { dfxMetrics: row.dfxMetrics } : {}),
      ...(row.violations?.length ? { violations: row.violations } : {}),
      ...(row.artifacts?.length ? { artifacts: row.artifacts } : {}),
    })
  }
  const nativeStatus = counts.error ? 'INFRA' : counts.failed ? 'FAIL' : 'PASS'
  if (!['PASS', 'FAIL', 'INFRA'].includes(summary.gateStatus) || (summary.gateStatus === 'PASS' && nativeStatus !== 'PASS')) throw new Error('E2E summary status disagrees with native cases')
  const run = checkedRun({ ...summaryInput(catalog, context, context.requiredItemKeys), external: { runId: summary.runId, jobId: 'business-e2e', attempt: 1 }, outcome: summary.gateStatus === 'PASS' ? 'passed' : summary.gateStatus === 'FAIL' ? 'failed' : 'error',
    summary: `业务 E2E ${summary.gateStatus}；所选 ${counts.total} 个场景，详细断言与评审见原报告。`, counts, ...(caseOutcomes.length ? { caseOutcomes } : {}), startedAt: summary.startedAt, finishedAt: summary.finishedAt,
    report: { title: '原业务 E2E 报告', url: safeTestingUrl(context.reportUrl ?? summary.reportUrl) } })
  return { schemaVersion: 2, ...(catalog ? {catalog} : {}), runs: [run] }
}
export function codexE2eTestingBundle(catalog: CatalogInput | undefined, summary: CodexRunnerSummary, context: ImportContext): TestingBundle {
  if (!summary || typeof summary !== 'object' || !summary.runId || !Array.isArray(summary.results)) throw new Error('Unsupported Codex E2E summary')
  const selectedKeys = context.requiredItemKeys?.length ? context.requiredItemKeys : summary.results.map(item => `e2e:${item.id}`)
  if (!selectedKeys.length) throw new Error('Codex E2E requires selected case scope')
  const required = new Set(selectedKeys), seen = new Set<string>()
  if (required.size !== selectedKeys.length) throw new Error('Duplicate selected Codex E2E case')
  const counts: NonNullable<RunInput['counts']> = { unit: 'case', total: required.size, passed: 0, failed: 0, error: 0, skipped: 0, missing: required.size - summary.results.length }
  const caseOutcomes: RunCaseOutcome[] = []
  for (const row of summary.results) {
    const key = `e2e:${row.id}`
    if (!required.has(key) || seen.has(key) || typeof row.passed !== 'boolean') throw new Error(`Unexpected or duplicate Codex E2E case: ${row.id}`)
    seen.add(key)
    const status = row.passed ? 'passed' : 'failed'
    counts[status]++
    caseOutcomes.push({
      caseId: row.id,
      status,
      ...(typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0 ? { durationMs: Math.round(row.durationMs) } : {}),
      ...(row.stepOutcomes?.length ? { stepOutcomes: row.stepOutcomes } : {}),
      ...(row.dfxMetrics?.length ? { dfxMetrics: row.dfxMetrics } : {}),
      ...(row.violations?.length ? { violations: row.violations } : {}),
      ...(row.artifacts?.length ? { artifacts: row.artifacts } : {}),
    })
  }
  const outcome = counts.failed === 0 && counts.missing === 0 && counts.total > 0 ? 'passed' : 'failed'
  const run = checkedRun({
    ...summaryInput(catalog, context, selectedKeys),
    external: { runId: summary.runId, jobId: 'codex-e2e', attempt: 1 },
    outcome,
    summary: `Linux Codex E2E ${outcome === 'passed' ? 'PASS' : 'FAIL'}；所选 ${counts.total} 个场景，通过 ${counts.passed}，失败 ${counts.failed}，未执行 ${counts.missing}。`,
    counts,
    ...(caseOutcomes.length ? { caseOutcomes } : {}),
    ...(summary.startedAt ?? context.declaredAt ? { startedAt: summary.startedAt ?? context.declaredAt } : {}),
    ...(summary.finishedAt ? { finishedAt: summary.finishedAt } : {}),
    report: { title: '原 Linux Codex E2E 报告', url: safeTestingUrl(context.reportUrl ?? summary.reportUrl) },
  })
  return { schemaVersion: 2, ...(catalog ? { catalog } : {}), runs: [run] }
}
export function platformAcceptanceTestingBundle(
  catalog: CatalogInput | undefined,
  summary: PlatformAcceptanceSummary,
  context: ImportContext,
): TestingBundle {
  if (!summary || typeof summary !== 'object' || summary.schema !== 1 || !summary.runId || !Array.isArray(summary.cases) || !summary.cases.length) {
    throw new Error('Unsupported platform acceptance summary')
  }
  const selectedKeys = context.requiredItemKeys?.length
    ? context.requiredItemKeys
    : summary.cases.map(item => `platform:${item.id}`)
  const required = new Set(selectedKeys)
  const seen = new Set<string>()
  if (required.size !== selectedKeys.length) throw new Error('Duplicate selected platform acceptance case')

  const counts: NonNullable<RunInput['counts']> = {
    unit: 'case',
    total: required.size,
    passed: 0,
    failed: 0,
    error: 0,
    skipped: 0,
    missing: required.size - summary.cases.length,
  }
  const caseOutcomes: RunCaseOutcome[] = []
  for (const row of summary.cases) {
    const key = required.has(row.id) ? row.id : `platform:${row.id}`
    if (!required.has(key) || seen.has(key) || !['PASS', 'FAIL', 'INFRA', 'SKIP'].includes(row.status)) {
      throw new Error(`Unexpected or duplicate platform acceptance case: ${row.id}`)
    }
    seen.add(key)
    const status: RunCaseOutcome['status'] =
      row.status === 'PASS' ? 'passed'
        : row.status === 'FAIL' ? 'failed'
          : row.status === 'INFRA' ? 'error'
            : 'skipped'
    counts[status]++
    caseOutcomes.push({
      caseId: row.id,
      status,
      ...(row.title ? { title: row.title } : {}),
      ...(typeof row.durationMs === 'number' && Number.isFinite(row.durationMs) && row.durationMs >= 0 ? { durationMs: Math.round(row.durationMs) } : {}),
      ...(row.reportAnchor ? { reportAnchor: row.reportAnchor } : {}),
      ...(row.stepOutcomes?.length ? { stepOutcomes: row.stepOutcomes } : {}),
      ...(row.dfxMetrics?.length ? { dfxMetrics: row.dfxMetrics } : {}),
      ...(row.violations?.length ? { violations: row.violations } : {}),
      ...(row.artifacts?.length ? { artifacts: row.artifacts } : {}),
    })
  }
  const outcome: RunInput['outcome'] =
    counts.error > 0 ? 'error'
      : counts.failed > 0 || counts.missing > 0 || counts.skipped > 0 ? 'failed'
        : 'passed'
  const statusLabel = outcome === 'passed' ? 'PASS' : outcome === 'error' ? 'INFRA' : 'FAIL'
  const run = checkedRun({
    ...summaryInput(catalog, context, selectedKeys),
    external: {
      runId: summary.runId,
      jobId: summary.jobId ?? 'platform-acceptance',
      attempt: summary.attempt ?? 1,
    },
    outcome,
    summary: `平台真环境验收 ${statusLabel}；共 ${counts.total} 项（通过 ${counts.passed}，失败 ${counts.failed}，异常 ${counts.error}，跳过 ${counts.skipped}，缺失 ${counts.missing}）。`,
    counts,
    caseOutcomes,
    ...(summary.startedAt ?? context.declaredAt ? { startedAt: summary.startedAt ?? context.declaredAt } : {}),
    ...(summary.finishedAt ? { finishedAt: summary.finishedAt } : {}),
    report: { title: '原平台验收报告', url: safeTestingUrl(context.reportUrl ?? summary.reportUrl) },
  })
  return { schemaVersion: 2, ...(catalog ? { catalog } : {}), runs: [run] }
}
export function checkedTestingBundle(value: unknown): TestingBundle {
  const b = record(value)
  if (b.schemaVersion !== 2 || Object.keys(b).some(k => !['schemaVersion', 'catalog', 'runs', 'prImpacts', 'readiness', 'readinessList', 'releases'].includes(k)) || !Array.isArray(b.runs)) throw new Error('Invalid quality bundle')
  const catalog = b.catalog === undefined ? undefined : checkedCatalog(b.catalog)
  const runs = b.runs.map(checkedRun)
  const prImpacts = b.prImpacts === undefined ? undefined : (Array.isArray(b.prImpacts) ? b.prImpacts.map(checkedPrImpact) : (() => { throw new Error('Invalid prImpacts list') })())
  const readiness = b.readiness === undefined ? undefined : checkedReleaseReadiness(b.readiness)
  const readinessList = b.readinessList === undefined ? undefined : (Array.isArray(b.readinessList) ? b.readinessList.map(checkedReleaseReadiness) : (() => { throw new Error('Invalid readinessList') })())
  const releases = b.releases === undefined ? undefined : (Array.isArray(b.releases) ? b.releases.map(checkedDeliveryRelease) : (() => { throw new Error('Invalid releases list') })())
  if (!catalog && !runs.length && !prImpacts?.length && !readiness && !readinessList?.length && !releases?.length) throw new Error('Empty quality bundle')
  const expectedSource = catalog?.sourceId ?? runs[0]?.sourceId ?? prImpacts?.[0]?.sourceId ?? readiness?.sourceId ?? readinessList?.[0]?.sourceId ?? releases?.[0]?.sourceId
  if (catalog && runs.some(r => r.sourceId !== catalog.sourceId || r.catalogId !== hash(catalog) || r.testRevision !== catalog.revision)) throw new Error('Quality bundle identities differ')
  if (!catalog && runs.some(r => r.catalogId || r.sourceId !== expectedSource)) throw new Error('Unbound bundle identities differ')
  if (prImpacts?.some(item => item.sourceId !== expectedSource)) throw new Error('PR impact source differs from bundle source')
  if (readiness && readiness.sourceId !== expectedSource) throw new Error('Release readiness source differs from bundle source')
  if (readinessList?.some(item => item.sourceId !== expectedSource)) throw new Error('Release readiness list source differs from bundle source')
  if (releases?.some(item => item.sourceId !== expectedSource)) throw new Error('Delivery release source differs from bundle source')
  return {
    schemaVersion: 2,
    ...(catalog ? { catalog } : {}),
    runs,
    ...(prImpacts ? { prImpacts } : {}),
    ...(readiness ? { readiness } : {}),
    ...(readinessList ? { readinessList } : {}),
    ...(releases ? { releases } : {}),
  }
}
