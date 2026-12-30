// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ProductionConfirmation } from '../../../release/contracts/production-confirmation.js'
import { sourceComponentIds, sourceInputs } from '../../../release/incremental-plan.js'
import { checkedProductionArchive, checkedProductionConfirmation, readProductionConfirmation } from '../../../release/src/production-archive.js'

const execute = promisify(execFile)
const sha40 = /^[a-f0-9]{40}$/
const confirmationTitlePattern = /^Deploy (?:PROD|confirmed production) (https:\/\/\S+\/[a-f0-9]{64}\/confirmation\.json)$/
export const productionDeployWorkflowFiles = ['deploy-prod.yml', 'deploy-production.yml'] as const
const confirmedMainWorkflowPaths = new Set(['.github/workflows/deploy-main.yml', '.github/workflows/main-integration.yml'])

export interface WorkflowRunSummary {
  id?: number
  display_title?: string
  repository?: { full_name?: string }
  path?: string
  head_branch?: string
  event?: string
  status?: string
  conclusion?: string | null
  head_sha?: string
}

export interface ComponentInputSummary {
  changedCount: number
  retiredCount: number
  reusedCount: number
}

export interface UpgradeAcceptanceResolutionInput {
  baselineCommit: string
  targetCommit: string
  scheduled?: boolean
  lastScheduledCommit?: string
  inputSummary: ComponentInputSummary
  confirmationId?: string
  mainRunId?: number
}

export type UpgradeAcceptanceResolution =
  | {
      skip: true
      reason: 'target-equals-prod' | 'no-new-main-commits' | 'no-product-input-changes'
      baselineCommit: string
      targetCommit: string
      candidatePublications: ''
      allowFullRebuild: false
      mode: 'skipped'
    }
  | {
      skip: false
      mode: 'isolated-source-release'
      baselineCommit: string
      targetCommit: string
      candidatePublications: ''
      allowFullRebuild: boolean
      confirmationId?: string
      mainRunId?: number
    }

function checkCommit(value: string, label: string): string {
  if (!sha40.test(value)) throw new Error(`${label} must be a lowercase 40-character commit SHA`)
  return value
}

export function verifyConfirmedMainRun(confirmation: ProductionConfirmation, run: WorkflowRunSummary, repository: string, expectedMainRunId?: number): string {
  checkedProductionConfirmation(confirmation)
  if (expectedMainRunId !== undefined && confirmation.main.runId !== expectedMainRunId) throw new Error(`deployment requested MAIN run ${expectedMainRunId}, confirmation names ${confirmation.main.runId}`)
  if (run.id !== confirmation.main.runId
    || run.repository?.full_name !== repository
    || !confirmedMainWorkflowPaths.has(run.path ?? '')
    || run.head_branch !== 'main'
    || run.status !== 'completed'
    || run.conclusion !== 'success') {
    throw new Error(`confirmed MAIN run ${confirmation.main.runId} is not a completed successful deploy-main.yml or main-integration.yml run on ${repository}`)
  }
  const headSha = checkCommit(run.head_sha ?? '', 'confirmed MAIN head_sha')
  for (const combination of Object.values(confirmation.catalog.combinations)) {
    if (combination.source.commit !== headSha) {
      throw new Error(`production confirmation combination ${combination.id} source differs from confirmed MAIN run ${headSha}`)
    }
  }
  return headSha
}

export function summarizeComponentInputChanges(
  baselineInputs: Record<string, { sha256: string } | null>,
  targetInputs: Record<string, { sha256: string } | null>,
  baselineIds: readonly string[],
  targetIds: readonly string[],
): ComponentInputSummary {
  const added = targetIds.filter(id => !baselineIds.includes(id))
  const retired = baselineIds.filter(id => !targetIds.includes(id))
  const shared = targetIds.filter(id => baselineIds.includes(id))
  let changedShared = 0
  let reusedShared = 0
  for (const id of shared) {
    const targetSha = targetInputs[id]?.sha256
    if (!targetSha) throw new Error(`missing target build input digest for ${id}`)
    const baselineSha = baselineInputs[id]?.sha256
    if (baselineSha && baselineSha === targetSha) reusedShared++
    else changedShared++
  }
  const assemblyChanged = ['bootstrap', 'server-install'].some(id => targetInputs[id]?.sha256 !== baselineInputs[id]?.sha256)
  return {
    changedCount: added.length + changedShared + (assemblyChanged ? 1 : 0),
    retiredCount: retired.length,
    reusedCount: reusedShared,
  }
}

export function resolveUpgradeAcceptancePlan(input: UpgradeAcceptanceResolutionInput): UpgradeAcceptanceResolution {
  const baselineCommit = checkCommit(input.baselineCommit, 'baselineCommit')
  const targetCommit = checkCommit(input.targetCommit, 'targetCommit')
  if (baselineCommit === targetCommit) {
    return { skip: true, reason: 'target-equals-prod', baselineCommit, targetCommit, candidatePublications: '', allowFullRebuild: false, mode: 'skipped' }
  }
  if (input.scheduled && input.lastScheduledCommit) {
    const previousScheduled = checkCommit(input.lastScheduledCommit, 'lastScheduledCommit')
    if (previousScheduled === targetCommit) {
      return { skip: true, reason: 'no-new-main-commits', baselineCommit, targetCommit, candidatePublications: '', allowFullRebuild: false, mode: 'skipped' }
    }
  }
  if (input.inputSummary.changedCount === 0 && input.inputSummary.retiredCount === 0) {
    return { skip: true, reason: 'no-product-input-changes', baselineCommit, targetCommit, candidatePublications: '', allowFullRebuild: false, mode: 'skipped' }
  }
  return {
    skip: false,
    mode: 'isolated-source-release',
    baselineCommit,
    targetCommit,
    candidatePublications: '',
    allowFullRebuild: input.inputSummary.reusedCount === 0,
    ...(input.confirmationId ? { confirmationId: input.confirmationId } : {}),
    ...(input.mainRunId ? { mainRunId: input.mainRunId } : {}),
  }
}

async function ghApiJson<T>(endpoint: string): Promise<T> {
  const { stdout } = await execute('gh', ['api', endpoint], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60_000 })
  return JSON.parse(stdout) as T
}

interface ProductionLists {
  workflow_runs: (WorkflowRunSummary & { id: number; run_attempt: number; updated_at: string })[]
  jobs: { name: string; run_id: number; run_attempt: number; status: string; conclusion: string | null; completed_at: string }[]
  artifacts: { id: number; name: string; expired: boolean; workflow_run?: { id: number } }[]
}
type ProductionQuery = (endpoint: string) => Promise<Partial<ProductionLists> & { total_count: number }>
type SyncRecord = { confirmationId: string; confirmationUrl: string; synchronized: boolean }

async function productionList<K extends keyof ProductionLists>(query: ProductionQuery, key: K, endpoint: string) {
  const items: ProductionLists[K][number][] = []
  for (let page = 1; ; page++) {
    const response = await query(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    const rows = response[key]
    if (!Array.isArray(rows) || !Number.isSafeInteger(response.total_count) || response.total_count < 0
      || items.length + rows.length > response.total_count || (!rows.length && items.length !== response.total_count)) {
      throw new Error(`invalid GitHub ${key} response for ${endpoint}`)
    }
    items.push(...rows)
    if (items.length === response.total_count) return items
  }
}

async function readSyncRecord(repository: string, artifactId: number): Promise<SyncRecord> {
  const scratch = await mkdtemp(join(tmpdir(), 'prod-confirmation-'))
  try {
    const zip = join(scratch, 'confirmation.zip')
    await writeFile(zip, execFileSync('gh', ['api', `repos/${repository}/actions/artifacts/${artifactId}/zip`], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }))
    return JSON.parse(execFileSync('unzip', ['-p', zip, 'production-confirmation.json'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })) as SyncRecord
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function resolveActiveProductionDeployment(
  repository: string, query: ProductionQuery = ghApiJson, readRecord = readSyncRecord,
): Promise<{ confirmationUrl: string; mainRunId?: number; deploymentRunId: number }> {
  const actions = `repos/${repository}/actions`
  for (const file of productionDeployWorkflowFiles) {
    const runs = await productionList(query, 'workflow_runs', `${actions}/workflows/${file}/runs?branch=main&event=workflow_dispatch`)
    const candidates = runs.filter(run => run.head_branch === 'main' && run.event === 'workflow_dispatch')
    for (const run of candidates) {
      if (run.repository?.full_name !== repository || run.path !== `.github/workflows/${file}`
        || !Number.isSafeInteger(run.id) || run.id <= 0 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0
        || !Number.isFinite(Date.parse(run.updated_at))) throw new Error(`invalid production deployment run ${run.id}`)
    }
    let latest: { run: typeof candidates[number]; completed: number } | undefined
    for (const run of candidates.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))) {
      if (latest && Date.parse(run.updated_at) < latest.completed) break
      const jobs = await productionList(query, 'jobs', `${actions}/runs/${run.id}/attempts/${run.run_attempt}/jobs`)
      const servers = jobs.filter(job => job.name === 'server')
      const server = servers[0]
      if (servers.length !== 1 || !server || server.run_id !== run.id || server.run_attempt !== run.run_attempt
        || server.status !== 'completed' || !server.conclusion) throw new Error(`missing, ambiguous or incomplete server job for deployment ${run.id}`)
      if (server.conclusion !== 'success') continue
      const completed = Date.parse(server.completed_at)
      if (!Number.isFinite(completed)) throw new Error(`missing server completion time for deployment ${run.id}`)
      if (latest?.completed === completed) throw new Error('ambiguous latest production server deployment')
      if (!latest || completed > latest.completed) latest = { run, completed }
    }
    if (!latest) continue
    const { run } = latest
    const direct = confirmationTitlePattern.exec(run.display_title ?? '')
    if (direct) return { confirmationUrl: checkedProductionArchive(direct[1]!), deploymentRunId: run.id }
    const mainRunId = Number(/^Deploy PROD main ([1-9]\d*)$/.exec(run.display_title ?? '')?.[1])
    if (!Number.isSafeInteger(mainRunId)) throw new Error(`missing MAIN identity for deployment ${run.id}`)
    const artifacts = await productionList(query, 'artifacts', `${actions}/runs/${run.id}/artifacts`)
    const records = artifacts.filter(item => item.name === `production-confirmation-${run.id}`)
    const artifact = records[0]
    if (records.length !== 1 || !artifact || artifact.expired !== false || !Number.isSafeInteger(artifact.id)
      || artifact.id <= 0 || artifact.workflow_run?.id !== run.id) throw new Error(`missing, expired or ambiguous production confirmation for deployment ${run.id}`)
    const record = await readRecord(repository, artifact.id)
    const confirmationUrl = checkedProductionArchive(record.confirmationUrl)
    if (record.synchronized !== true || !/^[a-f0-9]{64}$/.test(record.confirmationId)
      || !confirmationUrl.endsWith(`/${record.confirmationId}/confirmation.json`)) throw new Error(`invalid production confirmation record for deployment ${run.id}`)
    return { confirmationUrl, mainRunId, deploymentRunId: run.id }
  }
  throw new Error('no successful production server deployment found on main')
}

async function runCli(argv: string[]) {
  const args = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index], value = argv[index + 1]
    if (!flag?.startsWith('--') || value === undefined) {
      throw new Error('usage: resolve-upgrade-acceptance --repository OWNER/REPO --target SHA [--baseline SHA] [--scheduled true|false] [--last-scheduled SHA]')
    }
    args.set(flag.slice(2), value)
  }
  const repository = args.get('repository') ?? process.env.GITHUB_REPOSITORY
  const targetCommit = args.get('target')
  if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !targetCommit) {
    throw new Error('--repository and --target are required')
  }
  const scheduled = args.get('scheduled') === 'true'
  let lastScheduledCommit = args.get('last-scheduled')
  if (scheduled && !lastScheduledCommit) {
    const runs = await ghApiJson<{ workflow_runs?: WorkflowRunSummary[] }>(
      `repos/${repository}/actions/workflows/daily-upgrade-acceptance.yml/runs?event=schedule&status=success&per_page=1`,
    )
    if (!Array.isArray(runs.workflow_runs)) throw new Error('invalid GitHub workflow_runs response for daily-upgrade-acceptance.yml')
    lastScheduledCommit = runs.workflow_runs[0]?.head_sha
  }

  let baselineCommit: string
  let confirmationId: string | undefined
  let mainRunId: number | undefined
  if (args.get('baseline')) {
    baselineCommit = checkCommit(args.get('baseline')!, 'baselineCommit')
  } else {
    const deployment = await resolveActiveProductionDeployment(repository)
    const confirmation = await readProductionConfirmation(deployment.confirmationUrl)
    const mainRun = await ghApiJson<WorkflowRunSummary>(`repos/${repository}/actions/runs/${confirmation.main.runId}`)
    baselineCommit = verifyConfirmedMainRun(confirmation, mainRun, repository, deployment.mainRunId)
    console.error(`PROD server deployment ${deployment.deploymentRunId} confirmed MAIN ${confirmation.main.runId}`)
    confirmationId = confirmation.id
    mainRunId = confirmation.main.runId
  }

  const targetSha = checkCommit(targetCommit, 'targetCommit')
  let inputSummary: ComponentInputSummary = { changedCount: 0, retiredCount: 0, reusedCount: 0 }
  const skipEarly = baselineCommit === targetSha || (scheduled && Boolean(lastScheduledCommit) && checkCommit(lastScheduledCommit!, 'lastScheduledCommit') === targetSha)
  if (!skipEarly) {
    const baselineIds = sourceComponentIds(baselineCommit)
    const targetIds = sourceComponentIds(targetSha)
    const [baselineInputs, targetInputs] = await Promise.all([
      sourceInputs(baselineCommit, [...baselineIds, 'bootstrap', 'server-install'], true),
      sourceInputs(targetSha, [...targetIds, 'bootstrap', 'server-install'], false),
    ])
    inputSummary = summarizeComponentInputChanges(baselineInputs, targetInputs, baselineIds, targetIds)
  }

  const resolution = resolveUpgradeAcceptancePlan({
    baselineCommit,
    targetCommit: targetSha,
    scheduled,
    ...(lastScheduledCommit ? { lastScheduledCommit } : {}),
    inputSummary,
    ...(confirmationId ? { confirmationId } : {}),
    ...(mainRunId ? { mainRunId } : {}),
  })
  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `skip=${String(resolution.skip)}`,
      `mode=${resolution.mode}`,
      `baseline_commit=${resolution.baselineCommit}`,
      `target_commit=${resolution.targetCommit}`,
      `candidate_publications=${resolution.candidatePublications}`,
      `allow_full_rebuild=${String(resolution.allowFullRebuild)}`,
      ...('reason' in resolution ? [`reason=${resolution.reason}`] : []),
    ]
    await appendFile(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n')
  }
  console.log(JSON.stringify(resolution))
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  await runCli(process.argv.slice(2))
}
