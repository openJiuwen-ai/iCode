// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const GIT_CONFIG_MAX_BYTES = 1024 * 1024

export async function readGitConfigFile(path: string): Promise<string | undefined> {
  let info
  try { info = await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  let target = path
  if (info.isSymbolicLink()) {
    try { target = await realpath(path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    info = await stat(target)
  }
  if (!info.isFile() || info.size > GIT_CONFIG_MAX_BYTES) throw new Error(`Git configuration file is not a regular file or exceeds the size limit: ${path}`)
  const file = await open(target, 'r')
  try {
    const actual = await file.stat()
    if (!actual.isFile() || actual.size > GIT_CONFIG_MAX_BYTES) throw new Error(`Git configuration file changed while opening: ${path}`)
    const buffer = Buffer.alloc(GIT_CONFIG_MAX_BYTES + 1)
    let size = 0
    while (size < buffer.length) {
      const result = await file.read(buffer, size, buffer.length - size, size)
      if (!result.bytesRead) break
      size += result.bytesRead
    }
    if (size > GIT_CONFIG_MAX_BYTES) throw new Error(`Git configuration file exceeds the size limit: ${path}`)
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer.subarray(0, size))
  } finally { await file.close() }
}

export interface ConfigDocument {
  hasHooksPath: boolean
  worktreeConfig: boolean
  includes: Array<{ path: string; condition?: string }>
}

export function parseConfigDocument(content: string): ConfigDocument {
  let section = ''
  let condition: string | undefined
  let hasHooksPath = false
  let worktreeConfig = false
  const includes: Array<{ path: string; condition?: string }> = []
  for (const raw of content.split(/\r?\n/)) {
    const value = raw.trim()
    if (!value || value.startsWith('#') || value.startsWith(';')) continue
    const header = /^\[\s*([^\]\s]+)(?:\s+"([^"]*)")?\s*\](?:\s*[#;].*)?$/.exec(value)
    if (header) {
      section = header[1]!.toLowerCase()
      condition = header[2]
      continue
    }
    const assignment = /^([^=\s]+)\s*=\s*(.*)$/.exec(value)
    if (!assignment) continue
    const key = assignment[1]!.toLowerCase(), assigned = assignment[2]!.trim()
    if (section === 'core' && key === 'hookspath') hasHooksPath = true
    if (section === 'extensions' && key === 'worktreeconfig' && /^(?:true|yes|on|1)$/i.test(assigned)) worktreeConfig = true
    if ((section === 'include' || section === 'includeif') && key === 'path' && assigned) includes.push({ path: assigned, ...(section === 'includeif' && condition !== undefined ? { condition } : {}) })
  }
  return { hasHooksPath, worktreeConfig, includes }
}

export type IncludeMatch = 'match' | 'no-match' | 'unknown'

function expandHome(value: string): string | undefined {
  if (!/^~(?=\/|\\|$)/.test(value)) return value
  const home = process.env.HOME ?? process.env.USERPROFILE
  return home === undefined || home === '' ? undefined : join(home, value.slice(1).replace(/^[\\/]+/, ''))
}

export function includeMatches(condition: string | undefined, gitDir: string, configFile: string): IncludeMatch {
  if (condition === undefined) return 'match'
  const match = /^(gitdir|gitdir\/i):(.+)$/i.exec(condition)
  if (!match) return 'unknown'
  let pattern = match[2]!.trim().replace(/\\/g, '/')
  if (pattern.includes('[') || pattern.includes(']')) return 'unknown'
  if (pattern.startsWith('.')) {
    if (pattern.startsWith('./')) pattern = resolve(dirname(configFile), pattern.slice(2)).replace(/\\/g, '/')
    else return 'unknown'
  } else if (!pattern.startsWith('/')) {
    const expanded = expandHome(pattern)
    if (expanded === undefined) return 'unknown'
    pattern = expanded.replace(/\\/g, '/')
    if (!isAbsolute(pattern)) pattern = `**/${pattern}`
  }
  if (pattern.endsWith('/')) pattern += '**'
  let regex = ''
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!
    if (char === '*') {
      if (pattern[index + 1] === '*') { regex += '.*'; index++ } else regex += '[^/]*'
    } else if (char === '?') regex += '[^/]'
    else if (char === '\\' || char === '^' || char === '$' || char === '.' || char === '+' || char === '(' || char === ')' || char === '|' || char === '{' || char === '}') regex += `\\${char}`
    else regex += char
  }
  const matcher = new RegExp(`^${regex}$`, match[1]!.toLowerCase() === 'gitdir/i' ? 'i' : '')
  return matcher.test(gitDir.replace(/\\/g, '/').replace(/\/+$/, '')) ? 'match' : 'no-match'
}

export interface ConfiguredHooksPath {
  hooksPath?: string
  uncertain?: string
}

export async function configuredHooksPath(gitDir: string, files: readonly string[]): Promise<ConfiguredHooksPath> {
  const visited = new Set<string>()
  const read = async (file: string, depth: number, conditional: boolean): Promise<ConfiguredHooksPath> => {
    if (depth > 16 || visited.has(file)) return {}
    visited.add(file)
    const content = await readGitConfigFile(file)
    if (content === undefined) return {}
    const parsed = parseConfigDocument(content)
    if (parsed.hasHooksPath) return conditional
      ? { uncertain: `Git configuration ${file} may set core.hooksPath under an unevaluable include condition` }
      : { hooksPath: 'configured' }
    for (const include of parsed.includes) {
      const matched = includeMatches(include.condition, gitDir, file)
      if (matched === 'no-match') continue
      const raw = include.path
      const expanded = expandHome(raw)
      if (expanded === undefined) return { uncertain: `Git configuration include ${raw} cannot be resolved without HOME` }
      const included = await read(resolve(file, '..', expanded), depth + 1, conditional || matched === 'unknown')
      if (included.hooksPath !== undefined) {
        return conditional || matched === 'unknown'
          ? { uncertain: `Git configuration include ${raw} may set core.hooksPath under an unevaluable include condition` }
          : included
      }
      if (included.uncertain !== undefined) return included
    }
    return {}
  }
  for (const file of files) {
    const hooksPath = await read(file, 0, false)
    if (hooksPath.hooksPath !== undefined || hooksPath.uncertain !== undefined) return hooksPath
  }
  return {}
}
