// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { builtinSkillShape, type BuiltinSkillPin, type PreparedBuiltinSkill } from '../plugin-contracts/builtin-skills.js'
import { physicalSharedSkillRoot, withSharedSkillOperation } from './shared-skill-address.js'
import { readSkillFile } from './skill-file-snapshot.js'
import { userSharedAgentsRoot, type SkillLockFn } from './managed-skill-install.js'

export { userSharedAgentsRoot }
const noLock: SkillLockFn = async () => async () => {}

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const markerName = '.teams-builtin-skill.json'
type Entry = BuiltinSkillPin['files'][number]
export interface BuiltinSkillMarker {
  owner: string
  serviceOrigin?: string
  schemaVersion: 1
  componentId: string
  version: string
  sha256: string
  files: Entry[]
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const nonEmptyText = (value: unknown, max = 1024): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
async function exists(path: string) { try { await lstat(path); return true } catch (error) { if (missing(error)) return false; throw error } }
async function actualFiles(root: string, prefix = ''): Promise<Entry[]> {
  const result: Entry[] = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (!prefix && entry.name === markerName) continue
    const path = prefix + entry.name
    if (path.length > 240) throw new Error('Official Skill path exceeds limit')
    if (entry.isSymbolicLink() || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.name)) throw new Error('Official Skill contains an unmanaged path or link')
    if (entry.isDirectory()) result.push(...await actualFiles(root, path + '/'))
    else {
      if (!entry.isFile()) throw new Error('Official Skill contains a non-file')
      const file = await readSkillFile(join(root, path), 2 * 1024 * 1024)
      result.push({ path, sha256: hash(file.bytes), executable: file.executable })
    }
    if (result.length > 129) throw new Error('Official Skill file inventory exceeds limit')
  }
  return result.sort((a, b) => a.path.localeCompare(b.path))
}
function validateMarker(raw: unknown, componentId?: string): BuiltinSkillMarker {
  const marker = raw as Partial<BuiltinSkillMarker> | null
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)
    || !/^[a-f0-9]{64}$/.test(String(marker.owner)) || marker.schemaVersion !== 1
    || (marker.serviceOrigin !== undefined && !nonEmptyText(marker.serviceOrigin))
    || typeof marker.componentId !== 'string' || !/^skill-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(marker.componentId)
    || (componentId !== undefined && marker.componentId !== componentId)
    || typeof marker.version !== 'string' || !marker.version
    || !/^[a-f0-9]{64}$/.test(String(marker.sha256)) || !Array.isArray(marker.files) || !marker.files.length || marker.files.length > 129
    || !marker.files.some(file => file?.path === 'SKILL.md') || new Set(marker.files.map(file => file?.path)).size !== marker.files.length
    || marker.files.some(file => !file || typeof file.path !== 'string' || file.path.length > 240 || !file.path.split('/').every(part => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) || !/^[a-f0-9]{64}$/.test(file.sha256) || typeof file.executable !== 'boolean')) {
    throw new Error('Official Skill ownership marker differs or is damaged')
  }
  return marker as BuiltinSkillMarker
}
async function ensureRegularDirectory(path: string, message: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(message)
}
async function removeTransactionDirectory(root: string, path: string) {
  if (dirname(resolve(path)) !== resolve(root)) throw new Error('Invalid official Skill transaction path')
  await ensureRegularDirectory(root, 'Official Skill root must be a regular directory')
  await ensureRegularDirectory(path, 'Official Skill transaction path is not a regular directory')
  await rm(path, { recursive: true })
}
async function readReusableOfficialMarker(target: string, componentId: string): Promise<BuiltinSkillMarker | undefined> {
  const markerPath = join(target, markerName)
  let info: Awaited<ReturnType<typeof lstat>>
  try { info = await lstat(markerPath) }
  catch (error) {
    if (missing(error)) return undefined
    throw error
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65_536) return undefined
  const raw = (await readSkillFile(markerPath, 65_536)).bytes.toString('utf8')
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
  try { return validateMarker(parsed, componentId) }
  catch (error) {
    if (error instanceof Error && error.message === 'Official Skill ownership marker differs or is damaged') return undefined
    throw error
  }
}
async function matchesOfficialFiles(target: string, expectedFiles: Entry[], prefix = ''): Promise<boolean> {
  const expectedByPath = new Map(expectedFiles.map(file => [file.path, file]))
  const seen = new Set<string>()
  const walk = async (dirPrefix: string): Promise<boolean> => {
    for (const entry of await readdir(join(target, dirPrefix), { withFileTypes: true })) {
      if (!dirPrefix && entry.name === markerName) continue
      const relPath = dirPrefix + entry.name
      if (relPath.length > 240 || entry.isSymbolicLink() || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.name)) return false
      if (entry.isDirectory()) {
        if (!await walk(relPath + '/')) return false
      } else {
        if (!entry.isFile()) return false
        const expected = expectedByPath.get(relPath)
        if (!expected) return false
        const file = await readSkillFile(join(target, relPath), 2 * 1024 * 1024)
        if (hash(file.bytes) !== expected.sha256 || file.executable !== expected.executable) return false
        seen.add(relPath)
      }
    }
    return true
  }
  return await walk(prefix) && seen.size === expectedFiles.length
}
async function checkOwned(target: string, componentId: string, owner?: string, allowModified = false): Promise<BuiltinSkillMarker> {
  const info = await lstat(target)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Official Skill target is not a regular directory')
  let parsed: unknown
  try { parsed = JSON.parse((await readSkillFile(join(target, markerName), 65_536)).bytes.toString('utf8')) }
  catch (error) {
    if (missing(error)) throw new Error('Same-name Skill has no official ownership marker; resolve it explicitly before updating')
    if (error instanceof SyntaxError) throw new Error('Official Skill ownership marker differs or is damaged')
    throw error
  }
  const marker = validateMarker(parsed, componentId)
  if (owner !== undefined && marker.owner !== owner) throw new Error('Official Skill is owned by another Teams installation; resolve the instance ownership explicitly')
  const inventory = await actualFiles(target)
  if (!allowModified && JSON.stringify(inventory) !== JSON.stringify(marker.files)) throw new Error('Official Skill was locally modified; save or restore it explicitly before updating')
  return marker
}
async function atomicRecord(file: string, value: unknown) {
  const temporary = file + '.part-' + randomUUID()
  try { await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); await rename(temporary, file) }
  finally { await rm(temporary, { force: true }) }
}

const transactionId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
function isStage(entry: string, name: string, kind: 'part' | 'stage') {
  const prefix = `.teams-${name}.${kind}-`
  return entry.startsWith(prefix) && transactionId.test(entry.slice(prefix.length))
}

async function isIntactStage(path: string, name: string) {
  const marker = await readReusableOfficialMarker(path, 'skill-' + name)
  return !!marker && marker.files.some(file => file.path === 'skill.json') && await matchesOfficialFiles(path, marker.files)
}

export async function builtinSkillsNeedRecovery(parent: string, skills: readonly { name: string }[]): Promise<boolean> {
  if (!skills.length || !await exists(parent)) return false
  await ensureRegularDirectory(parent, 'Official Skill root must be a regular directory')
  const entries = await readdir(parent, { withFileTypes: true })
  for (const { name } of skills) {
    for (const entry of entries) {
      if (entry.name === `.teams-${name}.transaction.json` || entry.name === `.teams-${name}.backup`) return true
      if (entry.isDirectory() && isStage(entry.name, name, 'part') && await isIntactStage(join(parent, entry.name), name)) return true
    }
  }
  return false
}

async function retireOrphanedStages(parent: string, name: string) {
  const archive = join(dirname(parent), '.teams-retired-skills')
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isStage(entry.name, name, 'part')) continue
    const path = join(parent, entry.name)
    if (!await isIntactStage(path, name)) continue
    await mkdir(archive, { recursive: true, mode: 0o700 })
    await ensureRegularDirectory(archive, 'Official Skill archive is not a regular directory')
    await rename(path, join(archive, `${name}-orphan-${randomUUID()}`))
  }
}

async function recoverInstallation(parent: string, name: string, journal: string) {
  const target = join(parent, name), legacyBackup = join(parent, `.teams-${name}.backup`)
  if (await exists(journal)) {
    const record = JSON.parse((await readSkillFile(journal, 4096)).bytes.toString('utf8')) as { owner: string; componentId: string; staged: string; hadPrevious: boolean }
    if (!record || typeof record.owner !== 'string' || !/^[a-f0-9]{64}$/.test(record.owner) || typeof record.hadPrevious !== 'boolean' || record.componentId !== 'skill-' + name || typeof record.staged !== 'string') throw new Error('Official Skill transaction journal is damaged')
    const legacy = isStage(record.staged, name, 'part')
    if (!legacy && !isStage(record.staged, name, 'stage')) throw new Error('Official Skill transaction journal is damaged')
    const root = legacy ? parent : dirname(parent)
    const staged = join(root, record.staged), backup = legacy ? legacyBackup : staged + '.backup'
    const hasStage = await exists(staged)
    if (hasStage) {
      await ensureRegularDirectory(staged, 'Official Skill staging path is not a regular directory')
      if (legacy || await exists(join(staged, markerName))) await checkOwned(staged, record.componentId, record.owner)
    }
    const hasBackup = await exists(backup)
    if (hasBackup) {
      if (!record.hadPrevious) throw new Error('Unexpected official Skill backup requires inspection')
      await ensureRegularDirectory(backup, 'Official Skill backup is not a regular directory')
    }
    if (await exists(target)) {
      await ensureRegularDirectory(target, 'Official Skill target is not a regular directory')
      if (hasBackup) {
        await checkOwned(target, record.componentId, record.owner)
        await removeTransactionDirectory(root, backup)
      }
    } else if (hasBackup) await rename(backup, target)
    else if (record.hadPrevious) throw new Error('Interrupted official Skill installation has no verified destination or backup')
    if (hasStage) {
      if (!legacy) await rm(join(staged, markerName), { force: true })
      await removeTransactionDirectory(root, staged)
    }
    await rm(journal)
  }
  if (await exists(legacyBackup)) throw new Error('Unresolved official Skill backup requires inspection')
  await retireOrphanedStages(parent, name)
}

export interface InstallBuiltinSkillOptions {
  expectedRoot?: string
  serviceOrigin?: string
  acquireLock?: SkillLockFn
}

export async function installBuiltinSkill(
  resourceDataDir: string,
  targetAgentsRoot: string,
  source: PreparedBuiltinSkill,
  options?: InstallBuiltinSkillOptions,
): Promise<BuiltinSkillPin> {
  if (!isAbsolute(resourceDataDir) || !isAbsolute(targetAgentsRoot) || !source || !/^[a-f0-9]{64}$/.test(source.sha256)) throw new Error('Invalid official Skill installation')
  const expectedSource = join(resourceDataDir, 'builtin', source.sha256)
  const owner = hash(await realpath(resourceDataDir))
  const serviceOrigin = options?.serviceOrigin && nonEmptyText(options.serviceOrigin) ? options.serviceOrigin : 'local'
  if (source.directory !== expectedSource || await realpath(source.directory) !== await realpath(expectedSource)) throw new Error('Official Skill source is outside the resource owner cache')
  const bytes = (await readSkillFile(join(source.directory, 'artifact.json'), 4 * 1024 * 1024)).bytes
  if (hash(bytes) !== source.sha256) throw new Error('Official Skill source artifact changed')
  const artifact = builtinSkillShape(JSON.parse(bytes.toString('utf8')))
  if (artifact.componentId !== source.componentId || artifact.version !== source.version || artifact.name !== source.name) throw new Error('Official Skill source identity differs')
  const lock = options?.acquireLock ?? noLock
  return withSharedSkillOperation(targetAgentsRoot, lock, (root, verifyRoot) =>
    installOfficialFiles(root, targetAgentsRoot, source, artifact, owner, serviceOrigin, lock, verifyRoot), options)
}

async function hasLinkedAncestor(root: string) {
  for (let current = resolve(root); current !== dirname(current); current = dirname(current)) {
    if ((await lstat(current)).isSymbolicLink()) return true
  }
  return false
}

async function installOfficialFiles(
  targetAgentsRoot: string, requestedRoot: string, source: PreparedBuiltinSkill, artifact: ReturnType<typeof builtinSkillShape>,
  owner: string, serviceOrigin: string, lock: SkillLockFn, verifyRoot: () => Promise<void>,
): Promise<BuiltinSkillPin> {
  const parent = join(targetAgentsRoot, 'skills')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const parentInfo = await lstat(parent)
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) throw new Error('Official Skill root must be a regular directory')
  const target = join(parent, artifact.name)
  const journal = join(parent, '.teams-' + artifact.name + '.transaction.json')
  const stageName = `.teams-${artifact.name}.stage-${randomUUID()}`
  const staged = join(targetAgentsRoot, stageName), backup = staged + '.backup'
  const unlock = await lock(join(parent, '.teams-' + artifact.name + '.lock'))
  let stagedCreated = false
  try {
    await verifyRoot()
    await recoverInstallation(parent, artifact.name, journal)
    const hadTarget = await exists(target)
    if (hadTarget) await ensureRegularDirectory(target, 'Official Skill target is not a regular directory')
    const previous = hadTarget ? await readReusableOfficialMarker(target, artifact.componentId) : undefined
    if (hadTarget && !previous && await hasLinkedAncestor(requestedRoot)) {
      throw new Error('共享目录链接指向的同名 Skill 缺少有效官方标记，已保留原目录：' + target)
    }
    const { files: content, ...identity } = artifact
    const manifest = JSON.stringify({ ...identity, files: content.map(({ content: _, ...entry }) => entry) })
    const files = [...content.map(({ content: _, ...entry }) => entry), { path: 'skill.json', sha256: hash(manifest), executable: false }].sort((a, b) => a.path.localeCompare(b.path))
    const upToDate = Boolean(
      previous
      && previous.owner === owner
      && previous.serviceOrigin === serviceOrigin
      && previous.sha256 === source.sha256
      && await matchesOfficialFiles(target, files),
    )
    if (!upToDate) {
      await atomicRecord(journal, { owner, componentId: artifact.componentId, staged: stageName, hadPrevious: hadTarget })
      await mkdir(staged, { mode: 0o700 })
      stagedCreated = true
      for (const file of content) {
        const destination = join(staged, file.path)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: file.executable ? 0o700 : 0o600, flush: true })
      }
      await writeFile(join(staged, 'skill.json'), manifest, { flag: 'wx', mode: 0o600, flush: true })
      await atomicRecord(join(staged, markerName), { owner, serviceOrigin, schemaVersion: 1, componentId: artifact.componentId, version: artifact.version, sha256: source.sha256, files } satisfies BuiltinSkillMarker)
      await checkOwned(staged, artifact.componentId, owner)
      await verifyRoot()
      if (hadTarget) {
        try { await rename(target, backup) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
          await ensureRegularDirectory(target, 'Official Skill target changed during replacement')
          if (await exists(backup)) throw new Error('Unexpected official Skill backup after EXDEV', { cause: error })
          await verifyRoot()
          await removeTransactionDirectory(targetAgentsRoot, staged)
          stagedCreated = false
          await rm(journal)
          throw Object.assign(new Error(`EXDEV: ${artifact.name} 无法原子替换旧技能目录，请将 ~/.agents/skills 整体放在支持目录重命名的可写卷上`, { cause: error }), { code: 'EXDEV' })
        }
      }
      try {
        await rename(staged, target)
        stagedCreated = false
      } catch (error) {
        if (!await exists(target) && await exists(backup)) await rename(backup, target)
        throw error
      }
      await checkOwned(target, artifact.componentId, owner)
      if (hadTarget) await removeTransactionDirectory(targetAgentsRoot, backup)
      await rm(journal)
    }
    const installed = await checkOwned(target, artifact.componentId, owner)
    if (installed.sha256 !== source.sha256 || installed.version !== source.version || JSON.stringify(installed.files) !== JSON.stringify(files)) throw new Error('Official Skill destination differs from selected version')
    return { ...source, directory: target, files, contentSha256: artifact.files.find(file => file.path === 'SKILL.md')!.sha256 }
  } finally {
    try { if (stagedCreated) await removeTransactionDirectory(targetAgentsRoot, staged) }
    finally { await unlock() }
  }
}

export async function verifyBuiltinSkillPin(pin: BuiltinSkillPin) {
  await ensureRegularDirectory(dirname(pin.directory), 'Official Skill root must be a regular directory')
  if (await exists(join(dirname(pin.directory), '.teams-' + pin.name + '.transaction.json'))) throw new Error('Official Skill installation needs reconciliation before launch')
  const marker = await checkOwned(pin.directory, pin.componentId)
  if (marker.version !== pin.version || marker.sha256 !== pin.sha256 || JSON.stringify(marker.files) !== JSON.stringify(pin.files)) throw new Error('Official Skill changed after preparation')
  if (hash((await readSkillFile(join(pin.directory, 'SKILL.md'), 2 * 1024 * 1024)).bytes) !== pin.contentSha256) throw new Error('Official Skill primary content differs')
}

export async function inspectBuiltinSkill(targetAgentsRoot: string, source: PreparedBuiltinSkill): Promise<BuiltinSkillPin> {
  if (!isAbsolute(targetAgentsRoot) || !source || !/^[a-f0-9]{64}$/.test(source.sha256) || source.componentId !== `skill-${source.name}` || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.name)) throw new Error('Invalid official Skill inspection')
  const directory = join(await physicalSharedSkillRoot(targetAgentsRoot), 'skills', source.name)
  await ensureRegularDirectory(dirname(directory), 'Official Skill root must be a regular directory')
  const marker = await checkOwned(directory, source.componentId)
  if (marker.sha256 !== source.sha256 || marker.version !== source.version) throw new Error('Official Skill is not applied at the selected component version; synchronize before starting')
  const primary = marker.files.find(file => file.path === 'SKILL.md')
  if (!primary) throw new Error('Official Skill marker has no primary document')
  return { ...source, directory, files: marker.files, contentSha256: primary.sha256 }
}

export async function archiveSupersededSkills(
  resourceDataDir: string,
  targetAgentsRoot: string,
  sources: PreparedBuiltinSkill[],
  options?: { acquireLock?: SkillLockFn; expectedRoot?: string },
): Promise<void> {
  const selected = new Set(sources.map(source => source.componentId))
  const superseded = new Set<string>()
  for (const source of sources) {
    const expected = join(resourceDataDir, 'builtin', source.sha256)
    if (source.directory !== expected || await realpath(source.directory) !== await realpath(expected)) throw new Error('Official Skill source is outside the resource owner cache')
    const bytes = (await readSkillFile(join(expected, 'artifact.json'), 4 * 1024 * 1024)).bytes
    if (hash(bytes) !== source.sha256) throw new Error('Official Skill source artifact changed')
    const artifact = builtinSkillShape(JSON.parse(bytes.toString('utf8')))
    if (artifact.componentId !== source.componentId || artifact.name !== source.name || artifact.version !== source.version) throw new Error('Official Skill source identity differs')
    for (const id of artifact.supersedes ?? []) if (!selected.has(id)) superseded.add(id)
  }
  if (!superseded.size) return
  const lock = options?.acquireLock ?? noLock
  return withSharedSkillOperation(targetAgentsRoot, lock, async (targetAgentsRoot, verifyRoot) => {
    const parent = join(targetAgentsRoot, 'skills'), archive = join(targetAgentsRoot, '.teams-retired-skills')
    if (!await exists(parent)) return
    await ensureRegularDirectory(parent, 'Official Skill root must be a regular directory')
    await mkdir(archive, { recursive: true, mode: 0o700 })
    const info = await lstat(archive)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Official Skill archive is not a regular directory')
    for (const id of superseded) {
      const name = id.slice('skill-'.length), target = join(parent, name)
      const unlock = await lock(join(parent, `.teams-${name}.lock`))
      try {
        if (!await exists(target)) continue
        if (await exists(join(parent, `.teams-${name}.transaction.json`)) || await exists(join(parent, `.teams-${name}.backup`))) throw new Error('Official Skill transaction needs reconciliation before retirement')
        const marker = await checkOwned(target, id)
        await verifyRoot()
        await rename(target, join(archive, `${name}-${marker.sha256}-${randomUUID()}`))
      } finally { await unlock() }
    }
  }, options)
}

export interface LegacyBuiltinRetirementResult {
  archived: Array<{ name: string; componentId: string; from: string; to: string }>
  skipped: Array<{ name: string; path: string; reason: 'unmarked-user-skill' | 'not-directory' }>
  warnings: Array<{ name: string; path: string; message: string }>
}

export async function retireLegacyChrysBuiltinSkills(
  chrysConfigRoot: string,
  candidateNames?: readonly string[],
  options?: { acquireLock?: SkillLockFn; sharedAgentsRoot?: string },
): Promise<LegacyBuiltinRetirementResult> {
  const result: LegacyBuiltinRetirementResult = { archived: [], skipped: [], warnings: [] }
  if (!isAbsolute(chrysConfigRoot)) throw new Error('Invalid legacy iCode configuration root')
  const parent = join(chrysConfigRoot, 'skills')
  let parentInfo: Awaited<ReturnType<typeof lstat>>
  try { parentInfo = await lstat(parent) } catch (error) {
    if (missing(error)) return result
    throw error
  }
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    result.warnings.push({ name: 'skills', path: parent, message: 'Legacy iCode skills directory is a symlink or non-directory; skipped migration' })
    return result
  }
  const sharedRoot = options?.sharedAgentsRoot ?? userSharedAgentsRoot()
  const isActiveRoot = async () => await realpath(chrysConfigRoot) === await physicalSharedSkillRoot(sharedRoot)
  if (await isActiveRoot()) return result
  const allowed = candidateNames ? new Set(candidateNames) : undefined
  const entries = (await readdir(parent, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  const archive = join(chrysConfigRoot, '.teams-retired-skills')
  const lock = options?.acquireLock ?? noLock
  for (const entry of entries) {
    if (entry.name.startsWith('.teams-')) continue
    if (allowed && !allowed.has(entry.name)) continue
    const target = join(parent, entry.name)
    if (entry.isSymbolicLink()) {
      result.warnings.push({ name: entry.name, path: target, message: 'Legacy Skill entry is a symbolic link; preserved untouched' })
      continue
    }
    if (!entry.isDirectory()) {
      result.skipped.push({ name: entry.name, path: target, reason: 'not-directory' })
      continue
    }
    const markerPath = join(target, markerName)
    let rawMarker: string
    try { rawMarker = (await readSkillFile(markerPath, 65_536)).bytes.toString('utf8') } catch (error) {
      if (missing(error)) {
        result.skipped.push({ name: entry.name, path: target, reason: 'unmarked-user-skill' })
        continue
      }
      result.warnings.push({ name: entry.name, path: target, message: `Legacy Skill marker could not be read: ${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    let marker: BuiltinSkillMarker
    try {
      marker = validateMarker(JSON.parse(rawMarker), `skill-${entry.name}`)
      await actualFiles(target)
    } catch (error) {
      result.warnings.push({ name: entry.name, path: target, message: `Legacy Skill marker or directory is invalid: ${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    if (await exists(join(parent, `.teams-${entry.name}.transaction.json`)) || await exists(join(parent, `.teams-${entry.name}.backup`))) {
      result.warnings.push({ name: entry.name, path: target, message: 'Legacy Skill has an unresolved transaction or backup; preserved for inspection' })
      continue
    }
    await mkdir(archive, { recursive: true, mode: 0o700 })
    const archiveInfo = await lstat(archive)
    if (!archiveInfo.isDirectory() || archiveInfo.isSymbolicLink()) {
      throw new Error('Official Skill archive is not a regular directory')
    }
    const unlock = await lock(join(parent, `.teams-${entry.name}.lock`))
    try {
      if (!await exists(target)) continue
      if (await isActiveRoot()) return result
      const destination = join(archive, `${entry.name}-legacy-${marker.sha256.slice(0, 12)}-${randomUUID()}`)
      await rename(target, destination)
      result.archived.push({ name: entry.name, componentId: marker.componentId, from: target, to: destination })
    } finally { await unlock() }
  }
  return result
}
