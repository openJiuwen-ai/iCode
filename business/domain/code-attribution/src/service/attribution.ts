// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { ScmError, type DiffFile, type ScmProvider } from '@icode-teams/plugin-sdk/host/scm'
import type { DiffPayload } from './attribution-diff.js'

export type AttributionVerdict = 'caused' | 'partially_caused' | 'not_caused' | 'undetermined'
export type EvidenceLevel = 'line_exact' | 'line_derived' | 'file_only'
export type SourceOfTruth = 'commit' | 'local_session' | 'mixed'
export type CoverageState = 'complete' | 'partial' | 'none'
export type LineCompleteness = 'complete' | 'partial' | 'unknown'
export type ActorState = 'matched' | 'conflict' | 'unresolved'
export type SupersededReason = 'commit_available' | 'newer_same_source'

export const ATTRIBUTION_REASONS = [
  'scm_unconfigured', 'scm_unavailable', 'authentication_failed', 'rate_limited',
  'scm_request_invalid', 'scm_diff_unavailable', 'pull_request_not_found',
  'pull_request_url_invalid', 'unsupported_provider', 'unsupported_topology', 'budget_exceeded',
  'repository_unmapped', 'ambiguous_connection', 'not_merged',
  'commit_list_incomplete', 'commit_unobserved',
  'coordinates_unavailable', 'inconsistent_line_count', 'excluded_paths', 'scale_exceeded',
  'actor_conflict', 'actor_unresolved',
  'similarity_uncalibrated', 'commit_judgment_exists', 'content_forbidden', 'diff_unavailable', 'policy_mismatch',
] as const

export type AttributionReason = (typeof ATTRIBUTION_REASONS)[number]

export const MAX_ATTRIBUTION_FILES = 3_000
export const MAX_ATTRIBUTION_LINES = 200_000
export const MAX_PR_COMMITS = 1_000
export const MAX_FINDINGS = 5_000
export const MAX_BLOCKS_BYTES_PER_RUN = 8 * 1024 * 1024
export const MAX_LINE_CHARS = 8_192
export const DEFAULT_PAGE_BYTES = 128 * 1024
export const MAX_PAGE_BYTES = 256 * 1024
export const MAX_DIFF_BYTES_PER_CALLER_PER_DAY = 64 * 1024 * 1024
export const MAX_LOCAL_ASSOCIATIONS = 200
export const MAX_LOCAL_ASSOCIATION_SESSIONS = 64
export const SCIMILARITY_ALGORITHM_VERSION = 1
export const SIMILARITY_ALGORITHM_VERSION = SCIMILARITY_ALGORITHM_VERSION

export interface SimilarityThresholds {
  minMrGrams: number
  minSharedGrams: number
  coverageAccept: number
  coverageAcceptPostImage: number
  coverageWeak: number
  uniqueMargin: number
  maxCandidateSessions: number
  windowDays: number
}

export const DEFAULT_THRESHOLDS: SimilarityThresholds = {
  minMrGrams: 5,
  minSharedGrams: 4,
  coverageAccept: 0.6,
  coverageAcceptPostImage: 0.75,
  coverageWeak: 0.3,
  uniqueMargin: 0.15,
  maxCandidateSessions: 200,
  windowDays: 180,
}

export interface SimilarityPolicy extends SimilarityThresholds {
  state: 'calibrated' | 'uncalibrated'
  algorithmVersion: number
  thresholdSetId?: string
  calibrationId?: string
}

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

export const thresholdSetIdFor = (algorithmVersion: number, calibrationId: string, thresholds: SimilarityThresholds): string =>
  createHash('sha256').update(canonical({ algorithmVersion, calibrationId, thresholds })).digest('hex')

export function checkThresholdOverride(value: unknown): { calibrationId: string; thresholds: SimilarityThresholds; algorithmVersion: number } {
  const record = (value ?? {}) as Record<string, unknown>
  const calibrationId = record.calibrationId
  if (typeof calibrationId !== 'string' || !calibrationId.trim()) {
    throw new Error('相似度阈值覆盖必须带 calibrationId：阈值属于结论口径，未标定的覆盖会以未标定阈值出厂')
  }
  const algorithmVersion = typeof record.algorithmVersion === 'number' ? record.algorithmVersion : SCIMILARITY_ALGORITHM_VERSION
  if (algorithmVersion !== SCIMILARITY_ALGORITHM_VERSION) {
    throw new Error(`相似度阈值覆盖的 algorithmVersion(${algorithmVersion}) 与当前算法版本(${SCIMILARITY_ALGORITHM_VERSION}) 不一致`)
  }
  const thresholds: SimilarityThresholds = { ...DEFAULT_THRESHOLDS }
  for (const key of Object.keys(DEFAULT_THRESHOLDS) as Array<keyof SimilarityThresholds>) {
    const raw = record[key]
    if (raw === undefined) continue
    if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error(`相似度阈值覆盖的 ${key} 必须是数字`)
    thresholds[key] = raw
  }
  return { calibrationId, thresholds, algorithmVersion }
}

export interface CalibrationGridEntry {
  coverageAccept: number
  tp: number
  fp: number
  fn: number
  tn: number
}

export function solveFromCalibration(grid: CalibrationGridEntry[]): { coverageAccept: number } | undefined {
  const candidates = [...grid].sort((left, right) => left.coverageAccept - right.coverageAccept)
  for (const entry of candidates) {
    const precisionDenominator = entry.tp + entry.fp
    if (precisionDenominator === 0) continue
    if (entry.tp / precisionDenominator >= 0.95) return { coverageAccept: Math.ceil(entry.coverageAccept * 20) / 20 }
  }
  return undefined
}

export interface AdoptionClaimRow {
  path: string
  sessionId: string
  turnId: string
  commitSha: string
  operation: string | null
  matchKind: string
  evidenceQuality: string
  adoptedLines: number
  diffAddedLines: number | null
  adoptedRanges: Array<[number, number]>
  stagedBlobSha: string | null
}

export interface CommitObservationRow {
  commitSha: string
  observationOutcome: string | null
}

export interface PullRequestFileRow {
  path: string
  changeKind: string
  additions: number
  deletions: number
  addedRanges: Array<[number, number]>
  headBlobSha: string | null
  binary: boolean
  tooLarge: boolean
  collapsed: boolean
}

export interface PullRequestCommitRow {
  sha: string
  ordinal: number
}

export interface FindingDraft {
  sessionId: string
  path: string
  turnId: string | null
  commitSha: string | null
  evidenceLevel: EvidenceLevel
  evidenceQuality: 'exact' | 'derived'
  alignment: 'head_commit' | 'sole_modifier' | 'content_identity' | 'none' | 'local_block'
  operation: string | null
  ranges: Array<[number, number]>
  lineCount: number
}

export interface AttributionDecision {
  verdict: AttributionVerdict
  totalAddedLines: number
  attributedAddedLines: number
  attributedFiles: number
  totalFiles: number
  binaryFiles: number
  excludedFiles: number
  lineCompleteness: LineCompleteness
  coverageState: CoverageState
  actorState: ActorState
  reasons: AttributionReason[]
  sessions: Array<{ sessionId: string; lines: number; files: number; source: 'commit' }>
  findings: FindingDraft[]
  scmRequests: number
}

export interface DecisionInput {
  headSha: string | null
  commits: PullRequestCommitRow[]
  files: PullRequestFileRow[]
  claims: AdoptionClaimRow[]
  observations: CommitObservationRow[]
  headBlobShas: Map<string, string>
  diffComplete: boolean
  diffReasons: AttributionReason[]
  scaleReasons: AttributionReason[]
}

const intersect = (ranges: Array<[number, number]>, allowed: Array<[number, number]>): Array<[number, number]> => {
  const result: Array<[number, number]> = []
  for (const [start, end] of ranges) {
    for (const [allowedStart, allowedEnd] of allowed) {
      const from = Math.max(start, allowedStart)
      const to = Math.min(end, allowedEnd)
      if (from <= to) result.push([from, to])
    }
  }
  return normalizeRanges(result)
}

export function normalizeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].filter(([start, end]) => start <= end).sort((left, right) => left[0] - right[0] || left[1] - right[1])
  const merged: Array<[number, number]> = []
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

export const rangeSize = (ranges: Array<[number, number]>): number =>
  ranges.reduce((sum, [start, end]) => sum + (end - start + 1), 0)

export function decideCommitAttribution(input: DecisionInput): AttributionDecision {
  const reasons = new Set<AttributionReason>()
  for (const reason of input.diffReasons) reasons.add(reason)
  for (const reason of input.scaleReasons) reasons.add(reason)
  if (!input.diffComplete && !input.diffReasons.length) reasons.add('scm_diff_unavailable')

  const readableFiles = input.files.filter(file => !file.binary)
  const binaryFiles = input.files.length - readableFiles.length
  const totalAddedLines = readableFiles.reduce((sum, file) => sum + file.additions, 0)
  const totalFiles = input.files.length

  const changedCommits = new Map<string, AdoptionClaimRow[]>()
  for (const claim of input.claims) {
    const list = changedCommits.get(claim.commitSha) ?? []
    list.push(claim)
    changedCommits.set(claim.commitSha, list)
  }
  const observedCommits = new Set(input.observations.map(row => row.commitSha))
  const filesByPath = new Map(input.files.map(file => [file.path, file]))

  const findings: FindingDraft[] = []
  const perFileRanges = new Map<string, Array<[number, number]>>()
  let committedClaims = 0

  for (const claim of input.claims) {
    const file = filesByPath.get(claim.path)
    if (!file || file.binary) continue
    const isHead = input.headSha !== null && claim.commitSha === input.headSha
    const headBlob = input.headBlobShas.get(claim.path)
    const contentIdentity = headBlob !== undefined && claim.stagedBlobSha !== null && headBlob === claim.stagedBlobSha
    const soleModifier = input.commits.length === 1
    const alignment: FindingDraft['alignment'] = isHead
      ? 'head_commit'
      : soleModifier
        ? 'sole_modifier'
        : contentIdentity
          ? 'content_identity'
          : 'none'
    if (alignment === 'none') {
      reasons.add('coordinates_unavailable')
      findings.push({
        sessionId: claim.sessionId,
        path: claim.path,
        turnId: claim.turnId || null,
        commitSha: claim.commitSha,
        evidenceLevel: 'file_only',
        evidenceQuality: claim.evidenceQuality === 'exact' ? 'exact' : 'derived',
        alignment: 'none',
        operation: claim.operation,
        ranges: [],
        lineCount: 0,
      })
      continue
    }
    const claimed = intersect(claim.adoptedRanges, file.addedRanges)
    const claimedLines = rangeSize(claimed)
    if (claimedLines > file.additions || claimedLines > claim.adoptedLines) {
      reasons.add('inconsistent_line_count')
      continue
    }
    if (!claimedLines) continue
    findings.push({
      sessionId: claim.sessionId,
      path: claim.path,
      turnId: claim.turnId || null,
      commitSha: claim.commitSha,
      evidenceLevel: claim.evidenceQuality === 'exact' ? 'line_exact' : 'line_derived',
      evidenceQuality: claim.evidenceQuality === 'exact' ? 'exact' : 'derived',
      alignment,
      operation: claim.operation,
      ranges: claimed,
      lineCount: claimedLines,
    })
    const merged = normalizeRanges([...(perFileRanges.get(claim.path) ?? []), ...claimed])
    perFileRanges.set(claim.path, merged)
    committedClaims += 1
  }

  let coverageState: CoverageState
  if (!input.diffComplete) coverageState = 'partial'
  else if (!input.commits.length) {
    coverageState = 'none'
    reasons.add('commit_list_incomplete')
  } else {
    let complete = true
    for (const commit of input.commits) {
      if (changedCommits.has(commit.sha)) continue
      if (!observedCommits.has(commit.sha)) {
        complete = false
        reasons.add('commit_unobserved')
        continue
      }
      const outcome = input.observations.find(row => row.commitSha === commit.sha)?.observationOutcome
      if (outcome !== 'no_match' && outcome !== 'no_candidates') {
        complete = false
        reasons.add('commit_unobserved')
      }
    }
    coverageState = complete ? 'complete' : 'partial'
  }

  const attributedRangesByFile = new Map<string, Array<[number, number]>>()
  for (const finding of findings) {
    if (!finding.ranges.length) continue
    attributedRangesByFile.set(finding.path, normalizeRanges([...(attributedRangesByFile.get(finding.path) ?? []), ...finding.ranges]))
  }
  const attributedAddedLines = [...attributedRangesByFile.values()].reduce((sum, ranges) => sum + rangeSize(ranges), 0)
  const attributedFiles = attributedRangesByFile.size

  const lineCompleteness: LineCompleteness = input.diffComplete ? 'complete' : 'partial'
  const scaleBlocked = input.scaleReasons.length > 0

  let verdict: AttributionVerdict
  if (scaleBlocked) verdict = 'undetermined'
  else if (attributedAddedLines > 0 && attributedAddedLines >= totalAddedLines && lineCompleteness === 'complete') verdict = 'caused'
  else if (attributedAddedLines > 0) verdict = 'partially_caused'
  else if (coverageState === 'complete' && lineCompleteness === 'complete') verdict = 'not_caused'
  else verdict = 'undetermined'

  if (verdict === 'caused' && reasons.has('commit_unobserved')) {
    verdict = 'partially_caused'
  }

  if (verdict !== 'undetermined') {
    for (const reason of ['scm_unavailable', 'rate_limited', 'authentication_failed', 'scm_request_invalid', 'pull_request_not_found'] as AttributionReason[]) {
      reasons.delete(reason)
    }
  }

  const sessions = new Map<string, { sessionId: string; lines: number; files: number; source: 'commit' }>()
  for (const finding of findings) {
    if (!finding.ranges.length) continue
    const entry = sessions.get(finding.sessionId) ?? { sessionId: finding.sessionId, lines: 0, files: 0, source: 'commit' as const }
    entry.lines += rangeSize(finding.ranges)
    entry.files += 1
    sessions.set(finding.sessionId, entry)
  }

  return {
    verdict,
    totalAddedLines,
    attributedAddedLines,
    attributedFiles,
    totalFiles,
    binaryFiles,
    excludedFiles: 0,
    lineCompleteness,
    coverageState,
    actorState: 'unresolved',
    reasons: [...reasons].filter(reason => ATTRIBUTION_REASONS.includes(reason)),
    sessions: [...sessions.values()].sort((left, right) => right.lines - left.lines),
    findings: findings.slice(0, MAX_FINDINGS),
    scmRequests: committedClaims,
  }
}

export interface DiffLineView {
  kind: 'context' | 'add' | 'del'
  oldLine?: number
  newLine?: number
  text: string
  segmented?: { index: number; count: number; chars: number }
}

export interface DiffHunkView {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLineView[]
}

export interface ClaimView {
  newLine: number
  sessionId: string
  sessionTitle?: string
  source: 'commit' | 'local_session'
  evidenceLevel: EvidenceLevel
  alignment: FindingDraft['alignment']
  localSimilarity?: { coverage: number; thresholdSetId: string }
  supersededReason?: SupersededReason
}

export interface DiffPage {
  path: string
  changeKind: string
  mode: 'full' | 'added'
  hunks: DiffHunkView[]
  claims: ClaimView[]
  cursor?: string
  eof: boolean
}

export interface BlockLine {
  path: string
  newLine: number
  text: string
  segmented?: { index: number; count: number; chars: number }
}

export interface BlocksPage {
  blocks: BlockLine[]
  cursor?: string
  eof: boolean
  remaining: { files: number; bytes: number }
  bytes: number
}

const encodeCursor = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

function decodeCursor<T>(cursor: string, field: string): T {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T
  } catch {
    throw Object.assign(new Error(`cursor 不是合法游标（${field}）`), { status: 400 })
  }
}

export function segmentLine(text: string, index: number): { text: string; segmented?: { index: number; count: number; chars: number } } {
  if (text.length <= MAX_LINE_CHARS) return { text }
  const count = Math.ceil(text.length / MAX_LINE_CHARS)
  if (index >= count) return { text: '' }
  return {
    text: text.slice(index * MAX_LINE_CHARS, (index + 1) * MAX_LINE_CHARS),
    segmented: { index, count, chars: text.length },
  }
}

export const segmentCount = (text: string): number => (text.length <= MAX_LINE_CHARS ? 1 : Math.ceil(text.length / MAX_LINE_CHARS))

interface DiffCursor {
  path: string
  mode: 'full' | 'added'
  hunk: number
  line: number
  segment: number
  bytes: number
}

export function pageDiff(payload: DiffPayload, input: { path: string; mode: 'full' | 'added'; cursor?: string; maxBytes: number }): DiffPage {
  const file = payload.files.find(candidate => candidate.path === input.path)
  if (!file) throw Object.assign(new Error(`该 MR 的变更文件里没有 ${input.path}`), { status: 400 })
  let position: DiffCursor = { path: input.path, mode: input.mode, hunk: 0, line: 0, segment: 0, bytes: 0 }
  if (input.cursor) {
    const decoded = decodeCursor<DiffCursor>(input.cursor, 'diff')
    if (decoded.path !== input.path || decoded.mode !== input.mode) {
      throw Object.assign(new Error('cursor 与 (repositoryKey, number, path, mode) 不匹配'), { status: 400 })
    }
    position = decoded
  }
  const budget = Math.max(1_024, Math.min(input.maxBytes, MAX_PAGE_BYTES))
  const hunks: DiffHunkView[] = []
  let bytes = 0
  let hunkIndex = position.hunk
  let lineIndex = position.line
  let segmentIndex = position.segment
  let current: DiffHunkView | undefined

  while (hunkIndex < file.hunks.length) {
    const hunk = file.hunks[hunkIndex]!
    if (!current) {
      current = { header: hunk.header, oldStart: hunk.oldStart, oldLines: hunk.oldLines, newStart: hunk.newStart, newLines: hunk.newLines, lines: [] }
    }
    if (lineIndex >= hunk.lines.length) {
      if (current.lines.length) hunks.push(current)
      current = undefined
      hunkIndex += 1
      lineIndex = 0
      segmentIndex = 0
      continue
    }
    const line = hunk.lines[lineIndex]!
    if (input.mode === 'added' && line.kind !== 'add') {
      lineIndex += 1
      segmentIndex = 0
      continue
    }
    const segments = segmentCount(line.text)
    if (segmentIndex >= segments) {
      lineIndex += 1
      segmentIndex = 0
      continue
    }
    const segment = segmentLine(line.text, segmentIndex)
    const cost = Buffer.byteLength(segment.text, 'utf8')
    const headerCost = current.lines.length === 0 ? Buffer.byteLength(current.header, 'utf8') : 0
    if (bytes + headerCost + cost > budget && (hunks.length > 0 || current.lines.length > 0)) break
    const viewLine: DiffLineView = { kind: line.kind, text: segment.text }
    if (line.oldLine !== undefined) viewLine.oldLine = line.oldLine
    if (line.newLine !== undefined) viewLine.newLine = line.newLine
    if (segment.segmented) viewLine.segmented = segment.segmented
    current.lines.push(viewLine)
    bytes += headerCost + cost
    segmentIndex += 1
    if (segmentIndex >= segments) {
      lineIndex += 1
      segmentIndex = 0
    }
  }
  if (current && current.lines.length) hunks.push(current)
  const eof = hunkIndex >= file.hunks.length
  return {
    path: file.path,
    changeKind: file.changeKind,
    mode: input.mode,
    hunks,
    claims: [],
    ...(eof ? {} : { cursor: encodeCursor({ path: input.path, mode: input.mode, hunk: hunkIndex, line: lineIndex, segment: segmentIndex, bytes: 0 } satisfies DiffCursor) }),
    eof,
  }
}

interface BlocksCursor {
  file: number
  hunk: number
  line: number
  segment: number
  runBytes: number
}

export function pageBlocks(payload: DiffPayload, files: Array<{ path: string; ordinal: number }>, input: { cursor?: string; maxBytes: number }): BlocksPage {
  const order = [...files].sort((left, right) => left.ordinal - right.ordinal).map(file => file.path)
  const byPath = new Map(payload.files.map(file => [file.path, file]))
  const ordered = order.map(path => byPath.get(path)).filter((file): file is DiffFile => file !== undefined)
  let position: BlocksCursor = { file: 0, hunk: 0, line: 0, segment: 0, runBytes: 0 }
  if (input.cursor) position = decodeCursor<BlocksCursor>(input.cursor, 'blocks')
  const budget = Math.max(1_024, Math.min(input.maxBytes, MAX_PAGE_BYTES))
  const blocks: BlockLine[] = []
  let bytes = 0
  let fileIndex = position.file
  let hunkIndex = position.hunk
  let lineIndex = position.line
  let segmentIndex = position.segment
  let runBytes = position.runBytes

  while (fileIndex < ordered.length) {
    const file = ordered[fileIndex]!
    if (hunkIndex >= file.hunks.length) {
      fileIndex += 1
      hunkIndex = 0
      lineIndex = 0
      segmentIndex = 0
      continue
    }
    const hunk = file.hunks[hunkIndex]!
    if (lineIndex >= hunk.lines.length) {
      hunkIndex += 1
      lineIndex = 0
      segmentIndex = 0
      continue
    }
    const line = hunk.lines[lineIndex]!
    if (line.kind !== 'add' || line.newLine === undefined) {
      lineIndex += 1
      segmentIndex = 0
      continue
    }
    const segments = segmentCount(line.text)
    if (segmentIndex >= segments) {
      lineIndex += 1
      segmentIndex = 0
      continue
    }
    const segment = segmentLine(line.text, segmentIndex)
    const cost = Buffer.byteLength(segment.text, 'utf8')
    if (blocks.length && bytes + cost > budget) break
    if (runBytes + cost > MAX_BLOCKS_BYTES_PER_RUN) break
    const entry: BlockLine = { path: file.path, newLine: line.newLine, text: segment.text }
    if (segment.segmented) entry.segmented = segment.segmented
    blocks.push(entry)
    bytes += cost
    runBytes += cost
    segmentIndex += 1
    if (segmentIndex >= segments) {
      lineIndex += 1
      segmentIndex = 0
    }
  }
  const eof = fileIndex >= ordered.length

  let remainingFiles = 0
  let remainingBytes = 0
  if (!eof) {
    remainingFiles = ordered.length - fileIndex
    for (let index = fileIndex; index < ordered.length; index += 1) {
      const file = ordered[index]!
      for (let hunkCursor = index === fileIndex ? hunkIndex : 0; hunkCursor < file.hunks.length; hunkCursor += 1) {
        const hunk = file.hunks[hunkCursor]!
        for (let lineCursor = hunkCursor === hunkIndex && index === fileIndex ? lineIndex : 0; lineCursor < hunk.lines.length; lineCursor += 1) {
          const line = hunk.lines[lineCursor]!
          if (line.kind === 'add') remainingBytes += Buffer.byteLength(line.text, 'utf8')
        }
      }
    }
    remainingBytes -= bytes
  }
  const runReset = !eof && runBytes >= MAX_BLOCKS_BYTES_PER_RUN
  return {
    blocks,
    ...(eof ? {} : { cursor: encodeCursor({ file: fileIndex, hunk: hunkIndex, line: lineIndex, segment: segmentIndex, runBytes: runReset ? 0 : runBytes } satisfies BlocksCursor) }),
    eof,
    remaining: { files: remainingFiles, bytes: Math.max(0, remainingBytes) },
    bytes,
  }
}

export interface LocalAssociationInput {
  sessionId: string
  turnId?: string
  path: string
  operation?: 'create' | 'modify' | 'delete' | 'move'
  mrRanges: Array<[number, number]>
  mrLines: number
  sessionBlock: { path: string; lineStart: number; lineEnd: number; scope: 'changed_lines' | 'post_image' }
  coverage: number
  sharedGrams: number
  mrGrams: number
  sessionGrams: number
  band: 'accepted' | 'weak'
}

export interface LocalAssociationSummary {
  sessions: number
  paths: number
  lines: number
  bands: { accepted: number; weak: number; rejected: number; ambiguous: number; tooShort: number }
  coverageHistogram: number[]
}

export const localRevision = (input: { headSha: string; changesDigest: string; thresholdSetId: string; associations: LocalAssociationInput[] }): string =>
  createHash('sha256').update(canonical({
    source: 'local_session',
    headSha: input.headSha,
    changesDigest: input.changesDigest,
    thresholdSetId: input.thresholdSetId,
    associations: input.associations
      .map(item => ({ sessionId: item.sessionId, path: item.path, mrRanges: item.mrRanges }))
      .sort((left, right) => left.path.localeCompare(right.path) || left.sessionId.localeCompare(right.sessionId)),
  })).digest('hex')

export const commitRevision = (headSha: string | null, changesDigest: string | null, evidenceDigest: string): string =>
  createHash('sha256').update(canonical({ source: 'commit', headSha, changesDigest, evidenceDigest })).digest('hex')

export const notMergedRevision = (headSha: string | null, changesDigest: string | null): string =>
  createHash('sha256').update(canonical({ source: 'commit', headSha, changesDigest, gate: 'not_merged' })).digest('hex')

export const evidenceDigestOf = (input: {
  claims: Array<{ path: string; sessionId: string; turnId: string; commitSha: string; evidenceQuality: string; adoptedRanges: Array<[number, number]>; stagedBlobSha: string | null }>
  observations: Array<{ commitSha: string; observationOutcome: string | null }>
  diffComplete: boolean
}): string => createHash('sha256').update(canonical({
  claims: input.claims.map(claim => ({
    path: claim.path,
    sessionId: claim.sessionId,
    turnId: claim.turnId,
    commitSha: claim.commitSha,
    evidenceQuality: claim.evidenceQuality,
    adoptedRanges: claim.adoptedRanges,
    stagedBlobSha: claim.stagedBlobSha,
  })).sort((left, right) => `${left.path}:${left.sessionId}:${left.commitSha}`.localeCompare(`${right.path}:${right.sessionId}:${right.commitSha}`)),
  observations: input.observations.map(observation => ({
    commitSha: observation.commitSha,
    observationOutcome: observation.observationOutcome,
  })).sort((left, right) => left.commitSha.localeCompare(right.commitSha)),
  diffComplete: input.diffComplete,
})).digest('hex')

export { ScmError, type ScmProvider }
