// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository as repository } from '../registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from './releases.js'
import type { ActionsEvidenceReference } from '../contracts/environment-releases.js'

export const MAIN_INTEGRATION_CHECK_GATE = 'checks / Manual validation'
const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
export function readActionsCollection<T>(request: (args: string[]) => string, endpoint: string, collection: 'jobs' | 'artifacts'): T[] {
  const pages: unknown = JSON.parse(request(['api', endpoint, '--paginate', '--slurp']))
  if (!Array.isArray(pages) || pages.some(page => !page || typeof page !== 'object' || !Array.isArray(page[collection]))) throw new Error('GitHub Actions response has an invalid paginated collection')
  return pages.flatMap(page => page[collection]) as T[]
}
export function assertEvidenceRun(run: any, expected: { runId: number; attempt: number; workflow: string; sourceCommit?: string }, jobs: any[]) {
  if (run.id !== expected.runId || run.run_attempt !== expected.attempt || !publicationEnabled || run.repository?.full_name !== repository
    || run.path !== `.github/workflows/${expected.workflow}.yml` || run.head_branch !== 'main'
    || !['workflow_dispatch', ...(expected.workflow === 'main-integration' ? ['push'] : [])].includes(run.event)
    || run.status !== 'completed' || !(run.conclusion === 'success' || expected.workflow === 'main-integration' && run.conclusion === 'failure'
      && jobs.some(j => ['client-rollout', 'push-clients'].includes(j.name) && j.status === 'completed' && j.conclusion === 'failure')
      && jobs.every(j => ['success', 'skipped'].includes(j.conclusion) || ['client-rollout', 'push-clients'].includes(j.name) && j.status === 'completed' && j.conclusion === 'failure')) || !/^[a-f0-9]{40}$/.test(run.head_sha)
    || expected.sourceCommit !== undefined && run.head_sha !== expected.sourceCommit) throw new Error('acceptance must come from a successful trusted main workflow attempt')
  const required = expected.workflow === 'main-integration' ? [...(expected.sourceCommit ? [MAIN_INTEGRATION_CHECK_GATE] : []), 'candidate', 'deploy'] : ['publish', 'clients (linux)', 'clients (windows)', 'server', 'attest']
  for (const name of required.filter(name => !name.startsWith('clients ('))) if (!jobs.some(j => j.name === name && j.status === 'completed' && j.conclusion === 'success')) throw new Error(`required acceptance job did not succeed: ${name}`)
}

export async function downloadActionsEvidence(input: { runId: number; attempt: number; workflow: 'main-integration' | 'release-acceptance'; artifactName: string; fileName: string; sourceCommit?: string }) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  if (!Number.isSafeInteger(input.runId) || input.runId <= 0 || !Number.isSafeInteger(input.attempt) || input.attempt <= 0) throw new Error('exact positive run and attempt required')
  const run = JSON.parse(gh(['api', `repos/${repository}/actions/runs/${input.runId}/attempts/${input.attempt}`]))
  const jobs = readActionsCollection<any>(gh, `repos/${repository}/actions/runs/${input.runId}/attempts/${input.attempt}/jobs?per_page=100`, 'jobs')
  assertEvidenceRun(run, input, jobs)
  execFileSync('git', ['merge-base', '--is-ancestor', run.head_sha, 'origin/main'])
  const artifacts = readActionsCollection<any>(gh, `repos/${repository}/actions/runs/${input.runId}/artifacts?per_page=100`, 'artifacts')
  const matches = artifacts.filter((a: any) => a.name === input.artifactName && !a.expired && a.workflow_run?.id === input.runId && a.workflow_run?.head_sha === run.head_sha)
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0].id)) throw new Error('exact unexpired acceptance artifact is missing or ambiguous')
  const directory = await mkdtemp(join(tmpdir(), 'teams-actions-evidence-'))
  try {
    const zip = join(directory, 'evidence.zip')
    await writeFile(zip, execFileSync('gh', ['api', `repos/${repository}/actions/artifacts/${matches[0].id}/zip`], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }))
    const files = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n')
    if (files.length !== 1 || files[0] !== input.fileName) throw new Error('acceptance artifact must contain exactly the expected evidence file')
    const bytes = execFileSync('unzip', ['-p', zip, input.fileName], { maxBuffer: 8 * 1024 * 1024 })
    const reference: ActionsEvidenceReference = { repository, runId: input.runId, attempt: input.attempt, workflowSha: run.head_sha,
      artifactId: matches[0].id, artifactName: input.artifactName, sha256: sha256(bytes) }
    return { value: JSON.parse(bytes.toString()), reference }
  } finally { await rm(directory, { recursive: true, force: true }) }
}
