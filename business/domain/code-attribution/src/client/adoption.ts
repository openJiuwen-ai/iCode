// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { shortSessionDirectory, type MutationCandidate } from '@icode-teams/internal-data-tools/icode-session'
import { worktreeKey, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'

export interface AdoptionItem {
  path: string
  sessionId: string
  turnId?: string
  toolCallId?: string
  operation: string
  match: 'file_exact' | 'line_partial'
  evidenceQuality: 'exact' | 'derived'
  contentHash: string
  stagedBlobSha: string
  adoptedRanges: Array<[number, number]>
  adoptedLines: number
  diffAddedLines?: number
  timePrecision?: 'mutation' | 'session'
  deferredReason?: string
}

export interface MatchOutcome {
  items: AdoptionItem[]
  adoptedLines: number
  matchedFiles: number
  unmatchedStagedFiles: number
}

const MIN_EVIDENCE_LINE = 3
const MAX_MATCH_LINES = 20_000

export const CRLF = /\r\n/g

export function sha256Hex(value: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function normalizedHash(value: string | Buffer): string {
  return sha256Hex(Buffer.from(value.toString()).toString('utf8').replace(CRLF, '\n'))
}

export function intersectRanges(left: Array<[number, number]>, right: Array<[number, number]>): Array<[number, number]> {
  const result: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i]![0], right[j]![0])
    const end = Math.min(left[i]![1], right[j]![1])
    if (start <= end) result.push([start, end])
    if (left[i]![1] < right[j]![1]) i += 1
    else j += 1
  }
  return result
}

export function isEvidenceLine(line: string): boolean {
  return line.trim().length >= MIN_EVIDENCE_LINE
}

export function matchLineRanges(agentText: string, stagedText: string): Array<[number, number]> {
  const agentLines = agentText.replace(CRLF, '\n').split('\n')
  const stagedLines = stagedText.replace(CRLF, '\n').split('\n')
  if (agentLines.length > MAX_MATCH_LINES || stagedLines.length > MAX_MATCH_LINES) return []
  const positions = new Map<string, number[]>()
  agentLines.forEach((line, index) => {
    if (!isEvidenceLine(line)) return
    const list = positions.get(line)
    if (list) list.push(index)
    else positions.set(line, [index])
  })
  const ranges: Array<[number, number]> = []
  for (let staged = 0; staged < stagedLines.length; staged += 1) {
    const line = stagedLines[staged]!
    if (!isEvidenceLine(line)) continue
    const candidates = positions.get(line)
    if (!candidates) continue
    let best = 0
    for (const agentStart of candidates) {
      let run = 1
      while (staged + run < stagedLines.length && agentStart + run < agentLines.length
        && isEvidenceLine(stagedLines[staged + run]!) && stagedLines[staged + run] === agentLines[agentStart + run]) run += 1
      if (run > best) best = run
    }
    const previous = ranges[ranges.length - 1]
    if (previous && previous[1] === staged) previous[1] = staged + best
    else ranges.push([staged + 1, staged + best])
    staged += best - 1
  }
  return ranges
}

const countLines = (ranges: Array<[number, number]>): number => ranges.reduce((sum, [start, end]) => sum + (end - start + 1), 0)

const isEquivalent = (
  candidate: MutationIndexEntry,
  contents: Map<string, string> | undefined,
  stagedSha: string,
  stagedNormalized: string,
): boolean => {
  const afterHash = candidate.afterHash
  if (afterHash === undefined) return false
  if (afterHash === stagedSha || afterHash === stagedNormalized) return true
  if (candidate.contentUnavailable || contents === undefined) return false
  const agentContent = contents.get(afterHash)
  return agentContent !== undefined && sha256Hex(agentContent) === afterHash && normalizedHash(agentContent) === stagedNormalized
}

export function matchStaged(input: {
  candidatesByPath: Map<string, MutationIndexEntry[]>
  entries: Array<{ path: string; blobOid: string }>
  blobs: Map<string, Buffer>
  addedRanges: Map<string, Array<[number, number]>>
  agentContentByPath?: Map<string, Map<string, string>>
}): MatchOutcome {
  const items: AdoptionItem[] = []
  let unmatchedStagedFiles = 0
  for (const entry of input.entries) {
    const candidates = input.candidatesByPath.get(entry.path)
    if (!candidates || !candidates.length) { unmatchedStagedFiles += 1; continue }
    const blob = input.blobs.get(entry.blobOid)
    if (!blob || blob.includes(0)) { unmatchedStagedFiles += 1; continue }
    const stagedSha = sha256Hex(blob)
    const stagedNormalized = normalizedHash(blob)
    const added = input.addedRanges.get(entry.path)
    if (!added?.length) { unmatchedStagedFiles += 1; continue }
    const diffAddedLines = countLines(added)
    const contents = input.agentContentByPath?.get(entry.path)
    let matched = false
    for (const candidate of candidates) {
      if (!candidate.afterHash) continue
      if (!isEquivalent(candidate, contents, stagedSha, stagedNormalized)) continue
      const quality: AdoptionItem['evidenceQuality'] = candidate.provenance === 'proven' && !candidate.contested ? 'exact' : 'derived'
      items.push({
        path: entry.path,
        sessionId: candidate.sessionId,
        ...(candidate.turnId === undefined ? {} : { turnId: candidate.turnId }),
        ...(candidate.toolCallId === undefined ? {} : { toolCallId: candidate.toolCallId }),
        operation: candidate.operation,
        match: 'file_exact',
        evidenceQuality: quality,
        contentHash: candidate.afterHash,
        stagedBlobSha: stagedSha,
        adoptedRanges: added,
        adoptedLines: diffAddedLines,
        ...(candidate.timePrecision === undefined ? {} : { timePrecision: candidate.timePrecision }),
        diffAddedLines,
      })
      matched = true
      break
    }
    if (!matched) {
      for (const candidate of candidates) {
        if (candidate.contentUnavailable || !candidate.afterHash) continue
        const agentContent = contents?.get(candidate.afterHash)
        if (agentContent === undefined) continue
        const item = matchPartial({
          path: entry.path,
          candidate,
          agentContent,
          stagedBlob: blob,
          addedRanges: added,
          diffAddedLines,
        })
        if (!item) continue
        items.push(item)
        matched = true
        break
      }
    }
    if (!matched) unmatchedStagedFiles += 1
  }
  return {
    items,
    adoptedLines: items.reduce((sum, item) => sum + item.adoptedLines, 0),
    matchedFiles: items.length,
    unmatchedStagedFiles,
  }
}

export function matchPartial(input: {
  path: string
  candidate: MutationIndexEntry
  agentContent: string
  stagedBlob: Buffer
  addedRanges: Array<[number, number]>
  diffAddedLines: number
}): AdoptionItem | undefined {
  const stagedText = input.stagedBlob.toString('utf8')
  const ranges = intersectRanges(matchLineRanges(input.agentContent, stagedText), input.addedRanges)
  if (!ranges.length) return undefined
  return {
    path: input.path,
    sessionId: input.candidate.sessionId,
    ...(input.candidate.turnId === undefined ? {} : { turnId: input.candidate.turnId }),
    ...(input.candidate.toolCallId === undefined ? {} : { toolCallId: input.candidate.toolCallId }),
    operation: input.candidate.operation,
    match: 'line_partial',
    evidenceQuality: 'derived',
    contentHash: sha256Hex(input.agentContent),
    stagedBlobSha: sha256Hex(input.stagedBlob),
    adoptedRanges: ranges,
    adoptedLines: countLines(ranges),
    ...(input.candidate.timePrecision === undefined ? {} : { timePrecision: input.candidate.timePrecision }),
    diffAddedLines: input.diffAddedLines,
  }
}

export interface MutationIndexEntry extends MutationCandidate {
  tEnd: number
  timePrecision: 'mutation' | 'session'
}

export const INDEX_ENTRY_BUDGET = 400_000

export interface SessionIndexWrite {
  sessionId: string
  directory: string
  contentHash: string
  source?: { mtimeMs: number; size: number }
  sessionCreatedAt: number
  repositories: Array<{ repository: RepositoryIdentity; entries: MutationIndexEntry[] }>
}

export interface IndexWriteAuthorization {
  authorize?: () => boolean
}

export interface SessionIndexWriteStats {
  written: number
  evictedSessions: number
  evictedEntries: number
  overBudget: boolean
}

export type SessionIndexReplaceOutcome = { revoked: true } | ({ revoked: false } & SessionIndexWriteStats)

export interface MutationIndexStats {
  entryCount: number
  entryBudget: number
  evictedSessions: number
  evictedEntries: number
  overBudget: boolean
}

interface IndexMeta {
  schema: 1
  cache: true
  indexerVersion: number
  entryCount: number
  entryBudget: number
  evictedSessions: number
  evictedEntries: number
  failedSessions: string[]
  evicted: Array<{ id: string; directory?: string }>
}

export const INDEXER_VERSION = 4

const MAX_EVICTED_RECORDS = 4_096

class IndexShardCorruption extends Error {
  constructor(readonly identity: string, readonly path: string, message: string) {
    super(message)
    this.name = 'IndexShardCorruption'
  }
}

interface SessionIndexFile {
  schema: 1
  sessionId: string
  directory?: string
  contentHash: string
  source?: { mtimeMs: number; size: number }
  createdAt: number
  entryCount: number
  shards: string[]
  indexedAt: string
}

interface RepoManifest {
  schema: 1
  sessions: Array<{ sessionId: string; createdAt: number }>
  updatedAt: string
}

const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function optional<T>(work: Promise<T>, fallback: T): Promise<T> {
  try {
    return await work
  } catch (error) {
    if (isEnoent(error)) return fallback
    throw error
  }
}

export function effectiveTEnd(mutation: MutationCandidate, sessionCreatedAt: number): { tEnd: number; timePrecision: 'mutation' | 'session' } {
  if (mutation.tEnd !== undefined) return { tEnd: mutation.tEnd, timePrecision: 'mutation' }
  if (mutation.timestamp !== undefined && Number.isFinite(mutation.timestamp) && mutation.timestamp > 0) {
    const asMs = mutation.timestamp < 1e12 ? mutation.timestamp * 1_000 : mutation.timestamp
    return { tEnd: Math.round(asMs), timePrecision: 'mutation' }
  }
  return { tEnd: sessionCreatedAt, timePrecision: 'session' }
}

const indexLocks = new Map<string, Promise<void>>()

async function withIndexLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const previous = indexLocks.get(root) ?? Promise.resolve()
  let release!: () => void
  const entry = new Promise<void>(resolve => { release = resolve })
  indexLocks.set(root, entry)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (indexLocks.get(root) === entry) indexLocks.delete(root)
  }
}

const indexGenerations = new Map<string, number>()
const indexWriteGenerations = new Map<string, number>()
const indexMetaGenerations = new Map<string, number>()

const bumpIndexGeneration = (root: string): void => {
  indexGenerations.set(root, (indexGenerations.get(root) ?? 0) + 1)
  indexWriteGenerations.set(root, (indexWriteGenerations.get(root) ?? 0) + 1)
}

const bumpIndexWriteGeneration = (root: string): void => {
  indexWriteGenerations.set(root, (indexWriteGenerations.get(root) ?? 0) + 1)
}

const bumpIndexMetaGeneration = (root: string): void => {
  indexMetaGenerations.set(root, (indexMetaGenerations.get(root) ?? 0) + 1)
  indexWriteGenerations.set(root, (indexWriteGenerations.get(root) ?? 0) + 1)
}

export interface SessionProjectionRecord {
  sessionId: string
  directory?: string
  contentHash?: string
  source?: { mtimeMs: number; size: number }
}

const projectionsCache = new Map<string, { generation: number; items: SessionProjectionRecord[] }>()
const sizeBytesCache = new Map<string, { generation: number; bytes: number }>()
const INDEX_IO_BATCH = 32

export class MutationIndex {
  private readonly root: string
  private readonly entryBudget: number
  private meta?: IndexMeta
  private metaGeneration = -1
  private metaInFlight?: Promise<IndexMeta>

  constructor(dataDir: string, options: { entryBudget?: number } = {}) {
    this.root = join(dataDir, 'index')
    this.entryBudget = options.entryBudget ?? INDEX_ENTRY_BUDGET
  }

  private repoDir(identity: string): string {
    return join(this.root, 'repos', identity)
  }

  private shardFile(identity: string, path: string): string {
    return join(this.repoDir(identity), 'paths', `${sha256Hex(path).slice(0, 40)}.json`)
  }

  private manifestFile(identity: string): string {
    return join(this.repoDir(identity), 'manifest.json')
  }

  private sessionFile(sessionId: string): string {
    if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/]/.test(sessionId)) throw new Error(`会话 ID 不能作为索引路径段：${sessionId}`)
    return join(this.root, 'sessions', `${sessionId}.json`)
  }

  private shardKey(identity: string, path: string): string {
    return `${identity}/${sha256Hex(path).slice(0, 40)}.json`
  }

  generation(): number {
    return indexGenerations.get(this.root) ?? 0
  }

  writeGeneration(): number {
    return indexWriteGenerations.get(this.root) ?? 0
  }

  async withIndexWriteExclusion<T>(work: () => Promise<T>): Promise<T> {
    return await withIndexLock(this.root, work)
  }

  private async readMeta(): Promise<IndexMeta> {
    const currentGen = indexMetaGenerations.get(this.root) ?? 0
    if (this.meta && this.metaGeneration === currentGen) return this.meta
    if (this.metaInFlight !== undefined) return await this.metaInFlight
    const task = this.loadMetaLocked().finally(() => {
      if (this.metaInFlight === task) this.metaInFlight = undefined
    })
    this.metaInFlight = task
    return await task
  }

  private async loadMetaLocked(): Promise<IndexMeta> {
    const currentGen = indexMetaGenerations.get(this.root) ?? 0
    if (this.meta && this.metaGeneration === currentGen) return this.meta
    const file = join(this.root, 'meta.json')
    let text: string | undefined
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (!isEnoent(error)) throw error
      text = undefined
    }
    let parsed: IndexMeta | undefined
    if (text !== undefined) {
      try {
        parsed = JSON.parse(text) as IndexMeta
      } catch {
        parsed = undefined
      }
    }
    if (parsed && parsed.schema === 1 && Number.isFinite(parsed.entryCount) && parsed.entryCount >= 0) {
      this.meta = {
        ...parsed,
        entryBudget: this.entryBudget,
        evictedEntries: parsed.evictedEntries ?? 0,
        failedSessions: parsed.failedSessions ?? [],
        evicted: Array.isArray(parsed.evicted) ? parsed.evicted : [],
      }
      this.metaGeneration = indexMetaGenerations.get(this.root) ?? 0
      if (parsed.indexerVersion !== INDEXER_VERSION) await this.invalidateIndexerVersion()
    } else {
      let entryCount = 0
      for (const name of await this.listSessionFiles()) {
        const session = await this.readSessionFile(name)
        if (session) entryCount += session.entryCount
      }
      this.meta = {
        schema: 1,
        cache: true,
        indexerVersion: INDEXER_VERSION,
        entryCount,
        entryBudget: this.entryBudget,
        evictedSessions: 0,
        evictedEntries: 0,
        failedSessions: [],
        evicted: [],
      }
      await this.writeMeta()
    }
    return this.meta
  }

  private async invalidateIndexerVersion(): Promise<void> {
    await rm(join(this.root, 'sessions'), { recursive: true, force: true })
    await rm(join(this.root, 'repos'), { recursive: true, force: true })
    bumpIndexGeneration(this.root)
    this.meta = { ...this.meta!, indexerVersion: INDEXER_VERSION, entryCount: 0, evictedEntries: 0, failedSessions: [], evicted: [] }
    await this.writeMeta()
  }

  private async writeMeta(): Promise<void> {
    if (!this.meta) return
    const file = join(this.root, 'meta.json')
    await mkdir(this.root, { recursive: true })
    const temporary = `${file}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(this.meta), { mode: 0o600, flush: true })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
    bumpIndexMetaGeneration(this.root)
    this.metaGeneration = indexMetaGenerations.get(this.root) ?? 0
  }

  private async listSessionFiles(): Promise<string[]> {
    const dir = join(this.root, 'sessions')
    return (await optional(readdir(dir), [] as string[])).filter(name => name.endsWith('.json')).sort()
  }

  private async readSessionFile(nameOrId: string): Promise<SessionIndexFile | undefined> {
    const file = nameOrId.endsWith('.json') ? join(this.root, 'sessions', nameOrId) : this.sessionFile(nameOrId)
    const text = await optional(readFile(file, 'utf8'), undefined)
    if (text === undefined) return undefined
    try {
      const parsed = JSON.parse(text) as SessionIndexFile
      if (parsed.schema !== 1 || typeof parsed.sessionId !== 'string' || !Array.isArray(parsed.shards)) throw new Error('形状不符')
      return parsed
    } catch {
      await rm(file, { force: true })
      return undefined
    }
  }

  private async readShard(identity: string, path: string): Promise<MutationIndexEntry[]> {
    const file = this.shardFile(identity, path)
    const text = await optional(readFile(file, 'utf8'), undefined)
    if (text === undefined) return []
    try {
      const parsed = JSON.parse(text) as { entries?: MutationIndexEntry[] }
      return Array.isArray(parsed.entries) ? parsed.entries : []
    } catch (error) {
      throw new IndexShardCorruption(identity, path, `索引分片损坏（${file}）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async readShardRepairing(identity: string, path: string, options: { exceptSessionId?: string } = {}): Promise<{ entries: MutationIndexEntry[]; repaired: boolean }> {
    try {
      return { entries: await this.readShard(identity, path), repaired: false }
    } catch (error) {
      if (!(error instanceof IndexShardCorruption)) throw error
      await this.repairShard(this.shardKey(identity, path), options)
      return { entries: [], repaired: true }
    }
  }

  private async repairShard(key: string, options: { exceptSessionId?: string } = {}): Promise<void> {
    const identity = key.slice(0, key.indexOf('/'))
    const file = key.slice(key.indexOf('/') + 1)
    bumpIndexGeneration(this.root)
    let dropped = 0
    for (const name of await this.listSessionFiles()) {
      const session = await this.readSessionFile(name)
      if (!session || !session.shards.includes(key)) continue
      if (options.exceptSessionId !== undefined && session.sessionId === options.exceptSessionId) continue
      await this.dropSession(session)
      const meta = await this.readMeta()
      meta.entryCount = Math.max(0, meta.entryCount - session.entryCount)
      this.meta = { ...meta }
      dropped += 1
    }
    await rm(join(this.repoDir(identity), 'paths', file), { force: true })
    if (dropped) await this.writeMeta()
  }

  private async writeShardFile(file: string, body: string): Promise<void> {
    await writeFile(`${file}.tmp`, body, { mode: 0o600, flush: true })
    await rename(`${file}.tmp`, file)
  }

  private async writeShard(identity: string, path: string, entries: MutationIndexEntry[]): Promise<void> {
    const file = this.shardFile(identity, path)
    if (!entries.length) { await rm(file, { force: true }); return }
    await mkdir(join(this.repoDir(identity), 'paths'), { recursive: true })
    const merged = [...entries].sort((left, right) => left.tEnd - right.tEnd)
    await this.writeShardFile(file, JSON.stringify({ path, updatedAt: new Date().toISOString(), entries: merged }))
  }

  private async readManifest(identity: string): Promise<RepoManifest> {
    const text = await optional(readFile(this.manifestFile(identity), 'utf8'), undefined)
    if (text === undefined) return { schema: 1, sessions: [], updatedAt: new Date().toISOString() }
    const parsed = JSON.parse(text) as RepoManifest
    if (parsed.schema !== 1 || !Array.isArray(parsed.sessions)) throw new Error(`仓库清单损坏（${this.manifestFile(identity)}）`)
    return parsed
  }

  private async writeManifest(identity: string, manifest: RepoManifest): Promise<void> {
    await mkdir(this.repoDir(identity), { recursive: true })
    const file = this.manifestFile(identity)
    await writeFile(`${file}.tmp`, JSON.stringify({ ...manifest, updatedAt: new Date().toISOString() }), { mode: 0o600, flush: true })
    await rename(`${file}.tmp`, file)
  }

  async replaceSession(write: SessionIndexWrite, authorization: IndexWriteAuthorization = {}): Promise<SessionIndexReplaceOutcome> {
    return await withIndexLock(this.root, async () => {
      if (authorization.authorize?.() === false) return { revoked: true }
      return { revoked: false, ...(await this.replaceSessionLocked(write)) }
    })
  }

  private async replaceSessionLocked(write: SessionIndexWrite): Promise<SessionIndexWriteStats> {
    const meta = await this.readMeta()
    const previous = await this.readSessionFile(write.sessionId)
    const failedForms = new Set([write.sessionId, shortSessionDirectory(write.sessionId), ...(previous?.directory === undefined ? [] : [previous.directory])])
    if (meta.failedSessions.some(id => failedForms.has(id))) {
      meta.failedSessions = meta.failedSessions.filter(id => !failedForms.has(id))
      this.meta = { ...meta }
      await this.writeMeta()
    }
    if (meta.evicted.some(entry => failedForms.has(entry.id))) {
      meta.evicted = meta.evicted.filter(entry => !failedForms.has(entry.id))
      this.meta = { ...meta }
      await this.writeMeta()
    }
    if (previous?.contentHash === write.contentHash) {
      if (previous.createdAt !== write.sessionCreatedAt || previous.directory !== write.directory
        || previous.source?.mtimeMs !== write.source?.mtimeMs || previous.source?.size !== write.source?.size) {
        await this.upsertManifests(write)
        await this.writeSession({
          ...previous,
          createdAt: write.sessionCreatedAt,
          directory: write.directory,
          ...(write.source === undefined ? {} : { source: write.source }),
        })
      }
      return { written: 0, evictedSessions: 0, evictedEntries: 0, overBudget: meta.entryCount > this.entryBudget }
    }

    const newShards = new Set<string>()
    let written = 0
    bumpIndexGeneration(this.root)
    for (const group of write.repositories) {
      const identity = worktreeKey(group.repository)
      const byPath = new Map<string, MutationIndexEntry[]>()
      for (const entry of group.entries) {
        const list = byPath.get(entry.path)
        if (list) list.push(entry)
        else byPath.set(entry.path, [entry])
      }
      if (!byPath.size) continue
      for (const [path, entries] of byPath) {
        newShards.add(this.shardKey(identity, path))
        const { entries: existing } = await this.readShardRepairing(identity, path, { exceptSessionId: write.sessionId })
        const others = existing.filter(item => item.sessionId !== write.sessionId)
        const seen = new Set<string>()
        const deduped = others.concat(entries).filter(item => {
          const key = `${item.sessionId}\u0000${item.turnNumber}\u0000${item.afterHash ?? ''}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        await this.writeShard(identity, path, deduped)
        written += deduped.length - others.length
      }
      await this.upsertManifest(identity, write.sessionId, write.sessionCreatedAt)
    }
    for (const key of previous?.shards ?? []) {
      if (newShards.has(key)) continue
      const identity = key.slice(0, key.indexOf('/'))
      const file = key.slice(key.indexOf('/') + 1)
      const shardPath = join(this.repoDir(identity), 'paths', file)
      const text = await optional(readFile(shardPath, 'utf8'), undefined)
      if (text === undefined) continue
      let parsed: { entries?: MutationIndexEntry[] }
      let before: MutationIndexEntry[]
      try {
        parsed = JSON.parse(text) as { entries?: MutationIndexEntry[] }
        before = parsed.entries ?? []
      } catch {
        await this.repairShard(key, { exceptSessionId: write.sessionId })
        continue
      }
      const remaining = before.filter(item => item.sessionId !== write.sessionId)
      written -= before.length - remaining.length
      if (remaining.length) await this.writeShardFile(shardPath, JSON.stringify({ ...parsed, entries: remaining }))
      else await rm(shardPath, { force: true })
      await this.removeFromManifest(identity, write.sessionId)
    }

    const entryCount = write.repositories.reduce((sum, group) => sum + group.entries.length, 0)
    await this.writeSession({
      schema: 1,
      sessionId: write.sessionId,
      directory: write.directory,
      contentHash: write.contentHash,
      ...(write.source === undefined ? {} : { source: write.source }),
      createdAt: write.sessionCreatedAt,
      entryCount,
      shards: [...newShards],
      indexedAt: new Date().toISOString(),
    })
    meta.entryCount = Math.max(0, meta.entryCount - (previous?.entryCount ?? 0) + entryCount)

    let evictedSessions = 0
    let evictedEntries = 0
    if (meta.entryCount > this.entryBudget) {
      const candidates: SessionIndexFile[] = []
      for (const name of await this.listSessionFiles()) {
        const session = await this.readSessionFile(name)
        if (session && session.sessionId !== write.sessionId) candidates.push(session)
      }
      candidates.sort((left, right) => left.indexedAt.localeCompare(right.indexedAt))
      for (const candidate of candidates) {
        if (meta.entryCount <= this.entryBudget) break
        const session = await this.readSessionFile(candidate.sessionId)
        if (!session) continue
        await this.dropSession(session)
        meta.entryCount = Math.max(0, meta.entryCount - session.entryCount)
        meta.evictedSessions += 1
        meta.evictedEntries += session.entryCount
        evictedEntries += session.entryCount
        evictedSessions += 1
        if (!meta.evicted.some(entry => entry.id === session.sessionId)) {
          meta.evicted = [...meta.evicted.slice(-(MAX_EVICTED_RECORDS - 1)), { id: session.sessionId, ...(session.directory === undefined ? {} : { directory: session.directory }) }]
        }
      }
    }
    this.meta = { ...meta }
    await this.writeMeta()
    return { written, evictedSessions, evictedEntries, overBudget: meta.entryCount > this.entryBudget }
  }

  private async upsertManifests(write: SessionIndexWrite): Promise<void> {
    for (const group of write.repositories) {
      if (group.entries.length) await this.upsertManifest(worktreeKey(group.repository), write.sessionId, write.sessionCreatedAt)
    }
  }

  private async upsertManifest(identity: string, sessionId: string, createdAt: number): Promise<void> {
    const manifest = await this.readManifest(identity)
    const sessions = manifest.sessions.filter(item => item.sessionId !== sessionId)
    sessions.push({ sessionId, createdAt })
    await this.writeManifest(identity, { ...manifest, sessions })
  }

  private async removeFromManifest(identity: string, sessionId: string): Promise<void> {
    const manifest = await this.readManifest(identity)
    if (!manifest.sessions.some(item => item.sessionId === sessionId)) return
    await this.writeManifest(identity, { ...manifest, sessions: manifest.sessions.filter(item => item.sessionId !== sessionId) })
  }

  private async writeSession(session: SessionIndexFile): Promise<void> {
    const file = this.sessionFile(session.sessionId)
    await mkdir(join(this.root, 'sessions'), { recursive: true })
    await writeFile(`${file}.tmp`, JSON.stringify(session), { mode: 0o600, flush: true })
    await rename(`${file}.tmp`, file)
    bumpIndexWriteGeneration(this.root)
  }

  private async dropSession(session: SessionIndexFile): Promise<void> {
    await rm(this.sessionFile(session.sessionId), { force: true })
    bumpIndexWriteGeneration(this.root)
    for (const key of session.shards) {
      const identity = key.slice(0, key.indexOf('/'))
      const file = key.slice(key.indexOf('/') + 1)
      const shardPath = join(this.repoDir(identity), 'paths', file)
      let text: string
      try {
        text = await readFile(shardPath, 'utf8')
      } catch (error) {
        if (isEnoent(error)) continue
        throw error instanceof Error ? error : new Error(String(error))
      }
      let before: MutationIndexEntry[]
      let parsed: { entries?: MutationIndexEntry[] }
      try {
        parsed = JSON.parse(text) as { entries?: MutationIndexEntry[] }
        before = parsed.entries ?? []
      } catch {
        await this.repairShard(key)
        continue
      }
      const remaining = before.filter(item => item.sessionId !== session.sessionId)
      if (remaining.length) await this.writeShardFile(shardPath, JSON.stringify({ ...parsed, entries: remaining }))
      else await rm(shardPath, { force: true })
      await this.removeFromManifest(identity, session.sessionId)
    }
  }

  async sessionIds(): Promise<Set<string>> {
    await this.readMeta()
    const ids = new Set<string>()
    for (const name of await this.listSessionFiles()) {
      const session = await this.readSessionFile(name)
      if (session) ids.add(session.sessionId)
    }
    return ids
  }

  async sessionProjections(): Promise<SessionProjectionRecord[]> {
    await this.readMeta()
    const generation = this.writeGeneration()
    const cached = projectionsCache.get(this.root)
    if (cached !== undefined && cached.generation === generation) {
      return cached.items.map(item => ({ ...item, ...(item.source === undefined ? {} : { source: { ...item.source } }) }))
    }
    const names = await this.listSessionFiles()
    const projections: SessionProjectionRecord[] = []
    for (let offset = 0; offset < names.length; offset += INDEX_IO_BATCH) {
      const slice = names.slice(offset, offset + INDEX_IO_BATCH)
      const sessions = await Promise.all(slice.map(name => this.readSessionFile(name)))
      for (const session of sessions) {
        if (session) projections.push({
          sessionId: session.sessionId,
          ...(session.directory === undefined ? {} : { directory: session.directory }),
          ...(session.contentHash === undefined ? {} : { contentHash: session.contentHash }),
          ...(session.source === undefined ? {} : { source: session.source }),
        })
      }
    }
    if (this.writeGeneration() === generation) {
      projectionsCache.set(this.root, { generation, items: projections })
    }
    return projections.map(item => ({ ...item, ...(item.source === undefined ? {} : { source: { ...item.source } }) }))
  }

  async hasCurrentSession(
    sessionId: string,
    directory: string,
    contentHash: string,
    source?: { mtimeMs: number; size: number },
  ): Promise<boolean> {
    const meta = await this.readMeta()
    const previous = await this.readSessionFile(sessionId)
    if (!previous || previous.contentHash !== contentHash || previous.directory !== directory) return false
    if (previous.source?.mtimeMs !== source?.mtimeMs || previous.source?.size !== source?.size) return false
    const forms = new Set([sessionId, shortSessionDirectory(sessionId), directory])
    if (meta.failedSessions.some(id => forms.has(id))) return false
    if (meta.evicted.some(entry => forms.has(entry.id))) return false
    return true
  }

  async removeSessions(sessionIds: string[]): Promise<number> {
    return await withIndexLock(this.root, () => this.removeSessionsLocked(sessionIds))
  }

  private async removeSessionsLocked(sessionIds: string[]): Promise<number> {
    const meta = await this.readMeta()
    let removed = 0
    for (const sessionId of sessionIds) {
      const session = await this.readSessionFile(sessionId)
      if (!session) continue
      await this.dropSession(session)
      meta.entryCount = Math.max(0, meta.entryCount - session.entryCount)
      removed += 1
    }
    if (removed) { bumpIndexGeneration(this.root); this.meta = { ...meta }; await this.writeMeta() }
    return removed
  }

  async load(identity: string, paths: string[]): Promise<{ byPath: Map<string, MutationIndexEntry[]>; repaired: number; generation: number }> {
    return await withIndexLock(this.root, async () => {
      await this.readMeta()
      const byPath = new Map<string, MutationIndexEntry[]>()
      let repaired = 0
      for (const path of paths) {
        const { entries, repaired: didRepair } = await this.readShardRepairing(identity, path)
        if (didRepair) repaired += 1
        if (entries.length) byPath.set(path, entries)
      }
      return { byPath, repaired, generation: indexGenerations.get(this.root) ?? 0 }
    })
  }

  async manifest(identity: string): Promise<RepoManifest | undefined> {
    await this.readMeta()
    const manifest = await this.readManifest(identity)
    return manifest.sessions.length ? manifest : undefined
  }

  async markSessionFailed(sessionId: string, authorization: IndexWriteAuthorization = {}): Promise<void> {
    await withIndexLock(this.root, async () => {
      if (authorization.authorize?.() === false) return
      await this.markSessionFailedLocked(sessionId)
    })
  }

  private async markSessionFailedLocked(sessionId: string): Promise<void> {
    const meta = await this.readMeta()
    if (!meta.failedSessions.includes(sessionId)) {
      meta.failedSessions = [...meta.failedSessions.slice(-63), sessionId]
      this.meta = { ...meta }
      await this.writeMeta()
    }
  }

  async clearSessionFailed(sessionId: string): Promise<void> {
    await withIndexLock(this.root, () => this.clearSessionFailedLocked(sessionId))
  }

  private async clearSessionFailedLocked(sessionId: string): Promise<void> {
    const meta = await this.readMeta()
    if (meta.failedSessions.includes(sessionId)) {
      meta.failedSessions = meta.failedSessions.filter(id => id !== sessionId)
      this.meta = { ...meta }
      await this.writeMeta()
    }
  }

  stats(): MutationIndexStats {
    const meta = this.meta
    if (!meta) return { entryCount: 0, entryBudget: this.entryBudget, evictedSessions: 0, evictedEntries: 0, overBudget: false }
    return { entryCount: meta.entryCount, entryBudget: this.entryBudget, evictedSessions: meta.evictedSessions, evictedEntries: meta.evictedEntries, overBudget: meta.entryCount > this.entryBudget }
  }

  async failedSessions(): Promise<string[]> {
    return [...(await this.readMeta()).failedSessions]
  }

  async evictedRecords(): Promise<Array<{ id: string; directory?: string }>> {
    this.meta = undefined
    return (await this.readMeta()).evicted.map(entry => ({ ...entry }))
  }

  async sizeBytes(): Promise<number> {
    const generation = this.writeGeneration()
    const cached = sizeBytesCache.get(this.root)
    if (cached !== undefined && cached.generation === generation) {
      return cached.bytes
    }
    const walk = async (dir: string): Promise<number> => {
      const entries = await optional(readdir(dir, { withFileTypes: true }), [] as Array<{ name: string; isDirectory(): boolean }>)
      const subdirs: string[] = []
      const files: string[] = []
      for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) subdirs.push(path)
        else files.push(path)
      }
      let total = 0
      for (let offset = 0; offset < files.length; offset += INDEX_IO_BATCH) {
        const sizes = await Promise.all(files.slice(offset, offset + INDEX_IO_BATCH).map(file => optional(stat(file).then(info => info.size), 0)))
        for (const size of sizes) total += size
      }
      if (subdirs.length) {
        const subTotals = await Promise.all(subdirs.map(subdir => walk(subdir)))
        for (const sub of subTotals) total += sub
      }
      return total
    }
    const total = await walk(this.root)
    if (this.writeGeneration() === generation) {
      sizeBytesCache.set(this.root, { generation, bytes: total })
    }
    return total
  }
}
