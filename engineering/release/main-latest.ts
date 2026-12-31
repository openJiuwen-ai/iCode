// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { evidenceRepository, publicationEnabled, publicationRepository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { atomicWrite } from '../../framework/shared/atomic-file/atomic-file.js'
import { productsForReleases } from './src/product-release.js'
import { assertProductReleases, type ProductReleases } from './contracts/product-release.js'
import { releaseComponentIds } from './src/release-request.js'
import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { MainCandidate } from './contracts/main-candidate.js'
import { checkedMainCandidate } from './src/main-candidate.js'
import { readActionsCollection } from './src/actions-evidence.js'
import { npmRegistryArguments } from './npm-registry-config.js'
import { fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { assertArchivedServerReleases, checkedServerReleases, selectServerReleases, serverReleaseSelectionId } from './src/server-release-selection.js'
import type { ReleaseCatalogSnapshot } from './contracts/catalog.js'
import type { ReleaseManifest } from './contracts/releases.js'
import { setupTelemetry } from '../../observability/telemetry/src/telemetry.js'

const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }).trim()

async function readDurableServerSelection(durableDir: string | undefined, runId: number, headSha: string): Promise<{ releases: ReleaseManifest[]; products: ProductReleases } | undefined> {
  if (!durableDir) return undefined
  if (!isAbsolute(durableDir)) throw new Error('durable MAIN selection directory must be absolute')
  const file = join(durableDir, 'selection.json')
  let info
  try { info = await lstat(file) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!info.isFile() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('durable MAIN selection must be a private operator-owned file')
  const raw = JSON.parse(await readFile(file, 'utf8')) as { runId?: number; headSha?: string; releases?: unknown; products?: unknown }
  if (!raw || raw.runId !== runId || raw.headSha !== headSha) throw new Error('durable MAIN selection belongs to another workflow run or commit')
  const releases = checkedServerReleases(raw.releases)
  const products = assertProductReleases(raw.products, releases)
  return { releases, products }
}

async function writeDurableServerSelection(durableDir: string, runId: number, headSha: string, releases: ReleaseManifest[], products: ProductReleases) {
  if (!isAbsolute(durableDir)) throw new Error('durable MAIN selection directory must be absolute')
  const target = resolve(durableDir)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const info = await lstat(target)
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid!()) throw new Error('durable MAIN selection directory must be private and operator-owned')
  const existing = await readDurableServerSelection(target, runId, headSha)
  if (existing) {
    if (!isDeepStrictEqual(existing, { releases, products })) throw new Error('durable MAIN selection differs from frozen selection')
    return
  }
  await atomicWrite(join(target, 'selection.json'), JSON.stringify({ runId, headSha, releases, products }, null, 2) + '\n', 0o600)
}

export const trustedMainSelectionRepositories = new Set<string>(publicationEnabled ? [publicationRepository, evidenceRepository] : [])

export function resolveMainSelectionRepository(explicitRepository?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidate = explicitRepository !== undefined
    ? explicitRepository
    : env.ICODE_MAIN_EVIDENCE_REPOSITORY !== undefined && env.ICODE_MAIN_EVIDENCE_REPOSITORY !== ''
      ? env.ICODE_MAIN_EVIDENCE_REPOSITORY
      : env.GITHUB_REPOSITORY !== undefined && env.GITHUB_REPOSITORY !== ''
        ? env.GITHUB_REPOSITORY
        : publicationRepository
  if (!publicationEnabled || !trustedMainSelectionRepositories.has(candidate)) throw new Error(`untrusted MAIN selection repository: ${candidate}`)
  return candidate
}

export async function retainedMainSelection(runId: string, attempt: string, repository?: string): Promise<MainCandidate | undefined> {
  const value = await retainedSelection(runId, attempt, 'candidate', undefined, repository)
  return value === undefined ? undefined : checkedMainCandidate(value)
}
export async function retainedServerSelection(runId: string, attempt: string, durableDir?: string, repository?: string): Promise<ReleaseManifest[] | undefined> {
  const value = await retainedSelection(runId, attempt, 'server-selection', durableDir, repository) as { releases: unknown } | undefined
  return value === undefined ? undefined : checkedServerReleases(value.releases)
}
async function retainedSelection(runId: string, attempt: string, kind: 'candidate' | 'server-selection', durableDir?: string, explicitRepository?: string): Promise<unknown | undefined> {
  if (!/^[1-9]\d*$/.test(runId) || !/^[1-9]\d*$/.test(attempt)) throw new Error('positive workflow run and attempt required')
  const repository = resolveMainSelectionRepository(explicitRepository)
  if (attempt === '1') return undefined
  const run = JSON.parse(gh(['api', `repos/${repository}/actions/runs/${runId}/attempts/${attempt}`]))
  if (run.id !== Number(runId) || run.run_attempt !== Number(attempt) || run.repository?.full_name !== repository || !/^[a-f0-9]{40}$/.test(run.head_sha) || run.path !== '.github/workflows/deploy-main.yml' || run.head_branch !== 'main' || run.event !== 'workflow_dispatch') throw new Error('selection recovery requires the original trusted MAIN workflow')
  const durable = kind === 'server-selection' ? await readDurableServerSelection(durableDir, Number(runId), run.head_sha) : undefined
  const artifacts = readActionsCollection<{ id: number; name: string; expired: boolean; workflow_run?: { id: number; head_sha: string } }>(gh,
    `repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`, 'artifacts')
    .filter(item => new RegExp(`^main-${kind}-${runId}-[1-9]\\d*$`).test(item.name) && Number(item.name.split('-').at(-1)) < Number(attempt))
    .sort((a, b) => Number(a.name.split('-').at(-1)) - Number(b.name.split('-').at(-1)))
  const first = artifacts[0]
  if (!first) {
    if (durable) return durable
    const jobs = readActionsCollection<{ run_attempt: number; name: string; conclusion: string | null }>(gh,
      `repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`, 'jobs')
    if (jobs.some(job => !Number.isSafeInteger(job.run_attempt) || job.run_attempt <= 0)) throw new Error('original MAIN job history has invalid attempt identity')
    if (jobs.some(job => job.run_attempt < Number(attempt) && (kind === 'server-selection' ? ['candidate', 'server-selection'] : ['candidate']).includes(job.name) && job.conclusion === 'success')) throw new Error('original MAIN selection artifact is missing after a successful candidate job')
    return undefined
  }
  if (first.expired || !Number.isSafeInteger(first.id) || first.workflow_run?.id !== Number(runId) || first.workflow_run.head_sha !== run.head_sha
    || artifacts.filter(item => item.name === first.name).length !== 1) throw new Error('original MAIN selection artifact is unavailable or ambiguous')
  const root = await mkdtemp(join(tmpdir(), 'main-selection-'))
  try {
    const zip = join(root, 'selection.zip')
    await writeFile(zip, execFileSync('gh', ['api', `repos/${repository}/actions/artifacts/${first.id}/zip`], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }), { mode: 0o600 })
    const filename = kind === 'candidate' ? 'candidate.json' : 'releases.json'
    const expected = kind === 'candidate' ? [filename] : [filename, `${filename}.products.json`]
    if (JSON.stringify(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n').sort()) !== JSON.stringify(expected.sort())) throw new Error('original MAIN selection archive has unexpected files')
    const value = JSON.parse(execFileSync('unzip', ['-p', zip, filename], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }))
    if (kind === 'candidate') return value
    const checkedReleases = checkedServerReleases(value)
    const products = assertProductReleases(JSON.parse(execFileSync('unzip', ['-p', zip, `${filename}.products.json`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })), checkedReleases)
    if (durable && !isDeepStrictEqual(durable, { releases: checkedReleases, products })) throw new Error('durable MAIN selection differs from archived selection artifact')
    return { releases: checkedReleases, products }
  } finally { await rm(root, { recursive: true, force: true }) }
}

export function selectAllMainReleases(catalog: ReleaseCatalogSnapshot): ReleaseManifest[] {
  return selectServerReleases(catalog, { purpose: 'main', componentIds: releaseComponentIds })
}

export async function freezeLatestMainRelease(output: string, args: string[]) {
  const telemetry = setupTelemetry({ serviceName: 'main-release-selection' })
  try {
    return await telemetry.observe.run('release.main.latest.selected', {}, async operation => {
      const filtered = [...args]
      let durableDir: string | undefined
      const durableIndex = filtered.indexOf('--durable-dir')
      if (durableIndex !== -1) {
        const pair = filtered.splice(durableIndex, 2)
        if (pair.length !== 2 || !pair[1] || pair[1].startsWith('--')) throw new Error('--durable-dir requires an explicit private directory')
        durableDir = pair[1]
      }
      const { registry, args: rest } = await npmRegistryArguments(filtered, telemetry.observe)
      if (!registry || rest.length) throw new Error('explicit publication registry required')
      const retained = process.env.GITHUB_RUN_ID ? await retainedSelection(process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT ?? '', 'server-selection', durableDir) as { releases: ReleaseManifest[]; products: ProductReleases } | undefined : undefined
      const current = await fetchNpmReleaseCatalog(registry, undefined, retained ? { includeCurrent: false, combinationIds: Object.values(retained.products).map(item => item.id), releases: retained.releases.map(({ componentId, version }) => ({ componentId, version })) } : {})
      if (!current) throw new Error('publication catalog is unavailable')
      const releases = retained?.releases ?? selectAllMainReleases(current.catalog)
      assertArchivedServerReleases(releases, current.catalog)
      const products = assertProductReleases(retained?.products ?? productsForReleases(current.catalog, releases), releases)
      for (const release of releases) execFileSync('git', ['merge-base', '--is-ancestor', release.source!.commit, 'origin/main'], { timeout: 30_000 })
      if (durableDir && process.env.GITHUB_RUN_ID) {
        const headSha = process.env.GITHUB_SHA ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 30_000 }).trim()
        if (!/^[a-f0-9]{40}$/.test(headSha)) throw new Error('exact workflow commit required for durable MAIN selection')
        await writeDurableServerSelection(durableDir, Number(process.env.GITHUB_RUN_ID), headSha, releases, products)
      }
      await writeFile(output, JSON.stringify(releases, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      await atomicWrite(`${output}.products.json`, JSON.stringify(products, null, 2) + '\n', 0o600)
      const selectionId = serverReleaseSelectionId(releases)
      operation.result({ selectionId, retained: Boolean(retained) })
      return { selectionId }

    })
  } finally { await telemetry.shutdown() }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [output, ...args] = process.argv.slice(2)
  if (!output) throw new Error('usage: main-latest.ts NEW_OUTPUT --registry REGISTRY [--durable-dir PRIVATE_DIR]')
  console.log(JSON.stringify(await freezeLatestMainRelease(output, args)))
}
