// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

export const MAX_DISCOVERED_REPOSITORIES = 16

export interface RepositoryIdentity {
  root: string
  commonDir: string
  identity: string
}

export const repositoryIdentityKey = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path)

export const repositoryIdentityFor = (commonDir: string): string => createHash('sha256').update(repositoryIdentityKey(commonDir)).digest('hex')

export async function isRepository(directory: string): Promise<boolean> {
  try {
    const marker = await stat(join(directory, '.git'))
    return marker.isDirectory() || marker.isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function discoverRepositoryRoot(cwd: string): Promise<string | undefined> {
  return await containingRepository(resolve(cwd), new Map())
}

const GIT_METADATA_MAX_BYTES = 8 * 1024

export type RepositoryIdentityFailure =
  | 'not-repository'
  | 'missing-git-metadata'
  | 'malformed-git-file'
  | 'malformed-commondir'
  | 'invalid-git-directory'

export class RepositoryIdentityError extends Error {
  constructor(readonly root: string, readonly reason: RepositoryIdentityFailure, detail: string) {
    super(detail)
    this.name = 'RepositoryIdentityError'
  }
}

export async function resolveRepositoryIdentity(rootInput: string): Promise<RepositoryIdentity> {
  if (!isAbsolute(rootInput)) throw new RepositoryIdentityError(rootInput, 'not-repository', `仓库根必须是绝对路径：${rootInput}`)
  const root = (await realpath(rootInput)).replace(/[\\/]+$/, '')
  const marker = join(root, '.git')
  let markerInfo
  try {
    markerInfo = await stat(marker)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new RepositoryIdentityError(root, 'missing-git-metadata', `仓库根没有 .git 元数据：${marker}`)
    }
    throw error
  }
  let commonDir: string
  if (markerInfo.isDirectory()) {
    commonDir = await canonicalGitDirectory(marker, root)
  } else if (markerInfo.isFile()) {
    const pointer = await readGitMetadata(marker, root, 'malformed-git-file')
    const first = pointer?.split(/\r?\n/).map(line => line.trim()).find(Boolean)
    const match = first === undefined ? null : /^gitdir:\s*(.+)$/.exec(first)
    if (match === null) throw new RepositoryIdentityError(root, 'malformed-git-file', `.git 文件不是合法的 gitdir 指针：${marker}`)
    const gitDir = await canonicalGitDirectory(resolve(root, match[1]!), root)
    const common = await readGitMetadata(join(gitDir, 'commondir'), root, 'malformed-commondir')
    if (common === undefined) commonDir = gitDir
    else {
      const value = common.trim()
      if (!value || value.includes('\0')) throw new RepositoryIdentityError(root, 'malformed-commondir', `git commondir 指针为空或非法：${join(gitDir, 'commondir')}`)
      commonDir = await canonicalGitDirectory(resolve(gitDir, value), root)
    }
  } else {
    throw new RepositoryIdentityError(root, 'not-repository', `.git 不是目录或 gitdir 指针文件：${marker}`)
  }
  return { root, commonDir, identity: repositoryIdentityFor(commonDir) }
}

async function readGitMetadata(path: string, root: string, reason: RepositoryIdentityFailure): Promise<string | undefined> {
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!info.isFile() || info.size > GIT_METADATA_MAX_BYTES) {
    throw new RepositoryIdentityError(root, reason, `Git 元数据文件不是普通文件或超出大小上限：${path}`)
  }
  return await readFile(path, 'utf8')
}

async function canonicalGitDirectory(path: string, root: string): Promise<string> {
  let info
  try {
    info = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new RepositoryIdentityError(root, 'invalid-git-directory', `Git 目录不存在：${path}`)
    }
    throw error
  }
  if (!info.isDirectory()) throw new RepositoryIdentityError(root, 'invalid-git-directory', `Git 目录不是目录：${path}`)
  return (await realpath(path)).replace(/[\\/]+$/, '')
}

export interface ContainingDiscoveryOptions {
  limit?: number
}

export interface ContainingRepositoryMap {
  byPath: Map<string, string>
  roots: string[]
  unresolved: number
  truncated: number
}

export async function mapContainingRepositories(paths: readonly string[], options: ContainingDiscoveryOptions = {}): Promise<ContainingRepositoryMap> {
  const limit = options.limit ?? MAX_DISCOVERED_REPOSITORIES
  const cache = new Map<string, string | undefined>()
  const byPath = new Map<string, string>()
  const roots: string[] = []
  let unresolved = 0
  let truncated = 0
  for (const path of paths) {
    if (!isAbsolute(path)) {
      unresolved += 1
      continue
    }
    const root = await containingRepository(dirname(resolve(path)), cache)
    if (root === undefined) {
      unresolved += 1
      continue
    }
    if (!roots.includes(root)) {
      if (roots.length >= limit) {
        truncated += 1
        continue
      }
      roots.push(root)
    }
    byPath.set(path, root)
  }
  return { byPath, roots, unresolved, truncated }
}

export async function discoverContainingRepositories(paths: readonly string[], options: ContainingDiscoveryOptions = {}): Promise<string[]> {
  return (await mapContainingRepositories(paths, options)).roots
}

async function containingRepository(directory: string, cache: Map<string, string | undefined>): Promise<string | undefined> {
  const visited: string[] = []
  let current = directory
  let result: string | undefined
  for (;;) {
    if (cache.has(current)) { result = cache.get(current); break }
    visited.push(current)
    if (await isRepository(current)) { result = current; break }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const item of visited) cache.set(item, result)
  return result
}

export function isWithin(directory: string, path: string): boolean {
  if (!isAbsolute(directory) || !isAbsolute(path)) return false
  const normalize = (value: string) => {
    const trimmed = value.replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
  }
  const base = normalize(directory)
  const target = normalize(path)
  if (target === base) return true
  return target.startsWith(base.length === 0 ? sep : `${base}${sep}`)
}

export interface ContainedRepositories<T> {
  repositories: T[]
  skipped: number
  vanished: string[]
}

export async function containingKnownRepositories<T extends { root: string }>(
  directory: string, known: readonly T[], options: ContainingDiscoveryOptions = {},
): Promise<ContainedRepositories<T>> {
  const limit = options.limit ?? MAX_DISCOVERED_REPOSITORIES
  const repositories: T[] = []
  const vanished: string[] = []
  let skipped = 0
  for (const item of known) {
    if (!isWithin(directory, item.root)) continue
    if (repositories.length >= limit) { skipped += 1; continue }
    if (!await isRepository(item.root)) { vanished.push(item.root); continue }
    repositories.push(item)
  }
  return { repositories, skipped, vanished }
}
