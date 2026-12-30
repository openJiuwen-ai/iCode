// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { originalMainDeployment, resolveMainEvidenceRepository, resultDigest, type OriginalMainDeployment } from './main-recovery-evidence.js'
import { assertProductReleases, type ProductReleases } from '../../../../engineering/release/contracts/product-release.js'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readActionsCollection } from '../../../../engineering/release/src/actions-evidence.js'
import { checkedServerReleases, serverReleaseSelectionId } from '../../../../engineering/release/src/server-release-selection.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { mainTaskJournal } from './main-task-journal.js'

type Journal = Awaited<ReturnType<typeof mainTaskJournal>>
export interface MainRunSource {
  original?: OriginalMainDeployment
  run: { id: number; run_attempt: number; head_sha: string; repository: { full_name: string }; path: string; head_branch: string; event: string; status: string; conclusion: string | null }
  jobs: Array<{ name: string; status: string; conclusion: string | null }>
  artifacts: Array<{ id: number; name: string; expired: boolean; workflow_run: { id: number; head_sha: string } }>
}
export interface MainRunEvidenceOptions {
  allowInProgressRun?: boolean
  repository?: string
}
export interface MainRunEvidence {
  source: MainRunSource
  products: ProductReleases
  releases: ReleaseManifest[]
  server: { products?: ProductReleases; selectionId: string; ready: boolean; serverReady: boolean; publicIngressReady: boolean }
  client: { products?: ProductReleases; productVersion?: { releaseId?: string; status: string }; selectionId: string; deploymentId: string; origin: string; nodeId: string; status: string; outcome: string }
  business: { products?: ProductReleases; selectionId: string; deploymentId: string; nodeId: string; status: string; operations: unknown[]; evidenceSha256: string }
  files: Array<{ artifactId: number; name: string; sha256: string }>
}
const groups = ['main-server-deployment', 'main-client-validation', 'main-business-validation'] as const

export function assertMainRunSource(source: MainRunSource, runId: number, options?: MainRunEvidenceOptions) {
  const expectedRepository = resolveMainEvidenceRepository(options?.repository)
  const { run, jobs, artifacts } = source
  const recovery = source.original
  const completedEligible = run.status === 'completed' && (run.conclusion === 'success'
    || !recovery && run.conclusion === 'failure'
      && jobs.some(job => job.name === 'push-clients' && job.status === 'completed' && job.conclusion === 'failure')
      && jobs.every(job => ['success', 'skipped'].includes(job.conclusion ?? '') || job.name === 'push-clients' && job.status === 'completed' && job.conclusion === 'failure'))
  const inProgressEligible = Boolean(options?.allowInProgressRun && !recovery && run.status === 'in_progress' && (run.conclusion === null || run.conclusion === undefined))
  if ((recovery ? recovery.runId !== runId || !Number.isSafeInteger(recovery.attempt) || recovery.attempt < 1 || !Number.isSafeInteger(recovery.jobId) || recovery.jobId < 1
      || !/^[a-f0-9]{64}$/.test(recovery.deploymentId) || !/^[a-f0-9]{40}$/.test(recovery.sourceCommit) || !/^[a-f0-9]{64}$/.test(recovery.selectionId) || !/^[a-f0-9]{64}$/.test(recovery.serverResultSha256) : run.id !== runId) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !/^[a-f0-9]{40}$/.test(run.head_sha)
    || run.repository.full_name !== expectedRepository || run.path !== '.github/workflows/deploy-main.yml' || run.head_branch !== 'main'
    || run.event !== 'workflow_dispatch' || !(completedEligible || inProgressEligible)) throw new Error('ordinary push requires a successful original archived MAIN run')
  for (const name of recovery ? ['recover'] : ['deploy-archived', 'client-validation', 'business-validation']) {
    const matches = jobs.filter(job => job.name === name)
    if (matches.length !== 1 || matches[0]!.status !== 'completed' || matches[0]!.conclusion !== 'success') throw new Error(`original MAIN job has not passed: ${name}`)
  }
  for (const group of groups) {
    const matches = artifacts.filter(item => item.name === `${group}-${run.id}-${run.run_attempt}`)
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0]!.id) || matches[0]!.id < 1 || matches[0]!.expired
      || matches[0]!.workflow_run.id !== run.id || matches[0]!.workflow_run.head_sha !== run.head_sha) throw new Error(`original MAIN artifact is missing, expired or ambiguous: ${group}`)
  }
}

export function assertMainRunEvidence(evidence: MainRunEvidence, runId: number, options?: MainRunEvidenceOptions) {
  assertMainRunSource(evidence.source, runId, options)
  const releases = checkedServerReleases(evidence.releases), selectionId = serverReleaseSelectionId(releases)
  assertProductReleases(evidence.products, releases)
  const { server, client, business } = evidence
  if (evidence.source.original && (client.deploymentId !== evidence.source.original.deploymentId || resultDigest(server) !== evidence.source.original.serverResultSha256 || server.selectionId !== evidence.source.original.selectionId)) throw new Error('recovered server evidence differs from original successful job')
  for (const role of ['client', 'server'] as const) if (evidence.products[role]) {
    if ([server, client, business].some(result => result.products?.[role]?.id !== evidence.products[role]!.id)
      || role === 'client' && (client.productVersion?.releaseId !== evidence.products.client!.id || client.productVersion.status !== 'verified')) throw new Error('original MAIN application identities differ from frozen products')
  }
  if (releases.some(item => item.version.includes('-')) || !releases.some(item => item.componentId === 'client-core')
    || server.selectionId !== selectionId || server.ready !== true || server.serverReady !== true || server.publicIngressReady !== true
    || client.selectionId !== selectionId || business.selectionId !== selectionId || client.status !== 'verified' || business.status !== 'verified'
    || !['completed', 'already-target'].includes(client.outcome) || !/^[a-f0-9]{64}$/.test(client.deploymentId)
    || client.deploymentId !== business.deploymentId || !client.nodeId || client.nodeId !== business.nodeId
    || !Array.isArray(business.operations) || !business.operations.length || !/^[a-f0-9]{64}$/.test(business.evidenceSha256)) throw new Error('original MAIN results do not prove the same verified selection, deployment and dedicated device')
  return { selectionId, deploymentId: client.deploymentId, nodeId: client.nodeId, origin: client.origin }
}

export async function retainMainRunEvidence(runId: number, journal: Journal, io?: {
  gh: (args: string[]) => string
  download: (id: number, directory: string) => Promise<Map<string, Buffer>>
}, recovery?: { runId: number; originalAttempt: number }, options?: MainRunEvidenceOptions): Promise<MainRunEvidence> {
  const targetRepository = resolveMainEvidenceRepository(options?.repository)
  const resolvedOptions: MainRunEvidenceOptions = { ...options, repository: targetRepository }
  const endpoint = (targetRunId: number) => `repos/${targetRepository}/actions/runs/${targetRunId}`
  const resolvedIo = io ?? {
    gh: (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }),
    download: async (id: number, directory: string) => {
      const zip = join(directory, 'artifact.zip')
      await writeFile(zip, execFileSync('gh', ['api', `repos/${targetRepository}/actions/artifacts/${id}/zip`], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }))
      const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n')
      return new Map(names.map(name => [name, execFileSync('unzip', ['-p', zip, name], { maxBuffer: 8 * 1024 * 1024 })]))
    },
  }
  const refreshInProgressSource = (pinned: MainRunSource): MainRunSource => {
    const attempt = pinned.run.run_attempt
    const run = JSON.parse(resolvedIo.gh(['api', `${endpoint(runId)}/attempts/${attempt}`])) as MainRunSource['run']
    const jobs = readActionsCollection<MainRunSource['jobs'][number]>(resolvedIo.gh, `${endpoint(runId)}/attempts/${attempt}/jobs?per_page=100`, 'jobs')
    const refreshed: MainRunSource = { run, jobs, artifacts: pinned.artifacts }
    assertMainRunSource(refreshed, runId, resolvedOptions)
    return refreshed
  }
  const retained = await journal.read<MainRunEvidence>('evidence')
  if (retained !== undefined) {
    if (recovery && (retained.source.run.id !== recovery.runId || retained.source.original?.attempt !== recovery.originalAttempt)) throw new Error('retained recovery identity differs')
    if (!resolvedOptions.allowInProgressRun && !recovery && retained.source.run.status === 'in_progress') {
      const refreshedSource = refreshInProgressSource(retained.source)
      const upgraded = { ...retained, source: refreshedSource }
      assertMainRunEvidence(upgraded, runId, resolvedOptions)
      await journal.save('source', refreshedSource)
      await journal.save('evidence', upgraded)
      return upgraded
    }
    assertMainRunEvidence(retained, runId, resolvedOptions); return retained
  }
  let source = await journal.read<MainRunSource>('source')
  if (source === undefined) {
    const run = JSON.parse(resolvedIo.gh(['api', endpoint(recovery?.runId ?? runId)])) as MainRunSource['run']
    const jobs = readActionsCollection<MainRunSource['jobs'][number]>(resolvedIo.gh, `${endpoint(run.id)}/attempts/${run.run_attempt}/jobs?per_page=100`, 'jobs')
    const artifacts = readActionsCollection<MainRunSource['artifacts'][number]>(resolvedIo.gh, `${endpoint(run.id)}/artifacts?per_page=100`, 'artifacts')
    source = { ...(recovery ? { original: originalMainDeployment(runId, recovery.originalAttempt, resolvedIo.gh, targetRepository) } : {}), run, jobs, artifacts: artifacts.filter(item => groups.some(group => item.name === `${group}-${run.id}-${run.run_attempt}`)) }
    assertMainRunSource(source, runId, resolvedOptions)
    await journal.save('source', source)
  } else if (!resolvedOptions.allowInProgressRun && !recovery && source.run.status === 'in_progress') {
    source = refreshInProgressSource(source)
    await journal.save('source', source)
  }
  if (recovery && (source.run.id !== recovery.runId || source.original?.attempt !== recovery.originalAttempt)) throw new Error('original pinned recovery source differs')
  assertMainRunSource(source, runId, resolvedOptions)
  const scratch = await mkdtemp(join(tmpdir(), 'teams-main-clients-'))
  try {
    const files: MainRunEvidence['files'] = []
    const contents: Record<string, unknown> = {}
    for (const group of groups) {
      const artifact = source.artifacts.find(item => item.name === `${group}-${source.run.id}-${source.run.run_attempt}`)!
      const downloaded = await resolvedIo.download(artifact.id, scratch)
      const expected = group === 'main-server-deployment' ? ['environment.yaml.releases.json', 'environment.yaml.releases.json.products.json', 'verify/result.json', ...(source.original ? ['validation-recovery.json'] : [])] : ['result.json']
      if (downloaded.size !== expected.length || expected.some(name => !downloaded.has(name))) throw new Error(`unexpected original MAIN artifact contents: ${group}`)
      for (const name of expected) {
        const bytes = downloaded.get(name)!
        files.push({ artifactId: artifact.id, name, sha256: createHash('sha256').update(bytes).digest('hex') })
        contents[`${group}/${name}`] = JSON.parse(bytes.toString())
      }
    }
    if (source.original && JSON.stringify(contents['main-server-deployment/validation-recovery.json']) !== JSON.stringify(source.original)) throw new Error('recovery artifact belongs to another original deployment')
    const evidence = { source, files, products: contents['main-server-deployment/environment.yaml.releases.json.products.json'], releases: contents['main-server-deployment/environment.yaml.releases.json'], server: contents['main-server-deployment/verify/result.json'],
      client: contents['main-client-validation/result.json'], business: contents['main-business-validation/result.json'] } as MainRunEvidence
    assertMainRunEvidence(evidence, runId, resolvedOptions)
    await journal.save('evidence', evidence)
    return evidence
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
