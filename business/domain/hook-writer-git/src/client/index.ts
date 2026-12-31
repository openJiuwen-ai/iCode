// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { lstat, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { configuredHooksPath, parseConfigDocument, readGitConfigFile } from './git-config.js'
import type { HookWriterDescription, HookWriterReading, HookWriterRepositoryInspection, HookWriterRepositoryState, HookWriterTarget } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

const tool = 'git'
const label = 'Git'
const gitHookKinds = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg',
  'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive', 'update',
  'post-receive', 'post-update', 'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate',
]
const executableMode = 0o755
const scriptLimit = 128 * 1024
const repositoriesFileName = 'repositories.json'
const markerId = /^[a-z0-9][a-z0-9.-]{0,255}$/
const openMarker = (id: string) => `# >>> hook-management:${id} >>>`
const closeMarker = (id: string) => `# <<< hook-management:${id} <<<`
const openLine = /^# >>> hook-management:([a-z0-9][a-z0-9.-]*) >>>$/
const generatedHeader = '#!/bin/sh\n# hook-management shell dispatcher\n'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const boundedText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0')
const line = (value: string): string => value.replace(/\r$/, '')

const description = (): HookWriterDescription => ({
  tool, label, uiBundleId: 'hook-writer-git',
  capabilities: {
    list: true, register: true, update: true, setEnabled: false, remove: true,
    kinds: [...gitHookKinds], events: [],
    payload: 'Git 仓库 <repo>/.git/hooks/<kind> 的受管块；不执行 hook。',
    reason: 'Git hooks 没有启用/停用语义：受管块要么存在要么被移除；请用 remove 而不是 set-enabled。',
  },
})

const targetOf = (value: unknown): { repo: string; kind: string } => {
  if (!record(value) || value.tool !== tool || !boundedText(value.kind) || !record(value.binding)) throw new Error('Invalid git Hook writer target')
  const repo = value.binding.repo
  if (!boundedText(repo) || !isAbsolute(repo)) throw new Error('The git Hook writer target requires an absolute repository path')
  return { repo, kind: value.kind }
}

class InvalidRepositoryMetadata extends Error {}

async function gitDirectories(repo: string, dotGit: { isDirectory(): boolean; isFile(): boolean }): Promise<{ gitDir: string; commonDir: string }> {
  const marker = join(repo, '.git')
  if (dotGit.isDirectory()) return { gitDir: marker, commonDir: marker }
  if (!dotGit.isFile()) throw new InvalidRepositoryMetadata(`The path ${repo} is not a git repository`)
  const pointer = await readBoundedFile(marker)
  if (pointer === undefined) throw new InvalidRepositoryMetadata(`The git directory pointer of ${repo} is missing`)
  const first = pointer.split(/\r?\n/).map(line => line.trim()).find(Boolean)
  const match = first === undefined ? null : /^gitdir:\s*(.+)$/.exec(first)
  if (!match?.[1]) throw new InvalidRepositoryMetadata(`The git directory pointer of ${repo} is malformed`)
  const gitDir = resolve(repo, match[1])
  if (!(await directoryExists(gitDir))) throw new InvalidRepositoryMetadata(`The git directory of ${repo} is missing`)
  const common = await readBoundedFile(join(gitDir, 'commondir'))
  if (common !== undefined && !common.trim()) throw new InvalidRepositoryMetadata('Empty git commondir pointer')
  const commonDir = common === undefined ? gitDir : resolve(gitDir, common.trim())
  if (common !== undefined && !(await directoryExists(commonDir))) throw new InvalidRepositoryMetadata(`The shared git directory of ${repo} is missing`)
  return { gitDir, commonDir }
}

async function directoryExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory() }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

async function inspectRepository(repo: string): Promise<{ state: HookWriterRepositoryState; reason?: string }> {
  let info
  try { info = await lstat(repo) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing', reason: `The git repository ${repo} does not exist` }; throw error }
  if (!info.isDirectory() || info.isSymbolicLink()) return { state: 'not-repository', reason: 'The git repository must be a real directory' }
  let dotGit
  try { dotGit = await lstat(join(repo, '.git')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'not-repository', reason: `The path ${repo} is not a git repository` }; throw error }
  if (!dotGit.isDirectory() && !dotGit.isFile()) return { state: 'not-repository', reason: `The path ${repo} is not a git repository` }
  let directories: { gitDir: string; commonDir: string }
  try {
    directories = await gitDirectories(repo, dotGit)
  } catch (error) {
    if (error instanceof InvalidRepositoryMetadata) return { state: 'not-repository', reason: error.message }
    throw error
  }
  const home = process.env.HOME ?? process.env.USERPROFILE
  const xdg = process.env.XDG_CONFIG_HOME ?? (home ? join(home, '.config') : undefined)
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
  const programFiles = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((value): value is string => typeof value === 'string' && value.length > 0)
  const commonConfig = join(directories.commonDir, 'config')
  let worktreeConfig = false
  try {
    const content = await readGitConfigFile(commonConfig)
    if (content !== undefined) worktreeConfig = parseConfigDocument(content).worktreeConfig
  } catch (error) {
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }
  }
  const configFiles = [
    ...(process.env.GIT_CONFIG_SYSTEM ? [process.env.GIT_CONFIG_SYSTEM] : []),
    ...(systemRoot ? [join(systemRoot, 'etc', 'gitconfig')] : process.platform === 'win32' ? [] : ['/etc/gitconfig']),
    ...programFiles.map(root => join(root, 'Git', 'etc', 'gitconfig')),
    ...(process.env.GIT_CONFIG_GLOBAL ? [process.env.GIT_CONFIG_GLOBAL] : []),
    ...(home ? [join(home, '.gitconfig')] : []),
    ...(xdg ? [join(xdg, 'git', 'config')] : []),
    commonConfig,
    ...(worktreeConfig ? [join(directories.gitDir, 'config.worktree')] : []),
  ]
  let configured: { hooksPath?: string; uncertain?: string }
  try {
    configured = await configuredHooksPath(directories.gitDir, configFiles)
  } catch (error) {
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }
  }
  if (configured.uncertain !== undefined) return { state: 'unknown', reason: configured.uncertain }
  if (configured.hooksPath !== undefined) {
    return { state: 'unsupported', reason: 'Git core.hooksPath is configured; Teams only manages the default <git-dir>/hooks directory' }
  }
  return { state: 'ok' }
}

async function assertGitRepository(repo: string): Promise<void> {
  let info
  try { info = await lstat(repo) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`The git repository ${repo} does not exist`); throw error }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The git repository must be a real directory')
  let dotGit
  try { dotGit = await lstat(join(repo, '.git')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`The path ${repo} is not a git repository`); throw error }
  if (!dotGit.isDirectory() && !dotGit.isFile()) throw new Error(`The path ${repo} is not a git repository`)
}

async function assertWritableRepository(repo: string): Promise<void> {
  const inspected = await inspectRepository(repo)
  if (inspected.state !== 'ok') throw new Error(inspected.reason ?? `The git repository ${repo} is unavailable`)
}

async function hooksDirectory(repo: string): Promise<string> {
  const directories = await gitDirectories(repo, await lstat(join(repo, '.git')))
  return join(directories.commonDir, 'hooks')
}

function parseEntries(content: string): Array<{ id: string; definition: { script: string } }> {
  const lines = content.split('\n'), entries: Array<{ id: string; definition: { script: string } }> = []
  let index = 0
  while (index < lines.length) {
    const open = openLine.exec(line(lines[index]))
    if (!open) { index++; continue }
    const id = open[1]!, script: string[] = []
    for (index++; index < lines.length && line(lines[index]) !== closeMarker(id); index++) script.push(lines[index])
    if (index >= lines.length) throw new Error(`A managed Hook block for ${id} is not terminated`)
    entries.push({ id, definition: { script: script.join('\n') } })
    index++
  }
  return entries
}

function stripBlocks(content: string): string {
  const lines = content.split('\n'), kept: string[] = []
  let index = 0
  while (index < lines.length) {
    const open = openLine.exec(line(lines[index]))
    if (!open) { kept.push(lines[index]); index++; continue }
    for (index++; index < lines.length && line(lines[index]) !== closeMarker(open[1]!); index++);
    if (index >= lines.length) throw new Error(`A managed Hook block for ${open[1]} is not terminated`)
    index++
  }
  return kept.join('\n')
}

function shellHeader(content: string): { header: string; body: string } {
  if (!content.startsWith('#!')) return { header: generatedHeader, body: content }
  const end = content.indexOf('\n'), header = end < 0 ? content : content.slice(0, end + 1)
  const interpreter = line(header).trim()
  if (!/^#![ \t]*\/(?:[^\s/]+\/)*(?:sh|bash|dash|ksh|zsh)(?:[ \t]+(?:-[efuvx]+|--noprofile|--norc))*$/.test(interpreter)
    && !/^#![ \t]*\/(?:[^\s/]+\/)*env[ \t]+(?:(?:sh|bash|dash|ksh|zsh)|-S[ \t]+(?:sh|bash|dash|ksh|zsh)(?:[ \t]+(?:-[efuvx]+|--noprofile|--norc))*)$/.test(interpreter)) {
    throw new Error('Managed git Hooks require a shell user hook; its existing interpreter cannot be composed safely')
  }
  return { header: end < 0 ? header + '\n' : header, body: end < 0 ? '' : content.slice(end + 1) }
}

function checkedScript(definition: Record<string, unknown>): string {
  if (Object.keys(definition).some(key => key !== 'script') || typeof definition.script !== 'string') throw new Error('A git Hook definition must contain a single script string')
  const script = definition.script
  if (script.length === 0 || script.length > scriptLimit || script.includes('\0')) throw new Error('The git Hook script must be a non-empty bounded string without NUL')
  return script
}

function patchEntry(content: string | undefined, id: string, definition: Record<string, unknown> | null): string {
  if (!markerId.test(id)) throw new Error('The managed Hook id is malformed')
  const current = content ?? '', previous = parseEntries(current), position = previous.findIndex(entry => entry.id === id)
  const entries = previous.filter(entry => entry.id !== id)
  if (definition !== null) entries.splice(position < 0 ? entries.length : position, 0, { id, definition: { script: checkedScript(definition) } })
  let user = stripBlocks(current)
  if (user.startsWith(generatedHeader)) user = user.slice(generatedHeader.length)
  if (!entries.length) return user
  const { header, body } = shellHeader(user)
  const blocks = entries.map(entry => `${openMarker(entry.id)}\n${entry.definition.script}\n${closeMarker(entry.id)}\n`).join('')
  return header + blocks + body
}

async function declaredRepositories(dataDir: string): Promise<HookWriterRepositoryInspection[]> {
  const raw = await readBoundedFile(join(dataDir, repositoriesFileName))
  if (raw === undefined) return []
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error('The git Hook writer repositories file must be a JSON array of absolute paths')
  const repositories: HookWriterRepositoryInspection[] = []
  for (const entry of parsed) {
    if (!boundedText(entry) || !isAbsolute(entry)) throw new Error('Every declared git repository must be an absolute path')
    repositories.push({ path: entry, ...await inspectRepository(entry) })
  }
  return repositories
}

async function targets(dataDir: string): Promise<HookWriterTarget[]> {
  const views: HookWriterTarget[] = []
  for (const declared of await declaredRepositories(dataDir)) {
    if (declared.state !== 'ok') continue
    for (const kind of gitHookKinds) views.push({ tool, kind, label, version, writable: true, binding: { repo: declared.path } })
  }
  return views
}

async function declareRepositories(dataDir: string, value: unknown): Promise<string[]> {
  if (!Array.isArray(value) || value.length > 64) throw new Error('The git Hook writer repositories must be an array of at most 64 absolute paths')
  const declared: string[] = []
  for (const entry of value) {
    if (!boundedText(entry) || !isAbsolute(entry)) throw new Error('Every declared git repository must be an absolute path')
    await assertGitRepository(entry)
    if (!declared.includes(entry)) declared.push(entry)
  }
  const path = join(dataDir, repositoriesFileName), temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'w', 0o600)
    try { await file.writeFile(JSON.stringify(declared), 'utf8'); await file.sync() } finally { await file.close() }
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
  return declared
}

async function read(value: unknown): Promise<HookWriterReading> {
  const { repo, kind } = targetOf(value)
  if (!gitHookKinds.includes(kind)) throw new Error(`Unsupported git hook kind: ${kind}`)
  await assertWritableRepository(repo)
  const path = join(await hooksDirectory(repo), kind)
  const content = await readBoundedFile(path)
  return { path, ...(content === undefined ? {} : { content }), mode: executableMode, entries: content === undefined ? [] : parseEntries(content) }
}

export default async function hookWriterGit(ctx: Context, config: ClientPluginConfig) {
  if (!config?.dataDir) throw new Error('Git Hook writer storage is unavailable')
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
  ctx.provide('hook-writer-git', {
    version, health: () => true,
    async call(input: unknown) {
      if (!record(input)) throw new Error('Git Hook writer request must be an object')
      const action = input.action
      if (action === 'hook-writer.describe') return description()
      if (action === 'hook-writer.targets') return { targets: await targets(config.dataDir) }
      if (action === 'hook-writer.read') return await read(input.target)
      if (action === 'hook-writer.entries') {
        const { repo, kind } = targetOf(input.target)
        if (!gitHookKinds.includes(kind)) throw new Error(`Unsupported git hook kind: ${kind}`)
        await assertWritableRepository(repo)
        if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > 256 * 1024 || input.content.includes('\0')) throw new Error('Invalid git Hook file content')
        return { entries: parseEntries(input.content) }
      }
      if (action === 'hook-writer.patch') {
        if (!boundedText(input.id)) throw new Error('A managed Hook id is required')
        const { repo, kind } = targetOf(input.target)
        if (!gitHookKinds.includes(kind)) throw new Error(`Unsupported git hook kind: ${kind}`)
        await assertWritableRepository(repo)
        const content = input.content
        if (content !== undefined && typeof content !== 'string') throw new Error('Invalid git Hook file content')
        if (typeof content === 'string' && content.includes('\0')) throw new Error('Invalid git Hook file content')
        if (input.definition === null) return { content: patchEntry(content, input.id, null) }
        if (record(input.definition)) return { content: patchEntry(content, input.id, input.definition) }
        throw new Error('Invalid git Hook definition')
      }
      if (action === 'hook-writer.enabled') throw new Error('Git hooks have no enable/disable semantics; remove the managed block instead')
      if (action === 'hook-writer.repositories') return { repositories: await declareRepositories(config.dataDir, input.repositories) }
      if (action === 'hook-writer.repositories.inspect') return { repositories: await declaredRepositories(config.dataDir) }
      throw new Error('The git Hook writer does not own this operation')
    },
  })
}
