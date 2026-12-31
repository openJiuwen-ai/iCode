// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { LocalSessionRow } from '../contract.js'
import { earliestMessageTime, isObject, isSessionDirectoryName } from '@icode-teams/internal-data-tools/icode-session'


export type LocalSessionInventoryRow = Omit<LocalSessionRow, 'sync' | 'syncDetail' | 'remoteObservedAt'>

export interface IcodeLayout {
  sessionsRoot?: string
  notes: string[]
  probed: string[]
}

export interface ResolvedIcodeLayout extends IcodeLayout {
  rootSource?: 'configured' | 'detected' | 'explicit'
  rootError?: string
}

const MAX_EXCERPT_CHARS = 120
const MAX_MESSAGES_SCANNED = 500
const MAX_ROOT_PROBE_ENTRIES = 20
const MAX_PAGE_BYTES = 256 * 1024 * 1024
export const FIRST_PAGE_BYTES = 32 * 1024 * 1024
const STAMP_CONCURRENCY = 64
const MAX_PAGE_READ_MS = 20_000

const stringField = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const numberField = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'
const epoch = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

async function optionalStat(file: string) {
  try {
    return await stat(file)
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

async function optionalList(directory: string): Promise<string[]> {
  try {
    return await readdir(directory)
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
}

async function isDirectory(path: string): Promise<boolean> {
  const info = await optionalStat(path)
  return info?.isDirectory() === true
}

export function icodeCandidates(environment: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = []
  if (process.platform === 'win32') {
    if (environment.APPDATA) candidates.push(join(environment.APPDATA, 'chrys'))
  } else if (environment.XDG_CONFIG_HOME) {
    candidates.push(join(environment.XDG_CONFIG_HOME, 'chrys'))
  } else {
    candidates.push(join(homedir(), '.config', 'chrys'))
  }
  candidates.push(join(homedir(), '.chrys'))
  return [...new Set(candidates)]
}

async function looksLikeSessionsRoot(directory: string): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (isEnoent(error)) return []
    throw error
  })
  for (const entry of entries.slice(0, MAX_ROOT_PROBE_ENTRIES)) {
    if (!entry.isDirectory() || !isSessionDirectoryName(entry.name)) continue
    if (await optionalStat(join(directory, entry.name, 'session.json'))) return true
  }
  return false
}

export async function probeIcodeLayout(base: string): Promise<IcodeLayout> {
  const root = resolve(base)
  const notes: string[] = []
  const probed: string[] = [root]
  let sessionsRoot: string | undefined

  const adoptSessions = (candidate: string, label: string): void => {
    if (sessionsRoot !== undefined) return
    sessionsRoot = candidate
    notes.push(label)
  }

  const hasSessions = await isDirectory(join(root, 'sessions'))
  if (hasSessions) adoptSessions(join(root, 'sessions'), `目录下的 sessions/（${join(root, 'sessions')}）`)
  if (sessionsRoot === undefined && await looksLikeSessionsRoot(root)) adoptSessions(root, '目录下直接存放会话子目录')
  if (sessionsRoot === undefined && await optionalStat(join(root, 'session.json'))) adoptSessions(dirname(root), `会话目录本身（会话根取父目录 ${dirname(root)}）`)
  const parent = dirname(root)
  if (parent !== root) {
    probed.push(parent)
    if (sessionsRoot === undefined && await isDirectory(join(parent, 'sessions'))) adoptSessions(join(parent, 'sessions'), `父目录下的 sessions/（${join(parent, 'sessions')}）`)
  }
  for (const entry of (await optionalList(root)).slice(0, MAX_ROOT_PROBE_ENTRIES)) {
    const child = join(root, entry)
    if (!(await isDirectory(child))) continue
    probed.push(child)
    if (sessionsRoot === undefined && await isDirectory(join(child, 'sessions'))) adoptSessions(join(child, 'sessions'), `子目录 ${entry} 下的 sessions/`)
  }
  return {
    ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
    notes,
    probed,
  }
}

async function describeUnusableRoot(path: string): Promise<string> {
  try {
    const info = await stat(path)
    if (!info.isDirectory()) return `不是目录：${path}`
    return `在 ${path} 及其上一层/下一层都没有检测到会话（sessions/ 或 <short_id>/session.json）`
  } catch (error) {
    if (isEnoent(error)) return `目录不存在：${path}`
    return `无法访问 ${path}：${error instanceof Error ? error.message : String(error)}`
  }
}

export async function resolveIcodeLayout(input: {
  explicitRoot?: string
  configuredSessionsRoot?: string
  candidates?: string[]
}): Promise<ResolvedIcodeLayout> {
  if (input.explicitRoot !== undefined) {
    const layout = await probeIcodeLayout(input.explicitRoot)
    if (layout.sessionsRoot === undefined) return { ...layout, rootError: await describeUnusableRoot(resolve(input.explicitRoot)) }
    return { ...layout, rootSource: 'explicit' }
  }
  if (input.configuredSessionsRoot !== undefined) {
    const root = resolve(input.configuredSessionsRoot)
    const layout = await probeIcodeLayout(root)
    const merged = { ...layout, sessionsRoot: root, rootSource: 'configured' as const }
    return (await isDirectory(root)) ? merged : { ...merged, rootError: await describeUnusableRoot(root) }
  }
  const probed: string[] = []
  for (const candidate of input.candidates ?? icodeCandidates()) {
    const layout = await probeIcodeLayout(candidate)
    probed.push(...layout.probed.filter(path => !probed.includes(path)))
    if (layout.sessionsRoot === undefined) continue
    return { ...layout, rootSource: 'detected', probed }
  }
  return { notes: [], probed }
}

export function firstUserExcerpt(parsed: Record<string, unknown>, maxChars = MAX_EXCERPT_CHARS): string | undefined {
  const state = isObject(parsed.state) ? parsed.state : {}
  const groups: unknown[][] = []
  if (Array.isArray(state.messages)) groups.push(state.messages)
  if (Array.isArray(state.compressed_msgs)) {
    for (const block of state.compressed_msgs) if (isObject(block) && Array.isArray(block.messages)) groups.push(block.messages)
  }
  let scanned = 0
  for (const group of groups) {
    for (const item of group) {
      if (scanned >= MAX_MESSAGES_SCANNED) return undefined
      scanned += 1
      if (!isObject(item) || item.role !== 'user') continue
      const text = messageText(item)
      if (text) return collapse(text).slice(0, maxChars)
    }
  }
  return undefined
}

function messageText(message: Record<string, unknown>): string | undefined {
  const contents = Array.isArray(message.contents) ? message.contents : []
  const parts: string[] = []
  for (const content of contents) {
    if (!isObject(content)) continue
    if (content.type === 'text' && typeof content.text === 'string' && content.text) parts.push(content.text)
  }
  const joined = parts.join(' ').trim()
  return joined ? joined : undefined
}

const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim()

export interface LocalSessionSummary {
  modelId?: string
  parentSessionId?: string
  sessionId: string
  startedAt: string
  startedAtSource: LocalSessionRow['startedAtSource']
  updatedAt: string
  updatedAtSource: LocalSessionRow['updatedAtSource']
  fileModifiedAt: string
  turns: number
  messages: number
  totalTokens: number
  sizeBytes: number
  contentHash: string
  excerpt: string
  excerptSource: LocalSessionRow['excerptSource']
  contentSummary?: string
  workingDirectory?: string
}

export function summarizeSessionDocument(input: { bytes: Buffer; parsed: Record<string, unknown>; mtime: Date }): LocalSessionSummary {
  const meta = isObject(input.parsed.meta) ? input.parsed.meta : {}
  const state = isObject(input.parsed.state) ? input.parsed.state : {}
  const sessionId = stringField(meta.session_id)
  if (!sessionId) throw new Error('session.json 缺少 meta.session_id：无法确定会话身份')
  const mtime = input.mtime.toISOString()
  const createdAt = stringField(meta.created_at)
  const messageTime = earliestMessageTime(input.parsed)
  const startedAt = messageTime ?? createdAt ?? mtime
  const startedAtSource: LocalSessionRow['startedAtSource'] = messageTime !== undefined ? 'message' : createdAt !== undefined ? 'meta' : 'file'
  const metaUpdatedAt = stringField(meta.updated_at)
  const metaEpoch = epoch(metaUpdatedAt)
  const fileEpoch = epoch(mtime)
  const newer = metaEpoch !== undefined && (fileEpoch === undefined || metaEpoch > fileEpoch)
  const title = stringField(meta.custom_title) ?? stringField(meta.generated_title) ?? stringField(meta.title)
  const latestSummary = Array.isArray(state.compressed_msgs)
    ? state.compressed_msgs.findLast(block => isObject(block) && stringField(block.summary_text))?.summary_text
    : undefined
  const firstMessage = firstUserExcerpt(input.parsed)
  const summary = stringField(latestSummary) ?? stringField(meta.generated_title) ?? firstMessage
  const workingDirectory = stringField(meta.primary_cwd)
  return {
    sessionId,
    ...(stringField(meta.model_id) ? { modelId: stringField(meta.model_id)! } : {}),
    ...(stringField(meta.parent_session_id) ? { parentSessionId: stringField(meta.parent_session_id)! } : {}),
    startedAt,
    startedAtSource,
    updatedAt: newer ? metaUpdatedAt! : mtime,
    updatedAtSource: newer ? 'meta' : 'file',
    fileModifiedAt: mtime,
    turns: numberField(state.turn_counter) ?? numberField(meta.turn_count) ?? 0,
    messages: numberField(meta.message_count) ?? 0,
    totalTokens: numberField(state.total_session_tokens) ?? numberField(meta.total_tokens) ?? 0,
    sizeBytes: input.bytes.length,
    contentHash: createHash('sha256').update(input.bytes).digest('hex'),
    excerpt: collapse(title ?? firstMessage ?? '').slice(0, MAX_EXCERPT_CHARS),
    excerptSource: title !== undefined ? 'title' : firstMessage === undefined ? 'none' : 'first-user-message',
    ...(summary ? { contentSummary: collapse(summary).slice(0, MAX_EXCERPT_CHARS) } : {}),
    ...(workingDirectory === undefined ? {} : { workingDirectory: collapse(workingDirectory) }),
  }
}

async function summarizeSessionFile(file: string, info: { size: number; mtime: Date }, directory: string): Promise<LocalSessionInventoryRow> {
  const bytes = await readFile(file)
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(`session.json 解析失败（${file}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(parsed)) throw new Error(`session.json 顶层必须是对象（${file}）`)
  const summary = summarizeSessionDocument({ bytes, parsed, mtime: info.mtime })
  return { ...summary, directory }
}

export interface SessionDirectoryStamp {
  directory: string
  size?: number
  mtimeMs?: number
}

export async function stampSessionDirectories(sessionsRoot: string): Promise<SessionDirectoryStamp[]> {
  const entries = await readdir(sessionsRoot, { withFileTypes: true })
  const names = entries.filter(entry => entry.isDirectory() && isSessionDirectoryName(entry.name)).map(entry => entry.name).sort()
  const stamps = new Array<SessionDirectoryStamp>(names.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(STAMP_CONCURRENCY, names.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= names.length) return
      const name = names[index]
      const info = await optionalStat(join(sessionsRoot, name, 'session.json'))
      stamps[index] = info === undefined ? { directory: name } : { directory: name, size: info.size, mtimeMs: info.mtimeMs }
    }
  })
  await Promise.all(workers)
  return stamps
}

export interface ReusableSessionRow {
  size: number
  mtimeMs: number
  row: LocalSessionInventoryRow
}

export interface SessionCursor {
  updatedMs: number
  directory: string
}

export interface LocalSessionPage {
  sessions: LocalSessionInventoryRow[]
  failures: { directory: string; reason: string }[]
  complete: boolean
  cursor?: SessionCursor
  progress: { delivered: number; total: number }
  entries: ReusableSessionRow[]
  reused: number
}

export interface SessionDirectoryCandidate {
  directory: string
  size: number
  mtimeMs: number
  updatedMs: number
}

export function orderSessionStamps(
  sessionsRoot: string,
  stamps: readonly SessionDirectoryStamp[],
  after?: SessionCursor,
): {
  candidates: SessionDirectoryCandidate[]
  startIndex: number
  failures: { directory: string; reason: string }[]
} {
  const failures: { directory: string; reason: string }[] = []
  const candidates: SessionDirectoryCandidate[] = []
  for (const stamp of stamps) {
    if (stamp.size === undefined || stamp.mtimeMs === undefined) {
      if (after === undefined) failures.push({ directory: stamp.directory, reason: `未找到 session.json（${join(sessionsRoot, stamp.directory, 'session.json')}）` })
      continue
    }
    candidates.push({ directory: stamp.directory, size: stamp.size, mtimeMs: stamp.mtimeMs, updatedMs: Math.floor(stamp.mtimeMs) })
  }
  candidates.sort((left, right) => right.updatedMs - left.updatedMs || left.directory.localeCompare(right.directory))
  const located = after === undefined
    ? 0
    : candidates.findIndex(item => item.updatedMs < after.updatedMs || (item.updatedMs === after.updatedMs && item.directory.localeCompare(after.directory) > 0))
  return { candidates, startIndex: located < 0 ? candidates.length : located, failures }
}

export async function summarizeSessionCandidate(
  sessionsRoot: string,
  candidate: Pick<SessionDirectoryCandidate, 'directory' | 'size' | 'mtimeMs'>,
): Promise<LocalSessionInventoryRow> {
  return await summarizeSessionFile(
    join(sessionsRoot, candidate.directory, 'session.json'),
    { size: candidate.size, mtime: new Date(candidate.mtimeMs) },
    candidate.directory,
  )
}

export async function listLocalSessions(
  sessionsRoot: string,
  options: { limit?: number; after?: SessionCursor; maxBytes?: number; deadline?: number; stamps?: SessionDirectoryStamp[]; reuse?: Map<string, ReusableSessionRow> },
): Promise<LocalSessionPage> {
  const maxBytes = options.maxBytes ?? (options.after === undefined ? FIRST_PAGE_BYTES : MAX_PAGE_BYTES)
  const maxRows = options.limit ?? Number.POSITIVE_INFINITY
  const deadline = options.deadline ?? Date.now() + MAX_PAGE_READ_MS
  const stamps = options.stamps ?? await stampSessionDirectories(sessionsRoot)
  const { candidates, startIndex, failures } = orderSessionStamps(sessionsRoot, stamps, options.after)
  let index = startIndex
  const sessions: LocalSessionInventoryRow[] = []
  const entries: ReusableSessionRow[] = []
  let bytes = 0
  let processed = 0
  let reused = 0
  let cursor: SessionCursor | undefined
  while (index < candidates.length) {
    const candidate = candidates[index]
    if (processed > 0 && (processed >= maxRows || bytes + candidate.size > maxBytes || Date.now() > deadline)) break
    bytes += candidate.size
    processed += 1
    cursor = { updatedMs: candidate.updatedMs, directory: candidate.directory }
    index += 1
    const reusable = options.reuse?.get(candidate.directory)
    if (reusable !== undefined && reusable.size === candidate.size && reusable.mtimeMs === candidate.mtimeMs) {
      sessions.push(reusable.row)
      entries.push(reusable)
      reused += 1
      continue
    }
    try {
      const row = await summarizeSessionCandidate(sessionsRoot, candidate)
      sessions.push(row)
      entries.push({ size: candidate.size, mtimeMs: candidate.mtimeMs, row })
    } catch (error) {
      failures.push({ directory: candidate.directory, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  const complete = index >= candidates.length
  return {
    sessions,
    failures,
    complete,
    ...(complete || cursor === undefined ? {} : { cursor }),
    progress: { delivered: index, total: candidates.length },
    entries,
    reused,
  }
}
