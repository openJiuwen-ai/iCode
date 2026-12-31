// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationEnabled, publicationRepository as repository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { archivePublicationEvidence } from './src/publication-archive-evidence.js'
import { assertServerDeploymentSet } from './src/server-deployment.js'
import { assertServerInstallationSet } from './src/server-runtime.js'
import { registerMainRelease } from './src/environment-release-store.js'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from './contracts/main-candidate.js'
import type { ReleaseCombination } from './contracts/release-combination.js'
import type { ReleaseManifest } from './contracts/releases.js'
import { inputRules, sourceInputs, sourceComponentIds, type IncrementalPlan } from './incremental-plan.js'
import { archivedCombination } from './release-result.js'
import { checkedMainCandidate, mainCandidateId } from './src/main-candidate.js'
import { selectRegisteredMainPublication } from './src/main-release-selection.js'
import { sha256 } from './src/releases.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { exportNpmArtifact, npmReleaseExportFile } from './src/npm-artifact-export.js'
import { MAIN_INTEGRATION_CHECK_GATE, readActionsCollection } from './src/actions-evidence.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'
import { checkedPluginRetirements } from './src/plugin-retirement.js'
import { forEachReleaseItem } from './src/bounded-work.js'

function gh(args: string[]): string {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }).trim()
}
export async function memberSourceInputs(members: Array<{ componentId: string; source: { commit: string } }>,
  read: (commit: string, ids: string[]) => ReturnType<typeof sourceInputs> | Awaited<ReturnType<typeof sourceInputs>> = sourceInputs) {
  const groups = new Map<string, string[]>()
  for (const member of members) groups.set(member.source.commit, [...(groups.get(member.source.commit) ?? []), member.componentId])
  const inputs = new Map<string, Awaited<ReturnType<typeof sourceInputs>>>()
  for (const [commit, ids] of groups) inputs.set(commit, await read(commit, [...new Set(ids)]))
  return inputs
}

export async function verifyMemberArtifacts<T>(members: T[], verify: (member: T) => Promise<void>, concurrency = 4): Promise<void> {
  await forEachReleaseItem(members, verify, concurrency)
}
export function assertCompleteCatalogMembers(members: Array<{ componentId: string }>, required: string[]): void {
  const ids = members.map(member => member.componentId).sort()
  if (!isDeepStrictEqual(ids, [...required].sort())) throw new Error('catalog publication differs from the complete source inventory')
}
export function assertMainPublicationRun(run: { repository?: { full_name?: string }; path?: string; head_branch?: string; event?: string; status?: string; conclusion?: string }): void {
  if (!publicationEnabled || run.repository?.full_name !== repository || run.path !== '.github/workflows/publish-release.yml'
    || run.head_branch !== 'main' || run.event !== 'workflow_dispatch' || run.status !== 'completed' || run.conclusion !== 'success') throw new Error('candidate requires a successful trusted main Publish release run')
}
export function assertMainCheckGate(commit: string, checks: { repository?: { full_name?: string }; path?: string; head_branch?: string; head_sha?: string }, jobs: Array<{ name: string; conclusion: string; status: string }>): void {
  if (!publicationEnabled || checks.repository?.full_name !== repository || checks.head_branch !== 'main' || checks.head_sha !== commit || checks.path !== '.github/workflows/main-integration.yml') throw new Error('necessary checks do not belong to the fixed main integration SHA')
  const gate = jobs.find(job => job.name === MAIN_INTEGRATION_CHECK_GATE)
  if (!gate || gate.status !== 'completed' || gate.conclusion !== 'success') throw new Error('main necessary check gate has not passed')
}
export function assertMainCandidateCheckout(commit: string, head: string, changes: string): void {
  if (head !== commit || changes.trim()) throw new Error('main candidate generation requires a clean checkout of the fixed main SHA')
}
export function assertMainCandidateHistory(commit: string, main: string, cwd = process.cwd()): void {
  if (![commit, main].every(value => /^[a-f0-9]{40}$/.test(value))) throw new Error('main ancestry requires full commit identities')
  execFileSync('git', ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', 'origin', main], { cwd, timeout: 120_000, stdio: 'pipe' })
  execFileSync('git', ['merge-base', '--is-ancestor', commit, main], { cwd, timeout: 30_000, stdio: 'pipe' })
}
export function assertMainPublicationReceipt(commit: string, runId: number, attempt: number,
  result: { schemaVersion: number; runId: number; attempt: number; requested?: { source?: { commit: string }; channel: string; scope: string; operationKey: string } },
  plan: Pick<IncrementalPlan, 'sourceCommit' | 'request' | 'operationKey'>): void {
  if (result.schemaVersion !== 1 || result.runId !== runId || result.attempt !== attempt || result.requested?.source?.commit !== commit
    || result.requested.channel !== 'prod' || !['all', 'catalog'].includes(result.requested.scope) || plan.sourceCommit !== commit
    || plan.request.channel !== 'prod' || plan.request.scope !== result.requested.scope || result.requested.operationKey !== plan.operationKey) throw new Error('publication receipt does not prove the fixed main candidate with a stable complete publication')
}
export async function generateMainCandidate(commit: string, runId: number, output: string, registryArgs: string[]) {
  if (!publicationEnabled) throw new Error('shared publication is disabled')
  if (!/^[a-f0-9]{40}$/.test(commit) || !Number.isSafeInteger(runId) || runId <= 0) throw new Error('fixed main SHA and positive publication run ID required')
  assertMainCandidateCheckout(commit, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' }))
  const checkIndex = registryArgs.indexOf('--checks-run')
  const checkRun = checkIndex >= 0 ? registryArgs[checkIndex + 1] : process.env.GITHUB_RUN_ID
  if (!checkRun || !/^[1-9]\d*$/.test(checkRun) || registryArgs.filter(item => item === '--checks-run').length > 1) throw new Error('candidate requires --checks-run with successful main necessary checks')
  registryArgs = registryArgs.filter((_item, index) => index !== checkIndex && (checkIndex < 0 || index !== checkIndex + 1))
  const checks = JSON.parse(gh(['api', `repos/${repository}/actions/runs/${checkRun}`]))
  const jobs = readActionsCollection<{ name: string; conclusion: string; status: string }>(gh, `repos/${repository}/actions/runs/${checkRun}/attempts/${checks.run_attempt}/jobs?per_page=100`, 'jobs')
  assertMainCheckGate(commit, checks, jobs)
  const main = gh(['api', `repos/${repository}/commits/main`, '--jq', '.sha'])
  assertMainCandidateHistory(commit, main)
  const run = JSON.parse(gh(['api', `repos/${repository}/actions/runs/${runId}`]))
  assertMainPublicationRun(run)
  execFileSync('git', ['merge-base', '--is-ancestor', run.head_sha, main])
  const root = await mkdtemp(join(tmpdir(), 'icode-main-candidate-'))
  const telemetry = setupTelemetry({ serviceName: 'main-candidate' })
  try {
    return await telemetry.observe.run('release.main-candidate.generate', { sourceCommit: commit, runId }, async operation => {
      gh(['run', 'download', String(runId), '-R', repository, '-n', `release-result-${runId}-${run.run_attempt}`, '-D', root])
      const receiptBytes = await readFile(join(root, 'release-result.json')), planBytes = await readFile(join(root, 'release-plan.json'))
      const result = JSON.parse(receiptBytes.toString()), plan = JSON.parse(planBytes.toString()) as IncrementalPlan
      assertMainPublicationReceipt(commit, runId, run.run_attempt, result, plan)
      const { registry, args } = await npmRegistryArguments(registryArgs, telemetry.observe)
      if (!registry || args.length || registry.registry !== result.npmRegistry) throw new Error('candidate registry differs from publication receipt')
      const captured = await fetchNpmReleaseCatalog(registry, result.catalogVersion, { combinationIds: [result.combination.id] })
      if (!captured || captured.catalog.revision !== result.catalogRevision || !isDeepStrictEqual(captured.reference, result.catalogRef)) throw new Error('candidate immutable catalog differs from receipt')
      const combination: ReleaseCombination = archivedCombination(plan, result.combination, captured.catalog.withdrawn)
      if (!isDeepStrictEqual(captured.catalog.combinations[combination.id], combination)) throw new Error('candidate combination is not committed in the pinned catalog')
      const members = combination.members.filter(member => !['platform', 'bootstrap'].includes(member.componentId))
      if (combination.scope === 'catalog') assertCompleteCatalogMembers(members, sourceComponentIds(commit))
      const declared = JSON.parse(execFileSync('git', ['show', `${commit}:engineering/release/versions.json`], { encoding: 'utf8' }))
      const versionSelection: NonNullable<MainCandidate['versionSelection']> = { policy: 'declared-versions-v1', components: Object.fromEntries(members.filter(member => member.componentId !== 'server-install').map(member => [member.componentId, declared.components[member.componentId]])) }
      const targetInputs = await sourceInputs(commit, members.map(member => member.componentId)), rulesSha256 = inputRules()
      const originalInputs = await memberSourceInputs(members)
      const components: MainCandidate['components'] = []
      for (const member of members) {
        const release = captured.catalog.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
        const status = result.memberResults?.find((item: { componentId: string }) => item.componentId === member.componentId)?.status
        const target = targetInputs[member.componentId]?.sha256
        const original = originalInputs.get(member.source.commit)?.[member.componentId]?.sha256
        if (!release?.npmArtifact || !target || !original || status === 'published' && original !== target || !['published', 'reused'].includes(status)) throw new Error(`build inputs do not prove main membership: ${member.componentId}`)
        components.push({ release, status, inputs: { target, original, rulesSha256 } })
      }
      if (combination.scope === 'catalog') assertServerDeploymentSet(components.map(item => item.release))
      else assertServerInstallationSet(components.map(item => item.release))
      await verifyMemberArtifacts(components, async ({ release }) => {
        await exportNpmArtifact(registry, npmReleaseExportFile(release), join(root, 'payloads'))
      })
      const body: Omit<MainCandidate, 'id'> = { schemaVersion: 1, sourceCommit: commit, versionSelection, repository, createdAt: new Date().toISOString(),
        checks: { runId: Number(checkRun), attempt: checks.run_attempt, workflowSha: checks.head_sha },
        publication: { runId, attempt: run.run_attempt, workflowSha: run.head_sha, receiptSha256: sha256(receiptBytes), planSha256: sha256(planBytes) },
        catalog: { revision: captured.catalog.revision, reference: captured.reference }, combination, components,
        retirements: checkedPluginRetirements(JSON.parse(await readFile(new URL('./plugin-retirements.json', import.meta.url), 'utf8')), new Set(components.map(item => item.release.componentId))) }
      const proposed = checkedMainCandidate({ ...body, id: mainCandidateId(body) })
      const current = await fetchNpmReleaseCatalog(registry, undefined, { mainCombinationIds: [proposed.combination.id] })
      if (!current) throw new Error('publication catalog is unavailable before main registration')
      let candidate = selectRegisteredMainPublication(current.catalog, proposed)
      if (!candidate) {
        const evidenceDirectory = join(root, 'necessary-checks')
        execFileSync('python3', [fileURLToPath(new URL('../ci/storage/client.py', import.meta.url)), 'download',
          '--repository', repository, '--run', String(checkRun), '--name', `ci-evidence-${checkRun}-${checks.run_attempt}`,
          '--path', evidenceDirectory, '--merge'], { timeout: 120_000, stdio: 'pipe' })
        const checksBytes = await readFile(join(evidenceDirectory, 'evidence.json'))
        const sourceArchive = execFileSync('git', ['archive', '--format=tar.gz', commit], { maxBuffer: 256 * 1024 * 1024, timeout: 120_000 })
        body.evidence = await archivePublicationEvidence(registry, body, { 'checks.json': checksBytes,
          'plan.json': planBytes, 'receipt.json': receiptBytes, 'source.tar.gz': sourceArchive })
        candidate = checkedMainCandidate({ ...body, id: mainCandidateId(body) })
      }
      await registerMainRelease(registry, candidate)
      await writeFile(output, JSON.stringify(candidate, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      operation.result({ candidateId: candidate.id, components: components.length })
      return { candidateId: candidate.id, sourceCommit: commit, output }
    })
  } finally { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [commit, run, output, ...args] = process.argv.slice(2)
  if (!output) throw new Error('usage: main-candidate MAIN_SHA PUBLICATION_RUN NEW_OUTPUT --checks-run CHECKS_RUN --registry-config PRIVATE_FILE')
  console.log(JSON.stringify(await generateMainCandidate(commit!, Number(run), output, args)))
}
