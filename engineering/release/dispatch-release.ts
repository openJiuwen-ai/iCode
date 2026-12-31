// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { checkedComponentReleasePlan } from './component-release-plan.js'
import { isDeepStrictEqual } from 'node:util'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseReleaseRequest } from './src/release-request.js'
import { formatArchivedResult, releaseOutcome, selectDispatchedRun } from './release-feedback.js'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
function gh(args: string[]): string {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim() || result.stdout.trim()}`)
  return result.stdout.trim()
}
function json(args: string[]): any { return JSON.parse(gh(args)) }
if (!publicationEnabled) throw new Error('shared publication is disabled')
const args = process.argv.slice(2)
const resume = args[0] === '--run-id'
const noWait = args.includes('--no-wait')
const resumeCandidates = args.includes('--resume-candidates')
const expectedCommitIndex = args.indexOf('--expected-commit')
const pinnedCommit = expectedCommitIndex >= 0 ? args[expectedCommitIndex + 1] : undefined
if (expectedCommitIndex >= 0 && (!pinnedCommit || pinnedCommit.length !== 40 || !/^[a-f0-9]{40}$/.test(pinnedCommit) || args.filter(value => value === '--expected-commit').length !== 1)) throw new Error('--expected-commit requires one full source SHA')
const evidenceIndex = args.indexOf('--evidence-dir')
const evidenceDirectory = evidenceIndex >= 0 ? args[evidenceIndex + 1] : undefined
if (evidenceIndex >= 0 && (!evidenceDirectory || evidenceDirectory.startsWith('--') || args.filter(value => value === '--evidence-dir').length !== 1)) throw new Error('--evidence-dir requires one new output directory')
if (evidenceDirectory && noWait) throw new Error('--evidence-dir requires waiting for the receipt')
const dispatchIndex = args.indexOf('--dispatch-id')
const fixedDispatchId = dispatchIndex >= 0 ? args[dispatchIndex + 1] : undefined
const reuseOnly = args.includes('--reuse-only')
if (dispatchIndex >= 0 && (!fixedDispatchId || !/^[A-Za-z0-9-]{1,100}$/.test(fixedDispatchId) || args.filter(value => value === '--dispatch-id').length !== 1)) throw new Error('--dispatch-id requires one stable correlation ID')
if ((reuseOnly && !fixedDispatchId) || (fixedDispatchId && (!pinnedCommit || resumeCandidates))) throw new Error('stable dispatch recovery requires --dispatch-id and --expected-commit without candidate reallocation')
const registryIndex = args.indexOf('--registry')
const registry = registryIndex >= 0 ? args[registryIndex + 1] : undefined
const buildNumberIndex = args.indexOf('--build-number')
const buildNumber = buildNumberIndex >= 0 ? args[buildNumberIndex + 1] : undefined
if (buildNumberIndex >= 0 && (!buildNumber || !/^[1-9]\d*$/.test(buildNumber))) throw new Error('--build-number requires the original positive GitHub run ID')
if (resumeCandidates !== Boolean(buildNumber)) throw new Error('--resume-candidates requires --build-number ORIGINAL_RUN_ID, and --build-number is recovery-only')
if (registryIndex >= 0) {
  if (!registry) throw new Error('--registry requires a URL')
  const url = new URL(registry)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('invalid registry URL')
}
const requestArgs = args.filter((item, index) => item !== '--no-wait' && item !== '--resume-candidates' && item !== '--reuse-only'
  && index !== dispatchIndex && (dispatchIndex < 0 || index !== dispatchIndex + 1)
  && index !== registryIndex && (registryIndex < 0 || index !== registryIndex + 1)
  && index !== evidenceIndex && (evidenceIndex < 0 || index !== evidenceIndex + 1)
  && index !== expectedCommitIndex && (expectedCommitIndex < 0 || index !== expectedCommitIndex + 1)
  && index !== buildNumberIndex && (buildNumberIndex < 0 || index !== buildNumberIndex + 1))
if (resume && (registryIndex >= 0 || resumeCandidates || buildNumberIndex >= 0 || expectedCommitIndex >= 0 || dispatchIndex >= 0 || reuseOnly)) throw new Error('--run-id only accepts --evidence-dir')
if (noWait && resume) throw new Error('--no-wait cannot be used with --run-id')
let runId: number
let expectedCommit: string | undefined
let expectedScope: string | undefined
let expectedChannel: string | undefined
let expectedPublisher: string | undefined
let dispatchIdentity: string | undefined
if (resume) {
  if (requestArgs.length !== 2 || !/^[1-9]\d*$/.test(requestArgs[1])) throw new Error('usage: --run-id RUN_ID')
  runId = Number(requestArgs[1])
} else {
  const request = parseReleaseRequest(requestArgs)
  if (request.channel === 'test' && registryIndex >= 0) throw new Error('TEST registry is selected by the publication workflow, not the caller')
  expectedScope = request.scope; expectedChannel = request.channel
  expectedCommit = gh(['api', `repos/{owner}/{repo}/commits/${encodeURIComponent(request.ref)}`, '--jq', '.sha'])
  if (!/^[a-f0-9]{40}$/.test(expectedCommit)) throw new Error('could not resolve release ref to a commit')
  if (pinnedCommit && expectedCommit !== pinnedCommit) {
    if (request.channel !== 'prod') throw new Error('release ref advanced; expected source commit differs')
    const comparison = json(['api', `repos/{owner}/{repo}/compare/${pinnedCommit}...${expectedCommit}`])
    if (!['ahead', 'identical'].includes(comparison.status)) throw new Error('pinned publication source is not an ancestor of main')
    expectedCommit = pinnedCommit
  }
  const dispatchId = fixedDispatchId ?? randomUUID()
  dispatchIdentity = dispatchId
  const recentSince = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const findRun = (sinceDate?: string) => {
    const endpoint = `repos/{owner}/{repo}/actions/workflows/publish-release.yml/runs?event=workflow_dispatch&per_page=100${sinceDate ? `&created=>=${sinceDate}` : ''}`
    if (!fixedDispatchId) return selectDispatchedRun(json(['api', endpoint]).workflow_runs ?? [], dispatchId)
    const pages = json(['api', endpoint, '--paginate', '--slurp'])
    if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page?.workflow_runs))) throw new Error('invalid publication run history')
    return selectDispatchedRun(pages.flatMap(page => page.workflow_runs), dispatchId)
  }
  if (fixedDispatchId) {
    expectedPublisher = gh(['api', 'user', '--jq', '.id'])
    if (!/^[1-9]\d*$/.test(expectedPublisher)) throw new Error('stable dispatch requires an identifiable publisher')
  }
  console.log(`源提交: ${expectedCommit}\n出包范围: ${request.scope}\n派发标识: ${dispatchId}`)
  const existing = fixedDispatchId ? findRun(reuseOnly ? undefined : recentSince()) : undefined
  if (existing) runId = existing.id
  else {
    if (reuseOnly) throw new Error(`original dispatch ${dispatchId} is not yet visible or unavailable; inspect this identity, do not redispatch`)
    const dispatchSince = recentSince()
    try {
      gh(['workflow', 'run', 'publish-release.yml', '--ref', 'main', '-f', `dispatch_id=${dispatchId}`,
        ...(registry ? ['-f', `registry=${registry}`] : []), ...(request.testIteration === undefined ? [] : ['-f', `test_iteration=${request.testIteration}`]),
        ...(resumeCandidates ? ['-f', 'resume_candidates=true', '-f', `build_number=${buildNumber}`] : []),
        '-f', `source_ref=${request.ref}`, '-f', `source_commit=${expectedCommit}`, '-f', `channel=${request.channel}`, '-f', `scope=${request.scope}`])
    } catch (cause) { throw new Error(`dispatch response unknown; retain ${dispatchId}, do not redispatch`, { cause }) }
    const deadline = Date.now() + 120_000
    while (true) {
      const match = findRun(dispatchSince)
      if (match) { runId = match.id; break }
      if (Date.now() > deadline) throw new Error(`timed out finding dispatched run ${dispatchId}; retain this identifier, do not redispatch`)
      await sleep(1500)
    }
  }
}
const runArgs = ['api', `repos/{owner}/{repo}/actions/runs/${runId!}`]
const first = json(runArgs)
if (first.path?.split('@')[0] !== '.github/workflows/publish-release.yml' || first.event !== 'workflow_dispatch') throw new Error('run is not a Publish release dispatch')
if (!resume && (first.head_branch !== 'main' || !/^[a-f0-9]{40}$/.test(first.head_sha))) throw new Error(`dispatched publication is not the main workflow; inspect original run with --run-id ${runId!}, do not redispatch`)
if (expectedPublisher && (String(first.actor?.id) !== expectedPublisher || first.display_title !== `Publish release ${dispatchIdentity}`)) throw new Error(`original publication identity mismatch for ${dispatchIdentity}; do not redispatch`)
const url = first.html_url
console.log(`Actions 运行: ${url}`)
const recovery = `npm run package:release -- --run-id ${runId!}`
console.log(`继续查询: ${recovery}`)
if (noWait) process.exit(0)
process.on('SIGINT', () => { console.log(`\n已停止本地等待，远端运行继续。\nActions 运行: ${url}\n继续查询: ${recovery}`); process.exit(130) })
let last = ''
const deadline = Date.now() + 2 * 60 * 60 * 1000
let run = first
while (true) {
  const state = `${run.status}${run.conclusion ? ` / ${run.conclusion}` : ''}`
  if (state !== last) { console.log(`出包状态: ${state}`); last = state }
  if (run.status === 'completed') break
  if (Date.now() > deadline) throw new Error(`waiting for release timed out; ${recovery}`)
  await sleep(3000)
  run = json(runArgs)
}
const directory = mkdtempSync(join(tmpdir(), 'icode-release-result-'))
try {
  gh(['run', 'download', String(runId!), '-n', `release-result-${runId!}-${run.run_attempt}`, '-D', directory])
  if (evidenceDirectory) {
    mkdirSync(evidenceDirectory)
    cpSync(directory, join(evidenceDirectory, 'receipt'), { recursive: true, errorOnExist: true, force: false })
    writeFileSync(join(evidenceDirectory, 'actions-run.json'), JSON.stringify(run, null, 2), { flag: 'wx' })
    console.log(`发布证据: ${evidenceDirectory}`)
  }
  const result = JSON.parse(readFileSync(join(directory, 'release-result.json'), 'utf8'))
  if (result.schemaVersion === 2) {
    const plan = checkedComponentReleasePlan(JSON.parse(readFileSync(join(directory, 'release-plan.json'), 'utf8')))
    if (plan.sourceCommit !== result.requested.source.commit || plan.operationKey !== result.requested.operationKey
      || !isDeepStrictEqual(plan.new.map(({ componentId, version }) => ({ componentId, version })), result.requested.targets)) throw new Error('component receipt differs from its frozen plan')
  }
  const feedback = formatArchivedResult(result, runId!, run.run_attempt,
    expectedCommit && expectedScope && expectedChannel ? { commit: expectedCommit, scope: expectedScope, channel: expectedChannel } : undefined)
  if (evidenceDirectory) writeFileSync(join(evidenceDirectory, 'publication.txt'), feedback + '\n', { flag: 'wx' })
  console.log(feedback)
} catch (error) {
  throw new Error(`release ${run.conclusion || 'unknown'}; ${url}; receipt retrieval or validation failed: ${(error as Error).message}`, { cause: error })
} finally { rmSync(directory, { recursive: true, force: true }) }
try { releaseOutcome(run.status, run.conclusion) } catch (error) { throw new Error(`${(error as Error).message}; ${url}`) }
