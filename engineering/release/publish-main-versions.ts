// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository as repository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { releaseComponentIds } from './src/release-request.js'
import { execFileSync, spawn } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { atomicWrite } from '../../framework/shared/atomic-file/atomic-file.js'
import { MAIN_INTEGRATION_CHECK_GATE, readActionsCollection } from './src/actions-evidence.js'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { npmRegistryArguments } from './npm-registry-config.js'
import { changedMainVersions } from './component-release-plan.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'

export function mainVersionOrigins(source: string, requested: Record<string, string>, git: (args: string[]) => string = args => execFileSync('git', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim()) {
  if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('fixed main source required')
  const pending = new Set(Object.keys(requested)), origins = new Map<string, string>()
  if (!pending.size) return origins
  const history = git(['log', '--first-parent', '--reverse', '--format=%H', source, '--', 'engineering/release/versions.json']).split('\n').filter(Boolean)
  for (const commit of history) {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('invalid main declaration history')
    const declarations = JSON.parse(git(['show', `${commit}:engineering/release/versions.json`]))
    for (const id of pending) if (declarations.components?.[id] === requested[id]) { origins.set(id, commit); pending.delete(id) }
    if (!pending.size) break
  }
  if (pending.size) throw new Error(`declared component version has no main source: ${[...pending].join(', ')}`)
  return origins
}

export function unversionedMainSourceChanges(source: string, git: (args: string[]) => string = args => execFileSync('git', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim()) {
  if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('fixed main source required')
  const paths = git(['diff', '--name-only', '--no-renames', `${source}^1`, source]).split('\n').filter(Boolean)
  return paths.filter(path => /^(business|framework|operations|console)\//.test(path)
    && !/(^|\/)(tests?|__tests__|fixtures?|docs?|examples?)(\/|$)/.test(path)
    && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path)
    && !/\.md$/.test(path))
}

export async function publishOriginGroups(groups: Map<string, string[]>, dispatch: (commit: string, ids: string[]) => Promise<void>) {
  const entries = [...groups].map(([commit, ids]) => [commit, [...ids].sort()] as const)
  const failures = new Map<number, Error>()
  let next = 0
  const worker = async () => {
    while (next < entries.length) {
      const index = next++, [commit, ids] = entries[index]!
      try { await dispatch(commit, ids) }
      catch (cause) {
        failures.set(index, new Error(`component publication failed for ${commit} (${ids.join(', ')}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause }))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, entries.length) }, () => worker()))
  if (failures.size) throw new AggregateError([...failures].sort(([left], [right]) => left - right).map(([, error]) => error),
    `${failures.size} of ${entries.length} component publication origins failed`)
}

const publicationStep = 'Publish changed declared versions from the fixed main commit'
const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim()
interface MainPublicationRequest {
  schemaVersion: 2
  verification: 'incremental-main-v1'
  sourceCommit: string
  createdAttempt: number
  scope: string
  registry: string
  checks: { runId: number; attempt: number }
  publisherId: string
  dispatchId: string
}

export function mainScope(source: string, git?: (args: string[]) => string): string {
  const changed = changedMainVersions(source, git)
  const ids = releaseComponentIds.filter(id => Object.hasOwn(changed, id))
  if (!ids.length) {
    const undeclared = unversionedMainSourceChanges(source, git)
    if (undeclared.length) throw new Error(`main source changed without declared component versions: ${undeclared.slice(0, 8).join(', ')}`)
  }
  return 'all'
}

export function resolveValidatedMainCommit(source: string, git: (args: string[]) => string = args => execFileSync('git', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim()): string {
  if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('fixed main source required')
  let current = source
  for (let hop = 0; hop < 10; hop++) {
    const paths = git(['diff', '--name-only', '--no-renames', `${current}^1`, current]).split('\n').filter(Boolean)
    if (paths.length !== 1 || paths[0] !== 'engineering/release/versions.json') break
    const parent = git(['rev-parse', `${current}^1`])
    if (!/^[a-f0-9]{40}$/.test(parent)) throw new Error('invalid main parent commit')
    current = parent
  }
  if (current !== source) {
    const net = git(['diff', '--name-only', '--no-renames', current, source]).split('\n').filter(Boolean)
    if (net.some(path => path !== 'engineering/release/versions.json')) {
      throw new Error(`version-only publication commit has unexpected non-version diff against ${current}`)
    }
  }
  return current
}

export function assertMainPublicationChecks(run: any, jobs: any[], request: MainPublicationRequest, expectedCommit = request.sourceCommit): void {
  if (run.id !== request.checks.runId || run.run_attempt !== request.checks.attempt || !publicationEnabled || run.repository?.full_name !== repository
    || run.path !== '.github/workflows/main-checks.yml' || run.head_branch !== 'main'
    || !['push', 'workflow_dispatch'].includes(run.event) || run.head_sha !== expectedCommit) throw new Error('publication requires its exact original MAIN source and check attempt')
  const gates = jobs.filter(job => job.name === MAIN_INTEGRATION_CHECK_GATE)
  if (gates.length !== 1 || gates[0].run_attempt !== request.checks.attempt || gates[0].status !== 'completed' || gates[0].conclusion !== 'success') throw new Error('original MAIN necessary checks have not passed')
}
function assertChecks(request: MainPublicationRequest, expectedCommit = request.sourceCommit) {
  const endpoint = `repos/${repository}/actions/runs/${request.checks.runId}/attempts/${request.checks.attempt}`
  assertMainPublicationChecks(JSON.parse(gh(['api', endpoint])), readActionsCollection(gh, `${endpoint}/jobs?per_page=100`, 'jobs'), request, expectedCommit)
}
function resolveExternalMainChecks(validatedCommit: string, currentRunId: number): { runId: number; attempt: number } {
  const response = JSON.parse(gh(['api', `repos/${repository}/actions/workflows/main-checks.yml/runs?branch=main&head_sha=${validatedCommit}&per_page=20`])) as { workflow_runs?: any[] }
  const candidates = (response.workflow_runs ?? [])
    .filter(run => run.id !== currentRunId && run.repository?.full_name === repository
      && run.path === '.github/workflows/main-checks.yml' && run.head_branch === 'main'
      && ['push', 'workflow_dispatch'].includes(run.event) && run.head_sha === validatedCommit)
    .sort((left, right) => right.id - left.id)
  for (const run of candidates) {
    const jobs = readActionsCollection<any>(gh, `repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=100`, 'jobs')
      .filter(job => job.name === MAIN_INTEGRATION_CHECK_GATE)
      .sort((left, right) => right.run_attempt - left.run_attempt)
    const gate = jobs[0]
    if (gate && gate.status === 'completed' && gate.conclusion === 'success' && Number.isSafeInteger(gate.run_attempt) && gate.run_attempt >= 1) {
      return { runId: run.id, attempt: gate.run_attempt }
    }
  }
  throw new Error(`MAIN merge validation checks have not passed for ${validatedCommit}; wait for Main checks on ${validatedCommit} to succeed and rerun`)
}
function priorDispatchStarted(runId: number, attempt: number, createdAttempt?: number) {
  if (attempt === 1) return false
  const jobs = readActionsCollection<any>(gh, `repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`, 'jobs')
  if (jobs.some(job => !Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1 || job.name === 'main-versions' && !Array.isArray(job.steps))) throw new Error('invalid original MAIN job history')
  if (createdAttempt !== undefined && createdAttempt < attempt && !jobs.some(job => job.name === 'main-versions' && job.run_attempt >= createdAttempt && job.run_attempt < attempt)) return true
  return jobs.some(job => {
    if (job.run_attempt >= attempt || job.name !== 'main-versions' || job.conclusion === 'skipped') return false
    const steps = job.steps.filter((step: any) => step.name === publicationStep)
    if (steps.length !== 1) return true
    return steps[0].conclusion !== 'skipped' && !(steps[0].status === 'queued' && !steps[0].started_at)
  })
}
async function retainedRequest(runId: number, source: string): Promise<MainPublicationRequest | undefined> {
  const artifacts = readActionsCollection<any>(gh, `repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`, 'artifacts')
    .filter(item => item.name === `main-publication-request-${runId}`)
  if (!artifacts.length) return undefined
  const artifact = artifacts[0]
  if (artifacts.length !== 1 || artifact.expired || !Number.isSafeInteger(artifact.id) || artifact.id < 1
    || artifact.workflow_run?.id !== runId || artifact.workflow_run.head_sha !== source) throw new Error('original MAIN publication request is expired, foreign or ambiguous')
  const root = await mkdtemp(join(tmpdir(), 'main-publication-request-'))
  try {
    const zip = join(root, 'request.zip')
    await writeFile(zip, execFileSync('gh', ['api', `repos/${repository}/actions/artifacts/${artifact.id}/zip`], { timeout: 120_000, maxBuffer: 1024 * 1024 }), { mode: 0o600 })
    if (execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim() !== 'main-publication.json') throw new Error('unexpected MAIN publication request archive')
    const request = JSON.parse(execFileSync('unzip', ['-p', zip, 'main-publication.json'], { encoding: 'utf8', maxBuffer: 1024 * 1024 }))
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('invalid original MAIN publication request')
    return request
  } finally { await rm(root, { recursive: true, force: true }) }
}

export async function publishMainVersions(source: string, args: string[]) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  if (!/^[a-f0-9]{40}$/.test(source)) throw new Error('fixed main source required')
  const telemetry = setupTelemetry({ serviceName: 'main-version-publication' })
  try {
    return await telemetry.observe.run('release.main.versions.publish', { sourceCommit: source }, async operation => {
      const { registry, args: rest } = await npmRegistryArguments(args, telemetry.observe)
      if (!registry || rest.length !== 2 || !['--prepare', '--request'].includes(rest[0]!) || !rest[1] || rest[1].startsWith('--')) throw new Error('--prepare OUTPUT or --request ORIGINAL_FILE and explicit registry required')
      const runId = Number(process.env.GITHUB_RUN_ID), attempt = Number(process.env.GITHUB_RUN_ATTEMPT)
      if (process.env.GITHUB_REPOSITORY !== repository || !Number.isSafeInteger(runId) || runId < 1 || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('original MAIN run and attempt required')
      if (!process.env.GH_TOKEN) throw new Error('explicit MAIN publication dispatch token required')
      const publisherId = gh(['api', 'user', '--jq', '.id'])
      const actors: unknown = JSON.parse(process.env.TRUSTED_ACTOR_IDS ?? 'null')
      if (!Array.isArray(actors) || !actors.length || !actors.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id)) || !actors.includes(publisherId)) throw new Error('MAIN dispatch token must belong to a configured trusted publisher')
      execFileSync('git', ['merge-base', '--is-ancestor', source, 'origin/main'], { timeout: 30_000 })
      const gates = readActionsCollection<any>(gh, `repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`, 'jobs')
        .filter(job => job.name === MAIN_INTEGRATION_CHECK_GATE)
        .sort((left, right) => right.run_attempt - left.run_attempt)
      const scope = mainScope(source)
      let checksRef: { runId: number; attempt: number }
      let validatedCommit = source
      if (gates.length > 0) {
        const gateAttempt = gates[0]?.run_attempt
        if (!Number.isSafeInteger(gateAttempt) || gateAttempt < 1 || gateAttempt > attempt) throw new Error('original MAIN necessary check identity is missing')
        if (process.env.CHECKED_RELEASE_SCOPE !== scope) throw new Error('MAIN publication scope differs from its necessary checks')
        checksRef = { runId, attempt: gateAttempt }
      } else {
        validatedCommit = resolveValidatedMainCommit(source)
        checksRef = resolveExternalMainChecks(validatedCommit, runId)
      }
      const expected = { schemaVersion: 2 as const, verification: 'incremental-main-v1' as const,
        sourceCommit: source, createdAttempt: attempt, scope, registry: registry.registry,
        checks: checksRef, publisherId, dispatchId: `main-${runId}` }
      const retained = await retainedRequest(runId, source)
      const previousDispatch = priorDispatchStarted(runId, attempt, retained?.createdAttempt)
      if (!retained && (rest[0] === '--request' || previousDispatch)) throw new Error(`original MAIN publication request is missing; retain dispatch main-${runId}, do not redispatch`)
      const request = retained ?? expected
      const sameRunChecks = request.checks?.runId === runId
      if (!Number.isSafeInteger(request.createdAttempt) || request.createdAttempt < 1 || request.createdAttempt > attempt
        || !Number.isSafeInteger(request.checks?.runId) || request.checks.runId < 1
        || !Number.isSafeInteger(request.checks?.attempt) || request.checks.attempt < 1
        || (sameRunChecks && request.checks.attempt > request.createdAttempt)
        || !isDeepStrictEqual(request, { ...expected, createdAttempt: request.createdAttempt, checks: { runId: request.checks.runId, attempt: request.checks.attempt } })) throw new Error('original MAIN publication source, scope, checks or publisher changed')
      assertChecks(request, sameRunChecks ? source : validatedCommit)
      if (rest[0] === '--prepare') {
        await atomicWrite(rest[1], JSON.stringify(request, null, 2) + '\n', 0o600)
        if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `created=${!retained}\n`)
      } else {
        if (!isDeepStrictEqual(JSON.parse(await readFile(rest[1], 'utf8')), request)) throw new Error('local MAIN request differs from its original archive')
        await new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, ['--import', 'tsx', 'engineering/release/dispatch-release.ts', '--ref', 'main', '--expected-commit', source,
            '--channel', 'prod', '--scope', request.scope, '--registry', request.registry, '--dispatch-id', request.dispatchId,
            ...(previousDispatch ? ['--reuse-only'] : [])], { stdio: 'inherit', timeout: 2 * 60 * 60 * 1000 })
          child.once('error', reject)
          child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`component publication failed for ${source}; retain ${request.dispatchId}: ${signal ?? code}`)))
        })
      }
      operation.result({ dispatchId: request.dispatchId, checksRun: runId, checksAttempt: request.checks.attempt })
      return request
    })
  } finally { await telemetry.shutdown() }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [source, ...args] = process.argv.slice(2)
  if (!source) throw new Error('usage: publish-main-versions.ts MAIN_SHA --prepare OUTPUT|--request ORIGINAL_FILE --registry REGISTRY')
  console.log(JSON.stringify(await publishMainVersions(source, args)))
}
