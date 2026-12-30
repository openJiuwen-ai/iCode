// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { endChildStdin } from '../../../framework/shared/shutdown/child-stdin.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import { clientPlatformIds } from '../contracts/client-platform.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import type { SourceComparisonSnapshot } from '../contracts/version-comparison.js'
import { eligibleCatalogReleases } from './npm-release-catalog.js'

const platformIds = [...clientPlatformIds, 'business-host', 'control-host', 'control-cli']
const commitPattern = /^[a-f0-9]{40}$/
const digestPattern = /^[a-f0-9]{64}$/
const rules = ['engineering/release/build_inputs.py', 'engineering/testing/test_scope.py',
  'engineering/architecture/pack-dependencies.mjs', '.dependency-cruiser.cjs', 'package-lock.json']

export interface VersionSourceInput { sha256: string; files: string[] }
export interface VersionSourceOptions {
  repository: string
  branch: string
  catalog: ReleaseCatalogSnapshot
  python?: string
}
export interface VersionSourceReader {
  readInputs(repository: string, commit: string, components: string[], python: string): Promise<Record<string, VersionSourceInput>>
}

function environment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ICODE_FETCH_RELEASE_SOURCE: '0' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key]
  return env
}

function execute(file: string, args: string[], repository: string, label: string, input?: string): Promise<string> {
  return new Promise((accept, reject) => {
    const child = execFile(file, args, { cwd: repository, env: environment(), encoding: 'utf8',
      timeout: 120_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(`${label} failed (${error.killed ? 'timeout or output limit' : error.code ?? 'execution error'})`))
      else accept(stdout)
    })
    endChildStdin(child.stdin, input, {
      onError: error => reject(new Error(`${label} failed (${error.code ?? 'stdin error'})`)),
    })
  })
}

const git = (repository: string, args: string[], label: string, input?: string) => execute('git', args, repository, label, input)

async function ensureCommit(repository: string, commit: string): Promise<void> {
  if (!commitPattern.test(commit)) throw new Error('source comparison requires pinned 40-digit commits')
  const inspect = async () => (await git(repository, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], 'inspect source object', `${commit}\n`)).trim()
  let result = await inspect()
  if (result === `${commit} missing`) {
    await git(repository, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', 'origin', commit], 'fetch missing publication source')
    result = await inspect()
  }
  if (result !== `${commit} commit`) throw new Error('publication source is not an available commit')
}

function checkedInputs(value: unknown, components: string[]): Record<string, VersionSourceInput> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid build-input analyzer output')
  const result = value as Record<string, VersionSourceInput>
  for (const id of components) {
    const item = result[id]
    if (!item || !digestPattern.test(item.sha256) || !Array.isArray(item.files) || !item.files.length
      || item.files.some(path => typeof path !== 'string' || !path || isAbsolute(path) || /[\0\r\n\\]/.test(path)
        || path.split('/').some(part => part === '' || part === '.' || part === '..'))
      || new Set(item.files).size !== item.files.length) throw new Error(`invalid build-input identity for ${id}`)
  }
  return result
}

const realReader: VersionSourceReader = {
  async readInputs(repository, commit, components, python) {
    const output = await execute(python, [join(repository, 'engineering/release/build_inputs.py'), '--commit', commit,
      ...components.flatMap(id => ['--component', id])], repository, 'component build-input analysis')
    return checkedInputs(JSON.parse(output), components)
  },
}

export async function collectVersionSource(options: VersionSourceOptions, reader: VersionSourceReader = realReader): Promise<SourceComparisonSnapshot> {
  const repository = await realpath(resolve(options.repository)), branch = options.branch
  if (!branch || branch.length > 240 || branch.startsWith('-') || branch.startsWith('refs/') || /[\s\0]/.test(branch)) throw new Error('invalid source branch name')
  await git(repository, ['check-ref-format', `refs/heads/${branch}`], 'validate source branch')
  const top = (await git(repository, ['rev-parse', '--show-toplevel'], 'validate trusted checkout')).trim()
  if (resolve(top) !== repository) throw new Error('trusted repository must name the checkout root')
  const revision = options.catalog.revision
  if (!digestPattern.test(revision)) throw new Error('source comparison requires a committed catalog revision')
  const candidates = eligibleCatalogReleases(options.catalog, 'test')
  const selected: ReleaseManifest[] = []
  for (const componentId of platformIds) {
    const release = candidates.filter(item => item.componentId === componentId)
      .sort((a, b) => compareReleaseVersions(b.version, a.version))[0]
    if (!release) continue
    if (!commitPattern.test(release.source?.commit ?? '') || !digestPattern.test(release.sha256)) throw new Error(`published source identity is missing for ${componentId}`)
    selected.push(release)
  }
  const analyzerRulesSha256 = createHash('sha256')
  for (const path of rules) analyzerRulesSha256.update(path + '\0').update(await readFile(join(repository, path))).update('\0')
  const reference = `refs/icode-version-comparison/${randomUUID()}`
  let commit: string
  try {
    await git(repository, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', 'origin',
      `refs/heads/${branch}:${reference}`], 'fetch selected source branch')
    commit = (await git(repository, ['rev-parse', '--verify', `${reference}^{commit}`], 'resolve selected source commit')).trim()
    if (!commitPattern.test(commit)) throw new Error('remote branch did not resolve to a commit')
    const inputs = new Map<string, Record<string, VersionSourceInput>>()
    const needed = new Map<string, Set<string>>([[commit, new Set(selected.map(item => item.componentId))]])
    for (const release of selected) {
      const baseline = release.source!.commit
      const ids = needed.get(baseline) ?? new Set<string>()
      ids.add(release.componentId); needed.set(baseline, ids)
    }
    for (const [source, components] of needed) {
      if (!components.size) continue
      await ensureCommit(repository, source)
      const ids = [...components]
      const python = options.python ?? (process.platform === 'win32' ? 'python' : 'python3')
      inputs.set(source, checkedInputs(await reader.readInputs(repository, source, ids, python), ids))
    }
    const components: SourceComparisonSnapshot['components'] = []
    for (const release of selected) {
      const current = inputs.get(commit)![release.componentId]!, previous = inputs.get(release.source!.commit)![release.componentId]!
      const status = current.sha256 === previous.sha256 ? 'same' : 'changed'
      const paths = new Set([...current.files, ...previous.files])
      const changed = status === 'same' ? [] : (await git(repository, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
        '--name-only', '-z', release.source!.commit, commit, '--'], 'read component file difference')).split('\0').filter(path => path && paths.has(path)).sort()
      components.push({ componentId: release.componentId,
        baseline: { version: release.version, commit: release.source!.commit, sha256: release.sha256 },
        inputSha256: current.sha256, baselineInputSha256: previous.sha256, status, changedFiles: changed })
    }
    return { schemaVersion: 1, collectedAt: new Date().toISOString(), branch, commit, components,
      catalogRevision: revision, analyzerRulesSha256: analyzerRulesSha256.digest('hex') }
  } finally {
    await git(repository, ['update-ref', '-d', reference], 'remove temporary source reference')
  }
}

export async function writeVersionSourceSnapshot(output: string, snapshot: SourceComparisonSnapshot): Promise<void> {
  const target = resolve(output), temporary = `${target}.${randomUUID()}.tmp`
  await mkdir(dirname(target), { recursive: true })
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(snapshot, null, 2) + '\n'); await file.sync() } finally { await file.close() }
    await rename(temporary, target)
  } finally { await rm(temporary, { force: true }) }
}
