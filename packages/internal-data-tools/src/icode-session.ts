// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

export interface SessionMetaIndex {
  title?: string
  agentProfile?: string
  modelProvider?: string
  modelId?: string
  modelProfileId?: string
  schemaVersion: number
  appVersion?: string
  turnCount: number
  messageCount: number
  totalTokens: number
  createdAt: string
  updatedAt: string
  parentSessionId?: string
  primaryCwdDigest?: string
  startedAtDerived: boolean
}

export interface MutationCandidate {
  sessionId: string
  turnId?: string
  turnNumber: number
  path: string
  operation: string
  source: string
  toolCallId?: string
  beforeHash?: string
  afterHash?: string
  provenance: 'proven' | 'assumed' | 'foreign'
  contested: boolean
  contentUnavailable: boolean
  timestamp?: number
  tEnd?: number
  tStart?: number
  contentPath?: string
}

export interface SessionIndex {
  sessionId: string
  generation: number
  contentHash: string
  nativeTurnCounter?: number
  source?: { mtimeMs: number; size: number }
  meta: SessionMetaIndex
  mutations: MutationCandidate[]
  primaryCwd?: string
  failure?: string
}

const SHA = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

const stringField = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
export const trimmedTitle = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 256) : undefined
}
export const normalizeTitle = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\s+/g, ' ').trim()
  return normalized ? normalized.slice(0, 256) : undefined
}
const numberField = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

export function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export async function readSessionDocument(file: string): Promise<{ bytes: Buffer; parsed: Record<string, unknown>; mtime: string; source: { mtimeMs: number; size: number } }> {
  const info = await stat(file)
  const bytes = await readFile(file)
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(`session.json 解析失败（${file}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(parsed)) throw new Error(`session.json 顶层必须是对象（${file}）`)
  return { bytes, parsed, mtime: info.mtime.toISOString(), source: { mtimeMs: info.mtimeMs, size: info.size } }
}

export function shortSessionDirectory(sessionId: string): string {
  return sessionId.replace(/-/g, '').slice(0, 12)
}

export function sessionDirectoryCandidates(sessionsRoot: string, sessionId: string): string[] {
  return [...new Set([join(sessionsRoot, sessionId), join(sessionsRoot, shortSessionDirectory(sessionId))])]
}

export async function locateSessionFile(sessionsRoot: string, sessionId: string, directory?: string): Promise<string | undefined> {
  const candidates = [...new Set([
    ...(directory === undefined ? [] : [join(sessionsRoot, directory)]),
    ...sessionDirectoryCandidates(sessionsRoot, sessionId),
  ])]
  for (const name of candidates) {
    const candidate = join(name, 'session.json')
    try {
      await stat(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
  return undefined
}

export async function locateSessionDirectory(sessionsRoot: string, sessionId: string): Promise<string | undefined> {
  for (const directory of sessionDirectoryCandidates(sessionsRoot, sessionId)) {
    try {
      if ((await stat(directory)).isDirectory()) return directory
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
  return undefined
}

const RESERVED_NON_SESSION_DIRS = new Set(['attribution'])

export function isSessionDirectoryName(name: string): boolean {
  return !name.startsWith('.') && !RESERVED_NON_SESSION_DIRS.has(name.toLowerCase())
}

export async function listSessionDirectories(sessionsRoot: string): Promise<string[]> {
  const entries = await readdir(sessionsRoot, { withFileTypes: true })
  return entries.filter(entry => entry.isDirectory() && isSessionDirectoryName(entry.name)).map(entry => entry.name).sort()
}

export function extractMutations(parsed: Record<string, unknown>, sessionId: string, mutationsDir?: string): MutationCandidate[] {
  const state = isObject(parsed.state) ? parsed.state : undefined
  const log = state && isObject(state.chrys_mutations) ? state.chrys_mutations : undefined
  const turns = log && Array.isArray(log.turns) ? log.turns : []
  const candidates: MutationCandidate[] = []
  for (const turn of turns) {
    if (!isObject(turn)) continue
    const turnNumber = numberField(turn.turn_id) ?? 0
    const mutations = Array.isArray(turn.mutations) ? turn.mutations : []
    for (const mutation of mutations) {
      if (!isObject(mutation)) continue
      const path = stringField(mutation.path)
      if (!path) continue
      const provenance = mutation.provenance === 'proven' || mutation.provenance === 'assumed' || mutation.provenance === 'foreign'
        ? mutation.provenance
        : (mutation.source === 'write_file' || mutation.source === 'edit_file' ? 'proven' : 'assumed')
      const beforeSkip = stringField(mutation.before_skip)
      const afterSkip = stringField(mutation.after_skip)
      const asMs = (value: number | undefined): number | undefined => {
        if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
        return value < 1e12 ? Math.round(value * 1_000) : Math.round(value)
      }
      candidates.push({
        sessionId,
        ...(stringField(mutation.turn_id) === undefined ? {} : { turnId: stringField(mutation.turn_id)! }),
        turnNumber,
        path,
        operation: stringField(mutation.operation) ?? 'modify',
        source: stringField(mutation.source) ?? 'unknown',
        ...(stringField(mutation.tool_call_id) === undefined ? {} : { toolCallId: stringField(mutation.tool_call_id)! }),
        ...(stringField(mutation.before_hash) === undefined ? {} : { beforeHash: stringField(mutation.before_hash)! }),
        ...(stringField(mutation.after_hash) === undefined ? {} : { afterHash: stringField(mutation.after_hash)! }),
        provenance,
        contested: mutation.contested === true,
        contentUnavailable: Boolean(beforeSkip || afterSkip),
        ...(numberField(mutation.timestamp) === undefined ? {} : { timestamp: numberField(mutation.timestamp)! }),
        ...(asMs(numberField(mutation.t_end)) === undefined ? {} : { tEnd: asMs(numberField(mutation.t_end))! }),
        ...(asMs(numberField(mutation.t_start)) === undefined ? {} : { tStart: asMs(numberField(mutation.t_start))! }),
        ...(mutationsDir === undefined || stringField(mutation.after_hash) === undefined
          ? {}
          : { contentPath: join(mutationsDir, stringField(mutation.after_hash)!) }),
      })
    }
  }
  return candidates
}

export function earliestMessageTime(parsed: Record<string, unknown>): string | undefined {
  const state = isObject(parsed.state) ? parsed.state : undefined
  const messages = state && Array.isArray(state.messages) ? state.messages : []
  const blocks = state && Array.isArray(state.compressed_msgs) ? state.compressed_msgs : []
  let earliest: string | undefined
  const visit = (items: unknown[]) => {
    for (const item of items) {
      if (!isObject(item)) continue
      const properties = isObject(item.additional_properties) ? item.additional_properties : undefined
      const at = properties ? stringField(properties._chrys_created_at) : undefined
      if (at && (earliest === undefined || at < earliest)) earliest = at
    }
  }
  visit(messages)
  for (const block of blocks) if (isObject(block) && Array.isArray(block.messages)) visit(block.messages)
  return earliest
}

function firstUserMessageTitle(parsed: Record<string, unknown>): string | undefined {
  const state = isObject(parsed.state) ? parsed.state : undefined
  if (!state) return undefined
  const groups: unknown[][] = []
  if (Array.isArray(state.compressed_msgs)) {
    for (const block of state.compressed_msgs) {
      if (isObject(block) && Array.isArray(block.messages)) groups.push(block.messages)
    }
  }
  if (Array.isArray(state.messages)) groups.push(state.messages)
  for (const group of groups) {
    for (const item of group) {
      if (!isObject(item) || item.role !== 'user' || !Array.isArray(item.contents)) continue
      for (const content of item.contents) {
        if (!isObject(content) || content.type !== 'text') continue
        const candidate = normalizeTitle(content.text)
        if (candidate) return candidate
      }
    }
  }
  return undefined
}

export function extractSessionIndex(input: {
  sessionId: string
  generation: number
  bytes?: Buffer
  contentHash?: string
  earliest?: string
  parsed: Record<string, unknown>
  mtime: string
  source?: { mtimeMs: number; size: number }
  mutationsDir?: string
}): SessionIndex {
  const meta = isObject(input.parsed.meta) ? input.parsed.meta : {}
  const state = isObject(input.parsed.state) ? input.parsed.state : {}
  const sessionId = stringField(meta.session_id) ?? input.sessionId
  const derivedStart = input.earliest ?? earliestMessageTime(input.parsed)
  const turnCounter = numberField(state.turn_counter) ?? numberField(meta.turn_count) ?? 0
  const title = trimmedTitle(meta.custom_title)
    ?? trimmedTitle(meta.generated_title)
    ?? trimmedTitle(meta.title)
    ?? firstUserMessageTitle(input.parsed)
  return {
    sessionId,
    generation: input.generation,
    contentHash: input.contentHash ?? SHA(input.bytes!),
    ...(input.source === undefined ? {} : { source: input.source }),
    meta: {
      ...(title === undefined ? {} : { title }),
      ...((stringField(meta.agent_profile) ?? stringField(meta.agent_profile_id)) === undefined
        ? {}
        : { agentProfile: (stringField(meta.agent_profile) ?? stringField(meta.agent_profile_id))! }),
      ...(stringField(meta.model_provider) === undefined ? {} : { modelProvider: stringField(meta.model_provider)! }),
      ...(stringField(meta.model_id) === undefined ? {} : { modelId: stringField(meta.model_id)! }),
      ...(stringField(meta.model_profile_id) === undefined ? {} : { modelProfileId: stringField(meta.model_profile_id)! }),
      schemaVersion: numberField(meta.schema_version) ?? 1,
      ...(stringField(meta.app_version) === undefined ? {} : { appVersion: stringField(meta.app_version)! }),
      turnCount: turnCounter,
      messageCount: numberField(meta.message_count) ?? 0,
      totalTokens: numberField(state.total_session_tokens) ?? numberField(meta.total_tokens) ?? 0,
      createdAt: derivedStart ?? input.mtime,
      updatedAt: input.mtime,
      ...((stringField(meta.parent_session_id) ?? stringField(meta.forked_from)) === undefined
        ? {}
        : { parentSessionId: (stringField(meta.parent_session_id) ?? stringField(meta.forked_from))! }),
      ...(stringField(meta.primary_cwd) === undefined ? {} : { primaryCwdDigest: SHA(stringField(meta.primary_cwd)!).slice(0, 32) }),
      startedAtDerived: derivedStart !== undefined,
    },
    mutations: extractMutations(input.parsed, sessionId, input.mutationsDir),
    ...(stringField(meta.primary_cwd) === undefined ? {} : { primaryCwd: stringField(meta.primary_cwd)! }),
  }
}

export interface SourceCaptureInput {
  sessionsRoot: string
  sessionId: string
  generation: number
  directory?: string
  consent?: () => boolean
}

export type LocalSessionCaptureResult =
  | { index: SessionIndex; bytes: Buffer; parsed: Record<string, unknown> }
  | { sessionId: string; failure: string }
  | { sessionId: string; revoked: true }

export type SourceCaptureResult = LocalSessionCaptureResult | { sessionId: string; pending: true }
export type SourceCapture = (input: SourceCaptureInput) => Promise<SourceCaptureResult>

export async function captureSession(input: SourceCaptureInput): Promise<LocalSessionCaptureResult> {
  const file = await locateSessionFile(input.sessionsRoot, input.sessionId, input.directory)
  if (!file) return { sessionId: input.sessionId, failure: `未找到会话文件：${input.sessionId}` }
  if (input.consent?.() === false) return { sessionId: input.sessionId, revoked: true }
  const document = await readSessionDocument(file)
  return {
    index: extractSessionIndex({
      sessionId: input.sessionId,
      generation: input.generation,
      ...document,
      mutationsDir: join(dirname(file), 'mutations'),
    }),
    bytes: document.bytes,
    parsed: document.parsed,
  }
}

export async function deriveIcodeConfigRoot(sessionsRoot: string): Promise<string | undefined> {
  try {
    const info = await stat(join(sessionsRoot, 'sessions'))
    if (info.isDirectory()) return resolve(sessionsRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return basename(sessionsRoot) === 'sessions' ? dirname(resolve(sessionsRoot)) : undefined
}
