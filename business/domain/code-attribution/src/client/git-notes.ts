// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { endChildStdin } from '@icode-teams/plugin-sdk/node/child-stdin'
import type { AuthorNoteFormat } from '../contract.js'
import { intersectRanges, type AdoptionItem } from './adoption.js'
import { commitAddedRanges, git, gitEnvironment, type GitResult } from '@icode-teams/internal-data-tools/git'

export const AUTHORSHIP_NOTES_REF = 'refs/notes/ai'
const AUTHORSHIP_SCHEMA_VERSION = 'authorship/3.0.0'
const AUTHORSHIP_TOOL = 'icode'
const UNKNOWN_MODEL = 'unknown'
export const CODEHUB_NOTES_COMMIT_MESSAGE = 'DTS12345678ABCD1234567'

export interface NoteAttribution {
  path: string
  sessionId: string
  turnId?: string
  tool?: string
  adoptedRanges: Array<[number, number]>
}

export function sessionAttestationId(sessionId: string, tool = AUTHORSHIP_TOOL): string {
  return `s_${createHash('sha256').update(`${tool}:${sessionId}`).digest('hex').slice(0, 14)}`
}

export function normalizeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = ranges
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end >= start)
    .map(([start, end]) => [Math.trunc(start), Math.trunc(end)] as [number, number])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range[0] <= last[1] + 1) {
      if (range[1] > last[1]) last[1] = range[1]
    } else {
      merged.push([range[0], range[1]])
    }
  }
  return merged
}

export function buildAuthorshipNote(input: {
  sha: string
  items: ReadonlyArray<NoteAttribution>
  addedRanges: ReadonlyMap<string, Array<[number, number]>>
  tool?: string
  traceId?: () => string
}): string | undefined {
  const defaultTool = input.tool ?? AUTHORSHIP_TOOL
  const traceId = input.traceId ?? (() => randomBytes(7).toString('hex'))
  const entries = new Map<string, { tool: string; sessionId: string; turnId?: string; files: Map<string, Array<[number, number]>> }>()
  for (const item of input.items) {
    if (item.path.includes('"')) continue
    const added = input.addedRanges.get(item.path)
    if (!added) continue
    const ranges = intersectRanges(normalizeRanges(item.adoptedRanges), normalizeRanges(added))
    if (!ranges.length) continue
    const itemTool = item.tool ?? defaultTool
    const key = `${itemTool}\u0000${item.sessionId}\u0000${item.turnId ?? ''}`
    const entry = entries.get(key) ?? { tool: itemTool, sessionId: item.sessionId, ...(item.turnId === undefined ? {} : { turnId: item.turnId }), files: new Map<string, Array<[number, number]>>() }
    entry.files.set(item.path, [...(entry.files.get(item.path) ?? []), ...ranges])
    entries.set(key, entry)
  }
  if (!entries.size) return undefined

  const byPath = new Map<string, Map<string, Array<[number, number]>>>()
  const sessions = new Map<string, { tool: string; sessionId: string; turnId?: string }>()
  for (const entry of entries.values()) {
    const sessionKey = sessionAttestationId(entry.sessionId, entry.tool)
    const attestation = `${sessionKey}::t_${traceId()}`
    sessions.set(sessionKey, { tool: entry.tool, sessionId: entry.sessionId, ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }) })
    for (const [path, ranges] of entry.files) {
      const fileEntries = byPath.get(path) ?? new Map<string, Array<[number, number]>>()
      fileEntries.set(attestation, normalizeRanges(ranges))
      byPath.set(path, fileEntries)
    }
  }

  const lines: string[] = []
  for (const path of [...byPath.keys()].sort()) {
    lines.push(/[ \t\n]/.test(path) ? `"${path}"` : path)
    for (const key of [...byPath.get(path)!.keys()].sort()) {
      lines.push(`  ${key} ${formatRanges(byPath.get(path)!.get(key)!)}`)
    }
  }

  const metadata = {
    schema_version: AUTHORSHIP_SCHEMA_VERSION,
    base_commit_sha: input.sha,
    prompts: {},
    sessions: Object.fromEntries([...sessions.entries()].sort(([left], [right]) => left.localeCompare(right))
      .map(([sessionKey, entry]) => [sessionKey, {
        agent_id: { tool: entry.tool, id: entry.sessionId, model: UNKNOWN_MODEL },
      }])),
  }
  return `${lines.join('\n')}\n---\n${JSON.stringify(metadata, null, 2)}\n`
}

function formatRanges(ranges: Array<[number, number]>): string {
  return ranges.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(',')
}

export type AuthorshipNoteOutcome = 'written' | 'exists' | 'no_attestation' | 'failed'

export interface AuthorshipNoteResult {
  outcome: AuthorshipNoteOutcome
  reason?: string
}

export async function writeCommitAuthorshipNote(input: {
  root: string
  sha: string
  items: ReadonlyArray<AdoptionItem | NoteAttribution>
  format: AuthorNoteFormat
  timeoutMs?: number
}): Promise<AuthorshipNoteResult> {
  const timeoutMs = input.timeoutMs ?? 5_000
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.sha)) return { outcome: 'failed', reason: `非法提交标识：${input.sha}` }
  const ref = `--ref=${AUTHORSHIP_NOTES_REF}`
  const existing = await git(input.root, ['notes', ref, 'show', input.sha], { timeoutMs })
  if (existing.ok) return { outcome: 'exists' }
  if (existing.code !== 1) return { outcome: 'failed', reason: `git notes show：${existing.stderr.trim() || `exit ${existing.code ?? '?'}`}` }

  const addedRanges = await commitAddedRanges(input.root, input.sha, timeoutMs, input.items.map(item => item.path))
  const note = buildAuthorshipNote({ sha: input.sha, items: input.items, addedRanges })
  if (note === undefined) return { outcome: 'no_attestation' }

  const written = await appendNote(input.root, input.sha, note, input.format, timeoutMs)
  if (written.ok) return { outcome: 'written' }
  const after = await git(input.root, ['notes', ref, 'show', input.sha], { timeoutMs })
  if (after.ok) return { outcome: 'exists' }
  return { outcome: 'failed', reason: written.stderr.trim() || `git fast-import 退出码 ${written.code ?? '?'}` }
}

async function appendNote(root: string, sha: string, note: string, format: AuthorNoteFormat, timeoutMs: number): Promise<GitResult> {
  const parent = await git(root, ['rev-parse', '--verify', '--quiet', `${AUTHORSHIP_NOTES_REF}^{commit}`], { timeoutMs })
  if (!parent.ok && parent.code !== 1) return parent
  const ident = await git(root, ['var', 'GIT_COMMITTER_IDENT'], { timeoutMs })
  if (!ident.ok) return ident
  const identity = ident.stdout.trim()
  if (!identity || identity.includes('\n')) return { ok: false, stdout: '', stderr: 'git var GIT_COMMITTER_IDENT 不可用：无法构造 notes 提交' }
  const message = format === 'codehub' ? CODEHUB_NOTES_COMMIT_MESSAGE : ''
  const stream = [
    Buffer.from(`commit ${AUTHORSHIP_NOTES_REF}\ncommitter ${identity}\n`, 'utf8'),
    ...dataBlock(message),
    ...(parent.ok ? [Buffer.from(`from ${parent.stdout.trim()}\n`, 'utf8')] : []),
    Buffer.from(`M 100644 inline ${sha.slice(0, 2)}/${sha.slice(2)}\n`, 'utf8'),
    ...dataBlock(note),
  ]
  return gitWithStdin(root, ['fast-import', '--quiet'], Buffer.concat(stream), timeoutMs)
}

function dataBlock(content: string): Buffer[] {
  const bytes = Buffer.from(content, 'utf8')
  return [Buffer.from(`data ${bytes.length}\n`, 'utf8'), bytes, Buffer.from('\n', 'utf8')]
}

function gitWithStdin(cwd: string, args: string[], input: Buffer, timeoutMs: number): Promise<GitResult> {
  return new Promise(resolve => {
    let stdinError: NodeJS.ErrnoException | undefined
    const child = execFile('git', args, { cwd, env: gitEnvironment(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const failure = (error ?? stdinError) as { code?: number | string; path?: string; syscall?: string; message?: string } | null
        const unavailable = failure?.code === 'ENOENT' && existsSync(cwd) && (failure.path === 'git' || failure.syscall === 'spawn git')
        resolve({
          ok: !failure,
          stdout: Buffer.from(stdout).toString('utf8'),
          stderr: Buffer.from(stderr).toString('utf8') || (!error && stdinError ? stdinError.message : ''),
          ...(failure && typeof failure.code === 'number' ? { code: failure.code } : {}),
          ...(unavailable ? { unavailable: true } : {}),
        })
      })
    endChildStdin(child.stdin, input, { onError: error => { stdinError ??= error } })
  })
}
