// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CODE_CHANGE_SCHEMA } from '../contract.js'
import { sha256Hex } from './hash.js'


export interface CodeChangeMutation {
  path: string
  operation: string
  provenance?: string
  contested?: boolean
  beforeHash?: string
  afterHash?: string
  contentUnavailable?: boolean
  timestamp?: number
}

export const EMPTY_GENERATED_AT = ''

export function codeChangeGeneratedAt(mutations: Array<{ timestamp?: number }>): string {
  let latest: number | undefined
  for (const mutation of mutations) {
    const timestamp = mutation.timestamp
    if (typeof timestamp === 'number' && Number.isFinite(timestamp) && (latest === undefined || timestamp > latest)) latest = timestamp
  }
  return latest === undefined ? EMPTY_GENERATED_AT : new Date(latest * 1000).toISOString()
}

export interface CodeChangeFile {
  path: string
  operation: 'create' | 'modify' | 'delete'
  provenance?: string
  contested: boolean
  beforeSha256?: string
  afterSha256?: string
  binary: boolean
  diff: string
}

export interface CodeChangeDocument {
  schema: typeof CODE_CHANGE_SCHEMA
  scope: 'session' | 'rollback'
  sessionId: string
  generatedAt: string
  files: CodeChangeFile[]
  summary: { files: number; added: number; removed: number }
}

const CONTEXT_LINES = 3
const MAX_DIFF_CELLS = 4_000_000

const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

interface SplitText { lines: string[]; newlineAtEof: boolean }

function splitLines(text: string): SplitText {
  const normalized = text.replace(/\r\n/g, '\n')
  if (normalized === '') return { lines: [], newlineAtEof: false }
  const newlineAtEof = normalized.endsWith('\n')
  const lines = normalized.split('\n')
  if (newlineAtEof) lines.pop()
  return { lines, newlineAtEof }
}

interface DiffOp { kind: 'eq' | 'del' | 'ins'; text: string; aLine: number; bLine: number }

function diffOps(a: string[], b: string[]): DiffOp[] {
  const raw: Array<{ kind: 'eq' | 'del' | 'ins'; text: string }> = []
  if (a.length * b.length <= MAX_DIFF_CELLS) {
    const rows: Int32Array[] = []
    for (let i = 0; i <= a.length; i += 1) rows.push(new Int32Array(b.length + 1))
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        rows[i]![j] = a[i] === b[j] ? rows[i + 1]![j + 1]! + 1 : Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { raw.push({ kind: 'eq', text: a[i]! }); i += 1; j += 1 }
      else if (rows[i + 1]![j]! >= rows[i]![j + 1]!) { raw.push({ kind: 'del', text: a[i]! }); i += 1 }
      else { raw.push({ kind: 'ins', text: b[j]! }); j += 1 }
    }
    while (i < a.length) { raw.push({ kind: 'del', text: a[i]! }); i += 1 }
    while (j < b.length) { raw.push({ kind: 'ins', text: b[j]! }); j += 1 }
  } else {
    for (const line of a) raw.push({ kind: 'del', text: line })
    for (const line of b) raw.push({ kind: 'ins', text: line })
  }
  let aNo = 0
  let bNo = 0
  return raw.map(op => {
    if (op.kind === 'eq') { aNo += 1; bNo += 1; return { ...op, aLine: aNo, bLine: bNo } }
    if (op.kind === 'del') { aNo += 1; return { ...op, aLine: aNo, bLine: 0 } }
    bNo += 1
    return { ...op, aLine: 0, bLine: bNo }
  })
}

function buildHunks(ops: DiffOp[]): Array<{ start: number; end: number }> {
  const hunks: Array<{ start: number; end: number }> = []
  let index = 0
  while (index < ops.length) {
    if (ops[index]!.kind === 'eq') { index += 1; continue }
    const start = Math.max(0, index - CONTEXT_LINES)
    let last = index
    let cursor = index
    let eqRun = 0
    while (cursor < ops.length) {
      if (ops[cursor]!.kind === 'eq') { eqRun += 1; if (eqRun > CONTEXT_LINES * 2) break }
      else { last = cursor; eqRun = 0 }
      cursor += 1
    }
    const end = Math.min(ops.length, last + 1 + CONTEXT_LINES)
    hunks.push({ start, end })
    index = end
  }
  return hunks
}

export function unifiedDiff(path: string, beforeText: string, afterText: string): string {
  const before = splitLines(beforeText)
  const after = splitLines(afterText)
  const ops = diffOps(before.lines, after.lines)
  const hunks = buildHunks(ops)
  if (!hunks.length) return ''
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`]
  for (const hunk of hunks) {
    let aBefore = 0
    let bBefore = 0
    for (let index = 0; index < hunk.start; index += 1) {
      if (ops[index]!.kind !== 'ins') aBefore += 1
      if (ops[index]!.kind !== 'del') bBefore += 1
    }
    const body = ops.slice(hunk.start, hunk.end)
    const aCount = body.filter(op => op.kind !== 'ins').length
    const bCount = body.filter(op => op.kind !== 'del').length
    const aStart = aCount === 0 ? aBefore : aBefore + 1
    const bStart = bCount === 0 ? bBefore : bBefore + 1
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`)
    for (const op of body) {
      const prefix = op.kind === 'eq' ? ' ' : op.kind === 'del' ? '-' : '+'
      out.push(`${prefix}${op.text}`)
      const aEof = op.kind !== 'ins' && op.aLine === before.lines.length && before.lines.length > 0 && !before.newlineAtEof
      const bEof = op.kind !== 'del' && op.bLine === after.lines.length && after.lines.length > 0 && !after.newlineAtEof
      if (aEof || bEof) out.push('\\ No newline at end of file')
    }
  }
  return out.join('\n') + '\n'
}

const countMarkerLines = (diff: string, marker: '+' | '-'): number => {
  let count = 0
  for (const line of diff.split('\n')) {
    if (marker === '+' && line.startsWith('+++')) continue
    if (marker === '-' && line.startsWith('---')) continue
    if (line.startsWith(marker)) count += 1
  }
  return count
}

async function readImage(mutationsDir: string, sha256: string): Promise<Buffer | undefined> {
  try {
    return await readFile(join(mutationsDir, sha256))
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

const hasNulByte = (bytes: Buffer): boolean => bytes.includes(0)

async function displayPathFor(absolutePath: string, relativePath?: (path: string) => string | undefined | Promise<string | undefined>): Promise<string> {
  if (relativePath) {
    const value = await relativePath(absolutePath)
    if (value) return value
  }
  return `sha256:${sha256Hex(absolutePath)}`
}

export interface GenerateCodeChangeInput {
  sessionId: string
  scope: 'session' | 'rollback'
  mutationsDir: string
  mutations: CodeChangeMutation[]
  relativePath?: (path: string) => string | undefined | Promise<string | undefined>
  generatedAt: string
}

export interface CodeChangeResult { document: CodeChangeDocument; bytes: Buffer }

export async function generateCodeChange(input: GenerateCodeChangeInput): Promise<CodeChangeResult> {
  const grouped = new Map<string, CodeChangeMutation[]>()
  for (const mutation of input.mutations) {
    const list = grouped.get(mutation.path)
    if (list) list.push(mutation)
    else grouped.set(mutation.path, [mutation])
  }

  interface Entry { displayPath: string; absolutePath: string; beforeHash?: string; afterHash?: string; provenance?: string; contested: boolean; unavailable: boolean }
  const entries: Entry[] = []
  for (const [absolutePath, list] of grouped) {
    const first = list[0]!
    const last = list[list.length - 1]!
    const beforeHash = first.beforeHash
    const afterHash = last.afterHash
    if (beforeHash === undefined && afterHash === undefined) continue
    if (beforeHash !== undefined && afterHash !== undefined && beforeHash === afterHash) continue
    entries.push({
      displayPath: await displayPathFor(absolutePath, input.relativePath),
      absolutePath,
      ...(beforeHash === undefined ? {} : { beforeHash }),
      ...(afterHash === undefined ? {} : { afterHash }),
      ...(last.provenance === undefined ? {} : { provenance: last.provenance }),
      contested: list.some(mutation => mutation.contested === true),
      unavailable: list.some(mutation => mutation.contentUnavailable === true),
    })
  }
  entries.sort((left, right) => left.displayPath.localeCompare(right.displayPath) || left.absolutePath.localeCompare(right.absolutePath))

  const files: CodeChangeFile[] = []
  let added = 0
  let removed = 0
  for (const entry of entries) {
    const operation: CodeChangeFile['operation'] = entry.beforeHash === undefined ? 'create' : entry.afterHash === undefined ? 'delete' : 'modify'
    const beforeBytes = entry.beforeHash === undefined ? Buffer.alloc(0) : await readImage(input.mutationsDir, entry.beforeHash)
    const afterBytes = entry.afterHash === undefined ? Buffer.alloc(0) : await readImage(input.mutationsDir, entry.afterHash)
    const binary = entry.unavailable || beforeBytes === undefined || afterBytes === undefined || hasNulByte(beforeBytes) || hasNulByte(afterBytes)
    let diff = ''
    if (!binary) {
      diff = unifiedDiff(entry.displayPath, beforeBytes!.toString('utf8'), afterBytes!.toString('utf8'))
      added += countMarkerLines(diff, '+')
      removed += countMarkerLines(diff, '-')
    }
    files.push({
      path: entry.displayPath,
      operation,
      ...(entry.provenance === undefined ? {} : { provenance: entry.provenance }),
      contested: entry.contested,
      ...(entry.beforeHash === undefined ? {} : { beforeSha256: entry.beforeHash }),
      ...(entry.afterHash === undefined ? {} : { afterSha256: entry.afterHash }),
      binary,
      diff,
    })
  }

  const document: CodeChangeDocument = {
    schema: CODE_CHANGE_SCHEMA,
    scope: input.scope,
    sessionId: input.sessionId,
    generatedAt: input.generatedAt,
    files,
    summary: { files: files.length, added, removed },
  }
  return { document, bytes: Buffer.from(JSON.stringify(document), 'utf8') }
}
