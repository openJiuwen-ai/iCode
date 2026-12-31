// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { evidenceRepository, publicationEnabled, publicationRepository } from '../../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { readActionsCollection } from '../../../../engineering/release/src/actions-evidence.js'

export const trustedMainEvidenceRepositories = new Set<string>(publicationEnabled ? [publicationRepository, evidenceRepository] : [])

export function resolveMainEvidenceRepository(explicitRepository?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidate = explicitRepository !== undefined
    ? explicitRepository
    : env.ICODE_MAIN_EVIDENCE_REPOSITORY !== undefined && env.ICODE_MAIN_EVIDENCE_REPOSITORY !== ''
      ? env.ICODE_MAIN_EVIDENCE_REPOSITORY
      : env.GITHUB_REPOSITORY !== undefined && env.GITHUB_REPOSITORY !== ''
        ? env.GITHUB_REPOSITORY
        : publicationRepository
  if (!publicationEnabled || !trustedMainEvidenceRepositories.has(candidate)) throw new Error(`untrusted MAIN evidence repository: ${candidate}`)
  return candidate
}

export interface OriginalMainDeployment {
  runId: number; attempt: number; sourceCommit: string; jobId: number; deploymentId: string; selectionId: string; serverResultSha256: string
}
export const resultDigest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function originalMainDeployment(runId: number, attempt: number, gh = (args: string[]) => execFileSync('gh', args, {
  encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
}), repository?: string): OriginalMainDeployment {
  const targetRepository = resolveMainEvidenceRepository(repository)
  if (![runId, attempt].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('exact original MAIN run and attempt required')
  const endpoint = `repos/${targetRepository}/actions/runs/${runId}/attempts/${attempt}`
  const run = JSON.parse(gh(['api', endpoint]))
  if (run.id !== runId || run.run_attempt !== attempt || run.repository?.full_name !== targetRepository || run.head_branch !== 'main'
    || run.path !== '.github/workflows/deploy-main.yml' || run.event !== 'workflow_dispatch' || run.status !== 'completed'
    || !/^[a-f0-9]{40}$/.test(run.head_sha)) throw new Error('original MAIN run identity differs')
  const jobs = readActionsCollection<{ id: number; name: string; conclusion: string; status: string }>(gh, `${endpoint}/jobs?per_page=100`, 'jobs')
  const matches = jobs.filter(job => job.name === 'deploy-archived')
  if (matches.length !== 1 || matches[0]!.conclusion !== 'success' || matches[0]!.status !== 'completed') throw new Error('original server deployment did not succeed')
  const job = matches[0]!
  const clientJobs = jobs.filter(item => item.name === 'client-validation' && item.status === 'completed' && item.conclusion !== 'skipped')
  if (clientJobs.length !== 1) throw new Error('original client job is required to prove the server deployment binding')
  const clientLog = gh(['api', `repos/${targetRepository}/actions/jobs/${clientJobs[0]!.id}/logs`, '--allow-escape-sequences'])
  const bindings = [...new Set([...clientLog.matchAll(/DEPLOYMENT_ID: ([a-f0-9]{64})(?:\s|$)/g)].map(match => match[1]!))]
  if (bindings.length !== 1) throw new Error('original server deployment ID is missing or ambiguous in client job logs')
  const results: Array<{ selectionId: string }> = []
  for (const line of gh(['api', `repos/${targetRepository}/actions/jobs/${job.id}/logs`, '--allow-escape-sequences']).split('\n')) {
    const text = line.replace(/^\d{4}-\d\d-\d\dT\S+\s+/, '').trim()
    if (!text.startsWith('{')) continue
    let result
    try { result = JSON.parse(text) } catch (error) { if (error instanceof SyntaxError) continue; throw error }
    if (result.ready === true && result.serverReady === true && result.publicIngressReady === true && /^[a-f0-9]{64}$/.test(result.selectionId)) if (!results.some(previous => resultDigest(previous) === resultDigest(result))) results.push(result)
  }
  if (results.length !== 1) throw new Error('original verified server receipt is missing or ambiguous in retained job logs')
  return { runId, attempt, sourceCommit: run.head_sha, jobId: job.id, deploymentId: bindings[0]!, selectionId: results[0]!.selectionId, serverResultSha256: resultDigest(results[0]) }
}
