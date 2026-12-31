// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { resolveGitEnvironment } from '@icode-teams/plugin-sdk/node/git-environment'
export { buildGitEnvironment, resolveGitEnvironment } from '@icode-teams/plugin-sdk/node/git-environment'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, opendir, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path'
import type { DirectoryBinding, DirectoryResolution, ProjectRepository, WorkspaceScan } from '../contract.js'
import { repositoryIdentity, fail } from '../shared/validation.js'
const execute = promisify(execFile)
export function sameCanonicalPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    const norm = (value: string) => {
      const normalized = win32.normalize(value)
      const root = win32.parse(normalized).root
      return (normalized === root ? normalized : normalized.replace(/\\+$/, '')).toLowerCase()
    }
    return norm(a) === norm(b)
  }
  return a === b
}
type DirectoryInspection = Omit<Extract<DirectoryResolution, { valid: true }>, 'subject'> | Extract<DirectoryResolution, { valid: false }>
export async function inspectDirectory(root: string, binding?: DirectoryBinding): Promise<DirectoryInspection> {
  const rejected = (reason: Extract<DirectoryResolution, { valid: false }>['reason'], diagnostic: string): DirectoryInspection => ({ contractVersion: 1, valid: false, reason, diagnostic, ...(binding ? { binding } : {}) })
  if (!isAbsolute(root) || root.includes('\0')) return fail(400, 'invalid-directory', 'directory must be an absolute path')
  let canonical: string
  try {
    if (!(await stat(root)).isDirectory()) return rejected('not-directory', 'Selected path is not a directory')
    canonical = await realpath(root)
    await access(canonical, constants.R_OK | constants.X_OK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return rejected('directory-missing', 'Selected directory does not exist')
    if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return rejected('directory-inaccessible', 'Selected directory is not readable or searchable')
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return rejected('not-directory', 'Selected path contains a non-directory component')
    throw error
  }
  return { contractVersion: 1, valid: true, root: canonical, binding: binding ? { ...binding, root: canonical } : { projectId: '', bindingId: '', revision: 0, root: canonical } }
}

const ignored = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'coverage', 'target', '.cache', '.next', '.venv', '.pnpm-store', '.demo-data'])
async function metadataLine(path: string): Promise<string> {
  if (!(await lstat(path)).isFile() || !sameCanonicalPath(await realpath(path), path)) throw new Error('unsupported Git metadata link')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > 8192) throw new Error('invalid Git metadata')
    const buffer = Buffer.alloc(8193), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) throw new Error('Git metadata changed')
    return buffer.toString('utf8',0,bytesRead).replace(/\r?\n$/, '')
  } finally { await handle.close() }
}
async function gitMetadata(directory: string, linked: boolean, env: Record<string, string>) {
  const marker = join(directory,'.git')
  let gitDir = marker, common = marker
  if (linked) {
    const line = await metadataLine(marker)
    if (!line.startsWith('gitdir: ')) throw new Error('invalid worktree marker')
    const resolvedGitDir = resolve(directory, line.slice(8))
    const realGitDir = await realpath(resolvedGitDir)
    if (!sameCanonicalPath(realGitDir, resolvedGitDir)) throw new Error('invalid worktree registration')
    gitDir = realGitDir
    common = dirname(dirname(gitDir))
    if (!sameCanonicalPath(dirname(gitDir), join(common, 'worktrees')) ||
      !sameCanonicalPath(resolve(gitDir, await metadataLine(join(gitDir, 'commondir'))), common) ||
      !sameCanonicalPath(resolve(gitDir, await metadataLine(join(gitDir, 'gitdir'))), marker)) throw new Error('invalid worktree registration')
  }
  if (!linked) {
    try { await lstat(join(marker, 'commondir')); throw new Error('unsupported linked Git directory') }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause }
  }
  for (const path of [join(common,'objects'), join(common,'refs')]) {
    if (!(await lstat(path)).isDirectory() || !sameCanonicalPath(await realpath(path), path)) throw new Error('unsupported Git database layout')
  }
  for (const path of [join(common,'config'), join(gitDir,'HEAD'), join(gitDir,'config.worktree')]) {
    let info
    try { info = await lstat(path) } catch (cause) { if (path.endsWith('config.worktree') && (cause as NodeJS.ErrnoException).code === 'ENOENT') continue; throw cause }
    if (!info.isFile() || !sameCanonicalPath(await realpath(path), path)) throw new Error('unsupported Git metadata link')
    if (path !== join(gitDir, 'HEAD')) {
      try {
        await execute('git', ['config', '--no-includes', '--file', path, '--name-only', '--get-regexp', '^include(if\\..*)?\\.path$'], { cwd:parse(directory).root, env, timeout:3000, maxBuffer:65536, windowsHide:true })
        throw new Error('Git configuration includes are outside the discovery contract')
      } catch (cause) {
        if ((cause as {code?:number}).code !== 1 || (cause as {stderr?:string}).stderr !== '') throw cause
      }
    }
  }
  return { common, linked }
}
export async function siblingCheckoutRoots(membership: { root: string; common: string; linked: boolean }): Promise<string[]> {
  const candidates: string[] = []
  if (membership.linked && basename(membership.common).toLowerCase() === '.git') {
    const mainRoot = dirname(membership.common)
    if (!sameCanonicalPath(mainRoot, membership.root)) candidates.push(mainRoot)
  }
  const worktreesDir = join(membership.common, 'worktrees')
  let entries
  try {
    entries = await readdir(worktreesDir, { withFileTypes: true })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return candidates
    return gitFailure(cause)
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const wtDir = join(worktreesDir, entry.name)
    let rawGitdir: string
    try {
      rawGitdir = await metadataLine(join(wtDir, 'gitdir'))
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue
      return gitFailure(cause)
    }
    const wtRoot = dirname(resolve(wtDir, rawGitdir))
    if (!sameCanonicalPath(wtRoot, membership.root) && !candidates.some(existing => sameCanonicalPath(existing, wtRoot))) {
      candidates.push(wtRoot)
    }
  }
  return candidates
}
export async function checkoutMembership(path: string, environment = resolveGitEnvironment): Promise<{ root: string; common: string; linked: boolean } | null> {
  let directory = path
  for (;;) {
    try {
      let marker
      try { marker = await lstat(join(directory, '.git')) }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause }
      if (marker) {
        if (!(marker.isDirectory() || marker.isFile()) || !sameCanonicalPath(await realpath(directory), directory)) throw new Error('unsupported Git marker')
        const env = await environment()
        const metadata = await gitMetadata(directory, marker.isFile(), env)
        const top = (await execute('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { env, timeout: 3000, maxBuffer: 65536, windowsHide: true })).stdout.trimEnd()
        if (!sameCanonicalPath(await realpath(top), directory)) throw new Error('unexpected checkout')
        return { root: directory, ...metadata }
      }
    } catch (cause) { return gitFailure(cause) }
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

function gitFailure(cause: unknown): never {
  const error = cause as NodeJS.ErrnoException & { stderr?: string }
  if (error.code === 'ENOENT' && (error.syscall === 'spawn git' || error.path === 'git')) {
    return fail(422, 'git-unavailable', '未找到可用的 Git 可执行文件，请安装 Git 并确认已加入系统 PATH 后重试')
  }
  if (['EACCES', 'EPERM'].includes(String(error.code))) return fail(403, 'directory-inaccessible', '无法读取仓库元数据，请检查访问权限')
  if (typeof error.stderr === 'string' && /dubious ownership/i.test(error.stderr)) {
    return fail(422, 'repository-ownership-untrusted', 'Git 拒绝读取该目录（目录所有者与当前登录用户不一致），请核对目录归属后重试')
  }
  return fail(422, 'repository-unreadable', '无法解析 Git 元数据，请检查仓库及访问权限')
}

async function checkout(directory: string, linked: boolean, env: Record<string, string>): Promise<ProjectRepository | null> {
  const git = (args: string[]) => execute('git', ['-C', directory, ...args], { env, timeout: 3000, maxBuffer: 65536, windowsHide: true })
  let remote: string
  try {
    await gitMetadata(directory, linked, env)
    const top = (await git(['rev-parse', '--show-toplevel'])).stdout.trimEnd()
    if (await realpath(top) !== directory) throw new Error('unexpected checkout')
    const entries = (await git(['config', '--no-includes', '--null', '--get-regexp', '^(remote\\.origin\\.url|include(if\\..*)?\\.path)$'])).stdout.split('\0').filter(Boolean)
    if (entries.length !== 1 || !entries[0]!.startsWith('remote.origin.url\n')) throw new Error('ambiguous or included Git config')
    remote = entries[0]!.slice('remote.origin.url\n'.length)
  } catch (cause) {
    const error = cause as Omit<NodeJS.ErrnoException, 'code'> & { code?: number | string; stderr?: string }
    if (error.code === 1 && error.stderr === '') return null
    return gitFailure(cause)
  }
  if (Array.from(remote).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return fail(422, 'invalid-repository', 'origin 地址不唯一或格式无效')
  if (remote.startsWith('https://') && URL.canParse(remote)) {
    const url = new URL(remote)
    url.username = ''; url.password = ''
    remote = url.href
  }
  const identity = repositoryIdentity(remote)
  return { repositoryId: 'repo-' + createHash('sha256').update(identity).digest('hex').slice(0, 32), identity, remoteUrl: remote }
}

export async function discoverWorkspace(root: string, options?: { resolveEnv?: () => Promise<Record<string, string>> }): Promise<WorkspaceScan> {
  const inspected = await inspectDirectory(root)
  if (!inspected.valid) return fail(422, inspected.reason, inspected.diagnostic)
  const canonical = inspected.root
  if (canonical === parse(canonical).root) return fail(422, 'workspace-too-broad', '请选择具体项目目录')
  const found = new Map<string, WorkspaceScan['repositories'][number]>()
  const pending = [{ dir: canonical, depth: 0 }]
  let entries = 0, directories = 0
  let gitEnvironment: Record<string, string> | undefined
  const getGitEnv = async () => gitEnvironment ??= await (options?.resolveEnv ?? resolveGitEnvironment)()
  const deadline = Date.now() + 12000
  const limited = () => fail(422, 'workspace-scan-incomplete', '目录超出扫描范围，请选择更具体的项目目录')
  while (pending.length) {
    const { dir, depth } = pending.pop()!
    if (++directories > 1024 || Date.now() > deadline) limited()
    if (await realpath(dir) !== dir) return fail(422, 'workspace-changed', '扫描期间目录发生变化')
    let marker
    try { marker = await lstat(join(dir, '.git')) }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause }
    if (marker) {
      if (!(marker.isDirectory() || marker.isFile())) return fail(422, 'repository-unreadable', '不支持的 Git 元数据链接或类型')
      const repository = await checkout(dir, marker.isFile(), await getGitEnv())
      if (repository) {
        const path = relative(canonical, dir).split(sep).join('/') || '.'
        const existing = found.get(repository.identity)
        if (existing) existing.directories.push(path)
        else found.set(repository.identity, { ...repository, directories: [path] })
        if (found.size > 100) limited()
      }
      continue
    }
    const children = []
    for await (const entry of await opendir(dir)) {
      if (++entries > 16000 || Date.now() > deadline) limited()
      if (entry.isDirectory() && !ignored.has(entry.name)) {
        if (depth >= 8 || directories + pending.length + children.length >= 1024) limited()
        children.push(entry.name)
      }
    }
    for (const name of children.sort().reverse()) pending.push({ dir: join(dir, name), depth: depth + 1 })
  }
  const repositories = [...found.values()].sort((a, b) => a.identity.localeCompare(b.identity))
  return { root: canonical, repositories, fingerprint: createHash('sha256').update(JSON.stringify([canonical, repositories])).digest('hex') }
}

export async function inspectRepository(root: string, repository: ProjectRepository, binding: DirectoryBinding): Promise<DirectoryInspection> {
  const scan = await discoverWorkspace(root)
  const match = scan.repositories.find(r => r.identity === repository.identity)
  if (match?.directories.length !== 1) return { contractVersion: 1, valid: false, reason: 'repository-unresolved', diagnostic: match ? 'Multiple checkouts match this resource' : 'Project repository not found in this directory', binding }
  const resolved = join(scan.root, match.directories[0]!)
  if (await realpath(resolved) !== resolved) return fail(409, 'workspace-changed', '仓库目录已变化')
  return { contractVersion: 1, valid: true, root: resolved, binding }
}
