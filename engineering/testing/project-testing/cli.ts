// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, readFile, stat } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkedCatalog, checkedMap, checkedReleaseReadiness } from './contracts/index.js'
import { evaluateProdSoftGate } from './contracts/index.js'
import type { DeliveryReleaseInput, DfxSample, ReleaseReadinessSnapshotInput } from './contracts/index.js'
import type { TestingBundle } from './adapters.js'
import {
  evaluateDfxImpactForCommit,
  fetchLatestDfxEvidence,
  type DfxEvidenceSnapshot,
  type DfxRunDetail,
} from './dfx-impact.js'
import {
  clientPerformanceSummary,
  idleSummary,
  launchOutcome,
  platformPerformanceSummary,
  testResultsSummary,
  upgradeOutcome,
  upgradeSummary,
  type ClientPerfReport,
  type DfxReportMeta,
  type P01MixedResult,
  type P05RpcResult,
  type P11ForwardingResult,
  type P12DownloadInterferenceResult,
  type P13DaemonRescueResult,
  type P13LifecycleResult,
  type P15ColdCliResult,
  type PlatformPerfMeasureReport,
  type PlatformPerfRunManifest,
  type PlatformPerformanceBundleInputs,
  type TestRunnerResultsReport,
  type UpgradeLabReport,
} from './dfx-results.js'
import { qualityConfig } from './quality-config.js'
import { scheduledWindows, telemetryBundle, type TelemetryReport } from './telemetry.js'
import { exportDfxCatalog, exportRepositoryQuality, loadBlueprintFile, workingRevision } from './catalog.js'
import {
  businessE2eTestingBundle,
  ciTestingBundle,
  codexE2eTestingBundle,
  platformAcceptanceTestingBundle,
  type BusinessSummary,
  type CiGate,
  type CiPlan,
  type CodexRunnerSummary,
  type ImportContext,
  type PlatformAcceptanceSummary,
} from './adapters.js'
import {
  appendDfxResult,
  DEFAULT_API_TOKEN_ENV,
  DEFAULT_SERVICE_URL_ENV,
  fetchProjectTestingRelease,
  fetchProjectTestingReleases,
  fetchProjectTestingRuns,
  publishedTelemetryIds,
  readTestingJson,
  submitTestingBundle,
  writeTestingJson,
  writeTestingText,
} from './io.js'
import {
  evaluatePrImpact,
  formatPrImpactMarkdown,
  formatReleaseReadinessMarkdown,
  loadComponentTiers,
  runComponentGraph,
  type MergedPrInput,
  type RunEvidenceRecord,
  type VersionRefreshPlanLike,
} from './impact.js'
import {
  buildDeliveryReleaseForStage,
  computeReleaseReadinessForRange,
  exportRepositoryReleases,
  readVersionsAt,
  reconcileRepositoryReleasesForSync,
  resolveAutoBaseline,
  type RepositoryRunReference,
} from './releases.js'

function parseIntegerOption(raw: string, flag: string, min: number): number {
  const trimmed = raw.trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`--${flag} must be an integer >= ${min} (got "${raw}")`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`--${flag} must be an integer >= ${min} (got "${raw}")`)
  }
  return value
}

const PLATFORM_PERF_MEASURE_FILES = new Set([
  'P11-forwarding.json',
  'P12-download-interference.json',
  'P13-lifecycle.json',
  'P13-daemon-rescue.json',
  'P15-cold-cli.json',
  'P05-rpc.json',
  'P01-mixed-off.json',
  'P01-mixed-on.json',
  'P01-mixed-fault.json',
])

function assignPlatformMeasure(inputs: PlatformPerformanceBundleInputs, report: PlatformPerfMeasureReport<unknown>): void {
  if (!report || typeof report !== 'object' || report.schema !== 1 || typeof report.id !== 'string') {
    throw new Error('Unsupported platform-performance measure report')
  }
  if (report.id === 'P11-forwarding') {
    if (inputs.p11Forwarding) throw new Error('Duplicate P11-forwarding report')
    inputs.p11Forwarding = report as PlatformPerfMeasureReport<P11ForwardingResult>
  } else if (report.id === 'P12-download-interference') {
    if (inputs.p12DownloadInterference) throw new Error('Duplicate P12-download-interference report')
    inputs.p12DownloadInterference = report as PlatformPerfMeasureReport<P12DownloadInterferenceResult>
  } else if (report.id === 'P13-lifecycle') {
    if (inputs.p13Lifecycle) throw new Error('Duplicate P13-lifecycle report')
    inputs.p13Lifecycle = report as PlatformPerfMeasureReport<P13LifecycleResult>
  } else if (report.id === 'P13-daemon-rescue') {
    if (inputs.daemonRescue) throw new Error('Duplicate P13-daemon-rescue report')
    inputs.daemonRescue = report as PlatformPerfMeasureReport<P13DaemonRescueResult>
  } else if (report.id === 'P15-cold-cli') {
    if (inputs.cliColdStart) throw new Error('Duplicate P15-cold-cli report')
    inputs.cliColdStart = report as PlatformPerfMeasureReport<P15ColdCliResult>
  } else if (report.id === 'P05-rpc') {
    if (inputs.serviceRpc) throw new Error('Duplicate P05-rpc report')
    inputs.serviceRpc = report as PlatformPerfMeasureReport<P05RpcResult>
  } else if (/^P01-mixed-(?:off|on|fault)$/.test(report.id)) {
    inputs.controlMixed = [...(inputs.controlMixed ?? []), report as PlatformPerfMeasureReport<P01MixedResult>]
  } else {
    throw new Error(`Unsupported platform-performance measure id: ${report.id}`)
  }
}

async function collectJsonFiles(rootPath: string, matcher: (name: string) => boolean, maxDepth: number): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, depth: number) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isFile() && matcher(entry.name)) {
        found.push(full)
      } else if (entry.isDirectory() && depth < maxDepth) {
        await walk(full, depth + 1)
      }
    }
  }
  await walk(rootPath, 0)
  return found
}

async function loadPlatformPerformanceInputs(reportPath: string): Promise<PlatformPerformanceBundleInputs> {
  const resolved = resolve(reportPath)
  const info = await stat(resolved)
  const inputs: PlatformPerformanceBundleInputs = {}
  if (info.isFile()) {
    const data = await readTestingJson(resolved) as PlatformPerfMeasureReport<unknown>
    assignPlatformMeasure(inputs, data)
    return inputs
  }
  if (!info.isDirectory()) throw new Error(`Expected file or directory for --report: ${reportPath}`)
  const entries = (await readdir(resolved, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  if (entries.some(entry => entry.isFile() && entry.name === 'run.json')) {
    inputs.run = await readTestingJson(join(resolved, 'run.json')) as PlatformPerfRunManifest
  }
  const files = await collectJsonFiles(resolved, name => PLATFORM_PERF_MEASURE_FILES.has(name), 2)
  for (const file of files) {
    const data = await readTestingJson(file) as PlatformPerfMeasureReport<unknown>
    assignPlatformMeasure(inputs, data)
  }
  return inputs
}

async function loadTestResultsInputs(reportPath: string): Promise<TestRunnerResultsReport[]> {
  const resolved = resolve(reportPath)
  const info = await stat(resolved)
  if (info.isFile()) {
    return [await readTestingJson(resolved) as TestRunnerResultsReport]
  }
  if (!info.isDirectory()) throw new Error(`Expected file or directory for --report: ${reportPath}`)
  const files = await collectJsonFiles(
    resolved,
    name => name === 'test-results.json' || /^test-results-.+\.json$/.test(name),
    2,
  )
  if (!files.length) {
    throw new Error(`No test-results.json files found under ${basename(resolved)}`)
  }
  const reports: TestRunnerResultsReport[] = []
  for (const file of files) {
    reports.push(await readTestingJson(file) as TestRunnerResultsReport)
  }
  return reports
}

export async function testingProducerCli(args: string[]): Promise<unknown> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      config: { type: 'string' },
      deployment: { type: 'string' },
      environment: { type: 'string' },
      source: { type: 'string' },
      repository: { type: 'string' },
      revision: { type: 'string' },
      plan: { type: 'string' },
      report: { type: 'string' },
      catalog: { type: 'string' },
      context: { type: 'string' },
      'control-context': { type: 'string' },
      output: { type: 'string' },
      'markdown-output': { type: 'string' },
      'bundle-output': { type: 'string' },
      bundle: { type: 'string' },
      map: { type: 'string' },
      blueprint: { type: 'string' },
      client: { type: 'string' },
      'service-url': { type: 'string' },
      'token-env': { type: 'string' },
      project: { type: 'string' },
      activate: { type: 'boolean' },
      'with-releases': { type: 'boolean' },
      'with-presentation': { type: 'boolean' },
      'map-output': { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      committed: { type: 'boolean' },
      'no-graph': { type: 'boolean' },
      pr: { type: 'string' },
      title: { type: 'string' },
      'pr-url': { type: 'string' },
      'pr-body-file': { type: 'string' },
      'merge-commit': { type: 'string' },
      event: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      'from-label': { type: 'string' },
      'target-version': { type: 'string' },
      'prs-file': { type: 'string' },
      'runs-file': { type: 'string' },
      'dfx-runs-file': { type: 'string' },
      'dfx-samples-file': { type: 'string' },
      limit: { type: 'string' },
      'readiness-count': { type: 'string' },
      'no-head-candidate': { type: 'boolean' },
      'version-plan': { type: 'string' },
      'readiness-file': { type: 'string' },
      'ack-missing-reason': { type: 'string' },
      actor: { type: 'string' },
      'ui-url': { type: 'string' },
      publish: { type: 'boolean' },
      stage: { type: 'string' },
      'stage-status': { type: 'string' },
      'stage-note': { type: 'string' },
      'release-url': { type: 'string' },
      'auto-baseline': { type: 'boolean' },
      kind: { type: 'string' },
      'run-id': { type: 'string' },
      'job-id': { type: 'string' },
      attempt: { type: 'string' },
      'started-at': { type: 'string' },
      'finished-at': { type: 'string' },
      'summary-output': { type: 'string' },
    },
  })
  const requireValue = (key: keyof typeof values) => {
    const value = values[key]
    if (typeof value !== 'string' || !value) throw new Error(`--${key} is required`)
    return value
  }
  const mode = positionals[0]
  const supportedModes = [
    'catalog',
    'dfx-catalog',
    'telemetry-plan',
    'ci',
    'e2e',
    'codex-e2e',
    'platform-report',
    'dfx-report',
    'telemetry',
    'control-telemetry',
    'submit',
    'sync',
    'pr-impact',
    'check-pr-summary',
    'release-readiness',
    'recompute-readiness',
    'prod-gate',
    'releases',
  ]
  if (positionals.length !== 1 || !supportedModes.includes(mode)) {
    throw new Error(`Usage: testing:project ${supportedModes.join('|')} [options]`)
  }

  const config = values.config ? qualityConfig(await readTestingJson(values.config)) : undefined
  const configuredSource = () => values.source ?? config?.sourceId ?? requireValue('source')
  const readContext = async () => {
    const context = (await readTestingJson(requireValue('context'))) as ImportContext
    if (config && context.sourceId !== configuredSource()) throw new Error('Test report source differs from configuration')
    return context
  }
  const resolveOptionalTransport = () => {
    const client = values.client
    const envServiceUrl = process.env[DEFAULT_SERVICE_URL_ENV]?.trim() || undefined
    const explicitServiceUrl = values['service-url']?.trim() || undefined
    const tokenEnv = values['token-env']?.trim() || undefined
    if (client && (explicitServiceUrl || envServiceUrl || tokenEnv)) {
      throw new Error('Submission modes are mutually exclusive: cannot combine --client with --service-url, TEAMS_SERVICE_URL, or --token-env')
    }
    if (client) return { client }
    const serviceUrl = explicitServiceUrl ?? envServiceUrl
    if (serviceUrl) return { serviceUrl, tokenEnv: tokenEnv ?? DEFAULT_API_TOKEN_ENV }
    if (tokenEnv) {
      throw new Error('--token-env requires --service-url or TEAMS_SERVICE_URL')
    }
    return undefined
  }

  const resolveSubmitTransport = () => {
    const transport = resolveOptionalTransport()
    if (!transport) {
      throw new Error('Submission requires either --service-url (or TEAMS_SERVICE_URL + TEAMS_API_TOKEN) or --client')
    }
    return transport
  }

  if (mode === 'submit') {
    if (!values.bundle && !values.map && !values.blueprint) {
      throw new Error('submit requires at least one of --bundle, --map, or --blueprint')
    }
    const transport = resolveSubmitTransport()
    return submitTestingBundle(
      values.bundle ? await readTestingJson(values.bundle) : undefined,
      {
        ...transport,
        projectId: requireValue('project'),
        activate: values.activate === true,
        ...(values.map ? { map: checkedMap(await readTestingJson(values.map)) } : {}),
        ...(values.blueprint ? { blueprint: await loadBlueprintFile(values.blueprint) } : {}),
      },
    )
  }

  if (mode === 'sync') {
    const root = resolve(values.root ?? process.cwd())
    const sourceId = values.source ?? config?.sourceId ?? 'repository'
    const repository = requireValue('repository')
    const revision = values.revision ?? (await workingRevision(root))
    const transport = resolveSubmitTransport()
    const { catalog, map } = await exportRepositoryQuality({
      root, dfx: config?.dfx,
      sourceId,
      repository,
      revision,
      ...(values.blueprint ? { blueprintPath: values.blueprint } : {}),
      ...(values['with-presentation'] ? { includePresentation: true } : {}),
    })
    const blueprint = values.blueprint
      ? await loadBlueprintFile(resolve(root, values.blueprint), {
          sourceId,
          repository,
          revision,
          sourcePath: values.blueprint.replace(/\\/g, '/'),
        })
      : undefined
    let readinessList: TestingBundle['readinessList']
    let releases: TestingBundle['releases']
    if (values['with-releases']) {
      const projectId = requireValue('project')
      const runs = values['runs-file']
        ? (await readTestingJson(values['runs-file']) as RepositoryRunReference[])
        : await fetchProjectTestingRuns({ ...transport, projectId, sourceId })
      const limit = values.limit !== undefined ? parseIntegerOption(values.limit, 'limit', 1) : 15
      const readinessCount = values['readiness-count'] !== undefined
        ? parseIntegerOption(values['readiness-count'], 'readiness-count', 0)
        : 4
      const exported = await exportRepositoryReleases({
        root,
        sourceId,
        repository,
        limit,
        readinessCount,
        includeHeadCandidate: values['no-head-candidate'] !== true,
        runs,
        noGraph: values['no-graph'] === true,
      })
      const existingReleases = await fetchProjectTestingReleases({
        ...transport,
        projectId,
        sourceId,
        limit: Math.max(limit * 3, 50),
      })
      const reconciledReleases = reconcileRepositoryReleasesForSync(exported.releases, existingReleases)
      if (exported.readinessList.length) readinessList = exported.readinessList
      if (reconciledReleases.length) releases = reconciledReleases
    }
    const bundle: TestingBundle = {
      schemaVersion: 2,
      catalog,
      runs: [],
      ...(readinessList ? { readinessList } : {}),
      ...(releases ? { releases } : {}),
    }
    const submitted = await submitTestingBundle(bundle, {
      ...transport,
      projectId: requireValue('project'),
      activate: values.activate !== false,
      map,
      ...(blueprint ? { blueprint } : {}),
    })
    return { revision, ...submitted }
  }

  if (mode === 'dfx-catalog') {
    const root = resolve(values.root ?? process.cwd())
    const catalog = await exportDfxCatalog({
      root, sourceId: configuredSource(), repository: requireValue('repository'),
      revision: values.revision ?? await workingRevision(root), dfx: config?.dfx,
    })
    const bundle = { schemaVersion: 2, catalog, runs: [] }
    if (!values.publish && !values.output) throw new Error('Specify --output or --publish')
    if (values.output) await writeTestingJson(values.output, bundle)
    if (values.publish) await submitTestingBundle(bundle, {
      ...resolveSubmitTransport(), projectId: requireValue('project'), activate: values.activate === true,
    })
    return { output: values.output, capabilities: catalog.capabilities.length, published: values.publish === true }
  }

  if (mode === 'catalog') {
    const root = resolve(values.root ?? process.cwd())
    const { catalog, map } = await exportRepositoryQuality({
      root, dfx: config?.dfx,
      sourceId: configuredSource(),
      repository: requireValue('repository'),
      revision: values.revision ?? (await workingRevision(root)),
      ...(values.blueprint ? { blueprintPath: values.blueprint } : {}),
      ...(values['with-presentation'] ? { includePresentation: true } : {}),
    })
    await writeTestingJson(requireValue('output'), catalog)
    if (values['map-output']) await writeTestingJson(values['map-output'], map)
    return { output: resolve(requireValue('output')), revision: catalog.revision, capabilities: catalog.capabilities.length, concerns: map.concerns.length }
  }

  if (mode === 'pr-impact' || mode === 'check-pr-summary') {
    const root = resolve(values.root ?? process.cwd())
    const tiers = await loadComponentTiers(root)
    let prBody = ''
    let prNumber = values.pr ? Number(values.pr) : 1
    let title = values.title ?? 'PR change impact'
    let prUrl = values['pr-url']
    if (values.event) {
      const event = await readTestingJson(values.event) as {
        pull_request?: { number?: number; title?: string; body?: string; html_url?: string }
      }
      prBody = event.pull_request?.body ?? ''
      if (event.pull_request?.number) prNumber = event.pull_request.number
      if (event.pull_request?.title) title = event.pull_request.title
      if (event.pull_request?.html_url && !prUrl) prUrl = event.pull_request.html_url
    } else if (values['pr-body-file']) {
      prBody = await readFile(resolve(values['pr-body-file']), 'utf8')
    }
    const base = requireValue('base')
    const head = values.head ?? 'HEAD'
    const graphDiff = await runComponentGraph({
      root,
      base,
      head: values.head,
      committed: values.committed === true,
      noGraph: values['no-graph'] === true,
    })
    const evaluation = evaluatePrImpact({
      sourceId: values.source ?? config?.sourceId ?? 'repository',
      prNumber,
      title,
      baseCommit: base,
      headCommit: head,
      mergeCommit: values['merge-commit'],
      prUrl,
      prBody,
      recordedAt: new Date().toISOString(),
      graphDiff,
      tiers,
    })
    if (values.output) await writeTestingJson(values.output, evaluation)
    if (values['markdown-output']) await writeTestingText(values['markdown-output'], formatPrImpactMarkdown(evaluation))
    if (values['bundle-output']) {
      if (!evaluation.impact) throw new Error(evaluation.summaryValidation.error ?? 'PR business summary is required before generating a bundle')
      const bundle: TestingBundle = { schemaVersion: 2, runs: [], prImpacts: [evaluation.impact] }
      await writeTestingJson(values['bundle-output'], bundle)
    }
    if (mode === 'check-pr-summary' && !evaluation.summaryValidation.ok) {
      throw new Error(evaluation.summaryValidation.error ?? 'Missing required PR business summary')
    }
    return evaluation
  }

  if (mode === 'release-readiness' || mode === 'recompute-readiness') {
    const root = resolve(values.root ?? process.cwd())
    const toCommit = values.to ?? 'HEAD'
    const sourceId = values.source ?? config?.sourceId ?? 'repository'
    const transport = mode === 'recompute-readiness' ? resolveOptionalTransport() : undefined
    let fromCommit = values.from
    let fromLabel = values['from-label']
    let targetVersion = values['target-version']
    let baselineNote: string | undefined
    if (!fromCommit && values['auto-baseline']) {
      const remoteReleases = transport
        ? await fetchProjectTestingReleases({ ...transport, projectId: requireValue('project'), sourceId, status: 'released' })
        : undefined
      const anchor = await resolveAutoBaseline({ root, toCommit, releases: remoteReleases })
      if (!anchor) throw new Error(`Unable to resolve baseline before ${toCommit}`)
      fromCommit = anchor.fromCommit
      if (!fromLabel) fromLabel = anchor.fromLabel
      if (!targetVersion) targetVersion = anchor.targetVersion
      baselineNote = anchor.note
    }
    if (!fromCommit) throw new Error('--from is required (or pass --auto-baseline)')
    if (!targetVersion) {
      const snap = await readVersionsAt(root, toCommit)
      if (!snap) throw new Error('--target-version is required')
      targetVersion = snap.deliveryVersion
    }
    const prs = values['prs-file'] ? (await readTestingJson(values['prs-file']) as MergedPrInput[]) : undefined
    const versionPlan = values['version-plan'] ? (await readTestingJson(values['version-plan']) as VersionRefreshPlanLike) : undefined
    let runs: RunEvidenceRecord[] = []
    let offlineNotice: string | undefined
    if (values['runs-file']) {
      runs = await readTestingJson(values['runs-file']) as RunEvidenceRecord[]
    } else if (transport) {
      runs = await fetchProjectTestingRuns({ ...transport, projectId: requireValue('project'), sourceId })
    } else if (mode === 'recompute-readiness') {
      offlineNotice = '未连接 Teams 质量服务，本次仅基于本地代码与版本声明执行离线推导（未复用历史 Freshness 执行记录）。'
    }
    const combinedNotice = [offlineNotice, baselineNote].filter(Boolean).join(' ') || undefined

    const computed = await computeReleaseReadinessForRange({
      root,
      sourceId,
      fromCommit,
      toCommit,
      fromLabel,
      targetVersion,
      prs,
      runs,
      versionPlan,
      noGraph: values['no-graph'] === true,
      repository: values.repository,
    })

    let release: DeliveryReleaseInput | undefined
    if (values.stage) {
      if (!['候选', 'MAIN', 'PROD'].includes(values.stage)) {
        throw new Error(`--stage must be one of 候选|MAIN|PROD (got "${values.stage}")`)
      }
      const stageStatus = (values['stage-status'] ?? 'in_progress') as DeliveryReleaseInput['status']
      if (!['planned', 'in_progress', 'released', 'rolled_back'].includes(stageStatus)) {
        throw new Error(`Invalid --stage-status: "${stageStatus}"`)
      }
      const links = values['release-url'] ? [{ title: `${values.stage} 流水线`, url: values['release-url'] }] : []
      const existingRelease = transport
        ? await fetchProjectTestingRelease({ ...transport, projectId: requireValue('project'), sourceId, releaseKey: targetVersion })
        : null
      release = buildDeliveryReleaseForStage({
        sourceId,
        targetVersion,
        stage: values.stage as '候选' | 'MAIN' | 'PROD',
        stageStatus,
        fromCommit: computed.readiness.fromCommit,
        toCommit: computed.readiness.toCommit,
        fromLabel,
        note: values['stage-note'],
        readinessId: computed.readinessId,
        prNumbers: computed.prs.map(p => p.prNumber),
        links,
        existing: existingRelease,
      })
    }

    const bundle: TestingBundle = {
      schemaVersion: 2,
      runs: [],
      readiness: computed.readiness,
      ...(release ? { releases: [release] } : {}),
    }

    if (values.output) await writeTestingJson(values.output, computed.readiness)
    if (values['markdown-output']) {
      await writeTestingText(
        values['markdown-output'],
        formatReleaseReadinessMarkdown(computed.readiness, {
          ...(values['ui-url'] ? { uiUrl: values['ui-url'] } : {}),
          ...(combinedNotice ? { offlineNotice: combinedNotice } : {}),
        }),
      )
    }
    if (values['bundle-output']) {
      await writeTestingJson(values['bundle-output'], bundle)
    }
    if (values.publish) {
      const submitTransport = resolveSubmitTransport()
      await submitTestingBundle(bundle, {
        ...submitTransport,
        projectId: requireValue('project'),
        activate: false,
      })
    }
    return computed.readiness
  }

  if (mode === 'prod-gate') {
    const root = resolve(values.root ?? process.cwd())
    const sourceId = values.source ?? config?.sourceId ?? 'repository'
    const transport = resolveOptionalTransport()
    let readiness: ReleaseReadinessSnapshotInput
    let offlineNotice: string | undefined

    if (values['readiness-file']) {
      readiness = checkedReleaseReadiness(await readTestingJson(values['readiness-file']))
    } else {
      const toCommit = values.to ?? 'HEAD'
      let fromCommit = values.from
      let fromLabel = values['from-label']
      let targetVersion = values['target-version']
      let baselineNote: string | undefined
      if (!fromCommit && values['auto-baseline']) {
        const remoteReleases = transport
          ? await fetchProjectTestingReleases({ ...transport, projectId: requireValue('project'), sourceId, status: 'released' })
          : undefined
        const anchor = await resolveAutoBaseline({ root, toCommit, releases: remoteReleases })
        if (!anchor) throw new Error(`Unable to resolve baseline before ${toCommit}`)
        fromCommit = anchor.fromCommit
        if (!fromLabel) fromLabel = anchor.fromLabel
        if (!targetVersion) targetVersion = anchor.targetVersion
        baselineNote = anchor.note
      }
      if (!fromCommit) throw new Error('prod-gate requires --readiness-file or --from (or --auto-baseline)')
      if (!targetVersion) {
        const snap = await readVersionsAt(root, toCommit)
        if (!snap) throw new Error('--target-version is required')
        targetVersion = snap.deliveryVersion
      }
      const prs = values['prs-file'] ? (await readTestingJson(values['prs-file']) as MergedPrInput[]) : undefined
      const versionPlan = values['version-plan'] ? (await readTestingJson(values['version-plan']) as VersionRefreshPlanLike) : undefined
      let runs: RunEvidenceRecord[] = []
      if (values['runs-file']) {
        runs = await readTestingJson(values['runs-file']) as RunEvidenceRecord[]
      } else if (transport) {
        runs = await fetchProjectTestingRuns({ ...transport, projectId: requireValue('project'), sourceId })
      } else {
        offlineNotice = '未连接 Teams 质量服务，本次仅基于本地代码区间执行离线推导（所有必跑项均按未覆盖处理）。'
      }
      offlineNotice = [offlineNotice, baselineNote].filter(Boolean).join(' ') || undefined
      const computed = await computeReleaseReadinessForRange({
        root,
        sourceId,
        fromCommit,
        toCommit,
        fromLabel,
        targetVersion,
        prs,
        runs,
        versionPlan,
        noGraph: values['no-graph'] === true,
        repository: values.repository,
      })
      readiness = computed.readiness
      if (values.publish) {
        const submitTransport = resolveSubmitTransport()
        await submitTestingBundle(
          { schemaVersion: 2, runs: [], readiness },
          { ...submitTransport, projectId: requireValue('project'), activate: false },
        )
      }
    }

    let dfxEvidence: DfxEvidenceSnapshot | undefined
    let dfxSourceAvailable = false
    let dfxNotice: string | undefined
    try {
      if (values['dfx-runs-file'] || values['dfx-samples-file']) {
        dfxEvidence = {
          runs: values['dfx-runs-file'] ? await readTestingJson(values['dfx-runs-file']) as DfxRunDetail[] : [],
          samples: values['dfx-samples-file'] ? await readTestingJson(values['dfx-samples-file']) as DfxSample[] : [],
        }
        dfxSourceAvailable = true
      } else if (transport && values.project) {
        dfxEvidence = await fetchLatestDfxEvidence({
          ...transport,
          projectId: values.project,
          sourceId,
        })
        dfxSourceAvailable = true
      } else {
        dfxNotice = '未连接 Teams 质量服务，DFX 专项均按未验证展示（不阻断发布）。'
      }
    } catch (error) {
      dfxEvidence = undefined
      dfxSourceAvailable = false
      const detail = error instanceof Error ? error.message : String(error)
      dfxNotice = `DFX 增量风险评估查询失败（不阻断原有发布门禁）：${detail}`
    }

    let dfxImpact
    try {
      dfxImpact = await evaluateDfxImpactForCommit({
        root,
        configPath: values.config,
        toCommit: readiness.toCommit,
        sourceAvailable: dfxSourceAvailable,
        notice: dfxNotice,
        evidence: dfxEvidence,
        noGraph: values['no-graph'] === true,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      dfxImpact = {
        schemaVersion: 1 as const,
        toCommit: readiness.toCommit,
        evaluatedAt: new Date().toISOString(),
        maxAgeMinutes: 1440,
        sourceAvailable: false,
        notice: `DFX 增量风险评估不可用（不阻断原有发布门禁）：${detail}`,
        cases: [],
      }
    }

    const evaluation = evaluateProdSoftGate(readiness, {
      ackMissingReason: values['ack-missing-reason'],
      actor: values.actor ?? process.env.GITHUB_ACTOR ?? process.env.USER ?? 'unknown',
      uiUrl: values['ui-url'],
      offlineNotice,
      dfxImpact,
    })

    if (values['markdown-output']) {
      await writeTestingText(values['markdown-output'], evaluation.markdown)
    }
    if (values.output) {
      await writeTestingJson(values.output, {
        allowed: evaluation.allowed,
        requiresAck: evaluation.requiresAck,
        acknowledged: evaluation.acknowledged,
        decision: evaluation.summary.decision,
        auditRecord: evaluation.auditRecord,
        dfxImpact,
        readiness,
      })
    }
    if (!evaluation.allowed) {
      throw new Error(
        `Deploy PROD 软门禁拦截：存在 ${evaluation.summary.missingResult.length} 项必跑验证缺少当前有效结果（${evaluation.summary.missingResult.map(c => c.caseId).join(', ')}）。请先按补跑命令执行出结果，或在紧急发版时传入 --ack-missing-reason / missing_verification_ack_reason 留痕确认。`,
      )
    }
    return {
      allowed: evaluation.allowed,
      requiresAck: evaluation.requiresAck,
      acknowledged: evaluation.acknowledged,
      decision: evaluation.summary.decision,
      auditRecord: evaluation.auditRecord,
      dfxImpact,
    }
  }

  if (mode === 'telemetry-plan' || mode === 'telemetry' || mode === 'control-telemetry') {
    const source = configuredSource()
    if (config && !config.telemetry) throw new Error('Missing telemetry configuration')
    const schedule = config?.telemetry
    if (schedule) {
      if (values.environment !== undefined) schedule.environment = values.environment
      if (values.stage !== undefined) {
        if (values.stage !== 'test' && values.stage !== 'production') throw new Error('Expected test or production stage')
        schedule.stage = values.stage
      }
      qualityConfig(config)
    }
    if (mode === 'telemetry-plan') {
      if (!schedule) throw new Error('Telemetry configuration required')
      const deployment = requireValue('deployment')
      const windows = scheduledWindows(source, deployment, schedule)
      const known = await publishedTelemetryIds({ ...resolveSubmitTransport(), projectId: requireValue('project') },
        source, deployment, windows.at(-1)!.startedAt)
      const missing = windows.filter(window => !known.has(window.runId))
      await writeTestingJson(requireValue('output'), missing)
      return { output: values.output, checked: windows.length, missing: missing.length }
    }
    if (!values.publish && !values.output) throw new Error('Specify --output or --publish')
    const latest = schedule && !values.from && !values.to ? scheduledWindows(source, '', schedule)[0] : undefined
    const report = mode === 'telemetry'
      ? await readTestingJson(requireValue('report')) as TelemetryReport
      : await (await import('./control-telemetry.js')).controlTelemetry(requireValue('control-context'),
        schedule?.stage ?? requireValue('stage'), values.from ?? latest?.startedAt, values.to ?? latest?.finishedAt, schedule?.bucketMs)
    if (values.deployment && report.deployment !== values.deployment) throw new Error('Unexpected deployment')
    const bundle = telemetryBundle(source, report, schedule)
    if (values.output) await writeTestingJson(values.output, bundle)
    if (values.publish) {
      await submitTestingBundle(bundle, { ...resolveSubmitTransport(), projectId: requireValue('project'), activate: false })
    }
    return { output: values.output, metrics: report.telemetry.metrics.length, published: values.publish === true }
  }

  if (mode === 'platform-report') {
    const catalog = values.catalog ? checkedCatalog(await readTestingJson(values.catalog)) : undefined
    const context = await readContext()
    const summary = (await readTestingJson(requireValue('report'))) as PlatformAcceptanceSummary
    const upgrade = summary.upgradeMatrix === undefined ? undefined : upgradeOutcome(summary.upgradeMatrix, summary.upgradeEvidence)
    if (summary.cases.some(item => item.id === 'platform-upgrade-lab' && item.status === 'PASS') && upgrade?.status !== 'PASS') {
      throw new Error('Container upgrade PASS requires a complete passing matrix')
    }
    const bundle = platformAcceptanceTestingBundle(catalog, summary, context)
    if (values.output) {
      await writeTestingJson(values.output, bundle)
    }
    if (values.publish) {
      const transport = resolveSubmitTransport()
      const projectId = requireValue('project')
      await submitTestingBundle(bundle, {
        ...transport,
        projectId,
        activate: values.activate === true,
      })
      const root = resolve(values.root ?? process.cwd())
      const toCommit = values.to ?? context.target.revision
      let fromCommit = values.from
      let fromLabel = values['from-label']
      let targetVersion = values['target-version'] ?? context.targetVersion
      if (!fromCommit && values['auto-baseline'] && toCommit) {
        const remoteReleases = await fetchProjectTestingReleases({ ...transport, projectId, sourceId: context.sourceId, status: 'released' })
        const anchor = await resolveAutoBaseline({ root, toCommit, releases: remoteReleases })
        if (anchor) {
          fromCommit = anchor.fromCommit
          if (!fromLabel) fromLabel = anchor.fromLabel
          if (!targetVersion) targetVersion = anchor.targetVersion
        }
      }
      if (fromCommit && toCommit && targetVersion) {
        const runs = await fetchProjectTestingRuns({ ...transport, projectId, sourceId: context.sourceId })
        const computed = await computeReleaseReadinessForRange({
          root,
          sourceId: context.sourceId,
          fromCommit,
          toCommit,
          fromLabel,
          targetVersion,
          runs,
          noGraph: values['no-graph'] === true,
          repository: values.repository,
        })
        await submitTestingBundle(
          { schemaVersion: 2, runs: [], readiness: computed.readiness },
          { ...transport, projectId, activate: false },
        )
      }
    }
    if (upgrade) {
      await appendDfxResult(bundle, upgrade, values.output,
        values.publish ? { ...resolveSubmitTransport(), projectId: requireValue('project'), activate: false } : undefined)
    }
    return {
      ...(values.output ? { output: resolve(values.output) } : {}),
      runs: bundle.runs.length,
      published: values.publish === true,
    }
  }

  if (mode === 'dfx-report') {
    const kind = requireValue('kind')
    const reportPath = requireValue('report')
    const catalog = values.catalog ? checkedCatalog(await readTestingJson(values.catalog)) : undefined
    const context = await readContext()
    if (!values.output && !values['summary-output'] && !values.publish) {
      throw new Error('Specify at least one of --output, --summary-output, or --publish')
    }
    const meta: DfxReportMeta = {
      ...(values['run-id'] ? { runId: values['run-id'] } : {}),
      ...(values['job-id'] ? { jobId: values['job-id'] } : {}),
      ...(values.attempt !== undefined ? { attempt: parseIntegerOption(values.attempt, 'attempt', 1) } : {}),
      ...(values['started-at'] ? { startedAt: values['started-at'] } : {}),
      ...(values['finished-at'] ? { finishedAt: values['finished-at'] } : {}),
      ...(context.reportUrl ? { reportUrl: context.reportUrl } : {}),
    }
    let summary: PlatformAcceptanceSummary
    if (kind === 'client-performance') {
      summary = clientPerformanceSummary(await readTestingJson(reportPath) as ClientPerfReport, meta)
    } else if (kind === 'platform-performance') {
      const inputs = await loadPlatformPerformanceInputs(reportPath)
      summary = platformPerformanceSummary(inputs, {
        ...meta,
        ...(!meta.startedAt && !meta.finishedAt && !inputs.run?.startedAt && !inputs.run?.finishedAt && context.declaredAt
          ? { finishedAt: context.declaredAt }
          : {}),
      })
    } else if (kind === 'test-results') {
      const reports = await loadTestResultsInputs(reportPath)
      summary = testResultsSummary(reports, meta)
    } else if (kind === 'upgrade-lab') {
      summary = upgradeSummary(await readTestingJson(reportPath) as UpgradeLabReport, {
        ...meta,
        ...(!meta.startedAt && !meta.finishedAt && context.declaredAt ? { finishedAt: context.declaredAt } : {}),
      })
    } else if (kind === 'client-idle') {
      const rawIdle = await readTestingJson(reportPath) as Parameters<typeof idleSummary>[0]
      const base = idleSummary(rawIdle)
      summary = {
        ...base,
        ...(meta.runId ? { runId: meta.runId } : {}),
        ...(meta.jobId ? { jobId: meta.jobId } : {}),
        ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
        ...(meta.reportUrl ? { reportUrl: meta.reportUrl } : {}),
      }
    } else {
      throw new Error(`Unsupported --kind "${kind}"; expected one of: client-performance, platform-performance, test-results, upgrade-lab, client-idle`)
    }

    if (values['summary-output']) {
      await writeTestingJson(values['summary-output'], summary)
    }
    const dfxContext: ImportContext = {
      ...context,
      profile: 'dfx',
      ...(summary.startedAt || !summary.finishedAt ? {} : { declaredAt: undefined }),
    }
    const bundle = platformAcceptanceTestingBundle(catalog, summary, dfxContext)
    if (values.output) {
      await writeTestingJson(values.output, bundle)
    }
    if (values.publish) {
      await submitTestingBundle(bundle, {
        ...resolveSubmitTransport(),
        projectId: requireValue('project'),
        activate: values.activate === true,
      })
    }
    return {
      kind,
      cases: summary.cases.map(c => ({ id: c.id, status: c.status, metrics: c.dfxMetrics?.length ?? 0 })),
      runs: bundle.runs.length,
      published: values.publish === true,
      ...(values.output ? { output: resolve(values.output) } : {}),
      ...(values['summary-output'] ? { summaryOutput: resolve(values['summary-output']) } : {}),
    }
  }

  if (mode === 'releases') {
    const root = resolve(values.root ?? process.cwd())
    const runs = values['runs-file'] ? (await readTestingJson(values['runs-file']) as RepositoryRunReference[]) : []
    const limit = values.limit !== undefined ? parseIntegerOption(values.limit, 'limit', 1) : 15
    const readinessCount = values['readiness-count'] !== undefined
      ? parseIntegerOption(values['readiness-count'], 'readiness-count', 0)
      : 4
    const exported = await exportRepositoryReleases({
      root,
      sourceId: values.source ?? config?.sourceId ?? 'repository',
      repository: requireValue('repository'),
      limit,
      readinessCount,
      includeHeadCandidate: values['no-head-candidate'] !== true,
      runs,
      noGraph: values['no-graph'] === true,
    })
    if (values.output) await writeTestingJson(values.output, exported)
    if (values['bundle-output']) {
      const bundle: TestingBundle = {
        schemaVersion: 2,
        runs: [],
        ...(exported.readinessList.length ? { readinessList: exported.readinessList } : {}),
        releases: exported.releases,
      }
      await writeTestingJson(values['bundle-output'], bundle)
    }
    return {
      releases: exported.releases.length,
      readiness: exported.readinessList.length,
      versions: exported.releases.map(r => `${r.targetVersion} (${r.currentStage}/${r.status})`),
    }
  }

  const catalog = values.catalog ? checkedCatalog(await readTestingJson(values.catalog)) : undefined
  const context = await readContext()
  const business = mode === 'e2e' ? await readTestingJson(requireValue('report')) as BusinessSummary : undefined
  const bundle =
    mode === 'ci'
      ? ciTestingBundle(checkedCatalog(catalog), (await readTestingJson(requireValue('plan'))) as CiPlan, (await readTestingJson(requireValue('report'))) as CiGate, context)
      : mode === 'codex-e2e'
        ? codexE2eTestingBundle(catalog, (await readTestingJson(requireValue('report'))) as CodexRunnerSummary, context)
        : businessE2eTestingBundle(catalog, business!, context)
  await writeTestingJson(requireValue('output'), bundle)
  const performance = business?.tracks?.performance
  if (performance) await appendDfxResult(bundle, launchOutcome(performance), values.output)
  return { output: resolve(requireValue('output')), runs: bundle.runs.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  testingProducerCli(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    })
}
