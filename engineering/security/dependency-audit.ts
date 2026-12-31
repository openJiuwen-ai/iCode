// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type {
  RunCaseStepOutcome,
  RunDfxMetricOutcome,
  RunDfxViolation,
} from '../testing/project-testing/contracts/index.js'
import type { PlatformAcceptanceSummary } from '../testing/project-testing/adapters.js'
import { displayBudget, type CatalogBudget } from '../testing/project-testing/quality-config.js'
import { writeJsonAtomic } from './atomic-io.js'
import type { SecretScanReport } from './secret-scan.js'
import type { SastScanReport } from './sast-scan.js'
import { dependencyRoots, type SbomSummary } from './sbom.js'

export const SECURITY_DFX_CASE_ID = 'dfx-sec-03-supply-chain-and-code-security'

export type AuditSeverity = 'critical' | 'high' | 'moderate' | 'low' | 'info'

export interface VulnerabilityCounts {
  readonly critical: number
  readonly high: number
  readonly moderate: number
  readonly low: number
  readonly info: number
  readonly total: number
  readonly criticalHigh: number
}

export interface DependencyVulnerabilityDetail {
  readonly packageName: string
  readonly severity: AuditSeverity
  readonly title?: string
  readonly url?: string
  readonly via?: readonly string[]
}

export interface DependencyAuditReport {
  readonly schemaVersion: 1
  readonly source: 'npm-audit' | 'osv'
  readonly status: 'ok' | 'infra'
  readonly auditedAt: string
  readonly counts?: VulnerabilityCounts
  readonly vulnerabilities: readonly DependencyVulnerabilityDetail[]
  readonly infraError?: string
}

export class AuditInfraError extends Error {
  readonly code: string

  constructor(message: string, code = 'AUDIT_INFRA_ERROR') {
    super(message)
    this.name = 'AuditInfraError'
    this.code = code
  }
}

function normalizeSeverity(raw: unknown): AuditSeverity {
  if (typeof raw !== 'string') return 'info'
  const lower = raw.trim().toLowerCase()
  if (lower === 'critical') return 'critical'
  if (lower === 'high') return 'high'
  if (lower === 'moderate' || lower === 'medium') return 'moderate'
  if (lower === 'low') return 'low'
  return 'info'
}

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid dependency audit count for ${field}: ${String(value)}`)
  }
  return value
}

function buildCounts(raw: { critical: number; high: number; moderate: number; low: number; info: number }): VulnerabilityCounts {
  const total = raw.critical + raw.high + raw.moderate + raw.low + raw.info
  return {
    ...raw,
    total,
    criticalHigh: raw.critical + raw.high,
  }
}

export function parseNpmAuditJson(raw: unknown, auditedAt = new Date().toISOString()): DependencyAuditReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid npm audit JSON: expected object')
  }
  const doc = raw as Record<string, unknown>
  if (doc.error && typeof doc.error === 'object') {
    const err = doc.error as Record<string, unknown>
    const code = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : 'NPM_AUDIT_ERROR'
    const summary = typeof err.summary === 'string' && err.summary.trim() ? err.summary.trim() : 'npm audit failed'
    throw new AuditInfraError(`${code}: ${summary}`, code)
  }
  const metadata = doc.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('Invalid npm audit JSON: missing metadata')
  }
  const vulnMeta = (metadata as Record<string, unknown>).vulnerabilities
  if (!vulnMeta || typeof vulnMeta !== 'object' || Array.isArray(vulnMeta)) {
    throw new Error('Invalid npm audit JSON: missing metadata.vulnerabilities')
  }
  const v = vulnMeta as Record<string, unknown>
  const counts = buildCounts({
    critical: nonNegativeInt(v.critical ?? 0, 'critical'),
    high: nonNegativeInt(v.high ?? 0, 'high'),
    moderate: nonNegativeInt(v.moderate ?? 0, 'moderate'),
    low: nonNegativeInt(v.low ?? 0, 'low'),
    info: nonNegativeInt(v.info ?? 0, 'info'),
  })

  const vulnerabilities: DependencyVulnerabilityDetail[] = []
  if (doc.vulnerabilities && typeof doc.vulnerabilities === 'object' && !Array.isArray(doc.vulnerabilities)) {
    const map = doc.vulnerabilities as Record<string, Record<string, unknown>>
    for (const pkgName of Object.keys(map).sort()) {
      const entry = map[pkgName]!
      const severity = normalizeSeverity(entry.severity)
      const viaList = Array.isArray(entry.via) ? entry.via : []
      let title: string | undefined
      let url: string | undefined
      const viaNames: string[] = []
      for (const item of viaList) {
        if (typeof item === 'string') {
          viaNames.push(item)
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          if (!title && typeof obj.title === 'string') title = obj.title
          if (!url && typeof obj.url === 'string') url = obj.url
          if (typeof obj.name === 'string') viaNames.push(obj.name)
        }
      }
      vulnerabilities.push({
        packageName: pkgName,
        severity,
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        ...(viaNames.length ? { via: [...new Set(viaNames)] } : {}),
      })
    }
  }

  return {
    schemaVersion: 1,
    source: 'npm-audit',
    status: 'ok',
    auditedAt,
    counts,
    vulnerabilities,
  }
}

export function parseOsvAuditJson(raw: unknown, auditedAt = new Date().toISOString()): DependencyAuditReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid OSV audit JSON: expected object')
  }
  const doc = raw as Record<string, unknown>
  if (!Array.isArray(doc.results)) {
    throw new Error('Invalid OSV audit JSON: missing results array')
  }
  const buckets = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 }
  const vulnerabilities: DependencyVulnerabilityDetail[] = []

  for (const res of doc.results) {
    if (!res || typeof res !== 'object') continue
    const packages = (res as Record<string, unknown>).packages
    if (!Array.isArray(packages)) continue
    for (const pkg of packages) {
      if (!pkg || typeof pkg !== 'object') continue
      const pkgRec = pkg as Record<string, unknown>
      const pkgObj = (pkgRec.package && typeof pkgRec.package === 'object') ? pkgRec.package as Record<string, unknown> : undefined
      const pkgName = typeof pkgObj?.name === 'string' ? pkgObj.name : 'unknown'
      const vulns = Array.isArray(pkgRec.vulnerabilities) ? pkgRec.vulnerabilities : []
      for (const vuln of vulns) {
        if (!vuln || typeof vuln !== 'object') continue
        const v = vuln as Record<string, unknown>
        const dbSpecific = v.database_specific && typeof v.database_specific === 'object'
          ? v.database_specific as Record<string, unknown>
          : undefined
        const sev = normalizeSeverity(dbSpecific?.severity ?? v.severity)
        buckets[sev] += 1
        const id = typeof v.id === 'string' ? v.id : undefined
        const summary = typeof v.summary === 'string' ? v.summary : undefined
        vulnerabilities.push({
          packageName: pkgName,
          severity: sev,
          ...(summary || id ? { title: summary ?? id } : {}),
          ...(id ? { via: [id] } : {}),
        })
      }
    }
  }

  return {
    schemaVersion: 1,
    source: 'osv',
    status: 'ok',
    auditedAt,
    counts: buildCounts(buckets),
    vulnerabilities,
  }
}

export function parseDependencyAuditReport(raw: unknown, auditedAt = new Date().toISOString()): DependencyAuditReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid dependency audit report: expected JSON object')
  }
  const doc = raw as Record<string, unknown>
  if (doc.schemaVersion === 1 && (doc.source === 'npm-audit' || doc.source === 'osv') && (doc.status === 'ok' || doc.status === 'infra')) {
    return raw as DependencyAuditReport
  }
  if (Array.isArray(doc.results)) {
    return parseOsvAuditJson(raw, auditedAt)
  }
  return parseNpmAuditJson(raw, auditedAt)
}

export async function runNpmAudit(options: { root: string; omitDev?: boolean; timeoutMs?: number }): Promise<DependencyAuditReport> {
  const args = ['audit', '--json', options.omitDev ? '--omit=dev' : '--include=dev']
  const startedAt = new Date().toISOString()
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 120_000)
  const { stdout, stderr, timedOut } = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolvePromise, rejectPromise) => {
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd: options.root,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let timedOutFlag = false
    const timer = setTimeout(() => {
      timedOutFlag = true
      child.kill('SIGTERM')
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolvePromise({ code, stdout: out, stderr: err, timedOut: timedOutFlag })
    })
  })
  if (timedOut) {
    return {
      schemaVersion: 1,
      source: 'npm-audit',
      status: 'infra',
      auditedAt: startedAt,
      vulnerabilities: [],
      infraError: `npm audit timed out after ${timeoutMs}ms`,
    }
  }
  const trimmed = stdout.trim()
  if (!trimmed) {
    return {
      schemaVersion: 1,
      source: 'npm-audit',
      status: 'infra',
      auditedAt: startedAt,
      vulnerabilities: [],
      infraError: stderr.trim() || 'npm audit produced empty stdout',
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (error) {
    return {
      schemaVersion: 1,
      source: 'npm-audit',
      status: 'infra',
      auditedAt: startedAt,
      vulnerabilities: [],
      infraError: `Failed to parse npm audit JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    return parseNpmAuditJson(parsed, startedAt)
  } catch (error) {
    if (error instanceof AuditInfraError) {
      return {
        schemaVersion: 1,
        source: 'npm-audit',
        status: 'infra',
        auditedAt: startedAt,
        vulnerabilities: [],
        infraError: error.message,
      }
    }
    throw error
  }
}

interface DfxCaseSpec {
  readonly id: string
  readonly title: string
  readonly budgets: readonly CatalogBudget[]
}

async function loadSecurityDfxCaseSpec(catalogPath?: string): Promise<DfxCaseSpec> {
  const defaultPath = fileURLToPath(new URL('../testing/project-testing/dfx-catalog.json', import.meta.url))
  const resolved = catalogPath ? resolve(catalogPath) : defaultPath
  const raw = JSON.parse(await readFile(resolved, 'utf8')) as { cases?: DfxCaseSpec[] }
  const found = raw.cases?.find(item => item.id === SECURITY_DFX_CASE_ID)
  if (!found) {
    throw new Error(`Missing DFX case "${SECURITY_DFX_CASE_ID}" in ${resolved}`)
  }
  return found
}

function metricFromBudget(
  caseSpec: DfxCaseSpec,
  key: string,
  value: number,
  options?: { forceFailed?: boolean },
): RunDfxMetricOutcome {
  const spec = caseSpec.budgets.find(b => b.key === key)
  if (!spec || typeof spec.budget === 'string') {
    throw new Error(`Missing numeric DFX budget "${key}" in ${caseSpec.id}`)
  }
  const { budget } = displayBudget(spec)
  const { operator, value: threshold } = spec.budget
  const within = operator === '≤' ? value <= threshold : operator === '≥' ? value >= threshold : value === threshold
  const passed = !options?.forceFailed && within
  return {
    key,
    label: spec.label,
    budget,
    actual: `${value} ${spec.unit}`,
    status: passed ? 'passed' : 'failed',
  }
}

function infraFailedMetric(caseSpec: DfxCaseSpec, key: string, detail: string): RunDfxMetricOutcome {
  const spec = caseSpec.budgets.find(b => b.key === key)
  if (!spec) {
    throw new Error(`Missing DFX budget "${key}" in ${caseSpec.id}`)
  }
  return {
    key,
    label: spec.label,
    budget: displayBudget(spec).budget,
    actual: detail.slice(0, 120),
    status: 'failed',
  }
}

export interface SecurityDfxInputs {
  readonly audit?: DependencyAuditReport
  readonly secrets?: SecretScanReport
  readonly sast?: SastScanReport
  readonly sbom?: SbomSummary | SbomSummary[]
}

export interface SecurityDfxMeta {
  readonly runId: string
  readonly jobId?: string
  readonly attempt?: number
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly reportUrl?: string
  readonly dfxCatalogPath?: string
}

export async function buildSecurityDfxSummary(
  inputs: SecurityDfxInputs,
  meta: SecurityDfxMeta,
): Promise<PlatformAcceptanceSummary> {
  if (!inputs.audit && !inputs.secrets && !inputs.sast && !inputs.sbom) {
    throw new Error('At least one security scan result (audit, secrets, sast, or sbom) is required')
  }
  const caseSpec = await loadSecurityDfxCaseSpec(meta.dfxCatalogPath)
  const metrics: RunDfxMetricOutcome[] = []
  const violations: RunDfxViolation[] = []
  const stepOutcomes: RunCaseStepOutcome[] = []
  let hasInfra = false
  let hasFail = false

  if (inputs.audit) {
    if (inputs.audit.status === 'infra' || !inputs.audit.counts) {
      hasInfra = true
      const reason = inputs.audit.infraError ?? 'Dependency audit infrastructure error'
      metrics.push(infraFailedMetric(caseSpec, 'criticalHighVulnCount', 'INFRA 审计异常'))
      violations.push({
        label: 'SCA dependency audit failed with INFRA error',
        detail: reason.slice(0, 1000),
      })
      stepOutcomes.push({
        stageId: 'supply-chain-audit',
        stepId: 'dependency-cve-audit',
        status: 'error',
        error: reason.slice(0, 2000),
      })
    } else {
      const counts = inputs.audit.counts
      const metric = metricFromBudget(caseSpec, 'criticalHighVulnCount', counts.criticalHigh)
      metrics.push(metric)
      if (metric.status === 'failed') {
        hasFail = true
        const highDetails = inputs.audit.vulnerabilities
          .filter(v => v.severity === 'critical' || v.severity === 'high')
          .slice(0, 20)
        for (const vuln of highDetails) {
          violations.push({
            label: `[SCA:${vuln.severity}] ${vuln.packageName}`.slice(0, 256),
            ...(vuln.title ? { detail: vuln.title.slice(0, 1000) } : {}),
          })
        }
        if (highDetails.length === 0) {
          violations.push({
            label: `SCA critical/high vulnerabilities: ${counts.criticalHigh} (critical=${counts.critical}, high=${counts.high})`,
          })
        }
      }
      stepOutcomes.push({
        stageId: 'supply-chain-audit',
        stepId: 'dependency-cve-audit',
        status: metric.status === 'passed' ? 'passed' : 'failed',
        actual: `critical=${counts.critical}, high=${counts.high}, moderate=${counts.moderate}, low=${counts.low}`,
      })
    }
  }

  if (inputs.secrets) {
    const unscanned = inputs.secrets.unscanned ?? []
    const metric = metricFromBudget(caseSpec, 'leakedSecretHits', inputs.secrets.unexemptedCount, {
      forceFailed: !inputs.secrets.passed || unscanned.length > 0,
    })
    metrics.push(metric)
    if (metric.status === 'failed') {
      hasFail = true
      if (unscanned.length) violations.push({ label: 'Secret scan incomplete', detail: `${unscanned.length} unscanned files` })
      for (const hit of inputs.secrets.findings.slice(0, 20)) {
        violations.push({
          label: `[Secret:${hit.ruleId}] ${hit.file}:${hit.line}`.slice(0, 256),
          detail: `${hit.label} (${hit.redactedPreview})`.slice(0, 1000),
        })
      }
    }
    stepOutcomes.push({
      stageId: 'code-security-scan',
      stepId: 'secret-scanning',
      status: metric.status === 'passed' ? 'passed' : 'failed',
      actual: `scanned=${inputs.secrets.scannedFiles}, hits=${inputs.secrets.unexemptedCount}, exempted=${inputs.secrets.exemptedCount}`,
    })
  }

  if (inputs.sast) {
    const metric = metricFromBudget(caseSpec, 'sastHighFindings', inputs.sast.highFindingsCount)
    metrics.push(metric)
    if (metric.status === 'failed') {
      hasFail = true
      for (const hit of inputs.sast.findings.slice(0, 20)) {
        violations.push({
          label: `[SAST:${hit.ruleId}] ${hit.file}:${hit.line}`.slice(0, 256),
          detail: `${hit.message}: ${hit.snippet}`.slice(0, 1000),
        })
      }
    }
    stepOutcomes.push({
      stageId: 'code-security-scan',
      stepId: 'sast-static-analysis',
      status: metric.status === 'passed' ? 'passed' : 'failed',
      actual: `scanned=${inputs.sast.scannedFiles}, high=${inputs.sast.highFindingsCount}, baselined=${inputs.sast.baselinedCount}`,
    })
  }

  if (inputs.sbom) {
    const items = Array.isArray(inputs.sbom) ? inputs.sbom : [inputs.sbom]
    const componentCount = items.reduce((total, item) => total + item.componentCount, 0)
    const metric = metricFromBudget(caseSpec, 'sbomComponentCount', componentCount, {
      forceFailed: items.some(item => item.componentCount < 1),
    })
    metrics.push(metric)
    if (metric.status === 'failed') {
      hasFail = true
      violations.push({
        label: 'CycloneDX SBOM contains an empty dependency inventory',
      })
    }
    stepOutcomes.push({
      stageId: 'supply-chain-audit',
      stepId: 'cyclonedx-sbom',
      status: metric.status === 'passed' ? 'passed' : 'failed',
      actual: items.map(item => `${item.rootName}: ${item.componentCount} (${item.sbomSha256.slice(0, 16)})`).join(', '),
    })
  }

  const caseStatus = hasInfra ? 'INFRA' : hasFail ? 'FAIL' : 'PASS'
  return {
    schema: 1,
    runId: meta.runId,
    jobId: meta.jobId ?? 'security-dfx',
    ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
    ...(meta.startedAt ? { startedAt: meta.startedAt } : {}),
    ...(meta.finishedAt ? { finishedAt: meta.finishedAt } : {}),
    ...(meta.reportUrl ? { reportUrl: meta.reportUrl } : {}),
    cases: [
      {
        id: caseSpec.id,
        title: caseSpec.title,
        status: caseStatus,
        stepOutcomes,
        dfxMetrics: metrics,
        ...(violations.length ? { violations } : {}),
      },
    ],
  }
}

export function combineNpmAudits(reports: Record<keyof typeof dependencyRoots, DependencyAuditReport>): DependencyAuditReport {
  const totals = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 }
  const vulnerabilities: DependencyVulnerabilityDetail[] = []
  const failed: string[] = []
  for (const scope of Object.keys(dependencyRoots) as Array<keyof typeof dependencyRoots>) {
    const report = reports[scope]
    if (!report || report.source !== 'npm-audit' || report.status !== 'ok' || !report.counts) {
      failed.push(scope)
      continue
    }
    for (const key of Object.keys(totals) as AuditSeverity[]) totals[key] += nonNegativeInt(report.counts[key], key)
    vulnerabilities.push(...report.vulnerabilities.map(item => ({ ...item, packageName: `${scope}/${item.packageName}` })))
  }
  return {
    schemaVersion: 1, source: 'npm-audit', auditedAt: new Date().toISOString(), vulnerabilities,
    ...(failed.length ? { status: 'infra', infraError: `Incomplete audit: ${failed.join(', ')}` } : { status: 'ok', counts: buildCounts(totals) }),
  }
}

export async function runDependencyAuditCli(argv: string[]): Promise<{
  audit?: DependencyAuditReport
  summary?: PlatformAcceptanceSummary
}> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      'audit-json': { type: 'string' },
      'run-npm-audit': { type: 'boolean' },
      'all-locks': { type: 'boolean' },
      'omit-dev': { type: 'boolean' },
      'audit-infra-error': { type: 'string' },
      'audit-output': { type: 'string' },
      'secrets-json': { type: 'string' },
      'sast-json': { type: 'string' },
      'sbom-json': { type: 'string' },
      'summary-output': { type: 'string' },
      'dfx-catalog': { type: 'string' },
      'run-id': { type: 'string' },
      'job-id': { type: 'string' },
      attempt: { type: 'string' },
      'started-at': { type: 'string' },
      'finished-at': { type: 'string' },
      'report-url': { type: 'string' },
      json: { type: 'boolean' },
    },
  })

  const root = resolve(values.root ?? process.cwd())
  let audit: DependencyAuditReport | undefined
  if (values['all-locks']) {
    if (!values['run-npm-audit'] || values['audit-json'] || values['audit-infra-error'] || values['omit-dev']) {
      throw new Error('--all-locks requires --run-npm-audit with development dependencies')
    }
    const reports = {} as Record<keyof typeof dependencyRoots, DependencyAuditReport>
    for (const name of Object.keys(dependencyRoots) as Array<keyof typeof dependencyRoots>) {
      const dir = resolve(root, dependencyRoots[name])
      await readFile(resolve(dir, 'package-lock.json'), 'utf8')
      reports[name] = await runNpmAudit({ root: dir })
    }
    audit = combineNpmAudits(reports)
  } else if (values['audit-infra-error']) {
    audit = {
      schemaVersion: 1,
      source: 'npm-audit',
      status: 'infra',
      auditedAt: new Date().toISOString(),
      vulnerabilities: [],
      infraError: values['audit-infra-error'],
    }
  } else if (values['audit-json']) {
    const rawText = await readFile(resolve(values['audit-json']), 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch (error) {
      audit = {
        schemaVersion: 1,
        source: 'npm-audit',
        status: 'infra',
        auditedAt: new Date().toISOString(),
        vulnerabilities: [],
        infraError: `Malformed audit JSON: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (parsed !== undefined) {
      try {
        audit = parseDependencyAuditReport(parsed)
      } catch (error) {
        if (error instanceof AuditInfraError) {
          audit = {
            schemaVersion: 1,
            source: 'npm-audit',
            status: 'infra',
            auditedAt: new Date().toISOString(),
            vulnerabilities: [],
            infraError: error.message,
          }
        } else {
          throw error
        }
      }
    }
  } else if (values['run-npm-audit']) {
    audit = await runNpmAudit({ root, omitDev: values['omit-dev'] === true })
  }

  if (audit && values['audit-output']) {
    await writeJsonAtomic(resolve(values['audit-output']), audit)
  }

  const secrets = values['secrets-json']
    ? (JSON.parse(await readFile(resolve(values['secrets-json']), 'utf8')) as SecretScanReport)
    : undefined
  const sast = values['sast-json']
    ? (JSON.parse(await readFile(resolve(values['sast-json']), 'utf8')) as SastScanReport)
    : undefined
  let sbom: SbomSummary | SbomSummary[] | undefined
  if (values['sbom-json']) {
    const path = resolve(values['sbom-json'])
    const data = JSON.parse(await readFile(path, 'utf8'))
    const rows = Array.isArray(data) ? data : [data]
    const roots = Object.entries(dependencyRoots)
    if (Array.isArray(data) && rows.length !== roots.length) throw new Error('Incomplete SBOM index')
    for (const [index, row] of rows.entries()) {
      if (row?.bomFormat !== 'CycloneDX' || row.specVersion !== '1.5' || !Number.isSafeInteger(row.componentCount)
        || !/^[a-f0-9]{64}$/.test(row.sbomSha256)) {
        throw new Error('--sbom-json expects an SbomSummary file produced by sbom.ts')
      }
      if (Array.isArray(data)) {
        const [key, dir] = roots[index]!
        const lock = await readFile(resolve(root, dir, 'package-lock.json'))
        const content = await readFile(resolve(dirname(path), `${key}.cdx.json`))
        if (row.lockfileSha256 !== createHash('sha256').update(lock).digest('hex')
          || row.sbomSha256 !== createHash('sha256').update(content).digest('hex')
          || JSON.parse(content.toString()).components.length !== row.componentCount) {
          throw new Error(`SBOM mismatch: ${key}`)
        }
      }
    }
    sbom = data
  }

  let summary: PlatformAcceptanceSummary | undefined
  if (values['summary-output'] || secrets || sast || sbom || values['run-id']) {
    const attempt = values.attempt !== undefined ? Number(values.attempt) : undefined
    if (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1)) {
      throw new Error(`Invalid --attempt value: ${values.attempt}`)
    }
    const now = new Date().toISOString()
    summary = await buildSecurityDfxSummary(
      { audit, secrets, sast, sbom },
      {
        runId: values['run-id'] ?? `security-dfx-${Date.now()}`,
        jobId: values['job-id'] ?? 'security-dfx',
        ...(attempt !== undefined ? { attempt } : {}),
        startedAt: values['started-at'] ?? now,
        finishedAt: values['finished-at'] ?? now,
        ...(values['report-url'] ? { reportUrl: values['report-url'] } : {}),
        ...(values['dfx-catalog'] ? { dfxCatalogPath: values['dfx-catalog'] } : {}),
      },
    )
    if (values['summary-output']) {
      await writeJsonAtomic(resolve(values['summary-output']), summary)
    }
  }

  if (values.json) {
    console.log(JSON.stringify(summary ?? audit, null, 2))
  } else if (summary) {
    const row = summary.cases[0]!
    console.log(`[security-dfx] case=${row.id} status=${row.status} metrics=${row.dfxMetrics?.length ?? 0}`)
    for (const metric of row.dfxMetrics ?? []) {
      console.log(`  - ${metric.label}: ${metric.actual} (budget: ${metric.budget}) [${metric.status}]`)
    }
    for (const v of row.violations ?? []) {
      console.error(`  ! ${v.label}${v.detail ? ` — ${v.detail}` : ''}`)
    }
  } else if (audit) {
    if (audit.status === 'infra') {
      console.error(`[dependency-audit] status=INFRA error=${audit.infraError}`)
    } else {
      const c = audit.counts!
      console.log(
        `[dependency-audit] status=${c.criticalHigh === 0 ? 'PASS' : 'FAIL'} critical=${c.critical} high=${c.high} moderate=${c.moderate} low=${c.low} total=${c.total}`,
      )
    }
  }

  if (summary) {
    if (summary.cases.some(c => c.status !== 'PASS')) {
      process.exitCode = 1
    }
  } else if (audit) {
    if (audit.status === 'infra' || (audit.counts?.criticalHigh ?? 0) > 0) {
      process.exitCode = 1
    }
  }

  return { audit, summary }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDependencyAuditCli(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  })
}
