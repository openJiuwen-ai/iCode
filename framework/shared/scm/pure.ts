// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { ScmError, type ChangeKind, type DiffFile, type DiffHunk, type ScmProvider } from './contract.js'

export const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

export const sha256Hex = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

export function parseUnifiedDiff(text: string, fallbackPath?: string): Array<{ path: string; oldPath: string | null; changeKind: ChangeKind; binary: boolean; hunks: DiffHunk[] }> {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const files: Array<{ path: string; oldPath: string | null; changeKind: ChangeKind; binary: boolean; hunks: DiffHunk[] }> = []
  let hunk: DiffHunk | undefined
  let oldLine = 0
  let newLine = 0

  const startFile = (path: string, oldPath: string | null): void => {
    files.push({ path, oldPath, changeKind: 'modify', binary: false, hunks: [] })
    hunk = undefined
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const parsed = parseDiffGitPaths(line.slice('diff --git '.length))
      startFile(parsed.path ?? fallbackPath ?? '', parsed.oldPath)
      continue
    }
    if (!files.length) {
      if (fallbackPath && (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@'))) startFile(fallbackPath, null)
      else continue
    }
    const current = files[files.length - 1]
    if (!current) continue
    if (line.startsWith('new file mode')) { current.changeKind = 'create'; continue }
    if (line.startsWith('deleted file mode')) { current.changeKind = 'delete'; continue }
    if (line.startsWith('rename from ')) { current.changeKind = 'rename'; current.oldPath = line.slice('rename from '.length).trim(); continue }
    if (line.startsWith('rename to ')) { current.path = line.slice('rename to '.length).trim(); continue }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) { current.binary = true; continue }
    if (line.startsWith('--- ')) {
      const value = line.slice(4).split('\t')[0] ?? ''
      if (value !== '/dev/null' && !current.oldPath) current.oldPath = stripPrefix(value)
      if (value === '/dev/null') current.changeKind = 'create'
      continue
    }
    if (line.startsWith('+++ ')) {
      const value = line.slice(4).split('\t')[0] ?? ''
      if (value === '/dev/null') current.changeKind = 'delete'
      else if (!current.path) current.path = stripPrefix(value)
      continue
    }
    const match = HUNK_HEADER.exec(line)
    if (match) {
      oldLine = Number(match[1])
      newLine = Number(match[3])
      hunk = {
        header: line,
        oldStart: oldLine,
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: newLine,
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      }
      current.hunks.push(hunk)
      continue
    }
    if (line.startsWith('\\')) continue
    if (!hunk) continue
    if (line.startsWith('+')) {
      hunk.lines.push({ kind: 'add', newLine, text: line.slice(1) })
      newLine += 1
      continue
    }
    if (line.startsWith('-')) {
      hunk.lines.push({ kind: 'del', oldLine, text: line.slice(1) })
      oldLine += 1
      continue
    }
    if (line.startsWith(' ') || line === '') {
      hunk.lines.push({ kind: 'context', oldLine, newLine, text: line.slice(1) })
      oldLine += 1
      newLine += 1
    }
  }
  return files
}

function parseDiffGitPaths(header: string): { path?: string; oldPath: string | null } {
  const parts = header.split(' ')
  if (parts.length < 2) return { oldPath: null }
  const [oldRaw, newRaw] = parts
  const oldPath = oldRaw ? stripPrefix(oldRaw) : undefined
  const path = newRaw ? stripPrefix(newRaw) : undefined
  return { ...(path === undefined ? {} : { path }), oldPath: oldPath ?? null }
}

const stripPrefix = (value: string): string => value.replace(/^[ab]\//, '').replace(/^"(.*)"$/, '$1')

export function diffFileFromParsed(parsed: { path: string; oldPath: string | null; changeKind: ChangeKind; binary: boolean; hunks: DiffHunk[] }, headBlobSha: string | null): DiffFile {
  const patchDigest = sha256Hex(canonical(parsed.hunks.map(hunk => ({ header: hunk.header, lines: hunk.lines }))))
  return { path: parsed.path, oldPath: parsed.oldPath, changeKind: parsed.changeKind, binary: parsed.binary, headBlobSha, hunks: parsed.hunks, patchDigest }
}

export function parseScmTime(value: string | null, provider: ScmProvider): string | null {
  if (!value) return null
  const text = value.trim()
  if (!text) return null
  if (provider === 'github' || provider === 'gitcode') {
    const label = provider === 'github' ? 'GitHub' : 'GitCode'
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) throw new ScmError('schema_incompatible', `${label} 时间缺少时区：${text}`)
    const parsed = new Date(text)
    if (Number.isNaN(parsed.getTime())) throw new ScmError('schema_incompatible', `${label} 时间无法解析：${text}`)
    return parsed.toISOString()
  }
  const isoCandidate = new Date(text)
  if (!Number.isNaN(isoCandidate.getTime()) && /(Z|[+-]\d{2}:?\d{2})$/.test(text)) return isoCandidate.toISOString()
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(text)
  if (match) {
    const [, month, day, year, hour, minute, second] = match
    const parsed = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}+08:00`)
    if (Number.isNaN(parsed.getTime())) throw new ScmError('schema_incompatible', `CodeHub 时间无法解析：${text}`)
    return parsed.toISOString()
  }
  if (!Number.isNaN(isoCandidate.getTime())) return isoCandidate.toISOString()
  throw new ScmError('schema_incompatible', `CodeHub 时间无法解析：${text}`)
}

export function gitBlobSha(bytes: Uint8Array): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}
