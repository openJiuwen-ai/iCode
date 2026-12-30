// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readSkillFile, skillPackageMaximumBytes } from './skill-file-snapshot.js'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { checkSkillPathsV2, compareSkillPaths, extendedSkillPaths, portableSkillPath, skillDirectoryPartV2, skillFilePartV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import { physicalSharedSkillRoot } from './shared-skill-address.js'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import type { ConfigurationDefinition, StoredConfigurationDefinition, ManagedSkillConflict, ResourceApplyEligibility, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export function managedLibraryRoots(dataDir: string): string[] {
  return [join(dataDir, 'packages') + sep, join(dataDir, 'copies') + sep]
}
export function isLibrarySource(dataDir: string, directory: string): boolean {
  return managedLibraryRoots(dataDir).some(root => directory.startsWith(root))
}
export const isSourceSkill = (dataDir: string, resource: ConfigurationDefinition | StoredConfigurationDefinition): boolean => resource.payload.kind === 'skill' && !isLibrarySource(dataDir, resource.payload.directory)
export function resourceApplyEligibility(dataDir: string, resource: (ConfigurationDefinition | StoredConfigurationDefinition) & Pick<SharedConfigurationResource, 'provenance'>): ResourceApplyEligibility {
  if (resource.category === 'hook') return { allowed: false, reason: 'Hook 不作为独立共享资源应用' }
  if (isSourceSkill(dataDir, resource)) return { allowed: false, reason: '此 Skill 来自 Agent 工具目录（来源资源）；请先另存本地副本，再应用副本' }
  if (resource.payload.kind === 'skill' && resource.provenance !== undefined) return { allowed: false, reason: '资源的来源目录与收编类型不匹配；请另存本地副本' }
  return { allowed: true }
}

export type SkillLockFn = (lockPath: string) => Promise<() => Promise<void>>
const noLock: SkillLockFn = async () => async () => {}

interface File { path: string; sha256: string; executable?: boolean }
interface Manifest { schemaVersion: 1 | 2; resourceId: string; files: File[] }
export interface ManagedSkillMarker {
  schemaVersion: 1 | 2
  serviceOrigin?: string
  environmentLabel?: string
  resourceId: string
  name?: string
  version?: string
  digest: string
}
export interface ManagedSkillIdentity {
  resourceId: string
  serviceOrigin?: string
  environmentLabel?: string
  name?: string
  version?: string
}
export type { ManagedSkillConflict } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
export type ManagedSkillInspection =
  | { status: 'absent'; target: string }
  | { status: 'owned'; target: string; marker: ManagedSkillMarker; actualDigest: string }
  | { status: 'foreign-managed'; target: string; marker: ManagedSkillMarker; actualDigest: string; locallyModified: boolean }
  | { status: 'local-modified'; target: string; marker: ManagedSkillMarker; actualDigest: string }
  | { status: 'unmanaged'; target: string; actualDigest: string }

export function managedSkillTargetKey(inspection: ManagedSkillInspection): string {
  return hash(JSON.stringify([inspection.target, 'marker' in inspection ? inspection.marker : null,
    'actualDigest' in inspection ? inspection.actualDigest : null, inspection.status === 'absent']))
}

export class ManagedSkillTargetChanged extends Error {
  constructor() { super('安装目标在确认后已变化，本次操作已停止。请刷新状态后重新应用。') }
}

const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const markerName = '.teams-resource.json'
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep)
const nonEmptyText = (value: unknown, max = 512): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')
const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const executableSignificant = process.platform !== 'win32'

export function userSharedAgentsRoot(environment: Record<string, string | undefined> = process.env): string {
  const home = (process.platform === 'win32' ? environment.USERPROFILE : environment.HOME) || homedir()
  if (!isAbsolute(home)) throw new Error('跨 Agent 共享 Skill 根目录无效：用户主目录必须是绝对路径')
  return join(home, '.agents')
}

export const normalizeSkillFiles = (entries: File[]) => {
  const compare = extendedSkillPaths(entries) ? compareSkillPaths : (a: File, b: File) => a.path.localeCompare(b.path)
  const canonical = [...entries].sort(compare).map(file => ({ path: file.path, sha256: file.sha256, ...(file.executable ? { executable: true } : {}) }))
  return canonical.map(file => executableSignificant ? file : { path: file.path, sha256: file.sha256 })
}
export const digestSkillFiles = (entries: File[]) => hash(JSON.stringify(normalizeSkillFiles(entries)))

function normalizeIdentity(identity: string | ManagedSkillIdentity, name: string): Required<Pick<ManagedSkillIdentity, 'resourceId' | 'name'>> & Omit<ManagedSkillIdentity, 'resourceId' | 'name'> {
  if (typeof identity === 'string') return { resourceId: identity, name }
  return { ...identity, name: identity.name ?? name }
}

function parseMarker(raw: string, location: string): ManagedSkillMarker {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new Error('受管 Skill 归属标记损坏：' + location) }
  if (!record(value) || value.schemaVersion !== 1 && value.schemaVersion !== 2 || typeof value.resourceId !== 'string' || !id.test(value.resourceId) || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)) {
    throw new Error('受管 Skill 归属标记损坏：' + location)
  }
  const allowedKeys = new Set(['schemaVersion', 'serviceOrigin', 'environmentLabel', 'resourceId', 'name', 'version', 'digest'])
  if (Object.keys(value).some(key => !allowedKeys.has(key))) throw new Error('受管 Skill 归属标记损坏：' + location)
  if (value.serviceOrigin !== undefined && !nonEmptyText(value.serviceOrigin, 1024)) throw new Error('受管 Skill 归属标记损坏：' + location)
  if (value.environmentLabel !== undefined && !nonEmptyText(value.environmentLabel, 128)) throw new Error('受管 Skill 归属标记损坏：' + location)
  if (value.name !== undefined && (typeof value.name !== 'string' || !skillNamePattern.test(value.name) || value.name.length > 64)) throw new Error('受管 Skill 归属标记损坏：' + location)
  if (value.version !== undefined && !nonEmptyText(value.version, 128)) throw new Error('受管 Skill 归属标记损坏：' + location)
  return {
    schemaVersion: value.schemaVersion,
    resourceId: value.resourceId,
    digest: value.digest,
    ...(value.serviceOrigin !== undefined ? { serviceOrigin: value.serviceOrigin } : {}),
    ...(value.environmentLabel !== undefined ? { environmentLabel: value.environmentLabel } : {}),
    ...(value.name !== undefined ? { name: value.name } : {}),
    ...(value.version !== undefined ? { version: value.version } : {}),
  }
}

export async function readManagedSkillMarker(directory: string): Promise<ManagedSkillMarker | undefined> {
  const location = join(directory, markerName)
  let raw: string
  try { raw = (await readSkillFile(location, 8192)).bytes.toString('utf8') } catch (error) { if (missing(error)) return undefined; throw error }
  return parseMarker(raw, location)
}

const manifestMaximumBytes = 65_536

export async function writeManagedSkillManifest(directory: string, resourceId: string, files: File[]) {
  const schemaVersion = extendedSkillPaths(files) ? 2 : 1
  const sorted = schemaVersion === 2 ? [...files].sort(compareSkillPaths) : files
  const location = directory + '.manifest.json'
  const manifest = { schemaVersion, resourceId, files: sorted.map(file => ({ path: file.path, sha256: file.sha256, ...(file.executable ? { executable: true } : {}) })) } satisfies Manifest
  checkedManagedSkillManifest(manifest, directory)
  const raw = JSON.stringify(manifest)
  if (Buffer.byteLength(raw) > manifestMaximumBytes) throw new Error('受管 Skill 清单超过大小限制')
  try { await lstat(location); throw new Error('受管 Skill 清单已存在') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const staged = location + '.part-' + randomUUID()
  try {
    await writeFile(staged, raw, { flag: 'wx', mode: 0o600, flush: true })
    await rename(staged, location)
  } finally { await rm(staged, { force: true }) }
}
export async function readSkillManifestValue(source: string): Promise<unknown> {
  const { bytes } = await readSkillFile(source + '.manifest.json', manifestMaximumBytes)
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}
export async function readManagedSkillLibraryManifest(source: string): Promise<Manifest> {
  return checkedManagedSkillManifest(await readSkillManifestValue(source), source)
}
export function checkedManagedSkillManifest(value: unknown, source: string): Manifest {
  if (record(value) && typeof value.schemaVersion === 'number' && Number.isSafeInteger(value.schemaVersion) && value.schemaVersion > 2) {
    throw new Error('不支持的 Skill 清单版本，请升级资源和 Agent 管理组件后重试：' + source + '.manifest.json')
  }
  if (!record(value) || value.schemaVersion !== 1 && value.schemaVersion !== 2 || typeof value.resourceId !== 'string' || !id.test(value.resourceId) || !Array.isArray(value.files) || value.files.length < 1 || value.files.length > 128 || !value.files.some(file => record(file) && file.path === 'SKILL.md') || value.files.some(file => !record(file) || typeof file.path !== 'string' || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256) || file.executable !== undefined && typeof file.executable !== 'boolean') || new Set(value.files.map(file => file.path)).size !== value.files.length) throw new Error('受管 Skill 清单损坏')
  if (value.schemaVersion === 1) {
    if (value.files.some(file => !portableSkillPath(file.path))) throw new Error('受管 Skill 清单损坏')
  } else {
    const files = value.files
    checkSkillPathsV2(files.map(file => file.path))
    if (Object.keys(value).sort().join() !== 'files,resourceId,schemaVersion' || !extendedSkillPaths(files) ||
        files.some((file, index) => index > 0 && compareSkillPaths(files[index - 1], file) >= 0 ||
          Object.keys(file).some(key => !['path', 'sha256', 'executable'].includes(key)))) throw new Error('新版受管 Skill 清单损坏')
  }
  return value as unknown as Manifest
}
async function manifest(source: string, resourceId: string): Promise<Manifest> {
  const value = await readManagedSkillLibraryManifest(source)
  if (value.resourceId !== resourceId) throw new Error('受管 Skill 清单损坏')
  return value
}
export async function readManagedSkillDirectoryFiles(directory: string, skipMarker = false): Promise<File[]> {
  const result: File[] = []
  let totalBytes = 0
  const visit = async (folder: string, prefix: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name === markerName && !prefix && skipMarker) continue
      if (entry.isSymbolicLink() || !(entry.isDirectory() ? skillDirectoryPartV2(entry.name) : skillFilePartV2(entry.name))) throw new Error('Skill 目录含无效路径或符号链接')
      const name = prefix ? prefix + '/' + entry.name : entry.name
      const path = join(folder, entry.name)
      if (entry.isDirectory()) await visit(path, name)
      else if (entry.isFile()) {
        const snapshot = await readSkillFile(path, skillPackageMaximumBytes - totalBytes)
        totalBytes += snapshot.bytes.length
        result.push({ path: name, sha256: hash(snapshot.bytes), ...(snapshot.executable ? { executable: true } : {}) })
      }
      else throw new Error('Skill 目录含非普通文件')
      if (result.length > 128) throw new Error('Skill 附件数量超限')
    }
  }
  await visit(directory, '')
  if (extendedSkillPaths(result)) {
    checkSkillPathsV2(result.map(file => file.path))
    return result.sort(compareSkillPaths)
  }
  return result.sort((a, b) => a.path.localeCompare(b.path))
}
const files = readManagedSkillDirectoryFiles
const digest = digestSkillFiles
const sameFiles = (a: File[], b: File[]) => digest(a) === digest(b)

function sameOwner(marker: ManagedSkillMarker, expected: { resourceId: string; serviceOrigin?: string }): boolean {
  if (marker.resourceId !== expected.resourceId) return false
  if (expected.serviceOrigin !== undefined && marker.serviceOrigin !== expected.serviceOrigin) return false
  return true
}

function conflictError(conflict: ManagedSkillConflict): Error & { code: ManagedSkillConflict['kind']; conflict: ManagedSkillConflict } {
  if (conflict.kind === 'unmanaged') return Object.assign(new Error('同名 Skill 没有 Teams 归属标记；请显式确认替换整个目录'), { code: 'unmanaged' as const, conflict })
  if (conflict.kind === 'foreign-managed') {
    const env = conflict.existing.environmentLabel ?? conflict.existing.serviceOrigin ?? '另一 Teams 环境'
    const ver = conflict.existing.version ? ` v${conflict.existing.version}` : ''
    const mod = conflict.locallyModified ? '（且磁盘存在本地修改）' : ''
    return Object.assign(
      new Error(`同名受管 Skill 已由 ${env} 安装（${conflict.existing.name ?? conflict.existing.resourceId}${ver}）${mod}；请显式确认替换`),
      { code: 'foreign-managed' as const, conflict },
    )
  }
  return Object.assign(
    new Error('原生 Skill 已被本地修改；请先另存或恢复，或显式确认覆盖'),
    { code: 'local-modified' as const, conflict },
  )
}

export async function inspectManagedSkillOwnership(destinationRoot: string, name: string, identity: string | ManagedSkillIdentity): Promise<
  { status: 'absent' | 'unmanaged'; target: string } | { status: 'owned' | 'foreign-managed'; target: string; marker: ManagedSkillMarker }
> {
  const expected = normalizeIdentity(identity, name)
  destinationRoot = await physicalSharedSkillRoot(destinationRoot)
  if (!isAbsolute(destinationRoot) || !id.test(expected.resourceId) || !skillNamePattern.test(name) || name.length > 64) {
    throw new Error('受管 Skill 安装参数无效')
  }
  const target = join(destinationRoot, 'skills', name)
  try {
    const parent = await lstat(dirname(target))
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('原生 Skill 目录不能是符号链接')
  } catch (error) { if (!missing(error)) throw error }
  let stat: Awaited<ReturnType<typeof lstat>>
  try { stat = await lstat(target) } catch (error) {
    if (missing(error)) return { status: 'absent', target }
    throw error
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('原生 Skill 同名路径不是普通目录')
  const marker = await readManagedSkillMarker(target)
  if (!marker) return { status: 'unmanaged', target }
  return { status: sameOwner(marker, expected) ? 'owned' : 'foreign-managed', target, marker }
}
export async function inspectManagedSkillTarget(destinationRoot: string, name: string, identity: string | ManagedSkillIdentity): Promise<ManagedSkillInspection> {
  const ownership = await inspectManagedSkillOwnership(destinationRoot, name, identity)
  if (ownership.status === 'absent') return { status: 'absent', target: ownership.target }
  if (ownership.status === 'unmanaged') {
    try {
      await lstat(join(ownership.target, '.teams-builtin-skill.json'))
      throw new Error('同名目录属于 Teams 内置 Skill，不能通过本机资源覆盖')
    } catch (error) { if (!missing(error)) throw error }
    return { status: 'unmanaged', target: ownership.target, actualDigest: digest(await files(ownership.target)) }
  }
  if (!('marker' in ownership)) throw new Error('Skill 归属状态无效')
  const actualDigest = digest(await files(ownership.target, true))
  const locallyModified = actualDigest !== ownership.marker.digest
  if (ownership.status === 'foreign-managed') return { ...ownership, status: 'foreign-managed', actualDigest, locallyModified }
  return { ...ownership, status: locallyModified ? 'local-modified' : 'owned', actualDigest }
}

export interface ManagedSkillInstallOptions {
  confirmedOverwrite?: boolean
  allowUnmanagedOverwrite?: boolean
  expectedSourceDigest?: string
  expectedTargetKey?: string
  allowConflictPlan?: boolean
  acquireLock?: SkillLockFn
  verifyRoot?: () => Promise<void>
}

export async function planManagedSkillInstall(
  root: string,
  source: string,
  destinationRoot: string,
  name: string,
  identity: string | ManagedSkillIdentity,
  options?: ManagedSkillInstallOptions,
) {
  const expected = normalizeIdentity(identity, name)
  if (!isAbsolute(root) || !isAbsolute(source) || !isAbsolute(destinationRoot) || !id.test(expected.resourceId) || !skillNamePattern.test(name) || name.length > 64) {
    throw new Error('受管 Skill 安装参数无效')
  }
  const sourceReal = await realpath(source), libraryReal = await realpath(root)
  if (!inside(join(libraryReal, 'packages'), sourceReal) && !inside(join(libraryReal, 'copies'), sourceReal)) {
    throw new Error('此 Skill 的内容目录不在 Teams 受管库中（例如来自其他 Agent 工具的目录），不能直接应用；请先在“我的资源”中另存本地副本后再应用')
  }
  const expectedManifest = await manifest(source, expected.resourceId), actual = await files(source)
  if (options?.expectedSourceDigest !== undefined && digest(expectedManifest.files) !== options.expectedSourceDigest) throw new Error('Skill 文件清单与资源目录不一致')
  if (!sameFiles(expectedManifest.files, actual)) throw new Error('受管 Skill 附件已修改；请重新获取或另存本地资源')
  const primary = (await readSkillFile(join(source, 'SKILL.md'), skillPackageMaximumBytes)).bytes.toString('utf8')
  const inspection = await inspectManagedSkillTarget(destinationRoot, name, expected)
  const targetKey = managedSkillTargetKey(inspection)
  if (options?.expectedTargetKey !== undefined && options.expectedTargetKey !== targetKey) throw new ManagedSkillTargetChanged()
  if (inspection.status === 'unmanaged') {
    if (!options?.allowUnmanagedOverwrite) throw new Error('原生 Skill 同名目录缺少归属标记（用户自有 Skill），拒绝覆盖')
    const metadata = skillFrontmatter((await readSkillFile(join(inspection.target, 'SKILL.md'), skillPackageMaximumBytes)).bytes.toString('utf8'))
    if (metadata.error || !metadata.name) throw new Error('同名目录不是有效 Skill，不能作为 Skill 覆盖：' + (metadata.error ?? '缺少 name'))
    if (options.confirmedOverwrite && options.expectedTargetKey === undefined) throw new Error('Skill 覆盖确认依据缺失，请重新应用并确认当前目录')
  }
  let conflict: ManagedSkillConflict | undefined = inspection.status === 'unmanaged' ? { kind: 'unmanaged', target: inspection.target, actualDigest: inspection.actualDigest } : undefined
  if (inspection.status === 'foreign-managed' || inspection.status === 'local-modified') {
    conflict = {
      kind: inspection.status,
      target: inspection.target,
      existing: {
        ...(inspection.marker.serviceOrigin !== undefined ? { serviceOrigin: inspection.marker.serviceOrigin } : {}),
        ...(inspection.marker.environmentLabel !== undefined ? { environmentLabel: inspection.marker.environmentLabel } : {}),
        resourceId: inspection.marker.resourceId,
        ...(inspection.marker.name !== undefined ? { name: inspection.marker.name } : {}),
        ...(inspection.marker.version !== undefined ? { version: inspection.marker.version } : {}),
        digest: inspection.marker.digest,
      },
      locallyModified: inspection.status === 'local-modified' ? true : inspection.locallyModified,
    }
  }
  if (conflict && options?.confirmedOverwrite !== true && options?.allowConflictPlan !== true) throw conflictError(conflict)
  const existing = inspection.status !== 'absent'
  const existingDigest = 'marker' in inspection ? inspection.marker.digest : undefined
  const existingMarker = 'marker' in inspection ? inspection.marker : undefined
  return {
    target: inspection.target,
    source: sourceReal,
    primary,
    digest: digest(actual),
    schemaVersion: expectedManifest.schemaVersion,
    existing,
    existingDigest,
    existingMarker,
    targetKey,
    ...(conflict ? { conflict } : {}),
  }
}

export async function locateManagedSkillInstall(destinationRoot: string, name: string, identity: string | ManagedSkillIdentity) {
  const ownership = await inspectManagedSkillOwnership(destinationRoot, name, identity)
  const { target } = ownership
  if (ownership.status === 'absent') return { target, existing: false as const, existingDigest: undefined }
  if (!('marker' in ownership)) throw new Error('原生 Skill 同名目录缺少归属标记，拒绝删除')
  if (ownership.status !== 'owned') throw new Error('原生 Skill 同名目录并非此资源所有')
  return { target, existing: true as const, existingDigest: ownership.marker.digest, existingMarker: ownership.marker }
}

export async function installManagedSkill(
  root: string,
  source: string,
  destinationRoot: string,
  name: string,
  identity: string | ManagedSkillIdentity,
  options?: ManagedSkillInstallOptions,
) {
  const expected = normalizeIdentity(identity, name)
  const requestedRoot = destinationRoot
  destinationRoot = await physicalSharedSkillRoot(requestedRoot)
  const verifyRoot = async () => {
    await options?.verifyRoot?.()
    if (await physicalSharedSkillRoot(requestedRoot) !== destinationRoot) throw new ManagedSkillTargetChanged()
  }
  const parent = join(destinationRoot, 'skills')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const parentStat = await lstat(parent)
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error('原生 Skill 目录不能是符号链接')
  const unlock = await (options?.acquireLock ?? noLock)(join(parent, '.teams-skill-' + name + '.lock'))
  const staged = join(parent, '.teams-stage-' + randomUUID())
  const backup = join(parent, '.teams-backup-' + randomUUID())
  try {
    const plan = await planManagedSkillInstall(root, source, destinationRoot, name, expected, {
      confirmedOverwrite: options?.confirmedOverwrite,
      allowUnmanagedOverwrite: options?.allowUnmanagedOverwrite,
      expectedSourceDigest: options?.expectedSourceDigest,
      expectedTargetKey: options?.expectedTargetKey,
    })
    const markerPayload: ManagedSkillMarker = {
      schemaVersion: plan.schemaVersion,
      serviceOrigin: expected.serviceOrigin ?? 'local',
      environmentLabel: expected.environmentLabel ?? 'local',
      resourceId: expected.resourceId,
      name: expected.name,
      ...(expected.version !== undefined ? { version: expected.version } : {}),
      digest: plan.digest,
    }
    const markerMatches = plan.existingMarker !== undefined
      && plan.existingMarker.schemaVersion === markerPayload.schemaVersion
      && plan.existingMarker.resourceId === markerPayload.resourceId
      && plan.existingMarker.serviceOrigin === markerPayload.serviceOrigin
      && plan.existingMarker.environmentLabel === markerPayload.environmentLabel
      && plan.existingMarker.name === markerPayload.name
      && plan.existingMarker.version === markerPayload.version
      && plan.existingMarker.digest === markerPayload.digest
    if (plan.existing && !plan.conflict && markerMatches && digest(await files(plan.target, true)) === plan.digest) {
      await verifyRoot()
      return plan
    }
    await mkdir(staged, { mode: 0o700 })
    let backedUp = false
    try {
      let remaining = skillPackageMaximumBytes
      for (const file of (await manifest(source, expected.resourceId)).files) {
        const snapshot = await readSkillFile(join(source, ...file.path.split('/')), remaining)
        remaining -= snapshot.bytes.length
        if (hash(snapshot.bytes) !== file.sha256 || (executableSignificant && snapshot.executable !== !!file.executable)) throw new Error('受管 Skill 在安装期间已修改')
        const destination = join(staged, ...file.path.split('/'))
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, snapshot.bytes, { flag: 'wx', mode: file.executable ? 0o700 : 0o600, flush: true })
      }
      await writeFile(join(staged, markerName), JSON.stringify(markerPayload), { flag: 'wx', mode: 0o600, flush: true })
      const current = await inspectManagedSkillTarget(destinationRoot, name, expected)
      if (managedSkillTargetKey(current) !== plan.targetKey) throw new ManagedSkillTargetChanged()
      await verifyRoot()
      if (plan.existing) { await rename(plan.target, backup); backedUp = true }
      await rename(staged, plan.target)
      if (backedUp) await rm(backup, { recursive: true })
      return plan
    } catch (error) {
      if (backedUp) {
        try { await rename(backup, plan.target) } catch (rollback) { throw new AggregateError([error, rollback], 'Skill 安装与回滚均失败；请检查原生目录') }
      }
      throw error
    } finally { await rm(staged, { recursive: true, force: true }) }
  } finally { await unlock() }
}

async function removePlannedSkillInstall(destinationRoot: string, plan: { target: string; existing: boolean; existingDigest?: string }, confirmModified?: boolean, verifyRoot?: () => Promise<void>) {
  if (!plan.existing) return { removed: false as const, target: plan.target }
  if (plan.existingDigest === undefined || digest(await files(plan.target, true)) !== plan.existingDigest) {
    if (confirmModified !== true) return { removed: false as const, modified: true as const, target: plan.target }
  }
  await verifyRoot?.()
  if (await physicalSharedSkillRoot(destinationRoot) !== dirname(dirname(plan.target))) throw new ManagedSkillTargetChanged()
  await rm(plan.target, { recursive: true, force: true })
  return { removed: true as const, target: plan.target }
}

export async function unapplyManagedSkill(_root: string, _source: string, destinationRoot: string, name: string, identity: string | ManagedSkillIdentity, confirmModified?: boolean, acquireLock?: SkillLockFn, verifyRoot?: () => Promise<void>) {
  const plan = await locateManagedSkillInstall(destinationRoot, name, identity)
  if (!plan.existing) throw new Error('受管 Skill 尚未安装到共享目录')
  const unlock = await (acquireLock ?? noLock)(join(dirname(plan.target), '.teams-skill-' + name + '.lock'))
  try {
    const fresh = await locateManagedSkillInstall(destinationRoot, name, identity)
    if (!fresh.existing) throw new Error('受管 Skill 尚未安装到共享目录')
    if (fresh.target !== plan.target) throw new ManagedSkillTargetChanged()
    return await removePlannedSkillInstall(destinationRoot, fresh, confirmModified, verifyRoot)
  } finally { await unlock() }
}

export async function verifyManagedSkillInstall(destinationRoot: string, name: string, identity: string | ManagedSkillIdentity) {
  const plan = await locateManagedSkillInstall(destinationRoot, name, identity)
  if (!plan.existing) throw new Error('受管 Skill 尚未安装到共享目录')
  if (plan.existingDigest === undefined || digest(await files(plan.target, true)) !== plan.existingDigest) return { existing: true as const, modified: true as const, target: plan.target }
  return { existing: true as const, modified: false as const, target: plan.target }
}

export async function removeManagedSkillInstall(_root: string, _source: string, destinationRoot: string, name: string, identity: string | ManagedSkillIdentity, confirmModified?: boolean, acquireLock?: SkillLockFn) {
  const plan = await locateManagedSkillInstall(destinationRoot, name, identity)
  if (!plan.existing) return { removed: false as const, target: plan.target }
  const unlock = await (acquireLock ?? noLock)(join(dirname(plan.target), '.teams-skill-' + name + '.lock'))
  try {
    const fresh = await locateManagedSkillInstall(destinationRoot, name, identity)
    if (fresh.target !== plan.target) throw new ManagedSkillTargetChanged()
    return await removePlannedSkillInstall(destinationRoot, fresh, confirmModified)
  } finally { await unlock() }
}
