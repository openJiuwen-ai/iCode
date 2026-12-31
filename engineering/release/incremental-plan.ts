// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { fixedTestSourceSelection } from './component-source-selection.js'
import { authoredRuntimeManifests } from './source-declarations.js'
import { selectDeclaredMainVersion } from './src/main-release-selection.js'
import { releaseHost } from './contracts/release-dependencies.js'
import { resolveReleaseDependencies } from './src/release-plan.js'
import { checkedFrozenRelease } from './src/release-format.js'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { closeSync, fsyncSync, openSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { ReleaseCatalogSnapshot } from './contracts/catalog.js'
import { checkedNpmArtifactRef } from './src/npm-artifacts.js'
import { buildReleaseCatalog } from './src/release-catalog.js'
import { batchComponentVersion, checkedPublicationBatch, verifyHistoricalMember } from './src/publication-batch.js'
import { checkedReleaseCombination, releaseMetadataSha256 } from './src/release-combination.js'
import type { CombinationMember, ReleaseCombination } from './contracts/release-combination.js'
import { clientPlatformIds, isClientPlatformId } from './contracts/client-platform.js'
import type { InstallRuntimeRelease } from './contracts/client-install-catalog.js'
import { compareReleaseVersions } from './contracts/release-versions.js'
import { checkedCatalogDependencyDeclarations, checkedDependencyDeclarations } from '../../framework/shared/plugin-validation/declarations.js'
import { dependencySatisfied } from '../../framework/shared/dependencies/dependencies.js'
import type { ComponentDependency } from '../../framework/shared/plugin-contracts/declarations.js'
import { sha256 } from './src/releases.js'
import { forEachReleaseItem } from './src/bounded-work.js'
import { derivedReleaseComponentIds, excludedReleaseComponentIds, nonDeploymentReleaseComponentIds, parseReleaseRequest, releaseComponentIds, type ReleaseRequest } from './src/release-request.js'

export interface PlannedComponent {
  componentId: string
  version: string
  inputSha256: string
  reason: string[]
  materialsSha256?: string
  versionSource?: 'scope' | 'declaration' | 'generated'
  reuse?: CombinationMember
}
export interface IncrementalPlan {
  builtinSkillVersions?: Record<string, string>
  testBasis?: { mainCommit: string; baseCommit: string }
  testStableVersionFloors?: Record<string, string>
  schemaVersion: 1
  buildNumber?: string
  createdAt: string
  operationKey: string
  request: ReleaseRequest
  sourceCommit: string
  baselineId?: string
  npmCatalogRevision?: string
  deliveryVersion: string
  projectDefault: boolean
  runtimes: InstallRuntimeRelease[]
  new: PlannedComponent[]
  reuse: PlannedComponent[]
  existingCombinationId?: string
  verificationMembers?: CombinationMember[]
}
const format = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/

type SourceInput = { sha256: string; files: string[]; projectedDigests?: Record<string, string> } | null
const inputCache = new Map<string, Record<string, SourceInput>>()
const runtimeCache = new Map<string, Promise<string>>()
const pendingInputs = new Map<string, Promise<Record<string, SourceInput>>>()
const runSourceAnalysis = promisify(execFile)
const sourceGitCache = new Map<string, string>()
function sourceGit(commit: string, args: string[], repository = '.'): string {
  const key = /^[a-f0-9]{40}$/.test(commit) ? JSON.stringify([realpathSync(repository), commit, args]) : undefined
  const cached = key === undefined ? undefined : sourceGitCache.get(key)
  if (cached !== undefined) return cached
  const result = execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', timeout: 120_000 })
  if (key !== undefined) sourceGitCache.set(key, result)
  return result
}
interface SourceInputOptions { prewarmAll?: boolean; cacheDirectory?: string; onMetrics?: (text: string) => void }
export function inputRules() {
  return sha256(Buffer.concat(['engineering/release/release-components.json', 'engineering/release/build_inputs.py', 'engineering/release/dispatcher-input.mjs', 'engineering/testing/test_scope.py', 'package-lock.json']
    .map(path => readFileSync(path))))
}

async function inputRuntime(interpreter: string): Promise<string> {
  const environment = Object.keys(process.env).filter(name => /^(?:PATH$|PATHEXT$|PYTHON|NODE_|LANG$|LC_|SYSTEMROOT$|WINDIR$)/i.test(name)).sort()
    .map(name => [name, process.env[name] ?? null])
  const key = JSON.stringify([process.execPath, process.versions, process.platform, process.arch, process.cwd(), environment])
  let runtime = runtimeCache.get(key)
  if (runtime === undefined) {
    runtime = Promise.all([
      runSourceAnalysis(interpreter, ['-c', 'import json,sys; print(json.dumps([sys.executable,sys.version,sys.prefix,sys.path]))'], { encoding: 'utf8', timeout: 10_000 }),
      runSourceAnalysis('node', ['-p', 'JSON.stringify([process.execPath,process.versions])'], { encoding: 'utf8', timeout: 10_000 }),
    ]).then(([python, node]) => JSON.stringify([key, python.stdout.trim(), node.stdout.trim()])).catch(error => {
      runtimeCache.delete(key)
      throw error
    })
    runtimeCache.set(key, runtime)
  }
  return runtime
}

function checkedSourceInputs(value: unknown): Record<string, SourceInput> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.values(value).some(input => input !== null && (!input || typeof input !== 'object'
      || typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256) || !Array.isArray(input.files) || input.files.some((file: unknown) => typeof file !== 'string')
      || (input.projectedDigests !== undefined && (!input.projectedDigests || typeof input.projectedDigests !== 'object' || Array.isArray(input.projectedDigests)
        || Object.entries(input.projectedDigests).some(([key, digest]) => typeof key !== 'string' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))))))) {
    throw new Error('invalid release source analysis result')
  }
  return value as Record<string, SourceInput>
}

function readInputCache(file: string, key: string): Record<string, SourceInput> {
  let bytes: string
  try { bytes = readFileSync(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const entry = JSON.parse(bytes)
  if (entry.schemaVersion !== 1 || entry.key !== key || entry.sha256 !== sha256(Buffer.from(JSON.stringify(entry.inputs)))) {
    throw new Error(`invalid release source analysis cache: ${file}`)
  }
  return checkedSourceInputs(entry.inputs)
}

const maxInputCacheEntries = 64

function pruneInputCache(directory: string, keepName: string): void {
  const names = readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
  if (names.length <= maxInputCacheEntries) return
  const removable = names
    .filter(name => name !== keepName)
    .map(name => ({ name, mtimeMs: statSync(join(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  for (const entry of removable.slice(maxInputCacheEntries - 1)) {
    rmSync(join(directory, entry.name), { force: true })
  }
}

function persistInputCache(file: string, key: string, inputs: Record<string, SourceInput>): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  const descriptor = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(descriptor, JSON.stringify({ schemaVersion: 1, key, sha256: sha256(Buffer.from(JSON.stringify(inputs))), inputs }))
      fsyncSync(descriptor)
    } finally { closeSync(descriptor) }
    renameSync(temporary, file)
  } catch (error) { unlinkSync(temporary); throw error }
  pruneInputCache(dirname(file), basename(file))
}

export async function sourceInputs(commit: string, components: string[], historical = false, options: SourceInputOptions = {}): Promise<Record<string, SourceInput>> {
  if (!components.length) return {}
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('release source analysis requires a pinned commit')
  const interpreter = process.platform === 'win32' ? 'python' : 'python3'
  const directory = options.cacheDirectory ?? process.env.ICODE_RELEASE_INPUT_CACHE
  const key = sha256(Buffer.from(JSON.stringify([commit, inputRules(), await inputRuntime(interpreter), realpathSync('.'),
    sha256(readFileSync(new URL(import.meta.url))), sha256(readFileSync('node_modules/.package-lock.json'))])))
  const file = directory ? join(resolve(directory), `${key}.json`) : undefined
  const memoryKey = `${file ?? ''}:${key}`
  while (pendingInputs.has(memoryKey)) await pendingInputs.get(memoryKey)
  const cached = inputCache.get(memoryKey) ?? (file ? readInputCache(file, key) : {})
  const missing = components.filter(id => !Object.hasOwn(cached, id) || !historical && cached[id] === null)
  if (!missing.length) { inputCache.set(memoryKey, cached); return cached }
  const pending = (async () => {
    const result = await runSourceAnalysis(interpreter, ['engineering/release/build_inputs.py', '--commit', commit, ...(options.prewarmAll === true ? ['--all-components'] : []), ...(historical ? ['--allow-missing-inputs'] : []), ...missing.flatMap(id => ['--component', id])], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }).catch(error => {
      if (typeof error.code !== 'number') throw error
      throw new Error(`release input graph failed for ${commit}: ${error.stderr.trim()}`, { cause: error })
    })
    if (process.env.ICODE_RELEASE_INPUT_METRICS === '1' && result.stderr) {
      if (options.onMetrics) options.onMetrics(result.stderr)
      else process.stderr.write(result.stderr)
    }
    const analyzed = checkedSourceInputs(JSON.parse(result.stdout))
    if (missing.some(id => !Object.hasOwn(analyzed, id) || !historical && analyzed[id] === null)) {
      throw new Error(`incomplete release source analysis for ${commit}`)
    }
    const inputs = { ...cached, ...analyzed }
    if (file) { mkdirSync(resolve(directory!), { recursive: true, mode: 0o700 }); persistInputCache(file, key, inputs) }
    inputCache.set(memoryKey, inputs)
    return inputs
  })()
  pendingInputs.set(memoryKey, pending)
  try { return await pending }
  finally { pendingInputs.delete(memoryKey) }
}

export function sourceComponentIds(commit: string): string[] {
  const inventory = JSON.parse(sourceGit(commit, ['show', `${commit}:engineering/release/release-components.json`]))
  if (inventory.schemaVersion !== 1 || !inventory.components || typeof inventory.components !== 'object'
    || !Array.isArray(inventory.excluded)) throw new Error('invalid source release inventory')
  return Object.keys(inventory.components).filter(id => id !== 'server-install' && !inventory.excluded.includes(id))
}

function sourceReleaseDeclarations(commit: string, repository = '.', include?: ReadonlySet<string>): Record<string, { dependencies: ComponentDependency[]; hostApi?: string }> {
  const paths = sourceGit(commit, ['ls-tree', '-r', '--name-only', commit, '--', 'business/domain', 'business/foundation', 'business/third-party', 'engineering/release/skills'], repository)
    .trim().split('\n').filter(path => (/\/(?:server-)?manifest\.json$/.test(path) || /^engineering\/release\/skills\/[^/]+\.json$/.test(path)))
  const declarations: Record<string, { dependencies: ComponentDependency[]; hostApi?: string }> = {}
  const inventory = include ? JSON.parse(sourceGit(commit, ['show', `${commit}:engineering/release/release-components.json`], repository)) as { components: Record<string, { buildInputs: string[] }> } : undefined
  for (const path of paths) {
    const unified = /^business\/(?:domain|foundation)\/[^/]+\/manifest\.json$/.test(path)
    if (include) {
      if (unified) {
        const root = path.slice(0, -'manifest.json'.length)
        if (![...include].some(id => inventory!.components[id]?.buildInputs.some(input => input.startsWith(root)))) continue
      } else if (path.startsWith('engineering/release/skills/')) {
        if (!include.has('skill-' + path.split('/').at(-1)!.replace(/\.json$/, ''))) continue
      } else {
        const parts = path.split('/')
        const name = parts.at(-2) === 'src' ? parts.at(-3)! : parts.at(-2)!
        const id = path === 'business/foundation/agent-management/src/server-manifest.json' ? 'chrys-release-catalog-server'
          : path.endsWith('/server-manifest.json') ? `${name}-server` : name
        if (!include.has(id)) continue
      }
    }
    const raw = JSON.parse(sourceGit(commit, ['show', `${commit}:${path}`], repository))
    for (const manifest of authoredRuntimeManifests(path, raw)) {
      const id = manifest.componentId ?? manifest.id
      if (typeof id !== 'string') throw new Error(`component declaration has no identity: ${path}`)
      if (include && !include.has(id)) continue
      if (declarations[id]) throw new Error(`duplicate source component declaration: ${id}`)
      declarations[id] = { dependencies: checkedDependencyDeclarations(manifest.dependencies, id), hostApi: manifest.hostApi }
    }
  }
  return declarations
}

export function sourceDependencyDeclarations(commit: string, repository = '.'): Record<string, ComponentDependency[]> {
  return Object.fromEntries(Object.entries(sourceReleaseDeclarations(commit, repository)).map(([id, value]) => [id, value.dependencies]))
}

export function validatePlannedDependencies(components: Array<{ componentId: string; version: string; dependencies?: ComponentDependency[] }>): void {
  const versions = new Map(components.map(item => [item.componentId, item.version]))
  for (const item of components) for (const dependency of checkedCatalogDependencyDeclarations(item.dependencies, item.componentId)) {
    const version = versions.get(dependency.componentId)
    if (version === undefined && dependency.optional) continue
    if (!dependencySatisfied(version, dependency.range)) throw new Error(
      `release action required: ${item.componentId}@${item.version} requires ${dependency.componentId}@${dependency.range}; latest selected ${version ?? 'missing'}. Publish an adapted consumer declaration or a compatible provider.`,
    )
  }
}

export async function sourceVersionDeclarations(commit: string): Promise<{ deliveryVersion: string; clientVersion?: string; serverVersion?: string; components: Record<string, string> }> {
  try { sourceGit(commit, ['cat-file', '-e', `${commit}:engineering/release/versions.json`]) }
  catch { throw new Error('release version declarations are missing from source commit') }
  const content = sourceGit(commit, ['show', `${commit}:engineering/release/versions.json`])
  return checkedVersionDeclarations(JSON.parse(content), sourceComponentIds(commit))
}

export function checkedVersionDeclarations(input: unknown, componentIds: readonly string[] = releaseComponentIds): { deliveryVersion: string; clientVersion?: string; serverVersion?: string; components: Record<string, string> } {
  const value = input as { schemaVersion?: unknown; deliveryVersion?: unknown; clientVersion?: string; serverVersion?: string; components?: Record<string, unknown> } | null
  if (!value || value.schemaVersion !== 1 || typeof value.deliveryVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.deliveryVersion)
    || !value.components || typeof value.components !== 'object' || Array.isArray(value.components)
    || Object.entries(value.components).some(([id, version]) => !componentIds.includes(id) || typeof version !== 'string' || !format.test(version) || version.includes('-'))) throw new Error('invalid component release declarations')
  if ((value.clientVersion !== undefined || value.serverVersion !== undefined) && (!/^\d+\.\d+\.\d+$/.test(value.clientVersion ?? "") || !/^\d+\.\d+\.\d+$/.test(value.serverVersion ?? ""))) throw new Error("invalid application version declarations")
  return { deliveryVersion: value.deliveryVersion, ...(value.clientVersion ? { clientVersion: value.clientVersion, serverVersion: value.serverVersion } : {}), components: value.components as Record<string, string> }
}

async function committedBatchIndex(root: string) {
  const names = await readdir(join(root, 'batches')).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const index = new Map<string, { batchId: string; metadataSha256: string; sourceCommit: string }>()
  for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    const bytes = await readFile(join(root, 'batches', name))
    if (sha256(bytes) !== name.slice(0, -5)) throw new Error('committed batch marker digest mismatch')
    const batch = checkedPublicationBatch(JSON.parse(bytes.toString('utf8')))
    for (const id of batch.components) {
      const version = batchComponentVersion(batch, id)
      const metadata = batch.files.find(file => file.path === `releases/${id}/${version}/${id === 'platform' ? 'bom.json' : 'manifest.json'}`)
      if (!metadata) throw new Error(`committed release proof missing: ${id}@${version}`)
      const key = `${id}@${version}`
      const previous = index.get(key)
      if (previous && previous.metadataSha256 !== metadata.sha256) throw new Error(`conflicting committed release proof: ${key}`)
      index.set(key, { batchId: name.slice(0, -5), metadataSha256: metadata.sha256, sourceCommit: batch.sourceCommit })
    }
  }
  return index
}

function latest(combinations: ReleaseCombination[], predicate: (combination: ReleaseCombination) => boolean) {
  return combinations.filter(predicate).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0]
}

function nextPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) throw new Error(`invalid stable delivery version: ${version}`)
  return `${match[1]}.${match[2]}.${BigInt(match[3]) + 1n}`
}

export function nextTestDeliveryVersion(declaredVersion: string, versions: string[]): string {
  const stable = versions.filter(version => !version.includes('-')).sort((a, b) => compareReleaseVersions(b, a))[0]
  if (stable && compareReleaseVersions(declaredVersion, stable) < 0) throw new Error(`declared delivery version is older than stable history: ${declaredVersion}`)
  const target = stable && declaredVersion === stable ? nextPatch(stable) : declaredVersion
  let highest = 0n
  for (const version of versions) {
    const match = new RegExp(`^${target.replaceAll('.', '\\.')}-test\\.(\\d+)$`).exec(version)
    if (match && BigInt(match[1]) > highest) highest = BigInt(match[1])
  }
  return `${target}-test.${highest + 1n}`
}

export function nextTestComponentVersion(versions: string[], declaredVersion: string): string {
  const result = nextTestDeliveryVersion(declaredVersion, versions)
  if (versions.some(version => compareReleaseVersions(version, result) >= 0)) {
    throw new Error(`declared component version does not advance published history: ${declaredVersion}; choose the intended compatibility line explicitly`)
  }
  return result
}

export function explicitTestVersion(declaredVersion: string, iteration: string, history: string[]): string {
  if (!/^[1-9]\d*$/.test(iteration)) throw new Error('test iteration must be a positive integer')
  const version = `${declaredVersion}-test.${iteration}`
  if (history.some(item => compareReleaseVersions(item, version) > 0)) throw new Error(`explicit test version is older than published history: ${version}`)
  return version
}

export function automaticTestVersion(declaredVersion: string, buildNumber: string | undefined, history: string[]): string {
  if (!buildNumber || !/^[1-9]\d*$/.test(buildNumber)) throw new Error('automatic test publication requires an original positive build number')
  const stable = history.filter(version => !version.includes('-')).sort((a, b) => compareReleaseVersions(b, a))[0]
  if (stable && compareReleaseVersions(declaredVersion, stable) < 0) throw new Error(`declared version is older than stable history: ${declaredVersion}`)
  if (history.some(version => version.includes('-') && compareReleaseVersions(version.split('-')[0]!, declaredVersion) > 0)) {
    throw new Error(`declared version does not advance published test history: ${declaredVersion}; choose the intended compatibility line explicitly`)
  }
  return `${declaredVersion}-test.${buildNumber}`
}

export const publicationOperationKey = (request: ReleaseRequest, sourceCommit: string): string => sha256(Buffer.from(JSON.stringify({ request, sourceCommit })))

export function sourceScopeComponents(request: ReleaseRequest, sourceCommit: string) {
  const partial = !['all', 'catalog', 'client-full', 'server-full'].includes(request.scope)
  const sourceIds = sourceComponentIds(sourceCommit)
  const sourceDeclarations = sourceReleaseDeclarations(sourceCommit, '.', partial && request.scope !== 'components' ? new Set(request.components) : undefined)
  const packageIds = request.scope === 'client-full'
    ? sourceIds.filter(id => clientPlatformIds.includes(id as typeof clientPlatformIds[number]) || ['core', 'resource'].includes(releaseHost(sourceDeclarations[id]?.hostApi) ?? ''))
    : request.scope === 'server-full'
      ? sourceIds.filter(id => ['control-host', 'business-host', 'server-runtime', 'server-deployment'].includes(id) || releaseHost(sourceDeclarations[id]?.hostApi) === 'service')
      : sourceIds
  const initial = request.scope === 'components' ? sourceIds.filter(id => !['server-runtime', 'server-deployment'].includes(id)) : ['all', 'catalog'].includes(request.scope) ? [...sourceIds]
    : request.scope === 'client-full' ? [...packageIds]
      : request.scope === 'server-full' ? [...packageIds]
        : request.components
  const pending = [...initial], components = new Set(initial)
  if (['client-full', 'server-full'].includes(request.scope)) while (pending.length) {
    const owner = pending.pop()!
    for (const dependency of sourceDeclarations[owner]?.dependencies ?? []) {
      if (components.has(dependency.componentId) || !sourceIds.includes(dependency.componentId)) continue
      components.add(dependency.componentId); pending.push(dependency.componentId)
    }
  }
  return { sourceIds, sourceDeclarations, packageIds, initial: [...components] }
}

export async function createIncrementalPlan(root: string, request: ReleaseRequest, sourceCommit: string, options: { installationBatch?: { operationKey: string; versions: Record<string, string> }; metadataOnly?: boolean; catalog?: ReleaseCatalogSnapshot; buildNumber?: string; inputAnalysis?: SourceInputOptions; resolveHistory?: (componentIds: string[]) => Promise<ReleaseCatalogSnapshot> } = {}): Promise<IncrementalPlan> {
  const inputs = (commit: string, ids: string[], historical = false) => sourceInputs(commit, ids, historical, options.inputAnalysis)
  if (options.buildNumber !== undefined && !/^[1-9]\d*$/.test(options.buildNumber)) throw new Error('build number must be a positive integer')
  if (request.testIteration !== undefined && (request.channel !== 'test' || !/^[1-9]\d*$/.test(request.testIteration))) throw new Error('explicit test iteration requires the test channel and a positive integer')
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('pinned source commit is required')
  if (options.installationBatch && (request.scope !== 'all' || !/^[a-f0-9]{64}$/.test(options.installationBatch.operationKey))) throw new Error('installation synchronization requires full scope and a batch identity')
  const operationKey = options.installationBatch ? sha256(Buffer.from(`installation:${options.installationBatch.operationKey}`)) : publicationOperationKey(request, sourceCommit)
  const catalog = options.catalog ? structuredClone(options.catalog) : await buildReleaseCatalog(join(root, 'releases'), { metadataOnly: options.metadataOnly })
  if (options.catalog) for (const versions of Object.values(catalog.releases)) for (const raw of Object.values(versions)) {
    checkedFrozenRelease(raw as import('./contracts/releases.js').ReleaseManifest)
  }
  const catalogIdentity = options.catalog ? { npmCatalogRevision: catalog.revision } : {}
  const eligible = (id: string, version: string) => !(catalog.withdrawn ?? []).some(item => item.channel === request.channel && item.componentId === id && item.version === version)
  const loadedHistory = new Set<string>()
  const extendHistory = async (componentIds: string[]) => {
    const selected = componentIds.filter(id => !loadedHistory.has(id))
    if (!options.resolveHistory || !selected.length) return
    const history = await options.resolveHistory(selected)
    if (history.revision !== catalog.revision || Object.keys(history.releases).some(id => !selected.includes(id))) throw new Error('historical selection differs from the frozen planning snapshot')
    for (const [id, versions] of Object.entries(history.releases)) for (const [version, raw] of Object.entries(versions)) {
      const release = raw as import('./contracts/releases.js').ReleaseManifest
      checkedFrozenRelease(release)
      if (release.componentId !== id || release.version !== version) throw new Error('historical release identity differs from selected component')
      const present = catalog.releases[id]?.[version]
      if (present && JSON.stringify(present) !== JSON.stringify(raw)) throw new Error('historical release differs from its frozen identity')
      ;(catalog.releases[id] ??= {})[version] = raw
    }
    for (const withdrawal of history.withdrawn ?? []) {
      const present = catalog.withdrawn?.find(item => item.channel === withdrawal.channel && item.componentId === withdrawal.componentId && item.version === withdrawal.version)
      if (present && JSON.stringify(present) !== JSON.stringify(withdrawal)) throw new Error('historical withdrawal differs from its frozen identity')
      if (!present) (catalog.withdrawn ??= []).push(withdrawal)
    }
    selected.forEach(id => loadedHistory.add(id))
  }
  if (request.channel === 'test') await extendHistory(Object.entries(catalog.releases).filter(([id, versions]) => {
    if (!request.components.includes(id) && !['all', 'catalog', 'client-full', 'server-full', 'components'].includes(request.scope)) return false
    const latest = Object.keys(versions).sort((a, b) => compareReleaseVersions(b, a))[0]
    return latest !== undefined && !eligible(id, latest)
  }).map(([id]) => id))
  const combinations = Object.values(catalog.combinations).map(checkedReleaseCombination).filter(item => !item.product)
  const partial = !['all', 'catalog', 'client-full', 'server-full'].includes(request.scope)
  const automaticTest = request.channel === 'test' && request.testIteration === undefined
  const versionDriven = request.channel === 'prod' && ['main', 'refs/heads/main'].includes(request.ref)
  const index = options.catalog ? new Map([
    ...Object.entries(catalog.releases).flatMap(([componentId, versions]) => Object.entries(versions).map(([version, raw]) => {
      const release = raw as import('./contracts/releases.js').ReleaseManifest
      return [`${componentId}@${version}`, { batchId: catalog.revision, metadataSha256: releaseMetadataSha256(release), sourceCommit: release.source!.commit }] as const
    })),
    ...(['platform', 'bootstrap'] as const).flatMap(componentId => Object.entries(catalog[componentId]).map(([version, raw]) => {
      const document = raw as { source?: { commit?: string } }
      return [`${componentId}@${version}`, { batchId: catalog.revision, metadataSha256: sha256(Buffer.from(JSON.stringify(raw))), sourceCommit: document.source?.commit ?? '' }] as const
    })),
  ])
    : await committedBatchIndex(root)
  const verifyDerivedCatalogDocument = (member: CombinationMember): boolean => {
    if (!options.catalog || !['platform', 'bootstrap'].includes(member.componentId)) return false
    const raw = (member.componentId === 'platform' ? catalog.platform : catalog.bootstrap)[member.version] as { source?: { commit?: string } } | undefined
    const digest = raw && sha256(Buffer.from(JSON.stringify(raw)))
    if (!raw || digest !== member.sha256 || digest !== member.metadataSha256
      || raw.source?.commit !== undefined && raw.source.commit !== member.source.commit) {
      throw new Error(`npm catalog does not prove reused component: ${member.componentId}@${member.version}`)
    }
    return true
  }
  const verifyMember = async (member: CombinationMember) => {
    if (!eligible(member.componentId, member.version)) throw new Error(`release action required: selected component was withdrawn: ${member.componentId}@${member.version}`)
    if (!options.catalog) return verifyHistoricalMember(root, member, { metadataOnly: options.metadataOnly })
    if (verifyDerivedCatalogDocument(member)) return
    const committed = catalog.releases[member.componentId]?.[member.version] as import('./contracts/releases.js').ReleaseManifest | undefined
    if (!committed || committed.sha256 !== member.sha256 || releaseMetadataSha256(committed) !== member.metadataSha256 || committed.source?.commit !== member.source.commit) throw new Error(`npm catalog does not prove reused component: ${member.componentId}@${member.version}`)
    if (!['platform', 'bootstrap'].includes(member.componentId)) {
      if (!member.npmArtifact) throw new Error(`npm reuse has no immutable artifact reference: ${member.componentId}`)
      checkedNpmArtifactRef(member.npmArtifact)
      if (JSON.stringify(member.npmArtifact) !== JSON.stringify(committed.npmArtifact)) throw new Error('npm reuse reference differs from catalog')
    }
  }
  const retry = partial ? undefined : combinations.find(item => item.operationKey === operationKey)
  if (retry) {
    if (request.testIteration !== undefined) {
      for (const member of retry.members.filter(item => request.components.includes(item.componentId))) {
        if (Object.keys(catalog.releases[member.componentId] ?? {}).some(version => compareReleaseVersions(version, member.version) > 0)) throw new Error('explicit test version is older than published history')
      }
    }
    const verificationMembers: CombinationMember[] = []
    for (const member of retry.members) {
      const proof = index.get(`${member.componentId}@${member.version}`)
      if (!proof) throw new Error(`committed release proof missing: ${member.componentId}@${member.version}`)
      const proved = { ...member, ...(options.catalog ? {} : { publicationBatch: proof.batchId }) }
      await verifyMember(proved)
      verificationMembers.push(proved)
    }
    const retryVersions = retry.members.filter(item => request.components.includes(item.componentId)).map(item => item.version)
    const deliveryVersion = retry.version ?? retryVersions.sort((a, b) => compareReleaseVersions(b, a))[0]
    if (!deliveryVersion) throw new Error('committed publication has no requested component version')
    return { schemaVersion: 1, ...catalogIdentity, ...(options.buildNumber ? { buildNumber: options.buildNumber } : {}), createdAt: retry.createdAt, operationKey, request, sourceCommit, baselineId: retry.baselineId,
    deliveryVersion, projectDefault: retry.projectDefault, runtimes: retry.runtimes, new: [], reuse: [], existingCombinationId: retry.id,
    verificationMembers }
  }
  const baseline = partial ? undefined : request.channel === 'prod'
    ? latest(combinations, item => (item.schemaVersion === 2 || item.channel === 'prod') && item.projectDefault)
    : latest(combinations, item => (item.schemaVersion === 2 || item.channel === 'test') && item.source.ref === request.ref)
      ?? latest(combinations, item => (item.schemaVersion === 2 || item.channel === 'test') && item.projectDefault)
      ?? latest(combinations, item => (item.schemaVersion === 2 || item.channel === 'prod') && item.projectDefault)
  const completedMain = versionDriven && !partial ? combinations.filter(item => item.projectDefault && item.version && !item.version.includes('-')
    && ['main', 'refs/heads/main'].includes(item.source.ref) && ['all', 'catalog', 'client-full', 'server-full'].includes(item.scope))
    .sort((a, b) => compareReleaseVersions(b.version!, a.version!))[0] : undefined
  if (completedMain && completedMain.source.commit !== sourceCommit) {
    const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', sourceCommit, completedMain.source.commit], { encoding: 'utf8' })
    if (ancestry.error) throw ancestry.error
    if (ancestry.status === 0) throw new Error('a newer main source already has a complete package; historical work cannot advance the delivery version')
    if (ancestry.status !== 1) throw new Error(`cannot verify complete main package source history: ${ancestry.stderr.trim()}`)
  }
  const { sourceIds, sourceDeclarations, packageIds, initial } = sourceScopeComponents(request, sourceCommit)
  const baselineMembers = new Map((baseline?.members ?? []).filter(member =>
    [...sourceIds, ...derivedReleaseComponentIds].includes(member.componentId)
    && !excludedReleaseComponentIds.includes(member.componentId)).map(member => [member.componentId, member]))
  const runtimes: InstallRuntimeRelease[] = []
  const selected = new Set<string>(partial || baseline || ['client-full', 'server-full'].includes(request.scope) ? initial : packageIds)
  if (!partial && baseline) for (const id of packageIds) if (!baselineMembers.has(id)) selected.add(id)
  const all = partial ? [...selected] : [...new Set([...packageIds, ...selected])]
  for (const id of all.filter(id => sourceIds.includes(id))) {
    const versions = Object.keys(catalog.releases[id] ?? {}).filter(version => (!options.installationBatch || version === options.installationBatch.versions[id]) && eligible(id, version) && (request.channel === 'test' || !version.includes('-')))
      .sort((a, b) => compareReleaseVersions(b, a))
    if (!versions.length) {
      if (options.installationBatch) throw new Error(`installation synchronization has no published component: ${id}`)
      continue
    }
    const version = versions[0]!
    const release = catalog.releases[id]![version]! as unknown as CombinationMember & { sha256: string }
    const proof = index.get(`${id}@${version}`)
    if (!proof) throw new Error(`latest release has no committed publication: ${id}@${version}`)
    baselineMembers.set(id, { componentId: id, version, sha256: release.sha256, metadataSha256: proof.metadataSha256,
      source: release.source, builtAt: release.builtAt, hostApi: release.hostApi,
      dependencies: checkedCatalogDependencyDeclarations(release.dependencies, id), ...(release.npmArtifact ? { npmArtifact: release.npmArtifact } : {}), ...(options.catalog ? {} : { publicationBatch: proof.batchId }) })
  }
  const fullClient = ['all', 'client-full'].includes(request.scope)
  const fullServer = ['all', 'server-full'].includes(request.scope)
  const oldClient = baselineMembers.get('bootstrap')
  const oldServer = baselineMembers.get('server-install')
  const currentIds = [...(options.installationBatch ? [] : all), ...(fullClient ? ['bootstrap'] : []), ...(fullServer ? ['server-install'] : [])]
  const historicalIds = new Map<string, Set<string>>()
  for (const member of baselineMembers.values()) {
    if (options.installationBatch && !['bootstrap', 'server-install'].includes(member.componentId)) continue
    if (!all.includes(member.componentId) && !(fullClient && member.componentId === 'bootstrap')
      && !(fullServer && member.componentId === 'server-install')) continue
    const ids = historicalIds.get(member.source.commit) ?? new Set<string>()
    ids.add(member.componentId)
    historicalIds.set(member.source.commit, ids)
  }
  let currentInputs: Record<string, SourceInput> = {}
  const historicalInputs = new Map<string, Record<string, SourceInput>>()
  const inputTasks: Array<() => Promise<void>> = [
    async () => { currentInputs = await inputs(sourceCommit, currentIds) },
    ...[...historicalIds].map(([commit, ids]) => async () => { historicalInputs.set(commit, await inputs(commit, [...ids], true)) }),
  ]
  await forEachReleaseItem(inputTasks, task => task())
  const clientInput = fullClient ? currentInputs['bootstrap'] : undefined
  const previousClientInput = fullClient && oldClient ? historicalInputs.get(oldClient.source.commit)!['bootstrap'] : undefined
  const clientInputsChanged = fullClient && (!previousClientInput || clientInput!.sha256 !== previousClientInput.sha256)
  const serverInput = fullServer ? currentInputs['server-install'] : undefined
  const previousServerInput = fullServer && oldServer ? historicalInputs.get(oldServer.source.commit)!['server-install'] : undefined
  const serverInputsChanged = fullServer && (!previousServerInput || serverInput!.sha256 !== previousServerInput.sha256)
  const oldInputs = new Map<string, string>()
  for (const member of baselineMembers.values()) {
    if (!all.includes(member.componentId)) continue
    const input = options.installationBatch ? undefined : historicalInputs.get(member.source.commit)![member.componentId]
    if (input) oldInputs.set(member.componentId, input.sha256)
  }
  const reason = new Map<string, string[]>()
  const changed = new Set<string>()
  for (const id of options.installationBatch ? [] : selected) {
    const old = baselineMembers.get(id)
    if (!old) { changed.add(id); reason.set(id, ['initial release or missing baseline component']); continue }
    if (request.testIteration !== undefined && !['server-runtime', 'server-deployment'].includes(id) || oldInputs.get(id) !== currentInputs[id]!.sha256 || request.channel === 'prod' && old.version.includes('-')) {
      changed.add(id); reason.set(id, [request.testIteration !== undefined ? 'explicit test iteration requested' : request.channel === 'prod' && old.version.includes('-') ? 'prod release requires a stable artifact' : !oldInputs.has(id) ? 'historical build inputs cannot prove reuse' : 'build inputs changed'])
    }
  }
  const declared = await sourceVersionDeclarations(sourceCommit)
  const testSelection = automaticTest && !options.installationBatch && ['all', 'client-full', 'server-full'].includes(request.scope)
    ? fixedTestSourceSelection(sourceCommit) : undefined
  const mainDeclared = testSelection ? await sourceVersionDeclarations(testSelection.baseCommit) : undefined
  const testStableVersionFloors = Object.fromEntries([...selected].flatMap(id => {
    const floor = mainDeclared?.components[id]
    return floor && declared.components[id] === floor ? [[id, floor]] : []
  }))
  const meetsTestFloor = (id: string, version: string) => {
    const line = /^(\d+\.\d+\.\d+)-test\.[1-9]\d*(?:\.[1-9]\d*)?$/.exec(version)?.[1] ?? version
    return !testStableVersionFloors[id] || compareReleaseVersions(line, testStableVersionFloors[id]!) >= 0
  }
  for (const [id, floor] of Object.entries(testStableVersionFloors)) {
    const old = baselineMembers.get(id)
    if (old && !meetsTestFloor(id, old.version)) {
      changed.add(id)
      reason.set(id, [...(reason.get(id) ?? []), `inherited MAIN stable floor ${floor} at ${testSelection!.baseCommit}`])
    }
  }
  const testEvidence = testSelection ? { testBasis: { mainCommit: testSelection.mainCommit, baseCommit: testSelection.baseCommit }, testStableVersionFloors } : {}
  if (versionDriven && !options.installationBatch) for (const id of selected) {
    const version = declared.components[id]
    if (!version) throw new Error(`component version declaration missing: ${id}`)
    if (selectDeclaredMainVersion(id, version, catalog.releases[id] ?? {}, catalog.withdrawn ?? []) === 'reuse') {
      if (id === 'server-deployment' && changed.has(id)) throw new Error('server-deployment build inputs changed: declare a new independent deployment materials version')
      if (id === 'server-runtime' && changed.has(id)) throw new Error('server-runtime build inputs changed: declare a new independent runtime version')
      changed.delete(id)
    } else {
      if (id === 'server-deployment' && baselineMembers.has(id) && !changed.has(id)) throw new Error('server-deployment version advance requires changed deployment materials build inputs')
      if (id === 'server-runtime' && baselineMembers.has(id) && !changed.has(id)) throw new Error('server-runtime version advance requires changed runtime build inputs')
      changed.add(id); reason.set(id, ['declared component version has not been published'])
    }
  }
  const dependencyDeclarations = Object.fromEntries(Object.entries(sourceDeclarations).map(([id, value]) => [id, value.dependencies]))
  for (const id of all) {
    if (!clientPlatformIds.includes(id as typeof clientPlatformIds[number]) && !['control-host', 'business-host'].includes(id) && !nonDeploymentReleaseComponentIds.has(id)
      && !Object.hasOwn(dependencyDeclarations, id)) throw new Error(`source dependency declaration is missing: ${id}`)
  }
  const historical = (member: CombinationMember): CombinationMember => {
    if (verifyDerivedCatalogDocument(member)) return member
    const proof = index.get(`${member.componentId}@${member.version}`)
    if (!proof || proof.metadataSha256 !== member.metadataSha256 || proof.sourceCommit !== member.source.commit) throw new Error(`baseline has no matching committed release: ${member.componentId}@${member.version}`)
    return { ...member, ...(options.catalog ? {} : { publicationBatch: proof.batchId }) }
  }
  const plannedNew: PlannedComponent[] = []
  const plannedReuse: PlannedComponent[] = []
  for (const id of all) {
    if (options.installationBatch) {
      const member = baselineMembers.get(id)!
      plannedReuse.push({ componentId: id, version: member.version, inputSha256: oldInputs.get(id) ?? member.metadataSha256,
        reason: ['frozen published installation member'], reuse: historical(member) })
      continue
    }
    if (!selected.has(id) && baselineMembers.has(id)) {
      plannedReuse.push({ componentId: id, version: baselineMembers.get(id)!.version, inputSha256: oldInputs.get(id) ?? baselineMembers.get(id)!.metadataSha256, reason: ['outside requested scope'], reuse: historical(baselineMembers.get(id)!) })
      continue
    }
    const inputSha256 = currentInputs[id]!.sha256
    const declaration = declared.components[id]
    if (!declaration) throw new Error(`component version declaration missing: ${id}`)
    if (request.channel === 'prod' && changed.has(id) && !declaration) throw new Error(`prod component version missing: ${id}`)
    if (!changed.has(id)) {
      const reused = baselineMembers.get(id)
      if (!reused) throw new Error(`component has no baseline release: ${id}`)
      if (request.channel === 'prod' && declaration !== reused.version) throw new Error(`component declaration differs from unchanged baseline: ${id}`)
      if (versionDriven && !oldInputs.has(id)) throw new Error(`historical declared version build inputs cannot be proved: ${id}@${reused.version}`)
      plannedReuse.push({ componentId: id, version: reused.version, inputSha256: versionDriven ? oldInputs.get(id)! : inputSha256, reason: [versionDriven ? 'declared version already published' : 'build inputs unchanged'], reuse: historical(reused) })
      continue
    }
    const old = baselineMembers.get(id)
    const requestedVersion = request.channel === 'prod' ? declaration : request.testIteration !== undefined && selected.has(id)
      ? explicitTestVersion(declaration, request.testIteration, Object.keys(catalog.releases[id] ?? {})) : undefined
    if (requestedVersion && old?.version === requestedVersion && oldInputs.get(id) === inputSha256 && eligible(id, requestedVersion) && meetsTestFloor(id, requestedVersion)) {
      plannedReuse.push({ componentId: id, version: old.version, inputSha256, reason: ['matching published artifact'], reuse: historical(old) })
      continue
    }
    const version = requestedVersion ?? automaticTestVersion(declaration, options.buildNumber,
      [...Object.keys(catalog.releases[id] ?? {}), ...(old ? [old.version] : []), ...(testStableVersionFloors[id] ? [testStableVersionFloors[id]!] : [])])
    if (old && !automaticTest
      && compareReleaseVersions(version, old.version) <= 0) throw new Error(`component version must be newer than baseline: ${id}`)
    if (catalog.releases[id]?.[version]) throw new Error(`component version is already published with different inputs: ${id}@${version}`)
    plannedNew.push({ componentId: id, version, inputSha256, reason: reason.get(id) ?? ['build inputs changed'], versionSource: request.channel === 'prod' ? 'declaration' : 'generated' })
  }
  if (!partial && !['all', 'catalog'].includes(request.scope)) {
    const roots = [
      ...plannedNew.map(item => ({ componentId: item.componentId, version: item.version,
        hostApi: isClientPlatformId(item.componentId) ? 'component-v1' : sourceDeclarations[item.componentId]?.hostApi,
        dependencies: dependencyDeclarations[item.componentId] ?? [] })),
      ...plannedReuse.map(item => item.reuse!),
    ]
    const candidates = Object.entries(catalog.releases).flatMap(([id, versions]) => Object.entries(versions)
      .filter(([version]) => eligible(id, version) && (request.channel === 'test' || !version.includes('-')))
      .map(([, raw]) => raw as unknown as CombinationMember))
      .sort((a, b) => Number(baselineMembers.get(b.componentId)?.version === b.version) - Number(baselineMembers.get(a.componentId)?.version === a.version)
        || compareReleaseVersions(b.version, a.version))
    for (const member of resolveReleaseDependencies(roots, candidates)) if (!selected.has(member.componentId) && !plannedReuse.some(item => item.componentId === member.componentId)) {
      const proof = index.get(`${member.componentId}@${member.version}`)
      if (!proof) throw new Error(`dependency has no committed publication: ${member.componentId}@${member.version}`)
      const reused = historical({ ...(member as CombinationMember), metadataSha256: proof.metadataSha256 })
      plannedReuse.push({ componentId: member.componentId, version: member.version, inputSha256: proof.metadataSha256,
        reason: ['required published dependency'], reuse: reused })
    }
  }
  if (!partial) validatePlannedDependencies([
    ...plannedNew.map(item => ({ ...item, dependencies: dependencyDeclarations[item.componentId] ?? [] })),
    ...plannedReuse.map(item => ({ ...item, dependencies: item.reuse!.dependencies })),
  ])
  const combinationVersions = combinations.filter(item => !versionDriven || ['all', 'catalog', 'client-full', 'server-full'].includes(item.scope)).flatMap(item => item.version ? [item.version] : [])
  const selectedVersions = [...plannedNew, ...plannedReuse].filter(item => request.components.includes(item.componentId)).map(item => item.version)
  let deliveryVersion = partial && selectedVersions.length ? selectedVersions.sort((a, b) => compareReleaseVersions(b, a))[0]!
    : request.channel === 'prod' ? declared.deliveryVersion
      : request.testIteration !== undefined ? explicitTestVersion(declared.deliveryVersion, request.testIteration, combinationVersions)
        : automaticTestVersion(declared.deliveryVersion, options.buildNumber, combinationVersions)
  const highestStable = combinationVersions.filter(version => !version.includes('-')).sort((a, b) => compareReleaseVersions(b, a))[0]
  if (!partial && request.channel === 'prod' && highestStable && compareReleaseVersions(deliveryVersion, highestStable) < 0) {
    if (versionDriven) deliveryVersion = highestStable
    else throw new Error(`declared delivery version is older than stable history: ${deliveryVersion}`)
  }
  for (const member of partial ? [] : baseline?.members ?? []) if (derivedReleaseComponentIds.includes(member.componentId)
    && (request.scope === 'all' || request.scope === 'client-full' && member.componentId !== 'server-install'
      || request.scope === 'server-full' && member.componentId === 'server-install')) {
    plannedReuse.push({ componentId: member.componentId, version: member.version, inputSha256: member.metadataSha256,
      reason: ['existing full-package identity'], reuse: historical(member) })
  }
  if (!partial && !serverInputsChanged && (versionDriven || !clientInputsChanged) && !plannedNew.length && (request.channel === 'test' || baseline?.version === deliveryVersion
    || !['all', 'catalog', 'client-full', 'server-full'].includes(request.scope))) {
    const committed = combinations.find(combination => (combination.schemaVersion === 2 || request.channel === 'test' || combination.channel === 'prod')
      && combination.source.ref === request.ref && combination.scope === request.scope
      && combination.projectDefault === ((request.ref === 'main' || request.ref === 'refs/heads/main') && !partial && ['all', 'catalog', 'client-full'].includes(request.scope))
      && combination.members.length === plannedReuse.length
      && plannedReuse.every(item => combination.members.some(member => member.componentId === item.componentId
        && member.version === item.version && member.sha256 === item.reuse!.sha256)))
    if (committed) {
    for (const item of plannedReuse) await verifyMember(item.reuse!)
    return { schemaVersion: 1, ...catalogIdentity, ...testEvidence, ...(options.buildNumber ? { buildNumber: options.buildNumber } : {}), createdAt: committed.createdAt, operationKey, request, sourceCommit, baselineId: committed.id, deliveryVersion: committed.version!, projectDefault: committed.projectDefault, runtimes,
      new: [], reuse: plannedReuse, existingCombinationId: committed.id }
    }
  }
  if (!partial && request.channel === 'prod' && highestStable && compareReleaseVersions(deliveryVersion, highestStable) <= 0) {
    if (versionDriven && compareReleaseVersions(deliveryVersion, highestStable) === 0) deliveryVersion = nextPatch(highestStable)
    else throw new Error(`prod delivery version must be newer than committed history: ${deliveryVersion}`)
  }
  if (fullClient) for (const id of ['platform', 'bootstrap']) {
    const index = plannedReuse.findIndex(item => item.componentId === id)
    if (index >= 0) plannedReuse.splice(index, 1)
    plannedNew.push({ componentId: id, version: deliveryVersion,
      inputSha256: sha256(Buffer.from(JSON.stringify({ inputs: clientInput!.sha256, members: [...plannedNew, ...plannedReuse].filter(item => clientPlatformIds.includes(item.componentId as typeof clientPlatformIds[number])).map(item => [item.componentId, item.version]).sort() }))),
      reason: ['complete client package'], versionSource: request.channel === 'prod' ? 'declaration' : 'generated' })
  }
  if (fullServer) {
    const serverIds = new Set(all.filter(id => ['server-runtime', 'control-host', 'business-host'].includes(id) || releaseHost(options.installationBatch ? baselineMembers.get(id)?.hostApi : sourceDeclarations[id]?.hostApi) === 'service'))
    const serverMembers = [...plannedNew, ...plannedReuse].filter(item => serverIds.has(item.componentId))
    const sameMembers = oldServer && serverMembers.every(item => baseline?.members.some(member => member.componentId === item.componentId && member.version === item.version))
      && (baseline?.members.filter(member => ['server-runtime', 'control-host', 'business-host'].includes(member.componentId) || releaseHost(member.hostApi) === 'service').length === serverMembers.length)
    if (!oldServer || serverInputsChanged || !sameMembers) {
      const index = plannedReuse.findIndex(item => item.componentId === 'server-install')
      if (index >= 0) plannedReuse.splice(index, 1)
      const history = Object.keys(catalog.releases['server-install'] ?? {})
      const stable = history.filter(version => !version.includes('-')).sort((a, b) => compareReleaseVersions(b, a))[0]
      const nextStable = stable ? nextPatch(stable) : '1.0.0'
      const highestLine = history.map(version => version.split('-')[0]!).sort((a, b) => compareReleaseVersions(b, a))[0]
      const declaredInstall = highestLine && compareReleaseVersions(highestLine, nextStable) > 0 ? highestLine : nextStable
      const version = request.channel === 'prod' ? declaredInstall : request.testIteration !== undefined
        ? explicitTestVersion(declaredInstall, request.testIteration, history) : automaticTestVersion(declaredInstall, options.buildNumber, history)
      plannedNew.push({ componentId: 'server-install', version, materialsSha256: serverInput!.sha256,
        inputSha256: sha256(Buffer.from(JSON.stringify({ inputs: serverInput!.sha256, members: serverMembers.map(item => [item.componentId, item.version]).sort() }))),
        reason: ['server installation materials or selected server members changed'], versionSource: 'generated' })
    }
  }
  for (const item of plannedReuse) await verifyMember(item.reuse!)
  return { schemaVersion: 1, ...catalogIdentity, ...testEvidence, ...(options.buildNumber ? { buildNumber: options.buildNumber } : {}), createdAt: new Date().toISOString(), operationKey, request, sourceCommit, ...(baseline ? { baselineId: baseline.id } : {}), deliveryVersion,
    projectDefault: request.ref === 'main' || request.ref === 'refs/heads/main'
      ? !partial && ['all', 'catalog', 'client-full'].includes(request.scope)
      : false, runtimes, new: plannedNew, reuse: plannedReuse }
}

export function parsePlanRequest(args: string[]) { return parseReleaseRequest(args) }
