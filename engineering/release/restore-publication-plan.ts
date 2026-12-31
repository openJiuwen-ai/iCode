// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository as repository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { publicationTestExecutor } from './publication-environment.js'
import { checkedPublicationTestExecutor, type PublicationTestExecutor } from './registry/plugins/verdaccio-teams-publish-guard/publication-test-executor.cjs'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { readActionsCollection } from './src/actions-evidence.js'
import { parseReleaseRequest, type ReleaseRequest } from './src/release-request.js'
import { publicationOperationKey, type IncrementalPlan } from './incremental-plan.js'

interface PublicationRun { id: number; repository?: { full_name: string }; path: string; head_branch: string; event: string; head_sha: string }
interface PlanArtifact { id: number; name: string; expired: boolean; workflow_run?: { id: number; head_sha: string } }
export function assertOriginalPublicationRun(run: PublicationRun, runId: number, testExecutor?: PublicationTestExecutor): void {
  if (testExecutor) checkedPublicationTestExecutor(testExecutor)
  if (!Number.isSafeInteger(runId) || runId < 1 || run.id !== runId || !publicationEnabled || run.repository?.full_name !== repository
    || run.path !== '.github/workflows/publish-release.yml' || run.head_branch !== (testExecutor ? testExecutor.ref.slice('refs/heads/'.length) : 'main') || run.event !== 'workflow_dispatch'
    || !/^[a-f0-9]{40}$/.test(run.head_sha) || testExecutor && run.head_sha !== testExecutor.sha) throw new Error('original publication plan requires the original trusted workflow')
}
function selectOriginalArtifact(run: PublicationRun, artifacts: PlanArtifact[], runId: number, prefix: string, testExecutor?: PublicationTestExecutor): PlanArtifact {
  assertOriginalPublicationRun(run, runId, testExecutor)
  const matches = artifacts.filter(item => new RegExp(`^${prefix}-${runId}-[1-9]\\d*$`).test(item.name))
    .sort((a, b) => Number(a.name.split('-').at(-1)) - Number(b.name.split('-').at(-1)))
  const first = matches[0]
  if (!first || first.expired || !Number.isSafeInteger(first.id) || first.id < 1 || first.workflow_run?.id !== runId
    || first.workflow_run.head_sha !== run.head_sha || matches.filter(item => item.name === first.name).length !== 1) {
    throw new Error('original publication plan or native archive is missing, expired or ambiguous; retry cannot allocate a replacement plan or build')
  }
  return first
}
export function selectOriginalReceiptArtifact(run: PublicationRun, artifacts: PlanArtifact[], runId: number, testExecutor?: PublicationTestExecutor): PlanArtifact {
  return selectOriginalArtifact(run, artifacts, runId, 'release-result', testExecutor)
}

export function selectOriginalPlanArtifact(run: PublicationRun, artifacts: PlanArtifact[], runId: number, testExecutor?: PublicationTestExecutor): PlanArtifact {
  return selectOriginalArtifact(run, artifacts, runId, 'release-plan', testExecutor)
}
export function selectOriginalNativeArtifact(run: PublicationRun, artifacts: PlanArtifact[], runId: number, architecture: 'x64' | 'arm64', testExecutor?: PublicationTestExecutor): PlanArtifact {
  if (!['x64', 'arm64'].includes(architecture)) throw new Error('invalid native artifact architecture')
  return selectOriginalArtifact(run, artifacts, runId, `native-inputs-${architecture}`, testExecutor)
}
export function originalPublicationExecutor(run: PublicationRun, runId: number, test = Boolean(publicationTestExecutor())) {
  const executor = test ? checkedPublicationTestExecutor({ ref: `refs/heads/${run.head_branch}`, sha: run.head_sha }) : undefined
  assertOriginalPublicationRun(run, runId, executor)
  return executor
}
function originalPublicationArtifacts(runId: number, expectedExecutor?: PublicationTestExecutor) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('positive original publication run required')
  const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
  const run = JSON.parse(gh(['api', `repos/${repository}/actions/runs/${runId}`])) as PublicationRun
  const testExecutor = expectedExecutor ?? originalPublicationExecutor(run, runId)
  const artifacts = readActionsCollection<PlanArtifact>(gh, `repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`, 'artifacts')
  selectOriginalPlanArtifact(run, artifacts, runId, testExecutor)
  if (!testExecutor) execFileSync('git', ['merge-base', '--is-ancestor', run.head_sha, 'origin/main'], { timeout: 30_000 })
  return { run, artifacts, testExecutor }
}

export function assertOriginalPlanIdentity(bytes: Buffer, sourceCommit: string, request: ReleaseRequest): IncrementalPlan {
  if (bytes.length > 8 * 1024 * 1024) throw new Error('original publication plan exceeds archive budget')
  const plan = JSON.parse(bytes.toString('utf8')) as IncrementalPlan
  if (plan.schemaVersion !== 1 || plan.sourceCommit !== sourceCommit || !/^[a-f0-9]{40}$/.test(sourceCommit)
    || !isDeepStrictEqual(plan.request, request) || plan.operationKey !== publicationOperationKey(request, sourceCommit)
    || !Array.isArray(plan.new) || !Array.isArray(plan.reuse)) throw new Error('original publication plan differs from the requested source or selection')
  return plan
}

export async function restorePublicationPlan(runId: number, output: string, sourceCommit: string, request: ReleaseRequest, expectedExecutor?: PublicationTestExecutor) {
  if ((expectedExecutor || publicationTestExecutor()) && request.channel !== 'test') throw new Error('TEST executor cannot restore a production publication')
  const { run, artifacts, testExecutor } = originalPublicationArtifacts(runId, expectedExecutor)
  const artifact = selectOriginalPlanArtifact(run, artifacts, runId, testExecutor)
  const root = await mkdtemp(join(tmpdir(), 'teams-original-publication-plan-'))
  try {
    const zip = join(root, 'plan.zip'), handle = await open(zip, 'wx', 0o600)
    try { await handle.writeFile(execFileSync('gh', ['api', `repos/${repository}/actions/artifacts/${artifact.id}/zip`],
      { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })) } finally { await handle.close() }
    if (execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim() !== 'release-plan.json') throw new Error('original plan archive has unexpected files')
    const bytes = execFileSync('unzip', ['-p', zip, 'release-plan.json'], { maxBuffer: 8 * 1024 * 1024 })
    assertOriginalPlanIdentity(bytes, sourceCommit, request)
    try { await readFile(output); throw new Error('publication plan output already exists') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const temporary = `${output}.${randomUUID()}.pending`, file = await open(temporary, 'wx', 0o600)
    try {
      try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
      await rename(temporary, output)
      const parent = await open(dirname(output), 'r')
      try { await parent.sync() } finally { await parent.close() }
    } finally { await rm(temporary, { force: true }) }
    return { runId, artifactId: artifact.id, name: artifact.name }
  } finally { await rm(root, { recursive: true, force: true }) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runId, output, sourceCommit, ...args] = process.argv.slice(2)
  if (runId === '--native') {
    const originalRun = Number(output), server = sourceCommit === 'true'
    if (!['true', 'false'].includes(sourceCommit ?? '') || args.length || !process.env.GITHUB_OUTPUT) throw new Error('usage: restore-publication-plan --native ORIGINAL_RUN true|false')
    const { run, artifacts, testExecutor } = originalPublicationArtifacts(originalRun)
    const rows = [`run_id=${originalRun}`]
    for (const architecture of server ? ['x64', 'arm64'] as const : ['x64'] as const) {
      const artifact = selectOriginalNativeArtifact(run, artifacts, originalRun, architecture, testExecutor)
      rows.push(`${architecture}_artifact=${artifact.name}`, `${architecture}_id=${artifact.id}`)
    }
    await appendFile(process.env.GITHUB_OUTPUT, rows.join('\n') + '\n')
  } else {
    if (!runId || !output || !sourceCommit) throw new Error('usage: restore-publication-plan ORIGINAL_RUN OUTPUT SOURCE_COMMIT --ref REF --channel CHANNEL --scope SCOPE')
    console.log(JSON.stringify(await restorePublicationPlan(Number(runId), output, sourceCommit, parseReleaseRequest(args))))
  }
}
