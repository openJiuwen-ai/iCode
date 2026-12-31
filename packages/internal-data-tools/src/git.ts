// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { basename, dirname, join, normalize, isAbsolute as isNativeAbsolute } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { endChildStdin } from '@icode-teams/plugin-sdk/node/child-stdin'
import { discoverRepositoryRoot, repositoryIdentityKey, resolveRepositoryIdentity, type RepositoryIdentity } from './repository-discovery.js'

export type { RepositoryIdentity } from './repository-discovery.js'

const run = promisify(execFile)

export interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
  code?: number
  timedOut?: boolean
  unavailable?: boolean
}

export class GitUnavailableError extends Error {
  constructor(readonly cwd: string, detail?: string) {
    super(detail ?? `Git 可执行文件不可用（${cwd}）`)
    this.name = 'GitUnavailableError'
  }
}

const failIfUnavailable = (result: GitResult, cwd: string): void => {
  if (result.unavailable) throw new GitUnavailableError(cwd)
}

export function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const pathNames = Object.keys(process.env).filter(name => name.toUpperCase() === 'PATH')
  const pathExtNames = Object.keys(process.env).filter(name => name.toUpperCase() === 'PATHEXT')
  const pathName = pathNames.find(name => name === 'PATH') ?? pathNames[0]
  const pathExtName = pathExtNames.find(name => name === 'PATHEXT') ?? pathExtNames[0]
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue
    const upper = name.toUpperCase()
    if (upper.startsWith('GIT_') || upper === 'PATH' || upper === 'PATHEXT') continue
    env[name] = value
  }
  if (pathName !== undefined) env.PATH = process.env[pathName]!
  if (pathExtName !== undefined) env.PATHEXT = process.env[pathExtName]!
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.LC_ALL = 'C'
  env.LANG = 'C'
  return env
}

export async function git(cwd: string, args: string[], options: { timeoutMs?: number; maxBuffer?: number } = {}): Promise<GitResult> {
  try {
    const { stdout, stderr } = await run('git', args, {
      cwd,
      timeout: options.timeoutMs ?? 5_000,
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      windowsHide: true,
      encoding: 'buffer',
      env: gitEnvironment(),
    })
    return { ok: true, stdout: Buffer.from(stdout).toString('utf8'), stderr: Buffer.from(stderr).toString('utf8') }
  } catch (error) {
    const failure = error as {
      stdout?: Buffer | string; stderr?: Buffer | string; code?: number | string; killed?: boolean; signal?: string
      path?: string; syscall?: string
    }
    const unavailable = failure.code === 'ENOENT' && existsSync(cwd) && (failure.path === 'git' || failure.syscall === 'spawn git')
    return {
      ok: false,
      stdout: failure.stdout ? Buffer.from(failure.stdout).toString('utf8') : '',
      stderr: failure.stderr ? Buffer.from(failure.stderr).toString('utf8') : (error instanceof Error ? error.message : String(error)),
      ...(typeof failure.code === 'number' ? { code: failure.code } : {}),
      ...(failure.killed || failure.signal === 'SIGTERM' ? { timedOut: true } : {}),
      ...(unavailable ? { unavailable: true } : {}),
    }
  }
}

export async function resolveRepository(cwd: string): Promise<RepositoryIdentity | undefined> {
  const root = await discoverRepositoryRoot(cwd)
  return root === undefined ? undefined : await resolveRepositoryIdentity(root)
}

export function worktreeKey(repository: RepositoryIdentity): string {
  if (repositoryIdentityKey(normalize(repository.commonDir)) === repositoryIdentityKey(join(repository.root, '.git'))) return repository.identity
  return createHash('sha256').update(repository.identity).update('\0').update(repositoryIdentityKey(normalize(repository.root))).digest('hex')
}

export interface StagedEntry {
  path: string
  status: string
  mode: string
  newMode: string
  blobOid: string
}

const CHANGE_FILTER = '--diff-filter=ACMRDTUXB'

function parseRawEntries(stdout: string): StagedEntry[] {
  const parts = stdout.split('\0')
  const entries: StagedEntry[] = []
  let index = 0
  while (index < parts.length) {
    const header = parts[index]
    if (!header) { index += 1; continue }
    const fields = header.split(' ')
    const mode = fields[0]?.replace(/^:/, '') ?? ''
    const blobOid = fields[3] ?? ''
    const status = fields[4] ?? ''
    const path = parts[index + 1] ?? ''
    index += 2
    if (!path) continue
    entries.push({ path, status, mode: mode || fields[1] || '', newMode: fields[1] ?? '', blobOid })
  }
  return entries
}

export async function stagedEntries(root: string, timeoutMs = 5_000): Promise<StagedEntry[]> {
  const result = await git(root, ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', CHANGE_FILTER], { timeoutMs })
  failIfUnavailable(result, root)
  if (!result.ok) throw new Error(`git diff --cached 失败：${result.stderr.trim() || '未知原因'}`)
  return parseRawEntries(result.stdout)
}

export async function worktreeEntries(root: string, timeoutMs = 5_000): Promise<StagedEntry[]> {
  const result = await git(root, ['diff', '--raw', '-z', '--no-abbrev', CHANGE_FILTER], { timeoutMs })
  failIfUnavailable(result, root)
  if (!result.ok) throw new Error(`git diff --raw 失败：${result.stderr.trim() || '未知原因'}`)
  return parseRawEntries(result.stdout)
}

export async function untrackedFiles(root: string, timeoutMs = 10_000): Promise<string[]> {
  const result = await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { timeoutMs })
  failIfUnavailable(result, root)
  if (!result.ok) throw new Error(`git ls-files --others 失败：${result.stderr.trim() || '未知原因'}`)
  return result.stdout.split('\0').filter(Boolean)
}

export function boundIgnoredEntries(
  entries: Array<{ path: string; kind: 'dir' | 'file' }>,
  count: number,
  limit: number,
  maxBytes: number,
): { count: number; truncated: boolean; entries: Array<{ path: string; kind: 'dir' | 'file' }> } {
  const reported: Array<{ path: string; kind: 'dir' | 'file' }> = []
  let bytes = 0
  for (const entry of entries) {
    if (reported.length >= limit) break
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (bytes + size > maxBytes) break
    bytes += size
    reported.push(entry)
  }
  return { count, truncated: count > reported.length, entries: reported }
}

export async function ignoredPaths(root: string, limit: number, maxBytes: number, maxPathLength: number, timeoutMs = 10_000): Promise<{ count: number; truncated: boolean; entries: Array<{ path: string; kind: 'dir' | 'file' }> }> {
  const result = await git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { timeoutMs })
  failIfUnavailable(result, root)
  if (!result.ok) throw new Error(`git ls-files --ignored 失败：${result.stderr.trim() || '未知原因'}`)
  const entries: Array<{ path: string; kind: 'dir' | 'file' }> = []
  let directory = ''
  let count = 0
  for (const path of result.stdout.split('\0').filter(Boolean).sort()) {
    if (directory && (path + '/').startsWith(directory)) continue
    const isDirectory = path.endsWith('/')
    const entry = { path: isDirectory ? path.slice(0, -1) : path, kind: isDirectory ? 'dir' as const : 'file' as const }
    if (isDirectory) directory = path
    count += 1
    if (entry.path.length > maxPathLength) continue
    entries.push(entry)
  }
  return boundIgnoredEntries(entries, count, limit, maxBytes)
}

export interface HeadBranch {
  branch?: string
  detached?: boolean
}

export async function headBranch(root: string, timeoutMs = 5_000): Promise<HeadBranch> {
  const result = await git(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { timeoutMs })
  if (result.ok) {
    const branch = result.stdout.trim()
    return branch ? { branch } : { detached: true }
  }
  failIfUnavailable(result, root)
  if (result.code === 1) return { detached: true }
  throw new Error(`git symbolic-ref 失败：${result.stderr.trim() || '未知原因'}`)
}

export async function commitEntries(root: string, sha: string, parentSha?: string, timeoutMs = 5_000): Promise<StagedEntry[]> {
  const args = ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-commit-id', CHANGE_FILTER,
    ...(parentSha === undefined ? ['--root', sha] : [parentSha, sha])]
  const result = await git(root, args, { timeoutMs })
  failIfUnavailable(result, root)
  if (!result.ok) throw new Error(`git diff-tree 失败：${result.stderr.trim() || '未知原因'}`)
  return parseRawEntries(result.stdout)
}

export async function commitAddedRanges(root: string, sha: string, timeoutMs = 5_000, paths?: readonly string[]): Promise<Map<string, Array<[number, number]>>> {
  const ranges = new Map<string, Array<[number, number]>>()
  const deadline = performance.now() + timeoutMs
  const read = async (pathspecs: string[]): Promise<void> => {
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) throw new Error(`git diff-tree -p 超时（${timeoutMs}ms）`)
    await readPatchRanges(root, sha, remaining, pathspecs, ranges)
  }
  if (paths === undefined) {
    await read([])
    return ranges
  }
  let batch: string[] = []
  let bytes = 0
  for (const path of new Set(paths)) {
    const pathspec = `:(literal)${path}`
    const cost = Buffer.byteLength(pathspec) + 3
    if (batch.length && bytes + cost > 12 * 1024) {
      await read(batch)
      batch = []
      bytes = 0
    }
    batch.push(pathspec)
    bytes += cost
  }
  if (batch.length) await read(batch)
  return ranges
}

async function readPatchRanges(root: string, sha: string, timeoutMs: number, pathspecs: string[], ranges: Map<string, Array<[number, number]>>): Promise<void> {
  const args = ['diff-tree', '-r', '-p', '-U0', '--inter-hunk-context=0', '--no-color', '--no-commit-id', '--no-renames', '--root',
    '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', sha,
    '--', ...pathspecs]
  const parser: PatchParserState = { ranges, inHeader: false }
  const decoder = new StringDecoder('utf8')
  let stderr = ''
  let timedOut = false
  let parseError: Error | undefined
  const result = await new Promise<{ code: number | null; spawnError?: Error }>(resolve => {
    const child = spawn('git', args, { cwd: root, env: gitEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let pending = ''
    let truncated = false
    const consume = (chunk: string): void => {
      let offset = 0
      while (offset < chunk.length) {
        const newline = chunk.indexOf('\n', offset)
        const end = newline < 0 ? chunk.length : newline
        const available = chunk.slice(offset, end)
        if (pending.length < MAX_PATCH_CONTROL_LINE_LENGTH) {
          const retained = available.slice(0, MAX_PATCH_CONTROL_LINE_LENGTH - pending.length)
          pending += retained
          if (retained.length !== available.length) truncated = true
        } else if (available.length) {
          truncated = true
        }
        if (newline < 0) return
        if (!truncated || pending.startsWith('@@')) collectAddedRangeLine(parser, pending)
        else if (pending.startsWith('diff --git ') || (parser.inHeader && pending.startsWith('+++ '))) {
          parseError = new Error('Git patch 路径头超过 64 KiB')
          child.kill()
        }
        pending = ''
        truncated = false
        offset = newline + 1
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => consume(decoder.write(chunk)))
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8').slice(0, 16_384 - stderr.length)
    })
    child.once('error', error => {
      clearTimeout(timer)
      resolve({ code: null, spawnError: error })
    })
    child.once('close', code => {
      clearTimeout(timer)
      consume(decoder.end())
      if (pending && (!truncated || pending.startsWith('@@'))) collectAddedRangeLine(parser, pending)
      else if (truncated && (pending.startsWith('diff --git ') || (parser.inHeader && pending.startsWith('+++ ')))) {
        parseError = new Error('Git patch 路径头超过 64 KiB')
      }
      resolve({ code })
    })
  })
  if (parseError) throw parseError
  if (result.spawnError && (result.spawnError as NodeJS.ErrnoException).code === 'ENOENT' && existsSync(root)) throw new GitUnavailableError(root)
  if (result.code !== 0) {
    const detail = result.spawnError?.message ?? (stderr.trim() || (timedOut ? `超时（${timeoutMs}ms）` : `exit ${result.code ?? '?'}`))
    throw new Error(`git diff-tree -p 失败：${detail}`)
  }
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/
const MAX_PATCH_CONTROL_LINE_LENGTH = 64 * 1024

interface PatchParserState {
  ranges: Map<string, Array<[number, number]>>
  path?: string
  inHeader: boolean
}

function collectAddedRangeLine(parser: PatchParserState, line: string): void {
  if (line.startsWith('diff --git ')) { parser.inHeader = true; parser.path = undefined; return }
  if (parser.inHeader) {
    if (line.startsWith('+++ ')) { parser.path = decodePatchPath(line.slice(4)); return }
    if (!line.startsWith('@@')) return
    parser.inHeader = false
  }
  if (!parser.path || !line.startsWith('@@')) return
  const match = HUNK_HEADER.exec(line)
  if (!match) return
  const start = Number(match[1])
  const count = match[2] === undefined ? 1 : Number(match[2])
  if (count <= 0) return
  const list = parser.ranges.get(parser.path)
  if (list) list.push([start, start + count - 1])
  else parser.ranges.set(parser.path, [[start, start + count - 1]])
}

export function parseAddedRanges(patch: string): Map<string, Array<[number, number]>> {
  const parser: PatchParserState = { ranges: new Map(), inHeader: false }
  for (const line of patch.split('\n')) collectAddedRangeLine(parser, line)
  return parser.ranges
}

function decodePatchPath(raw: string): string | undefined {
  const text = raw.startsWith('"') ? decodeGitQuoted(raw) : raw.replace(/\t$/, '')
  if (!text || text === '/dev/null') return undefined
  return /^[ab]\//.test(text) ? text.slice(2) : text
}

function decodeGitQuoted(raw: string): string {
  const bytes: number[] = []
  const end = raw.lastIndexOf('"')
  for (let index = 1; index < end; index += 1) {
    const char = raw[index]!
    if (char !== '\\') {
      for (const byte of Buffer.from(char, 'utf8')) bytes.push(byte)
      continue
    }
    const escape = raw[index + 1] ?? ''
    const simple: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 }
    if (escape in simple) { bytes.push(simple[escape]!); index += 1; continue }
    const octal = /^[0-7]{1,3}/.exec(raw.slice(index + 1))
    if (!octal) { bytes.push(0x5c); continue }
    bytes.push(Number.parseInt(octal[0], 8) & 0xff)
    index += octal[0].length
  }
  return Buffer.from(bytes).toString('utf8')
}

export async function catFileBatch(root: string, oids: string[], timeoutMs = 10_000): Promise<Map<string, Buffer>> {
  const unique = [...new Set(oids.filter(Boolean))]
  const contents = new Map<string, Buffer>()
  if (!unique.length) return contents
  const input = `${unique.join('\n')}\n`
  const result = await new Promise<{ ok: boolean; stdout: Buffer; stderr: string; error?: NodeJS.ErrnoException }>((resolve) => {
    let stdinError: NodeJS.ErrnoException | undefined
    const child = execFile('git', ['cat-file', '--batch'], { cwd: root, env: gitEnvironment(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const failure = (error as NodeJS.ErrnoException | null) ?? stdinError
        const stderrText = Buffer.from(stderr).toString('utf8') || (!error && stdinError ? stdinError.message : '')
        resolve({ ok: !failure, stdout: Buffer.from(stdout), stderr: stderrText, ...(failure ? { error: failure } : {}) })
      })
    endChildStdin(child.stdin, input, { onError: error => { stdinError ??= error } })
  })
  if (!result.ok) {
    if (result.error?.code === 'ENOENT' && existsSync(root) && (result.error.path === 'git' || result.error.syscall === 'spawn git')) throw new GitUnavailableError(root)
    throw new Error(`git cat-file --batch 失败：${result.stderr.trim() || '未知原因'}`)
  }
  let offset = 0
  const buffer = result.stdout
  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf(0x0a, offset)
    if (headerEnd < 0) break
    const header = buffer.subarray(offset, headerEnd).toString('utf8')
    offset = headerEnd + 1
    const [oid, type, sizeText] = header.split(' ')
    if (type === 'missing' || type === 'ambiguous') continue
    const size = Number(sizeText)
    if (!oid || !Number.isFinite(size)) break
    if (type === 'blob') contents.set(oid, buffer.subarray(offset, offset + size))
    offset += size + 1
  }
  return contents
}

export interface RemoteResolution {
  url?: string
  remote?: string
  reason?: 'no_remote' | 'ambiguous_remotes' | 'git_failed' | 'git_unavailable'
}

interface ConfiguredRemoteUrls { urls?: string[]; unavailable?: boolean; failed?: boolean }

async function configuredRemoteUrls(root: string, name: string, timeoutMs: number): Promise<ConfiguredRemoteUrls> {
  const result = await git(root, ['config', '--get-all', `remote.${name}.url`], { timeoutMs })
  if (!result.ok && result.code === 1 && !result.unavailable) return { urls: [] }
  if (!result.ok) return { failed: true, ...(result.unavailable ? { unavailable: true } : {}) }
  return { urls: result.stdout.split(/\r?\n/).map(url => url.trim()).filter(Boolean) }
}

export async function remoteUrl(root: string, timeoutMs = 5_000): Promise<RemoteResolution> {
  const origin = await configuredRemoteUrls(root, 'origin', timeoutMs)
  if (origin.failed) return { reason: origin.unavailable ? 'git_unavailable' : 'git_failed' }
  if (origin.urls!.length > 1) return { reason: 'ambiguous_remotes' }
  if (origin.urls!.length === 1) return { url: origin.urls![0]!, remote: 'origin' }
  const list = await git(root, ['remote'], { timeoutMs })
  if (!list.ok) return { reason: list.unavailable ? 'git_unavailable' : 'git_failed' }
  const names = list.stdout.split('\n').map(name => name.trim()).filter(Boolean)
  if (!names.length) return { reason: 'no_remote' }
  if (names.length > 1) return { reason: 'ambiguous_remotes' }
  const only = await configuredRemoteUrls(root, names[0]!, timeoutMs)
  if (only.failed) return { reason: only.unavailable ? 'git_unavailable' : 'git_failed' }
  if (only.urls!.length > 1) return { reason: 'ambiguous_remotes' }
  return only.urls!.length === 1 ? { url: only.urls![0]!, remote: names[0]! } : { reason: 'no_remote' }
}

export interface CommitDetails {
  sha: string
  parentSha?: string
  parentCount: number
  treeSha: string
  author: { name: string; email: string; at: string }
  committer: { name: string; email: string; at: string }
}

const NOT_A_COMMIT_LOG = /bad object|bad revision|unknown revision|ambiguous argument/i

export async function commitDetails(root: string, sha?: string, timeoutMs = 5_000): Promise<CommitDetails | undefined> {
  const format = '%H%x00%P%x00%T%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI'
  const result = await git(root, ['log', '-1', '--no-show-signature', `--format=${format}`, sha ?? 'HEAD'], { timeoutMs })
  if (!result.ok) {
    failIfUnavailable(result, root)
    if (result.timedOut || !NOT_A_COMMIT_LOG.test(result.stderr)) {
      throw new Error(`git log 读取提交失败（${root} · ${sha ?? 'HEAD'}）：${result.timedOut ? 'timed out' : `exit ${result.code ?? '?'}`} ${result.stderr.trim()}`)
    }
    return undefined
  }
  return parseCommitDetails(result.stdout)
}

export function parseCommitDetails(stdout: string): CommitDetails {
  const parts = stdout.split('\0')
  if (parts.length < 9) {
    throw new Error(`git log 输出不完整（期望 9 个 NUL 分隔字段，实际 ${parts.length}）`)
  }
  const [commitSha, parents, treeSha, authorName, authorEmail, authoredAt, committerName, committerEmail, committedAt] = parts as [string, string, string, string, string, string, string, string, string]
  if (!commitSha || !treeSha || !authoredAt || !committedAt) {
    throw new Error(`git log 输出缺少必需字段（sha/tree/时间戳）`)
  }
  const parentList = parents.split(' ').filter(Boolean)
  const firstParent = parentList[0]
  return {
    sha: commitSha.trim(),
    ...(firstParent ? { parentSha: firstParent } : {}),
    parentCount: parentList.length,
    treeSha: treeSha.trim(),
    author: { name: authorName, email: authorEmail, at: authoredAt.trim() },
    committer: { name: committerName, email: committerEmail, at: committedAt.trim() },
  }
}

export async function relativeToRoot(root: string, path: string): Promise<string | undefined> {
  const physical = async (value: string): Promise<string> => {
    if (!isNativeAbsolute(value)) throw new Error('Repository paths must be absolute')
    const tail: string[] = []
    let current = value
    for (;;) {
      try { return join(await realpath(current), ...tail) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) throw error
        tail.unshift(basename(current))
        current = dirname(current)
      }
    }
  }
  const normalizedRoot = (await physical(root)).replace(/[\\/]+$/, '')
  const normalizedPath = await physical(path)
  const compareRoot = process.platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot
  const comparePath = process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath
  if (!comparePath.startsWith(compareRoot + '/') && !comparePath.startsWith(compareRoot + '\\')) return undefined
  const relative = normalizedPath.slice(normalizedRoot.length).replace(/^[\\/]+/, '')
  if (!relative || relative.startsWith('..')) return undefined
  return relative.split(/[\\/]/).join('/')
}

export interface ReflogEntry {
  sha: string
  selector: string
  at: number
  subject: string
}

export async function reflogEntries(root: string, timeoutMs = 10_000): Promise<ReflogEntry[]> {
  const result = await git(root, ['reflog', 'show', '--date=unix', '--format=%H%x00%gd%x00%gs', 'HEAD'], { timeoutMs })
  failIfUnavailable(result, root)
  if (!result.ok) throw new Error(result.stderr || '无法读取工作树 HEAD reflog')
  const entries: ReflogEntry[] = []
  for (const line of result.stdout.split('\n')) {
    if (!line) continue
    const [sha, selector, subject] = line.split('\0')
    if (!sha || !selector) continue
    const at = Number(selector.match(/@\{(\d+)\}$/)?.[1])
    if (!Number.isFinite(at) || at <= 0) continue
    entries.push({ sha, selector, at: at * 1_000, subject: subject ?? '' })
  }
  return entries
}

export async function localUserIdentity(root: string, timeoutMs = 5_000): Promise<{ name?: string; email?: string }> {
  const name = await git(root, ['config', 'user.name'], { timeoutMs })
  const email = await git(root, ['config', 'user.email'], { timeoutMs })
  for (const result of [name, email]) {
    failIfUnavailable(result, root)
    if (!result.ok && result.code !== 1) throw new Error(result.stderr || '无法读取 Git 用户配置')
  }
  return {
    ...(name.ok && name.stdout.trim() ? { name: name.stdout.trim() } : {}),
    ...(email.ok && email.stdout.trim() ? { email: email.stdout.trim() } : {}),
  }
}

export const sameGitIdentity = (left: string | undefined, right: string | undefined): boolean =>
  !!left && !!right && left.trim().toLowerCase() === right.trim().toLowerCase()
