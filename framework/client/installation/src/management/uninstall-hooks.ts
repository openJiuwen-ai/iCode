// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { isMap, isSeq, parseDocument } from 'yaml'


const openLine = /^# >>> hook-management:([a-z0-9][a-z0-9.-]*) >>>$/
const closeLine = (id: string): string => `# <<< hook-management:${id} <<<`
const stripCr = (line: string): string => line.replace(/\r$/, '')

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !value.includes('\0')

const readOptional = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

interface ManagedTarget {
  repo: string
  kind: string
  scripts: Map<string, string>
}

export interface UninstallHookCleanup {
  cleaned: string[]
  removed: number
  skipped: string[]
}

async function hooksDirectory(repo: string): Promise<string | undefined> {
  let dotGit
  try {
    dotGit = await lstat(join(repo, '.git'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (dotGit.isDirectory()) return join(repo, '.git', 'hooks')
  if (!dotGit.isFile()) throw new Error(`The git directory of ${repo} is neither a directory nor a pointer file`)
  const pointer = await readFile(join(repo, '.git'), 'utf8')
  const match = /^gitdir:\s*(.+)$/m.exec(pointer)
  if (!match?.[1]) throw new Error(`The git directory pointer of ${repo} is malformed`)
  const gitDir = resolve(repo, match[1].trim())
  const common = await readOptional(join(gitDir, 'commondir'))
  if (common !== undefined && !common.trim()) throw new Error(`Empty git commondir pointer in ${repo}`)
  return join(common === undefined ? gitDir : resolve(gitDir, common.trim()), 'hooks')
}

interface IcodeTarget {
  configRoot: string
  entries: Map<string, string>
}

interface LedgerTargets {
  git: Map<string, ManagedTarget>
  icode: Map<string, IcodeTarget>
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => record(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
const withoutId = (value: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'id'))

async function ledgerTargets(stateDir: string): Promise<LedgerTargets> {
  const directory = join(stateDir, 'plugins', 'hook-management', 'data', 'hook-ownership')
  let names: string[]
  try {
    names = (await readdir(directory)).filter(name => name.endsWith('.json'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { git: new Map(), icode: new Map() }
    throw error
  }
  const git = new Map<string, ManagedTarget>()
  const icode = new Map<string, IcodeTarget>()
  for (const name of names) {
    const path = join(directory, name)
    const raw = await readFile(path, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`Hook 归属账本损坏，无法确认要清理的 Hook：${path}（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (!record(parsed) || !record(parsed.target)) continue
    if (parsed.pending || !Array.isArray(parsed.entries)) throw new Error(`Invalid or incomplete Hook ledger: ${path}`)
    if (parsed.target.tool === 'chrys') {
      const configRoot = parsed.target.configRoot
      if (!text(configRoot) || !isAbsolute(configRoot)) throw new Error(`Hook 归属账本的 iCode 目标非法：${path}`)
      const target = icode.get(configRoot) ?? { configRoot, entries: new Map<string, string>() }
      for (const entry of parsed.entries) {
        if (!record(entry) || !text(entry.nativeId) || !record(entry.definition)) throw new Error(`Invalid iCode Hook ledger entry: ${path}`)
        target.entries.set(entry.nativeId, canonical(entry.definition))
      }
      icode.set(configRoot, target)
      continue
    }
    if (parsed.target.tool !== 'git') continue
    const repo = parsed.target.repo
    const kind = parsed.target.kind
    if (!text(repo) || !isAbsolute(repo) || !text(kind) || !/^[a-z][a-z-]*$/.test(kind)) throw new Error(`Hook 归属账本的 git 目标非法：${path}`)
    const key = `${repo}\u0000${kind}`
    const target = git.get(key) ?? { repo, kind, scripts: new Map<string, string>() }
    for (const entry of parsed.entries) {
      if (!record(entry) || !text(entry.nativeId) || !record(entry.definition) || !text(entry.definition.script)) {
        throw new Error(`Invalid git Hook ledger entry: ${path}`)
      }
      target.scripts.set(entry.nativeId, entry.definition.script)
    }
    git.set(key, target)
  }
  return { git, icode }
}

async function cleanHookFile(path: string, scripts: Map<string, string>): Promise<{ removed: number; changed: boolean }> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info?.isFile()) return { removed: 0, changed: false }
  const content = await readOptional(path)
  if (content === undefined) return { removed: 0, changed: false }
  const lines = content.split('\n')
  const kept: string[] = []
  let removed = 0
  for (let index = 0; index < lines.length;) {
    const open = openLine.exec(stripCr(lines[index]!))
    if (!open) { kept.push(lines[index]!); index++; continue }
    const id = open[1]!
    let end = index + 1
    while (end < lines.length && stripCr(lines[end]!) !== closeLine(id)) end++
    if (end >= lines.length) throw new Error(`A managed Hook block for ${id} is not terminated: ${path}`)
    const body = lines.slice(index + 1, end).join('\n')
    if (scripts.get(id) === body) removed++
    else kept.push(...lines.slice(index, end + 1))
    index = end + 1
  }
  if (!removed) return { removed: 0, changed: false }
  const remaining = kept.some(line => openLine.test(stripCr(line)))
  let next = kept.join('\n')
  if (!remaining) next = next.replace(/^#!\/bin\/sh\r?\n# hook-management shell dispatcher\r?\n/, '')
  if (next === '') {
    await rm(path, { force: true })
    return { removed, changed: true }
  }
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', info.mode)
    try {
      await file.writeFile(next, 'utf8')
      await file.chmod(info.mode)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  return { removed, changed: true }
}

async function cleanIcodeHookFile(
  path: string,
  format: 'yaml' | 'json',
  entries: Map<string, string>,
): Promise<{ removed: number; changed: boolean; unmatched: string[] }> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info?.isFile()) return { removed: 0, changed: false, unmatched: [] }
  const content = await readOptional(path)
  if (content === undefined) return { removed: 0, changed: false, unmatched: [] }
  const unmatched: string[] = []
  let next: string
  let removed = 0
  if (format === 'json') {
    const parsed: unknown = JSON.parse(content)
    if (!record(parsed) || !Array.isArray(parsed.hooks)) throw new Error('iCode Hook 文档需要 hooks 数组')
    const kept: unknown[] = []
    for (const item of parsed.hooks) {
      if (!record(item) || typeof item.id !== 'string') { kept.push(item); continue }
      const expected = entries.get(item.id)
      if (expected === undefined) { kept.push(item); continue }
      if (canonical(withoutId(item)) === expected) { removed += 1; continue }
      unmatched.push(item.id)
      kept.push(item)
    }
    next = JSON.stringify({ ...parsed, hooks: kept }, null, 2) + '\n'
  } else {
    const document = parseDocument(content)
    if (document.errors.length) throw new Error(`iCode Hook YAML 无法解析：${document.errors[0]?.message ?? 'unknown error'}`)
    const sequence = document.get('hooks')
    if (!isSeq(sequence)) throw new Error('iCode Hook 文档需要 hooks 数组')
    for (let index = sequence.items.length - 1; index >= 0; index -= 1) {
      const item = sequence.items[index]
      if (!isMap(item)) continue
      const value = item.toJSON() as Record<string, unknown>
      if (typeof value.id !== 'string') continue
      const expected = entries.get(value.id)
      if (expected === undefined) continue
      if (canonical(withoutId(value)) === expected) { sequence.delete(index); removed += 1 }
      else unmatched.push(value.id)
    }
    next = String(document)
  }
  if (!removed) return { removed: 0, changed: false, unmatched }
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', info.mode)
    try {
      await file.writeFile(next, 'utf8')
      await file.chmod(info.mode)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  return { removed, changed: true, unmatched }
}

export async function cleanupInstallationGitHooks(input: {
  root: string
  stateDir?: string
}): Promise<UninstallHookCleanup> {
  const root = resolve(input.root)
  const stateDir = input.stateDir ?? join(root, 'state')
  const targets = await ledgerTargets(stateDir)
  const plans = new Map<string, Map<string, string>>()
  const skipped: string[] = []
  for (const target of targets.git.values()) {
    const directory = await hooksDirectory(target.repo)
    if (directory === undefined) { skipped.push(`${target.repo}（已不存在）`); continue }
    const path = join(directory, target.kind)
    const scripts = plans.get(path) ?? new Map<string, string>()
    for (const [id, script] of target.scripts) scripts.set(id, script)
    plans.set(path, scripts)
  }
  const cleaned: string[] = []
  let removed = 0
  for (const [path, scripts] of plans) {
    const result = await cleanHookFile(path, scripts)
    removed += result.removed
    if (result.changed) cleaned.push(path)
  }
  for (const target of targets.icode.values()) {
    const file = ['hooks.yaml', 'hooks.yml', 'hooks.json']
      .map(name => ({ name, path: join(target.configRoot, 'hooks', name) }))
      .find(candidate => lstatSync(candidate.path, { throwIfNoEntry: false })?.isFile() === true)
    if (file === undefined) { skipped.push(`${target.configRoot}（iCode Hook 文档已不存在）`); continue }
    try {
      const result = await cleanIcodeHookFile(file.path, file.name.endsWith('.json') ? 'json' : 'yaml', target.entries)
      removed += result.removed
      if (result.changed) cleaned.push(file.path)
      if (result.unmatched.length) skipped.push(`${file.path}（${result.unmatched.length} 条内容已变化，未删除）`)
    } catch (error) {
      throw new Error(`iCode Hook 清理失败：${file.path}（${error instanceof Error ? error.message : String(error)}）`)
    }
  }
  return { cleaned, removed, skipped }
}
