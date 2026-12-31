// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { opendir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { inspectSkillDocument, skillCredentialRisk, skillPrimaryMaximumBytes, type SkillCredentialRisk, type SkillNotice } from './skill-document.js'
import { skillPackageMaximumBytes } from './skill-file-snapshot.js'
import { inspectSkillLocation, readCheckedSkillFile, sameSkillLocation, verifySkillLocation, withinSkillDirectory, type CheckedSkillLocation, type SkillLink, type SkillReadAccess } from './skill-location.js'
import { checkSkillPathsV2 } from './skill-frontmatter.js'
export { checkSkillPathsV2 } from './skill-frontmatter.js'
import { compareSkillPaths, skillDirectoryPartV2, skillFilePartV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
export { compareSkillPaths } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'

export type SkillSourceOrigin =
  | { kind: 'shared' | 'custom' | 'local' }
  | { kind: 'agent'; label: string; instanceId?: string }
  | { kind: 'project'; projectName?: string; worktree?: string }

export interface SkillSourceInput extends SkillReadAccess {
  entryRoot: string
  origin: SkillSourceOrigin
  expectedRealRoot?: string
  managedName?: string
}

export interface SkillFileEvidence {
  path: string
  sha256: string
  executable?: true
}

export type SkillSourceEntry =
  | ({ kind: 'file' } & SkillFileEvidence)
  | ({ kind: 'primary-link'; realPath: string; links: SkillLink[] } & SkillFileEvidence)
  | { kind: 'attachment-link'; path: string; realPath: string; links: SkillLink[]; targetKind: 'directory' | 'file' | 'missing' }

export interface SkillSourceSnapshot {
  entryRoot: string
  realRoot: string
  rootLinks: SkillLink[]
  origin: SkillSourceOrigin
  entries: SkillSourceEntry[]
}

export interface SkillSourceCheck {
  status: 'ready' | 'confirmation-required'
  name: string
  description?: string
  snapshot: SkillSourceSnapshot
  contentDigest: string
  key: string
  references: string[]
  notices: SkillNotice[]
  risks: SkillCredentialRisk[]
}

export const skillMaximumFiles = 128
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export function skillFileEvidence(path: string, file: { bytes: Buffer; executable: boolean }): SkillFileEvidence {
  return { path, sha256: digest(file.bytes), ...(process.platform !== 'win32' && file.executable ? { executable: true } : {}) }
}

export function digestSkillSource(source: SkillSourceSnapshot): string {
  const entries = [...source.entries].sort(compareSkillPaths).map(item => [
    item.path, item.kind,
    ...(item.kind === 'attachment-link' ? [item.targetKind] : [item.sha256, !!item.executable]),
    ...(item.kind === 'file' ? [] : [item.realPath, item.links.map(link => [link.path, link.target])]),
  ])
  return digest(JSON.stringify([2, source.entryRoot, source.realRoot, source.rootLinks.map(link => [link.path, link.target]),
    Object.entries(source.origin).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), entries]))
}

export function serializeSkillSourceManifest(resourceId: string, snapshot: SkillSourceSnapshot): string {
  const json = JSON.stringify({ schemaVersion: 2, resourceId, ...snapshot })
  if (Buffer.byteLength(json) > 65_536) throw new Error('Skill 来源清单超过 64 KiB，请减少文件或缩短路径')
  return json
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && !!value && !value.includes('\0')
const absolute = (value: unknown): value is string => text(value) && isAbsolute(value)
const keys = (value: Record<string, unknown>, names: string[]) => Object.keys(value).every(key => names.includes(key))
function validOrigin(value: unknown) {
  if (!object(value)) return false
  if (value.kind === 'shared' || value.kind === 'custom' || value.kind === 'local') return keys(value, ['kind'])
  if (value.kind === 'agent') return keys(value, ['kind', 'label', 'instanceId']) && text(value.label) && (value.instanceId === undefined || text(value.instanceId))
  return value.kind === 'project' && keys(value, ['kind', 'projectName', 'worktree']) &&
    (value.projectName === undefined || text(value.projectName)) && (value.worktree === undefined || absolute(value.worktree))
}
function validLinks(value: unknown, minimum: number) {
  return Array.isArray(value) && value.length >= minimum && value.length <= 40 && value.every(link =>
    object(link) && keys(link, ['path', 'target']) && absolute(link.path) && text(link.target))
}
function validEntry(value: unknown): value is SkillSourceEntry {
  if (!object(value) || !text(value.path)) return false
  if (value.kind === 'attachment-link') return value.path !== 'SKILL.md' && keys(value, ['kind', 'path', 'realPath', 'links', 'targetKind']) &&
    absolute(value.realPath) && validLinks(value.links, 1) && ['directory', 'file', 'missing'].some(kind => value.targetKind === kind)
  if (!text(value.sha256) || !/^[a-f0-9]{64}$/.test(value.sha256) || value.executable !== undefined && value.executable !== true) return false
  const fields = ['kind', 'path', 'sha256', 'executable']
  if (value.kind === 'file') return keys(value, fields)
  return value.kind === 'primary-link' && value.path === 'SKILL.md' && keys(value, [...fields, 'links', 'realPath']) &&
    absolute(value.realPath) && validLinks(value.links, 1)
}

export function checkedSkillSourceManifest(value: unknown, id: string, directory: string, expectedDigest: string): SkillSourceSnapshot {
  if (!object(value) || value.schemaVersion !== 2 || value.resourceId !== id || !keys(value, ['schemaVersion', 'resourceId', 'entryRoot', 'realRoot', 'rootLinks', 'origin', 'entries']) ||
    !absolute(value.entryRoot) || value.realRoot !== directory || !validOrigin(value.origin) || !validLinks(value.rootLinks, 0) ||
    !Array.isArray(value.entries) || value.entries.length > skillMaximumFiles || !value.entries.every(validEntry) ||
    !value.entries.some(entry => entry.path === 'SKILL.md')) throw new Error('来源 Skill 清单损坏或不属于当前卡片')
  checkSkillPathsV2(value.entries.map(entry => entry.path))
  const { entryRoot, realRoot, origin, rootLinks, entries } = value
  const snapshot = { entryRoot, realRoot, origin, rootLinks, entries } as SkillSourceSnapshot
  if (digestSkillSource(snapshot) !== expectedDigest) throw new Error('来源 Skill 清单与资源目录不一致')
  return snapshot
}

function checkDirectoryCycles(root: string, directories: CheckedSkillLocation[]) {
  const edges = new Map<string, string[]>()
  const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
  for (const directory of directories) {
    if (withinSkillDirectory(directory.realPath, dirname(directory.entryPath))) throw new Error('Skill 目录链接循环：' + directory.path)
    if (!withinSkillDirectory(root, directory.realPath)) continue
    const parent = key(dirname(directory.entryPath))
    if (!edges.has(parent)) edges.set(parent, [])
    edges.get(parent)!.push(key(directory.realPath))
  }
  const visiting = new Set<string>(), checked = new Set<string>()
  function visit(path: string) {
    if (visiting.has(path)) throw new Error('Skill 目录链接循环：' + relative(root, path))
    if (checked.has(path)) return
    visiting.add(path)
    for (const next of edges.get(path) ?? []) visit(next)
    visiting.delete(path)
    checked.add(path)
  }
  visit(key(root))
}

function knownReference(path: string, snapshot: SkillSourceSnapshot, directories: Set<string>): boolean {
  for (;;) {
    if (directories.has(path) || snapshot.entries.some(file => file.path === path)) return true
    const link = snapshot.entries.find(item => item.kind === 'attachment-link' && path.startsWith(item.path + '/'))
    if (link?.kind !== 'attachment-link' || link.targetKind === 'file') return false
    if (link.targetKind === 'missing' || !withinSkillDirectory(snapshot.realRoot, link.realPath)) return true
    path = relative(snapshot.realRoot, link.realPath).split(sep).join('/') + path.slice(link.path.length)
  }
}

export async function inspectSkillSource(input: SkillSourceInput): Promise<SkillSourceCheck> {
  const { entryRoot, origin } = input
  const root = await inspectSkillLocation(entryRoot, '.', input)
  if (root.kind !== 'directory') throw new Error('Skill 来源目录不可用，请重新核对目录')
  const realRoot = root.realPath
  if (input.expectedRealRoot && !sameSkillLocation(input.expectedRealRoot, realRoot)) throw new Error('Skill 来源目录已改指，请重新指定来源')
  const files: CheckedSkillLocation[] = [], directories: CheckedSkillLocation[] = []
  const contents = new Map<CheckedSkillLocation, Set<string>>()
  async function walk(directory: CheckedSkillLocation, prefix: string) {
    const names = new Set<string>(), entries = new Set<string>()
    contents.set(directory, entries)
    for await (const item of await opendir(directory.realPath)) {
      input.signal?.throwIfAborted()
      const path = prefix + item.name
      if (names.has(item.name.toLowerCase())) throw new Error('Skill 路径大小写冲突：' + path)
      names.add(item.name.toLowerCase())
      entries.add(item.name)
      if (!skillFilePartV2(item.name)) throw new Error('Skill 路径无效或为保留文件：' + path)
      const location = await inspectSkillLocation(join(directory.realPath, item.name), path, input)
      if (location.kind === 'directory') {
        if (!skillDirectoryPartV2(item.name)) throw new Error('Skill 目录名无效：' + path)
        directories.push(location)
        if (!location.links.length) {
          await walk(location, path + '/')
          continue
        }
      }
      files.push(location)
      if (files.length > skillMaximumFiles) throw new Error('Skill 来源清单超过 128 项：' + path)
    }
    await verifySkillLocation(directory, input)
  }
  await walk(root, '')
  checkDirectoryCycles(realRoot, directories)
  files.sort(compareSkillPaths)
  checkSkillPathsV2(files.map(item => item.path))
  const primary = files.find(item => item.path === 'SKILL.md')
  if (primary?.kind !== 'file') throw new Error('请提供可读取的普通文件或有效文件链接 SKILL.md')
  if (primary.size > skillPrimaryMaximumBytes) throw new Error('SKILL.md 超过 256 KiB，请缩小主文件后重试')
  const main = await readCheckedSkillFile(primary, skillPrimaryMaximumBytes, input)
  const { name, description, references, risks } = inspectSkillDocument(main.bytes, realRoot, input.managedName)
  const notices: SkillNotice[] = [...references.notices]
  const entries: SkillSourceEntry[] = []
  let remaining = skillPackageMaximumBytes - main.bytes.length
  for (const location of files) {
    const { links, path, realPath, kind } = location
    if (links.length && location !== primary) {
      entries.push({ kind: 'attachment-link', path, realPath, links, targetKind: kind })
      if (kind === 'missing') notices.push({ code: 'broken-link', path })
      continue
    }
    if (location !== primary && location.size > remaining) throw new Error('Skill 文件总量超过 1 GiB：' + path)
    const file = location === primary ? main : await readCheckedSkillFile(location, remaining, input)
    if (location !== primary) remaining -= file.bytes.length
    const risk = skillCredentialRisk(path, file.bytes)
    if (risk && !risks.some(item => item.path === risk.path && item.ruleId === risk.ruleId)) risks.push(risk)
    const evidence = skillFileEvidence(path, file)
    entries.push(links.length ? { kind: 'primary-link', ...evidence, realPath, links } : { kind: 'file', ...evidence })
  }
  const snapshot = { entryRoot, realRoot, rootLinks: root.links, origin, entries }
  const folders = new Set(directories.map(directory => directory.path))
  for (const path of references.paths) {
    if (!knownReference(path, snapshot, folders)) notices.push({ code: 'missing-reference', path })
  }
  for (const file of files) await verifySkillLocation(file, input)
  for (const [directory, entries] of contents) {
    await verifySkillLocation(directory, input)
    for await (const item of await opendir(directory.realPath)) {
      input.signal?.throwIfAborted()
      if (!entries.delete(item.name)) throw new Error('Skill 目录内容已变化，请重新核对：' + directory.path)
    }
    if (entries.size) throw new Error('Skill 目录内容已变化，请重新核对：' + directory.path)
  }
  const contentDigest = digestSkillSource(snapshot)
  const key = digest(JSON.stringify([contentDigest, risks, root.identity, files.map(file => file.links.length && file !== primary ? null : file.identity)]))
  return { status: risks.length ? 'confirmation-required' : 'ready', name, ...(description ? { description } : {}), snapshot, contentDigest, key,
    references: references.paths, notices, risks }
}

export async function verifySkillSource(input: SkillSourceInput, expected: SkillSourceCheck): Promise<SkillSourceCheck> {
  if (input.expectedRealRoot && !sameSkillLocation(input.expectedRealRoot, expected.snapshot.realRoot)) throw new Error('Skill 来源目录不匹配，请重新核对')
  const actual = await inspectSkillSource({ ...input, expectedRealRoot: expected.snapshot.realRoot })
  if (actual.key !== expected.key) throw new Error('Skill 来源、文件或链接已变化，请重新核对')
  return actual
}
