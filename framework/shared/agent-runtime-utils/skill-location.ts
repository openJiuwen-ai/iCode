// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { reservedSkillPart } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import { readSkillFile } from './skill-file-snapshot.js'

export interface SkillLink {
  path: string
  target: string
}

export interface SkillLocation {
  path: string
  entryPath: string
  realPath: string
  kind: 'file' | 'directory' | 'missing'
  links: SkillLink[]
}

export interface CheckedSkillLocation extends SkillLocation {
  identity: string
  size: number
}

export interface SkillReadAccess {
  assertAllowed: (location: Readonly<SkillLocation>) => Promise<void>
  signal?: AbortSignal
}

export const sameSkillLocation = (a: string, b: string): boolean => relative(a, b) === ''

export function withinSkillDirectory(directory: string, target: string): boolean {
  const suffix = relative(directory, target)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep)
}

function requireLocalPath(path: string) {
  if (/^[\\/]{2}|^\\\?\?\\|^[a-z][a-z\d+.-]+:\/\//i.test(path) || path.includes('\0')) {
    throw new Error('Skill 不能访问网络位置或设备路径')
  }
}

function relativeParts(path: string) {
  return path.slice(parse(path).root.length).split(process.platform === 'win32' ? /[\\/]/ : '/').filter(Boolean)
}

export async function resolveSkillLocation(location: string, path: string, signal?: AbortSignal) {
  requireLocalPath(location)
  if (!isAbsolute(location)) throw new Error('Skill 来源必须为本机绝对路径')
  const links: SkillLink[] = []
  const visited = new Set<string>()
  let parent = parse(location).root
  const pending = relativeParts(location)
  while (pending.length) {
    signal?.throwIfAborted()
    const part = pending.shift()!
    if (part === '.') continue
    if (part === '..') {
      parent = dirname(parent)
      continue
    }
    const next = join(parent, part)
    let stat
    try { stat = await lstat(next) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !links.length) throw error
      return { links, realPath: join(next, ...pending), kind: 'missing' as const }
    }
    if (!stat.isSymbolicLink()) {
      if (pending.length && !stat.isDirectory()) throw new Error('Skill 路径包含非目录项：' + path)
      parent = next
      continue
    }
    const key = JSON.stringify([next, pending])
    if (visited.has(key) || links.length >= 40) throw new Error('Skill 链接循环或层数过多：' + path)
    visited.add(key)
    const target = await readlink(next)
    requireLocalPath(target)
    links.push({ path: next, target })
    if (isAbsolute(target)) parent = resolve(parent, parse(target).root)
    pending.unshift(...relativeParts(target))
  }
  const physical = await realpath(parent)
  requireLocalPath(physical)
  if (!sameSkillLocation(parent, physical)) {
    const raw = await lstat(parent, { bigint: true }), canonical = await lstat(physical, { bigint: true })
    if (raw.isSymbolicLink() || raw.dev !== canonical.dev || raw.ino !== canonical.ino) throw new Error('Skill 路径在核对时已变化：' + path)
  }
  return { links, realPath: physical }
}

export async function storedSkillRoot(directory: string) {
  if (process.platform !== 'win32' || !/~[0-9]/.test(directory)) return directory
  let location
  try { location = await resolveSkillLocation(directory, '.') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return directory
    throw error
  }
  return location.links.length ? directory : location.realPath
}

export async function inspectSkillLocation(entryPath: string, path: string, access: SkillReadAccess): Promise<CheckedSkillLocation> {
  access.signal?.throwIfAborted()
  const { realPath, links, kind } = await resolveSkillLocation(entryPath, path, access.signal)
  if (reservedSkillPart(basename(realPath))) throw new Error('Skill 路径指向 Teams 受管标记或保留文件：' + path)
  if (sameSkillLocation(realPath, dirname(realPath)) || sameSkillLocation(realPath, homedir())) {
    throw new Error('请选择磁盘根目录或用户主目录之下的具体目录：' + path)
  }
  const base = { path, entryPath, realPath, links }
  if (kind === 'missing') {
    const missing = { ...base, kind, identity: '', size: 0 }
    await access.assertAllowed(missing)
    return missing
  }
  const info = await lstat(realPath, { bigint: true })
  if (!info.isFile() && !info.isDirectory()) throw new Error('Skill 含特殊文件或核对时发生变化：' + path)
  const location = {
    ...base, kind: info.isDirectory() ? 'directory' as const : 'file' as const,
    identity: [info.dev, info.ino, info.mode, ...(info.isFile() ? [info.size, info.mtimeNs, info.ctimeNs] : [])].join('-'),
    size: Number(info.size),
  }
  await access.assertAllowed(location)
  access.signal?.throwIfAborted()
  return location
}

export function assertSkillLocationUnchanged(expected: CheckedSkillLocation, actual: CheckedSkillLocation): void {
  if (actual.realPath !== expected.realPath || actual.kind !== expected.kind || actual.identity !== expected.identity
    || JSON.stringify(actual.links) !== JSON.stringify(expected.links)) {
    throw new Error('Skill 文件或链接已变化，请重新核对：' + expected.path)
  }
}

export async function verifySkillLocation(location: CheckedSkillLocation, access: SkillReadAccess) {
  assertSkillLocationUnchanged(location, await inspectSkillLocation(location.entryPath, location.path, access))
}

export async function readCheckedSkillFile(location: CheckedSkillLocation, remaining: number, access: SkillReadAccess) {
  if (location.kind !== 'file') throw new Error('无法读取 Skill 文件：' + location.path)
  await verifySkillLocation(location, access)
  const file = await readSkillFile(location.realPath, remaining)
  await verifySkillLocation(location, access)
  return file
}
