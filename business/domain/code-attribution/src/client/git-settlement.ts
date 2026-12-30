// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AuthorNoteFormat } from '../contract.js'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { matchStaged, normalizedHash, sha256Hex, type AdoptionItem, type MutationIndex, type MutationIndexEntry } from './adoption.js'
import { git, catFileBatch, commitAddedRanges, commitDetails, commitEntries, localUserIdentity, reflogEntries, sameGitIdentity, worktreeKey, type RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { writeCommitAuthorshipNote } from './git-notes.js'
import { InboxWriter, RECORD_EXCEEDS_BYTE_BUDGET } from '@icode-teams/internal-data-tools/journal'
import { ensureIndexCoverage, sourceStatSuspects, type CoverageSnapshot } from './mutation-index.js'
import type { SourceCapture } from '@icode-teams/internal-data-tools/icode-session'

export const GIT_COMMIT_ACTION = 'code-attribution.git-commit'

const MISSING_GIT_IDENTITY = '无法核实本地提交作者，请配置 Git user.email 或 user.name 后重试'

export class MissingGitIdentityError extends Error {
  constructor() {
    super(MISSING_GIT_IDENTITY)
    this.name = 'MissingGitIdentityError'
  }
}

const TIME_TOLERANCE_MS = 2_000
const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60_000
const REEVAL_WINDOW_MS = 10 * 60 * 1_000
const MATCHED_SETTLE_MS = REEVAL_WINDOW_MS + TIME_TOLERANCE_MS
const COMMITTER_SKEW_MS = 5 * 60 * 1_000
const MAX_COMMITS_PER_SWEEP = 32
const MAX_REPOSITORIES_PER_SWEEP = 16
const SWEEP_BUDGET_MS = 10_000
const MATCHED_RING_SIZE = 512
const RING_HELD_MAX = 512
const EVIDENCE_RECORD_BUDGET_BYTES = 60 * 1024

export interface GitCommitDelivery {
  event: string
  registrationId?: string
  target?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function gitPostCommitRegistrationId(repositoryRoot: string): string {
  return `git-${createHash('sha256').update(repositoryRoot).digest('hex').slice(0, 16)}-post-commit`
}

export function readGitCommitDelivery(input: unknown): GitCommitDelivery | undefined {
  if (!isRecord(input) || input.action !== GIT_COMMIT_ACTION) return undefined
  if (typeof input.event !== 'string' || !input.event.length || input.event.length > 128) throw new Error('git commit delivery event name is invalid')
  const registrationId = typeof input.registrationId === 'string' && input.registrationId.length <= 512 ? input.registrationId : undefined
  const target = typeof input.target === 'string' && input.target.length <= 1024 ? input.target : undefined
  return {
    event: input.event,
    ...(registrationId === undefined ? {} : { registrationId }),
    ...(target === undefined ? {} : { target }),
  }
}

export interface GitSettlementLogger {
  warn(message: string, detail?: unknown): void
}

export interface SweepRepository {
  repository: RepositoryIdentity
  reevalPass?: { after?: { at: number; sha: string } }
  sessionFloorMs?: number
}

export interface SweepInputBase {
  captureSource?: SourceCapture
  dataDir: string
  version: string
  repositories: SweepRepository[]
  index: MutationIndex
  logger?: GitSettlementLogger
  now?: () => number
  inboxMaxEntries?: number
  inboxMaxRecordBytes?: number
  commitBudget?: number
  consent?: () => boolean
  authorNote?: AuthorNoteFormat
}

export type SweepInput = SweepInputBase & { sessionsRoot: string }

export interface SweepOutcome {
  records: number
  watermarkSha?: string
  moreCommits?: boolean
  nextReevaluation?: { at: number; sha: string }
  deferred: string[]
  failures: Array<{ worktree: string; reason: string }>
  blockedBy?: 'git-identity'
  skippedForeignAuthor: number
  skippedMerge: number
  skippedNotACommit: number
  timeInversions: number
  committerSkew: number
  matched: number
  matchedHeld: number
  unwritten: number
  oversizedEvidence: number
  indexIncomplete: number
  indexRepairs: number
  consentRevoked: number
  notes: number
  noteFailures: number
  aborted: boolean
}

interface RingHeldEntry {
  at: number
  sha: string
  generation?: number
  ready?: boolean
}

interface SweepState {
  schema: 1
  watermarkMs?: number
  watermarkSha?: string
  firstSweepAt?: number
  matched: string[]
  reevalCursor?: { at: number; sha: string }
  barrierFloorMs?: number
  ringHeld?: RingHeldEntry[]
}

export interface SettleCommitResult {
  outcome: 'matched' | 'no_match' | 'no_candidates' | 'deferred' | 'identity_missing' | 'not_a_commit' | 'merge' | 'foreign_author' | 'ref_move' | 'consent_revoked'
  written: boolean
  durable: boolean
  oversized: boolean
  indexRepairs: number
  timeBasis: 'reflog' | 'committer'
  evidenceOrigin: 'live' | 'backfill'
  items: AdoptionItem[]
  complete: boolean
  terminalReady: boolean
  timeInversion: boolean
  committerSkew: boolean
  indexGeneration?: number
}

const isTerminalConclusion = (result: SettleCommitResult): boolean => {
  switch (result.outcome) {
    case 'matched':
    case 'deferred':
    case 'identity_missing':
    case 'consent_revoked': return false
    default: return true
  }
}

const heldEntryOf = (at: number, sha: string, result: SettleCommitResult): RingHeldEntry => {
  const candidate = result.outcome === 'matched' && result.complete
  if (candidate && result.terminalReady) return { at, sha, ready: true }
  const generation = result.durable ? result.indexGeneration : undefined
  return { at, sha, ...(generation === undefined ? {} : { generation }), ...(candidate ? { ready: true } : {}) }
}

const createsWorktreeCommit = (subject: string): boolean =>
  /^(commit(?: \([^)]*\))?|cherry-pick|rebase \(pick\)):/u.test(subject)
  || /^merge .+: Merge made by /u.test(subject)

export async function discoverWorktreeCommits(dataDir: string, root: string, accept: (sha: string) => Promise<void | false>, deadline = Infinity): Promise<string | undefined> {
  const directory = join(dataDir, 'state', 'reflog')
  const file = join(directory, sha256Hex(root))
  let cursor: string | undefined
  try {
    cursor = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const result = await git(root, ['reflog', 'show', '--date=raw', '--format=%H%x09%gd%x09%gs', 'HEAD'])
  if (!result.ok) throw new Error(result.stderr || '无法读取工作树 reflog')
  const entries = result.stdout.split(/\r?\n/u).filter(Boolean).reverse()
  const position = cursor === undefined ? -1 : entries.indexOf(cursor)
  if (cursor !== undefined && position < 0) throw new Error('工作树 reflog 游标缺失，提交覆盖不完整')
  await mkdir(directory, { recursive: true })
  for (const entry of entries.slice(position + 1)) {
    if (Date.now() >= deadline) return cursor === undefined ? '' : sha256Hex(cursor)
    const [sha, , subject] = entry.split('\t')
    if (!sha || subject === undefined) throw new Error('工作树 reflog 条目格式无效')
    if (createsWorktreeCommit(subject) && await accept(sha) === false) return cursor === undefined ? '' : sha256Hex(cursor)
    const temporary = file + '.' + process.pid + '.tmp'
    await writeFile(temporary, entry, { mode: 0o600, flush: true })
    await rename(temporary, file)
    cursor = entry
  }
  return undefined
}

const stateFile = (dataDir: string, identity: string) => join(dataDir, 'state', 'sweep', `${identity}.json`)

async function readSweepState(dataDir: string, identity: string): Promise<SweepState> {
  try {
    const parsed = JSON.parse(await readFile(stateFile(dataDir, identity), 'utf8')) as SweepState
    if (parsed.schema === 1 && Array.isArray(parsed.matched)) return parsed
    throw new Error('形状不符')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema: 1, matched: [] }
    throw new Error(`sweep 状态损坏（${stateFile(dataDir, identity)}）：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function writeSweepState(dataDir: string, identity: string, state: SweepState): Promise<void> {
  const file = stateFile(dataDir, identity)
  const temporary = `${file}.${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`
  await mkdir(join(dataDir, 'state', 'sweep'), { recursive: true })
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flush: true })
    await rename(temporary, file)
  } catch (error) {
    try {
      await rm(temporary, { force: true })
    } catch (cleanup) {
      throw new Error(`sweep 状态临时文件清理失败（${temporary}）：${cleanup instanceof Error ? cleanup.message : String(cleanup)}；原错误：${error instanceof Error ? error.message : String(error)}`)
    }
    throw error
  }
}

const sweepGates = new Map<string, Promise<void>>()

async function withSweepGate<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  const previous = sweepGates.get(dataDir) ?? Promise.resolve()
  let release!: () => void
  const entry = new Promise<void>(resolve => { release = resolve })
  sweepGates.set(dataDir, entry)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (sweepGates.get(dataDir) === entry) sweepGates.delete(dataDir)
  }
}

const backfillBoundaryOf = (firstSweepAt: number | undefined): number =>
  firstSweepAt === undefined ? Number.POSITIVE_INFINITY : Math.floor(firstSweepAt / 1000) * 1000

function disambiguate(list: MutationIndexEntry[]): MutationIndexEntry[] {
  const sorted = [...list].sort((left, right) => right.tEnd - left.tEnd)
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      if (sorted[i]!.afterHash && sorted[i]!.afterHash === sorted[j]!.afterHash) {
        if (sorted[i]!.tEnd - sorted[j]!.tEnd <= TIME_TOLERANCE_MS || sorted[i]!.turnNumber === sorted[j]!.turnNumber) {
          sorted[i] = { ...sorted[i]!, contested: true }
        }
        break
      }
    }
  }
  return sorted
}

async function loadAgentContent(candidatesByPath: Map<string, MutationIndexEntry[]>): Promise<Map<string, Map<string, string>>> {
  const result = new Map<string, Map<string, string>>()
  for (const [path, candidates] of candidatesByPath) {
    const perPath = new Map<string, string>()
    for (const candidate of candidates) {
      if (!candidate.afterHash || !candidate.contentPath) continue
      const text = await readFile(candidate.contentPath, 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      })
      if (text !== undefined) perPath.set(candidate.afterHash, text)
    }
    if (perPath.size) result.set(path, perPath)
  }
  return result
}

interface SettleOneInput {
  dataDir: string
  version: string
  repository: RepositoryIdentity
  sha: string
  index: MutationIndex
  reflogAt: number
  identity: { name?: string; email?: string }
  coverage: CoverageSnapshot
  backfillBoundaryMs: number
  inboxMaxEntries?: number
  inboxMaxRecordBytes?: number
  logger?: GitSettlementLogger
  now: () => number
  consent?: () => boolean
}

const consentRevokedResult = (): SettleCommitResult => ({
  outcome: 'consent_revoked',
  written: false,
  durable: false,
  oversized: false,
  indexRepairs: 0,
  timeBasis: 'reflog',
  evidenceOrigin: 'live',
  items: [],
  complete: false,
  terminalReady: false,
  timeInversion: false,
  committerSkew: false,
})

async function settleOneCommit(input: SettleOneInput): Promise<SettleCommitResult> {
  const { repository, sha } = input
  const details = await commitDetails(repository.root, sha)
  if (!details) return { outcome: 'not_a_commit', written: false, durable: true, oversized: false, indexRepairs: 0, timeBasis: 'reflog', evidenceOrigin: 'live', items: [], complete: false, terminalReady: false, timeInversion: false, committerSkew: false }
  if (details.parentCount > 1) return { outcome: 'merge', written: false, durable: true, oversized: false, indexRepairs: 0, timeBasis: 'reflog', evidenceOrigin: 'live', items: [], complete: false, terminalReady: false, timeInversion: false, committerSkew: false }

  if (!input.identity.email && !input.identity.name) {
    return {
      outcome: 'identity_missing',
      written: false,
      durable: false,
      oversized: false,
      indexRepairs: 0,
      timeBasis: 'reflog',
      evidenceOrigin: 'live',
      items: [],
      complete: false,
      terminalReady: false,
      timeInversion: false,
      committerSkew: false,
    }
  }
  const localAuthor = input.identity.email
    ? sameGitIdentity(details.author.email, input.identity.email)
    : sameGitIdentity(details.author.name, input.identity.name)
  if (!localAuthor) return { outcome: 'foreign_author', written: false, durable: true, oversized: false, indexRepairs: 0, timeBasis: 'reflog', evidenceOrigin: 'live', items: [], complete: false, terminalReady: false, timeInversion: false, committerSkew: false }

  const committerMs = Date.parse(details.committer.at)
  const tCommit = input.reflogAt
  const timeBasis = 'reflog'
  const committerSkew = Number.isFinite(committerMs) && Math.abs(committerMs - tCommit) > COMMITTER_SKEW_MS
  const evidenceOrigin: 'live' | 'backfill' = tCommit < input.backfillBoundaryMs ? 'backfill' : 'live'

  const entries = await commitEntries(repository.root, details.sha, details.parentSha)
  const adoptable = entries.filter(entry => entry.blobOid && !/^0+$/.test(entry.blobOid))
  const { byPath: candidatesByPath, repaired, generation: indexGeneration } = await input.index.load(worktreeKey(repository), adoptable.map(entry => entry.path))
  const observedAtMs = input.now()
  if (repaired > 0) {
    input.logger?.warn('code-attribution.hook.git-commit.index-repaired', { repository: repository.identity, commit: sha, repaired })
    return { outcome: 'deferred', written: false, durable: false, oversized: false, indexRepairs: repaired, timeBasis, evidenceOrigin, items: [], complete: false, terminalReady: false, timeInversion: false, committerSkew: false }
  }
  let items: AdoptionItem[] = []
  let totals = { matchedFiles: 0, adoptedLines: 0, unmatchedStagedFiles: 0 }
  let candidatesChecked = 0
  let outcome: 'matched' | 'no_match' | 'no_candidates' | 'deferred' = 'no_candidates'
  let timeInversion = false
  if (candidatesByPath.size) {
    const candidateEntries = adoptable.filter(entry => candidatesByPath.has(entry.path))
    candidatesChecked = candidateEntries.length
    const blobs = await catFileBatch(repository.root, candidateEntries.map(entry => entry.blobOid))
    const addedRanges = await commitAddedRanges(repository.root, details.sha, 30_000, candidateEntries.map(entry => entry.path))
    const admissibleByPath = new Map<string, MutationIndexEntry[]>()
    for (const entry of candidateEntries) {
      const list = (candidatesByPath.get(entry.path) ?? [])
        .filter(candidate => candidate.source !== 'implicit' && candidate.provenance !== 'foreign')
      const blob = blobs.get(entry.blobOid)
      const admissible = list.filter(candidate => candidate.tEnd <= tCommit + TIME_TOLERANCE_MS)
      if (blob !== undefined) {
        const stagedSha = sha256Hex(blob)
        const stagedNormalized = normalizedHash(blob)
        for (const candidate of list) {
          if (candidate.afterHash && candidate.tEnd > tCommit + TIME_TOLERANCE_MS
            && (candidate.afterHash === stagedSha || candidate.afterHash === stagedNormalized)) {
            timeInversion = true
          }
        }
      }
      admissibleByPath.set(entry.path, disambiguate(admissible))
    }
    const agentContentByPath = await loadAgentContent(admissibleByPath)
    const matched = matchStaged({ candidatesByPath: admissibleByPath, entries: candidateEntries, blobs, addedRanges, agentContentByPath })
    items = matched.items
    totals = { matchedFiles: matched.matchedFiles, adoptedLines: matched.adoptedLines, unmatchedStagedFiles: matched.unmatchedStagedFiles }
    outcome = items.length ? 'matched' : 'no_match'
  }

  if (outcome !== 'matched'
    && (input.coverage.pending > 0 || input.coverage.failed > 0 || input.coverage.evicted > 0)) {
    outcome = 'deferred'
  }

  const complete = outcome === 'matched' && adoptable.length > 0 && items.length === adoptable.length
    && items.every(item => item.match === 'file_exact')
    && input.coverage.pending === 0 && input.coverage.evicted === 0
    && input.coverage.failed === 0

  if (input.consent?.() === false) return consentRevokedResult()
  const reason = outcome === 'deferred' && (input.coverage.pending > 0 || input.coverage.failed > 0 || input.coverage.evicted > 0) ? 'index-incomplete' : undefined
  const digest = sha256Hex(JSON.stringify({ items, outcome, reason }))
  const record = {
    schema: 1,
    kind: 'post_commit',
    at: new Date(observedAtMs).toISOString(),
    hookVersion: input.version,
    repositoryIdentity: repository.identity,
    commit: { sha: details.sha, ...(details.parentSha === undefined ? {} : { parentSha: details.parentSha }), treeSha: details.treeSha },
    author: details.author,
    committer: details.committer,
    items,
    totals,
    observation: {
      outcome,
      candidatesChecked,
      changedPaths: entries.length,
      ...(reason === undefined ? {} : { reason }),
    },
    timeBasis,
    evidenceOrigin,
    digest,
  }
  const inbox = new InboxWriter({
    root: join(input.dataDir, 'evidence'),
    maxRecordBytes: input.inboxMaxRecordBytes ?? EVIDENCE_RECORD_BUDGET_BYTES,
    ...(input.inboxMaxEntries === undefined ? {} : { maxEntries: input.inboxMaxEntries }),
  })
  const result = await inbox.write(record, `${repository.identity.slice(0, 16)}-${details.sha}-${digest.slice(0, 16)}`)
  const written = result.written
  const durable = written || result.reason === 'duplicate'
  const oversized = !written && (result.reason ?? '').startsWith(RECORD_EXCEEDS_BYTE_BUDGET)
  return {
    outcome,
    written,
    durable,
    oversized,
    indexRepairs: 0,
    timeBasis,
    evidenceOrigin,
    items,
    complete,
    terminalReady: complete && observedAtMs - tCommit >= MATCHED_SETTLE_MS,
    timeInversion,
    committerSkew,
    indexGeneration,
  }
}

const requireCoverageRoot = (sessionsRoot: string | undefined): string => {
  if (sessionsRoot === undefined || sessionsRoot === '') {
    throw new Error('会话根目录未配置：权威结算需要先在 data-platform 或 code-attribution config.set 中配置 sessionsRoot')
  }
  return sessionsRoot
}

export async function sweepCommits(input: SweepInput): Promise<SweepOutcome> {
  return await withSweepGate(input.dataDir, () => sweepCommitsLocked(input))
}

async function sweepCommitsLocked(input: SweepInput): Promise<SweepOutcome> {
  const clock = input.now ?? Date.now
  const started = clock()
  const sessionsRoot = requireCoverageRoot(input.sessionsRoot)
  const outcome: SweepOutcome = {
    records: 0,
    deferred: [],
    failures: [],
    skippedForeignAuthor: 0,
    skippedMerge: 0,
    skippedNotACommit: 0,
    timeInversions: 0,
    committerSkew: 0,
    matched: 0,
    matchedHeld: 0,
    unwritten: 0,
    oversizedEvidence: 0,
    indexIncomplete: 0,
    indexRepairs: 0,
    consentRevoked: 0,
    notes: 0,
    noteFailures: 0,
    aborted: false,
  }
  const capped = input.repositories.slice(0, MAX_REPOSITORIES_PER_SWEEP)
  outcome.deferred.push(...input.repositories.slice(MAX_REPOSITORIES_PER_SWEEP).map(item => item.repository.identity))
  for (const { repository, sessionFloorMs, reevalPass } of capped) {
    if (clock() - started > SWEEP_BUDGET_MS) { outcome.deferred.push(repository.identity); continue }
    if (input.consent?.() === false) { outcome.aborted = true; break }
    try {
      const state = await readSweepState(input.dataDir, worktreeKey(repository))
      const firstSweepAt = state.firstSweepAt ?? clock()
      const backfillBoundaryMs = backfillBoundaryOf(state.firstSweepAt)
      const entries = await reflogEntries(repository.root)
      const manifest = await input.index.manifest(worktreeKey(repository))
      const indexedFloor = manifest?.sessions.reduce((floor, item) =>
        item.createdAt > 0 ? Math.min(floor, item.createdAt) : floor, Infinity)
      const now = clock()
      const earliest = Math.min(sessionFloorMs ?? Infinity, indexedFloor ?? Infinity)
      const windowFloor = Math.max(now - MAX_LOOKBACK_MS,
        Math.min(now - REEVAL_WINDOW_MS, earliest - TIME_TOLERANCE_MS))
      const newFloor = state.watermarkMs ?? (state.barrierFloorMs === undefined ? windowFloor : Math.min(windowFloor, state.barrierFloorMs))
      const watermark = state.watermarkMs === undefined ? undefined : { at: state.watermarkMs, sha: state.watermarkSha ?? '' }
      const afterWatermark = ([sha, at]: [string, number]): boolean =>
        watermark === undefined || at > watermark.at || (at === watermark.at && sha > watermark.sha)
      const matchedRing = new Set(state.matched)
      const earliestAtBySha = new Map<string, number>()
      for (const entry of entries) {
        if (!createsWorktreeCommit(entry.subject)) continue
        const previous = earliestAtBySha.get(entry.sha)
        if (previous === undefined || entry.at < previous) earliestAtBySha.set(entry.sha, entry.at)
      }
      const byTime = (left: [string, number], right: [string, number]): number => left[1] - right[1] || left[0].localeCompare(right[0])
      const commitBudget = input.commitBudget ?? MAX_COMMITS_PER_SWEEP
      const ensured = await ensureIndexCoverage({
        captureSource: input.captureSource,
        dataDir: input.dataDir,
        sessionsRoot,
        index: input.index,
        logger: input.logger,
        now: clock,
        ...(input.consent === undefined ? {} : { consent: input.consent }),
      })
      let coverage: CoverageSnapshot = { pending: ensured.pending, failed: ensured.failed, evicted: ensured.evicted }
      if (input.consent?.() === false) { outcome.aborted = true; break }
      const heldAll = (state.ringHeld ?? [])
        .filter(item => !matchedRing.has(item.sha) && earliestAtBySha.has(item.sha))
      const heldNames = new Set(heldAll.map(item => item.sha))
      const heldGeneration = input.index.generation()
      const heldDue = (item: RingHeldEntry): boolean =>
        item.generation === undefined || item.generation !== heldGeneration
        || (item.ready === true && item.at + MATCHED_SETTLE_MS <= clock())
      const heldEntries = heldAll
        .filter(heldDue)
        .sort((left, right) => left.at - right.at || left.sha.localeCompare(right.sha))
      const newCandidates = [...earliestAtBySha.entries()]
        .filter(([sha, at]) => at >= newFloor && afterWatermark([sha, at]) && !matchedRing.has(sha) && !heldNames.has(sha))
        .sort(byTime)
      const newShas = newCandidates.slice(0, commitBudget)
      const heldShas = heldEntries.slice(0, Math.max(0, commitBudget - newShas.length))
        .map(item => [item.sha, item.at] as [string, number])
      const reevalCandidates = state.watermarkMs === undefined ? [] : [...earliestAtBySha.entries()]
        .filter(([sha, at]) => at >= windowFloor && !afterWatermark([sha, at]) && !matchedRing.has(sha) && !heldNames.has(sha))
        .sort(byTime)
      const reevalCursor = reevalPass ? reevalPass.after : state.reevalCursor
      const afterCursor = ([sha, at]: [string, number]): boolean =>
        reevalCursor === undefined || at > reevalCursor.at || (at === reevalCursor.at && sha > reevalCursor.sha)
      const cursorStart = reevalCandidates.findIndex(([sha, at]) => afterCursor([sha, at]))
      const rotated = reevalPass ? reevalCandidates.filter(afterCursor) : cursorStart === -1 ? reevalCandidates
        : [...reevalCandidates.slice(cursorStart), ...reevalCandidates.slice(0, cursorStart)]
      const reevalShas = rotated.slice(0, Math.max(0, commitBudget - newShas.length - heldShas.length))
      const shas = [...newShas, ...heldShas, ...reevalShas]
      let processed = 0

      const identity = await localUserIdentity(repository.root)

      let watermarkAdvance: { at: number; sha: string } | undefined = watermark
      let barrier: { at: number; sha: string } | undefined
      const matchedShas: Array<{ sha: string; generation?: number; ready: boolean }> = []
      const settled = new Map<string, { at: number; result: SettleCommitResult }>()
      for (const [sha, at] of shas) {
        if (input.consent?.() === false) { outcome.aborted = true; break }
        processed += 1
        const result = await settleOneCommit({
          dataDir: input.dataDir,
          version: input.version,
          repository,
          sha,
          index: input.index,
          reflogAt: at,
          identity,
          coverage,
          backfillBoundaryMs,
          ...(input.inboxMaxEntries === undefined ? {} : { inboxMaxEntries: input.inboxMaxEntries }),
          ...(input.inboxMaxRecordBytes === undefined ? {} : { inboxMaxRecordBytes: input.inboxMaxRecordBytes }),
          ...(input.consent === undefined ? {} : { consent: input.consent }),
          logger: input.logger,
          now: clock,
        })
        if (result.outcome === 'consent_revoked') {
          outcome.consentRevoked += 1
          outcome.aborted = true
          barrier ??= { at, sha }
          input.logger?.warn('code-attribution.hook.git-commit.consent-revoked', { repository: repository.identity, commit: sha })
          break
        }
        if (result.outcome === 'identity_missing') {
          barrier ??= { at, sha }
          outcome.blockedBy = 'git-identity'
          outcome.failures.push({ worktree: worktreeKey(repository), reason: MISSING_GIT_IDENTITY })
          input.logger?.warn('code-attribution.hook.git-commit.sweep-failed', { repository: repository.identity, reason: MISSING_GIT_IDENTITY })
          break
        }
        if (result.indexRepairs > 0) coverage = { pending: coverage.pending + result.indexRepairs, failed: coverage.failed, evicted: coverage.evicted }
        const aheadOfBarrier = barrier === undefined || at < barrier.at || (at === barrier.at && sha < barrier.sha)
        if (!result.durable && !result.oversized) {
          barrier ??= { at, sha }
          if (result.indexRepairs > 0) {
            outcome.indexRepairs += 1
          } else {
            outcome.unwritten += 1
            input.logger?.warn('code-attribution.hook.git-commit.unwritten', { repository: repository.identity, commit: sha, outcome: result.outcome })
          }
        } else {
          if (result.oversized) {
            outcome.oversizedEvidence += 1
            input.logger?.warn('code-attribution.hook.git-commit.evidence-oversized', { repository: repository.identity, commit: sha, outcome: result.outcome })
          }
          if (!result.oversized && (result.outcome === 'deferred' || (result.outcome === 'matched' && !result.complete))
            && (coverage.pending > 0 || coverage.evicted > 0)) {
            outcome.indexIncomplete += 1
            barrier ??= { at, sha }
          } else if (aheadOfBarrier && (watermarkAdvance === undefined || at > watermarkAdvance.at
            || (at === watermarkAdvance.at && sha > watermarkAdvance.sha))) {
            watermarkAdvance = { at, sha }
          }
        }
        if (result.outcome === 'matched' && result.complete && result.durable) {
          outcome.matched += 1
          if (!result.terminalReady) outcome.matchedHeld += 1
          matchedShas.push({ sha, generation: result.indexGeneration, ready: result.terminalReady })
        }
        settled.set(sha, { at, result })
        if (result.outcome === 'foreign_author') outcome.skippedForeignAuthor += 1
        if (result.outcome === 'merge') outcome.skippedMerge += 1
        if (result.outcome === 'not_a_commit') outcome.skippedNotACommit += 1
        if (result.timeInversion) outcome.timeInversions += 1
        if (result.committerSkew) outcome.committerSkew += 1
        if (result.written) outcome.records += 1
        if (clock() - started > SWEEP_BUDGET_MS) break
      }
      const reevalProcessed = Math.max(0, Math.min(reevalShas.length, processed - newShas.length - heldShas.length))
      const nextReevalCursor = reevalProcessed > 0
        ? { at: reevalShas[reevalProcessed - 1]![1], sha: reevalShas[reevalProcessed - 1]![0] }
        : state.reevalCursor
      if (processed < newCandidates.length + heldEntries.length + rotated.length) outcome.moreCommits = true
      if (reevalPass && reevalProcessed > 0 && reevalProcessed < rotated.length) {
        outcome.nextReevaluation = nextReevalCursor
      }
      const barrierFloor = watermarkAdvance === undefined && barrier !== undefined ? barrier.at : undefined
      if (watermarkAdvance !== undefined) outcome.watermarkSha = watermarkAdvance.sha
      const nextRingHeldOf = (admitted: ReadonlySet<string>): RingHeldEntry[] => {
        const held = new Map<string, RingHeldEntry>()
        for (const item of heldAll) held.set(item.sha, item)
        for (const [sha, { at, result }] of settled) {
          if (admitted.has(sha) || result.oversized || (result.durable && isTerminalConclusion(result))) {
            held.delete(sha)
            continue
          }
          if (!held.has(sha) && !(result.outcome === 'matched' && result.complete && result.durable)) continue
          held.set(sha, heldEntryOf(at, sha, result))
        }
        return [...held.values()]
          .sort((left, right) => left.at - right.at || left.sha.localeCompare(right.sha))
          .slice(-RING_HELD_MAX)
      }
      const nextState = (admissions: string[], ringHeld: RingHeldEntry[]): SweepState => ({
        schema: 1,
        ...(watermarkAdvance === undefined ? {} : { watermarkMs: watermarkAdvance.at, watermarkSha: watermarkAdvance.sha }),
        ...(barrierFloor === undefined ? {} : { barrierFloorMs: barrierFloor }),
        firstSweepAt,
        matched: [...[...admissions].reverse(), ...state.matched].slice(0, MATCHED_RING_SIZE),
        ...(ringHeld.length ? { ringHeld } : {}),
        ...(nextReevalCursor === undefined ? {} : { reevalCursor: nextReevalCursor }),
      })
      if (!matchedShas.length) {
        await writeSweepState(input.dataDir, worktreeKey(repository), nextState([], nextRingHeldOf(new Set())))
      } else {
        let admittedShas: string[] = []
        await input.index.withIndexWriteExclusion(async () => {
          const suspects = await sourceStatSuspects({ sessionsRoot, projections: await input.index.sessionProjections() })
          const current = input.index.generation()
          const admitted = suspects.length
            ? []
            : matchedShas.filter(item => item.ready && item.generation === current).map(item => item.sha)
          if (suspects.length) {
            input.logger?.warn('code-attribution.hook.git-commit.ring-held', { repository: repository.identity, suspects: suspects.length })
          } else if (admitted.length < matchedShas.length) {
            input.logger?.warn('code-attribution.hook.git-commit.ring-held', { repository: repository.identity, superseded: matchedShas.length - admitted.length })
          }
          admittedShas = admitted
          await writeSweepState(input.dataDir, worktreeKey(repository), nextState(admitted, nextRingHeldOf(new Set(admitted))))
        })
        const noteFormat = input.authorNote
        if (noteFormat !== undefined) {
          for (const sha of admittedShas) {
            if (input.consent?.() === false) break
            const admission = settled.get(sha)
            if (!admission) continue
            try {
              const note = await writeCommitAuthorshipNote({ root: repository.root, sha, items: admission.result.items, format: noteFormat })
              if (note.outcome === 'written') outcome.notes += 1
              else if (note.outcome === 'failed') {
                outcome.noteFailures += 1
                input.logger?.warn('code-attribution.hook.git-note.failed', { repository: repository.identity, commit: sha, reason: note.reason })
              }
            } catch (error) {
              outcome.noteFailures += 1
              input.logger?.warn('code-attribution.hook.git-note.failed', { repository: repository.identity, commit: sha, reason: error instanceof Error ? error.message : String(error) })
            }
          }
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      outcome.failures.push({ worktree: worktreeKey(repository), reason })
      input.logger?.warn('code-attribution.hook.git-commit.sweep-failed', { repository: repository.identity, reason })
    }
  }
  return outcome
}

export async function settleCommitBySha(input: {
  dataDir: string
  version: string
  repository: RepositoryIdentity
  sha: string
  sessionsRoot?: string
  index: MutationIndex
  logger?: GitSettlementLogger
  now?: () => number
  consent?: () => boolean
  authorNote?: AuthorNoteFormat
  captureSource?: SourceCapture
}): Promise<SettleCommitResult & { coverage: CoverageSnapshot }> {
  const sessionsRoot = requireCoverageRoot(input.sessionsRoot)
  const revoked = (): boolean => input.consent?.() === false
  if (revoked()) return { ...consentRevokedResult(), coverage: { pending: 0, failed: 0, evicted: 0 } }
  const clock = input.now ?? Date.now
  const state = await readSweepState(input.dataDir, worktreeKey(input.repository))
  const firstSweepAt = state.firstSweepAt ?? clock()
  const backfillBoundaryMs = backfillBoundaryOf(state.firstSweepAt)
  const entries = await reflogEntries(input.repository.root)
  const target = input.sha.toLowerCase()
  const creation = entries.filter(entry => entry.sha === target && createsWorktreeCommit(entry.subject))
  if (!creation.length) {
    return {
      outcome: 'ref_move',
      written: false,
      durable: true,
      oversized: false,
      indexRepairs: 0,
      timeBasis: 'reflog',
      evidenceOrigin: 'live',
      items: [],
      complete: false,
      terminalReady: false,
      timeInversion: false,
      committerSkew: false,
      coverage: { pending: 0, failed: 0, evicted: 0 },
    }
  }
  const reflogAt = creation.reduce((at, entry) => Math.min(at, entry.at), creation[0]!.at)
  let coverage: CoverageSnapshot = await ensureIndexCoverage({
    captureSource: input.captureSource,
    dataDir: input.dataDir,
    sessionsRoot,
    index: input.index,
    logger: input.logger,
    now: clock,
    ...(input.consent === undefined ? {} : { consent: input.consent }),
  })
    .then(outcome => ({ pending: outcome.pending, failed: outcome.failed, evicted: outcome.evicted }))
  if (revoked()) return { ...consentRevokedResult(), coverage }
  const identity = await localUserIdentity(input.repository.root)
  const settle = (): Promise<SettleCommitResult> => settleOneCommit({
    dataDir: input.dataDir,
    version: input.version,
    repository: input.repository,
    sha: input.sha,
    index: input.index,
    reflogAt,
    identity,
    coverage,
    backfillBoundaryMs,
    logger: input.logger,
    now: clock,
    ...(input.consent === undefined ? {} : { consent: input.consent }),
  })
  let result = await settle()
  if (result.outcome === 'identity_missing') throw new MissingGitIdentityError()
  if (result.indexRepairs > 0) {
    coverage = await ensureIndexCoverage({
      captureSource: input.captureSource,
      dataDir: input.dataDir,
      sessionsRoot,
      index: input.index,
      logger: input.logger,
      now: clock,
      ...(input.consent === undefined ? {} : { consent: input.consent }),
    })
      .then(outcome => ({ pending: outcome.pending, failed: outcome.failed, evicted: outcome.evicted }))
    if (revoked()) return { ...consentRevokedResult(), coverage }
    result = await settle()
  }
  if (result.outcome === 'consent_revoked' || revoked()) return { ...consentRevokedResult(), coverage }
  const snapshotGeneration = result.indexGeneration
  const terminalCandidate = result.outcome === 'matched' && result.complete && result.durable && snapshotGeneration !== undefined
  const provisional = result.durable && (result.outcome === 'deferred' || (result.outcome === 'matched' && !result.complete))
  let admittedHere = false
  if (terminalCandidate || provisional) {
    await withSweepGate(input.dataDir, async () => {
      const held = terminalCandidate
        ? await input.index.withIndexWriteExclusion(async () => {
          if (!result.terminalReady) return { reason: 'evidence-window-open' as const }
          const suspects = await sourceStatSuspects({ sessionsRoot, projections: await input.index.sessionProjections() })
          if (suspects.length) return { reason: 'source-stat-suspects' as const, suspects: suspects.length }
          if (input.index.generation() !== snapshotGeneration) return { reason: 'index-generation-changed' as const }
          const fresh = await readSweepState(input.dataDir, worktreeKey(input.repository))
          const ringHeld = (fresh.ringHeld ?? []).filter(item => item.sha !== input.sha)
          await writeSweepState(input.dataDir, worktreeKey(input.repository), {
            schema: 1,
            ...(fresh.watermarkMs === undefined ? {} : { watermarkMs: fresh.watermarkMs, watermarkSha: fresh.watermarkSha ?? '' }),
            ...(fresh.barrierFloorMs === undefined ? {} : { barrierFloorMs: fresh.barrierFloorMs }),
            firstSweepAt: fresh.firstSweepAt ?? firstSweepAt,
            matched: [input.sha, ...fresh.matched.filter(sha => sha !== input.sha)].slice(0, MATCHED_RING_SIZE),
            ...(ringHeld.length ? { ringHeld } : {}),
            ...(fresh.reevalCursor === undefined ? {} : { reevalCursor: fresh.reevalCursor }),
          })
          return undefined
        })
        : { reason: 'evidence-incomplete' as const }
      if (held) {
        input.logger?.warn('code-attribution.hook.git-commit.ring-held', { repository: input.repository.identity, ...held })
        const fresh = await readSweepState(input.dataDir, worktreeKey(input.repository))
        const ringHeld = [...(fresh.ringHeld ?? []).filter(item => item.sha !== input.sha), heldEntryOf(reflogAt, input.sha, result)]
          .sort((left, right) => left.at - right.at || left.sha.localeCompare(right.sha))
          .slice(-RING_HELD_MAX)
        await writeSweepState(input.dataDir, worktreeKey(input.repository), {
          schema: 1,
          ...(fresh.watermarkMs === undefined ? {} : { watermarkMs: fresh.watermarkMs, watermarkSha: fresh.watermarkSha ?? '' }),
          ...(fresh.barrierFloorMs === undefined ? {} : { barrierFloorMs: fresh.barrierFloorMs }),
          firstSweepAt: fresh.firstSweepAt ?? firstSweepAt,
          matched: fresh.matched,
          ...(ringHeld.length ? { ringHeld } : {}),
          ...(fresh.reevalCursor === undefined ? {} : { reevalCursor: fresh.reevalCursor }),
        })
      } else {
        admittedHere = true
      }
    })
  } else if (state.firstSweepAt === undefined) {
    await withSweepGate(input.dataDir, async () => {
      const fresh = await readSweepState(input.dataDir, worktreeKey(input.repository))
      if (fresh.firstSweepAt !== undefined) return
      await writeSweepState(input.dataDir, worktreeKey(input.repository), {
        schema: 1,
        ...(fresh.watermarkMs === undefined ? {} : { watermarkMs: fresh.watermarkMs, watermarkSha: fresh.watermarkSha ?? '' }),
        ...(fresh.barrierFloorMs === undefined ? {} : { barrierFloorMs: fresh.barrierFloorMs }),
        firstSweepAt,
        matched: fresh.matched,
        ...(fresh.reevalCursor === undefined ? {} : { reevalCursor: fresh.reevalCursor }),
      })
    })
  }
  if (admittedHere && input.authorNote !== undefined && !revoked()) {
    try {
      const note = await writeCommitAuthorshipNote({ root: input.repository.root, sha: input.sha, items: result.items, format: input.authorNote })
      if (note.outcome === 'failed') {
        input.logger?.warn('code-attribution.hook.git-note.failed', { repository: input.repository.identity, commit: input.sha, reason: note.reason })
      }
    } catch (error) {
      input.logger?.warn('code-attribution.hook.git-note.failed', { repository: input.repository.identity, commit: input.sha, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ...result, coverage }
}
