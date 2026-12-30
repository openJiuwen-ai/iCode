// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { gzipSync, gunzipSync } from 'node:zlib'
import { ScmBudgetExceeded, ScmError, type ScmConnectionConfig, type ScmRequestBudget } from '@icode-teams/plugin-sdk/host/scm'
import { ScmClient, parseUnifiedDiff } from '@icode-teams/plugin-sdk/node/scm'
import type { CodeAttributionStore } from './sql.js'
import { parsePullRequestUrl, type ScmRegistry } from './scm-registry.js'
import { addedRangesFromHunks, buildDiffPayload, type DiffPayload } from './attribution-diff.js'
import {
  MAX_ATTRIBUTION_FILES,
  MAX_ATTRIBUTION_LINES,
  MAX_PR_COMMITS,
  commitRevision,
  decideCommitAttribution,
  evidenceDigestOf,
  notMergedRevision,
  type AdoptionClaimRow,
  type AttributionReason,
  type CommitObservationRow,
  type PullRequestCommitRow,
  type PullRequestFileRow,
} from './attribution.js'

export interface AttributionLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface ObjectBodyIo {
  readObjectBytes(sha256: string, expectedSize?: number): Promise<Buffer>
  writeObjectBytes(bytes: Uint8Array, channel: string, userId: string): Promise<{ sha256: string; sizeBytes: number }>
}

const MAX_DIFF_PAYLOAD_BYTES = 32 * 1024 * 1024

class DiffPayloadTooLarge extends Error {
  constructor() {
    super(`scale_exceeded：diff 正文超过 ${MAX_DIFF_PAYLOAD_BYTES} 字节`)
  }
}

export interface AttributionDeps {
  store: CodeAttributionStore
  objects: ObjectBodyIo
  scm: ScmClient
  registry: ScmRegistry
  logger: AttributionLogger
  budget: { requests: number; durationMs: number; maxPages: number }
  signal?: AbortSignal
}

export interface FetchedPullRequest {
  repositoryKey: string
  number: number
  connection: ScmConnectionConfig
  headSha: string | null
  changesDigest: string | null
  diffObjectRef: string | null
  payload: DiffPayload | null
  requests: number
  reusedObject: boolean
}

export interface AttributionRunResult {
  outcome: 'stored' | 'duplicate' | 'undetermined'
  revision: string
  verdict: string
  totals: { totalAddedLines: number; attributedAddedLines: number; attributedFiles: number; totalFiles: number; bySource: Record<string, number> }
  sessions: Array<{ sessionId: string; lines: number; files: number }>
  reasons: AttributionReason[]
  coverageState: string
  lineCompleteness: string
  requests: number
  fetchReason: AttributionReason | null
}

export const attributionReasonOf = (error: unknown): AttributionReason => {
  if (error instanceof DiffPayloadTooLarge) return 'scale_exceeded'
  if (error instanceof ScmBudgetExceeded) return 'budget_exceeded'
  if (error instanceof ScmError) {
    switch (error.code) {
      case 'scm_unconfigured':
      case 'unsupported_provider':
      case 'unsupported_topology':
      case 'repository_unmapped':
      case 'ambiguous_connection':
      case 'authentication_failed':
      case 'rate_limited':
      case 'scm_unavailable':
      case 'scm_diff_unavailable':
      case 'pull_request_not_found':
      case 'pull_request_url_invalid':
        return error.code
      case 'scm_forbidden': return 'authentication_failed'
      case 'scm_request_invalid':
      case 'schema_incompatible':
      case 'commit_lookup_ref_required':
        return 'scm_request_invalid'
      default: return 'scm_unavailable'
    }
  }
  return 'scm_unavailable'
}

const reasonOf = attributionReasonOf

function makeBudget(deps: AttributionDeps, startedAt: number): ScmRequestBudget {
  return {
    requests: deps.budget.requests,
    deadlineMs: startedAt + deps.budget.durationMs,
    ...(deps.signal ? { signal: deps.signal } : {}),
  }
}

export async function fetchPullRequest(
  deps: AttributionDeps,
  input: { repositoryKey: string; number: number; callerId: string; refresh: boolean },
  budget: ScmRequestBudget = makeBudget(deps, Date.now()),
): Promise<FetchedPullRequest> {
  const startedAt = Date.now()
  const registration = await deps.store.repositoryByKey(input.repositoryKey)
  if (!registration) throw new ScmError('repository_unmapped', `没有 ${input.repositoryKey} 的仓库归属记录：先由客户端上报 repository.put`)
  const connection = deps.registry.byId(String(registration.connection_id))
  if (!connection) throw new ScmError('repository_unmapped', `仓库归属指向的连接 ${String(registration.connection_id)} 不在当前部署配置里`)
  const apiPath = String(registration.api_path)

  const existing = await deps.store.getPullRequest(input.repositoryKey, input.number)
  if (!input.refresh && existing && existing.fetch_state === 'complete' && existing.diff_state === 'complete' && existing.head_sha && existing.changes_digest) {
    const payload = await loadDiffPayload(deps, String(existing.diff_object_ref), Number(existing.diff_size))
    return {
      repositoryKey: input.repositoryKey,
      number: input.number,
      connection,
      headSha: String(existing.head_sha),
      changesDigest: String(existing.changes_digest),
      diffObjectRef: existing.diff_object_ref === null ? null : String(existing.diff_object_ref),
      payload,
      requests: 0,
      reusedObject: true,
    }
  }

  let repositoryId = String(existing?.external_id ?? '')
  if (!repositoryId || input.refresh) {
    const repository = await deps.scm.repository(connection, apiPath, budget)
    repositoryId = repository.externalId
  }
  const pull = await deps.scm.pullRequest(connection, repositoryId, apiPath, input.number, budget)
  const commits = await deps.scm.commits(connection, repositoryId, apiPath, input.number, budget)
  if (commits.length > MAX_PR_COMMITS) throw new ScmError('unsupported_topology', `MR 提交数 ${commits.length} 超过上限 ${MAX_PR_COMMITS}`)

  let payload: DiffPayload | null = null
  let diffState = 'unavailable'
  let diffReasons: AttributionReason[] = []
  let changedFiles: number | null = null
  let additions: number | null = null
  let deletions: number | null = null
  let binaryFiles = 0
  let diffObjectRef: string | null = null
  let diffSha: string | null = null
  let diffSize: number | null = null
  let changesDigest: string | null = null

  try {
    const changes = await deps.scm.changes(connection, repositoryId, apiPath, input.number, budget)
    const files = changes.files
    payload = buildDiffPayload(files)
    changesDigest = payload.changesDigest
    changedFiles = files.length
    additions = files.reduce((sum, file) => sum + addedRangesFromHunks(file.hunks).reduce((inner, [start, end]) => inner + (end - start + 1), 0), 0)
    deletions = files.reduce((sum, file) => sum + file.hunks.reduce((inner, hunk) => inner + hunk.lines.filter(line => line.kind === 'del').length, 0), 0)
    binaryFiles = files.filter(file => file.binary).length
    const json = JSON.stringify(payload)
    if (Buffer.byteLength(json, 'utf8') > MAX_DIFF_PAYLOAD_BYTES) throw new DiffPayloadTooLarge()
    const stored = await deps.objects.writeObjectBytes(gzipSync(json), 'diff-payload', input.callerId)
    diffObjectRef = stored.sha256
    diffSha = stored.sha256
    diffSize = stored.sizeBytes
    diffState = 'complete'
  } catch (error) {
    if (error instanceof DiffPayloadTooLarge) throw error
    diffReasons = [reasonOf(error)]
    deps.logger.warn('code-attribution.diff-unavailable', { repositoryKey: input.repositoryKey, number: input.number, reason: diffReasons[0] })
  }

  const previousDigest = existing?.changes_digest === null || existing?.changes_digest === undefined ? null : String(existing.changes_digest)
  const reuseObject = diffState === 'complete' && previousDigest !== null && previousDigest === changesDigest && existing?.diff_object_ref
  if (reuseObject) {
    diffObjectRef = String(existing!.diff_object_ref)
    diffSha = existing!.diff_sha256 === null ? null : String(existing!.diff_sha256)
    diffSize = existing!.diff_size === null ? null : Number(existing!.diff_size)
  }

  await deps.store.upsertPullRequest({
    repositoryKey: input.repositoryKey,
    pull: {
      number: pull.number,
      kind: pull.kind,
      externalId: repositoryId,
      title: pull.title,
      state: pull.state,
      authorExternalId: pull.authorExternalId,
      participantIds: pull.participantIds,
      baseRef: pull.baseRef,
      baseSha: pull.baseSha,
      headRef: pull.headRef,
      headSha: pull.headSha,
      mergeCommitSha: pull.mergeCommitSha,
      createdAt: pull.createdAt,
      updatedAt: pull.updatedAt,
      mergedAt: pull.mergedAt,
      closedAt: pull.closedAt,
      webUrl: pull.webUrl,
      changedFiles,
      additions,
      deletions,
      binaryFiles,
      excludedFiles: 0,
    },
    changesDigest,
    diffCompleteness: diffState === 'complete' ? 'complete' : 'partial',
    diffState,
    diffObjectRef,
    diffSha256: diffSha,
    diffSize,
    fetchState: 'complete',
    fetchError: diffReasons.length ? diffReasons.join(',') : null,
  })
  await deps.store.replacePullRequestCommits(input.repositoryKey, input.number, commits)
  if (payload) {
    await deps.store.replacePullRequestFiles(input.repositoryKey, input.number, payload.files.map(file => ({
      path: file.path,
      oldPath: file.oldPath,
      changeKind: file.changeKind,
      additions: addedRangesFromHunks(file.hunks).reduce((sum, [start, end]) => sum + (end - start + 1), 0),
      deletions: file.hunks.reduce((sum, hunk) => sum + hunk.lines.filter(line => line.kind === 'del').length, 0),
      headBlobSha: file.headBlobSha,
      addedRanges: addedRangesFromHunks(file.hunks),
      binary: file.binary,
      tooLarge: false,
      collapsed: false,
      diffAvailable: true,
    })))
  }

  const requests = deps.budget.requests - budget.requests
  await deps.store.recordScmFetch({
    connectionId: connection.id,
    repositoryKey: input.repositoryKey,
    number: input.number,
    durationMs: Date.now() - startedAt,
    requests,
    outcome: diffState === 'complete' ? 'ok' : 'partial',
    ...(diffReasons.length ? { errorCode: diffReasons[0]! } : {}),
    callerId: input.callerId,
    resource: 'pull_request',
  }).catch((error: unknown) => deps.logger.warn('code-attribution.scm.journal-failed', { reason: error instanceof Error ? error.message : String(error) }))

  if (!payload && existing?.diff_object_ref) {
    payload = await loadDiffPayload(deps, String(existing.diff_object_ref), existing.diff_size === null ? undefined : Number(existing.diff_size))
  }

  return {
    repositoryKey: input.repositoryKey,
    number: input.number,
    connection,
    headSha: pull.headSha ?? (existing?.head_sha === null || existing?.head_sha === undefined ? null : String(existing.head_sha)),
    changesDigest: changesDigest ?? previousDigest,
    diffObjectRef,
    payload,
    requests,
    reusedObject: Boolean(reuseObject),
  }
}

async function loadDiffPayload(deps: Pick<AttributionDeps, 'objects' | 'logger'>, sha: string | null | undefined, size?: number): Promise<DiffPayload | null> {
  if (!sha) return null
  let bytes: Buffer
  try {
    bytes = await deps.objects.readObjectBytes(sha, size)
  } catch (error) {
    deps.logger.warn('code-attribution.diff-read-failed', { sha256: sha, reason: error instanceof Error ? error.message : String(error) })
    throw new Error(`diff 正文对象不可读：${sha}`)
  }
  let raw: Buffer
  try {
    raw = gunzipSync(bytes, { maxOutputLength: MAX_DIFF_PAYLOAD_BYTES })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') throw new DiffPayloadTooLarge()
    throw error
  }
  const parsed = JSON.parse(raw.toString('utf8')) as DiffPayload
  if (parsed.payloadVersion !== 'diff-payload/1.0') throw new Error(`diff 正文对象版本不符：${parsed.payloadVersion}`)
  return parsed
}

export const loadDiffForRead = loadDiffPayload

export async function runCommitAttribution(
  deps: AttributionDeps,
  input: { repositoryKey: string; number: number; userId: string; refresh: boolean },
): Promise<AttributionRunResult> {
  const startedAt = Date.now()
  let reasons: AttributionReason[] = []
  let fetched: FetchedPullRequest | undefined
  const fetchBudget = makeBudget(deps, startedAt)
  try {
    fetched = await fetchPullRequest(deps, { repositoryKey: input.repositoryKey, number: input.number, callerId: input.userId, refresh: input.refresh }, fetchBudget)
  } catch (error) {
    reasons = [reasonOf(error)]
    deps.logger.warn('code-attribution.fetch-failed', { repositoryKey: input.repositoryKey, number: input.number, reason: reasons[0] })
  }
  const fetchRequests = deps.budget.requests - fetchBudget.requests
  const fetchReason: AttributionReason | null = reasons[0] ?? null

  const pr = fetchReason === 'scale_exceeded' ? undefined : await deps.store.getPullRequest(input.repositoryKey, input.number)
  if (!pr) {
    const revision = commitRevision(null, null, evidenceDigestOf({ claims: [], observations: [], diffComplete: false }))
    return {
      outcome: 'undetermined',
      revision,
      verdict: 'undetermined',
      totals: { totalAddedLines: 0, attributedAddedLines: 0, attributedFiles: 0, totalFiles: 0, bySource: { commit: 0, local_session: 0 } },
      sessions: [],
      reasons: reasons.length ? reasons : ['pull_request_not_found'],
      coverageState: 'none',
      lineCompleteness: 'unknown',
      requests: fetchRequests,
      fetchReason: fetchReason ?? 'pull_request_not_found',
    }
  }

  if (pr.merged_at === null || pr.merged_at === undefined) {
    const gatedReasons = [...new Set([...reasons, 'not_merged' as AttributionReason])]
    const revision = notMergedRevision(
      pr.head_sha === null || pr.head_sha === undefined ? null : String(pr.head_sha),
      pr.changes_digest === null || pr.changes_digest === undefined ? null : String(pr.changes_digest),
    )
    const written = await deps.store.recordNotMergedRun({
      repositoryKey: input.repositoryKey,
      number: input.number,
      revision,
      userId: input.userId,
      reasons: gatedReasons,
      requests: fetchRequests,
    })
    return {
      outcome: written.outcome === 'duplicate' ? 'duplicate' : 'stored',
      revision,
      verdict: 'undetermined',
      totals: { totalAddedLines: 0, attributedAddedLines: 0, attributedFiles: 0, totalFiles: 0, bySource: { commit: 0, local_session: 0 } },
      sessions: [],
      reasons: gatedReasons,
      coverageState: 'none',
      lineCompleteness: 'unknown',
      requests: fetchRequests,
      fetchReason,
    }
  }

  const commitRows = await deps.store.listPullRequestCommits(input.repositoryKey, input.number)
  const fileRows = await deps.store.listPullRequestFiles(input.repositoryKey, input.number)
  const identities = await deps.store.repositoryLocalIdentities(input.repositoryKey)
  const evidenceRead = await deps.store.currentEvidenceSnapshot()
  const commits: PullRequestCommitRow[] = commitRows.map(row => ({ sha: String(row.commit_sha), ordinal: Number(row.ordinal) }))
  const claimRows = await deps.store.adoptionClaims(identities, commits.map(commit => commit.sha))
  const observationRows = await deps.store.commitObservations(identities, commits.map(commit => commit.sha))

  const claims: AdoptionClaimRow[] = claimRows.map(row => ({
    path: String(row.path),
    sessionId: String(row.session_id),
    turnId: String(row.turn_id ?? ''),
    commitSha: String(row.commit_sha),
    operation: row.operation === null ? null : String(row.operation),
    matchKind: String(row.match_kind),
    evidenceQuality: String(row.evidence_quality),
    adoptedLines: Number(row.adopted_lines),
    diffAddedLines: row.diff_added_lines === null ? null : Number(row.diff_added_lines),
    adoptedRanges: toRanges(row.adopted_ranges),
    stagedBlobSha: row.staged_blob_sha === null ? null : String(row.staged_blob_sha),
  }))
  const observations: CommitObservationRow[] = observationRows.map(row => ({
    commitSha: String(row.commit_sha),
    observationOutcome: row.observation_outcome === null ? null : String(row.observation_outcome),
  }))
  const files: PullRequestFileRow[] = fileRows.map(row => ({
    path: String(row.path),
    changeKind: String(row.change_kind),
    additions: Number(row.additions),
    deletions: Number(row.deletions),
    addedRanges: toRanges(row.added_ranges),
    headBlobSha: row.head_blob_sha === null ? null : String(row.head_blob_sha),
    binary: Boolean(row.is_binary),
    tooLarge: Boolean(row.too_large),
    collapsed: Boolean(row.collapsed),
  }))

  const scaleReasons: AttributionReason[] = []
  if (files.length > MAX_ATTRIBUTION_FILES) scaleReasons.push('scale_exceeded')
  if (files.reduce((sum, file) => sum + file.additions, 0) > MAX_ATTRIBUTION_LINES) scaleReasons.push('scale_exceeded')
  if (commits.length > MAX_PR_COMMITS) scaleReasons.push('scale_exceeded')

  const headBlobShas = new Map<string, string>()
  const candidatePaths = [...new Set(claims.map(claim => claim.path))]
    .filter(path => fileRows.some(row => String(row.path) === path && row.head_blob_sha === null && !row.is_binary))
  const headBlobBudget = fetchBudget
  if (fetched?.connection && pr.head_sha && candidatePaths.length && !scaleReasons.length) {
    const repositoryId = String(pr.external_id ?? '')
    const apiPath = String((await deps.store.repositoryByKey(input.repositoryKey))?.api_path ?? '')
    for (const path of candidatePaths.slice(0, 8)) {
      if (headBlobBudget.requests <= 0 || Date.now() > headBlobBudget.deadlineMs) break
      try {
        const sha = await deps.scm.headBlobSha(fetched.connection, repositoryId, apiPath, String(pr.head_sha), path, headBlobBudget)
        if (sha) {
          headBlobShas.set(path, sha)
          await deps.store.updateFileHeadBlob(input.repositoryKey, input.number, path, sha)
        }
      } catch (error) {
        if (error instanceof ScmBudgetExceeded) break
        deps.logger.warn('code-attribution.head-blob-failed', { path, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  const totalRequests = deps.budget.requests - headBlobBudget.requests
  for (const row of fileRows) if (row.head_blob_sha !== null) headBlobShas.set(String(row.path), String(row.head_blob_sha))

  const diffComplete = String(pr.diff_state) === 'complete'
  const diffReasons: AttributionReason[] = diffComplete ? [] : (reasons.length ? reasons : ['scm_diff_unavailable'])

  const decision = decideCommitAttribution({
    headSha: pr.head_sha === null ? null : String(pr.head_sha),
    commits,
    files,
    claims,
    observations,
    headBlobShas,
    diffComplete,
    diffReasons,
    scaleReasons,
  })

  const revision = commitRevision(
    pr.head_sha === null ? null : String(pr.head_sha),
    pr.changes_digest === null ? null : String(pr.changes_digest),
    evidenceDigestOf({ claims, observations, diffComplete }),
  )
  const verdict = decision.verdict === 'caused' && (!diffComplete || scaleReasons.length) ? 'partially_caused' : decision.verdict
  const written = await deps.store.writeCommitJudgement({
    repositoryKey: input.repositoryKey,
    number: input.number,
    revision,
    userId: input.userId,
    evidenceReadAt: evidenceRead.at,
    evidenceSnapshot: evidenceRead.snapshot,
    evidenceIdentities: identities,
    decision: { ...decision, verdict, reasons: [...new Set([...decision.reasons, ...reasons])] },
    findings: decision.findings,
  })
  return {
    outcome: written.outcome === 'duplicate' ? 'duplicate' : 'stored',
    revision,
    verdict,
    totals: {
      totalAddedLines: decision.totalAddedLines,
      attributedAddedLines: decision.attributedAddedLines,
      attributedFiles: decision.attributedFiles,
      totalFiles: decision.totalFiles,
      bySource: { commit: decision.attributedAddedLines, local_session: 0 },
    },
    sessions: decision.sessions.map(entry => ({ sessionId: entry.sessionId, lines: entry.lines, files: entry.files })),
    reasons: [...new Set([...decision.reasons, ...reasons])],
    coverageState: decision.coverageState,
    lineCompleteness: decision.lineCompleteness,
    requests: totalRequests,
    fetchReason,
  }
}

function toRanges(value: unknown): Array<[number, number]> {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is [number, number] => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'number' && typeof entry[1] === 'number')
}

export async function locateByUrl(
  deps: AttributionDeps,
  input: { url: string; userId: string },
): Promise<{ repositoryKey: string; number: number; run: AttributionRunResult }> {
  const parsed = parsePullRequestUrl(input.url, deps.registry)
  const identities = await deps.store.repositoryLocalIdentities(parsed.repositoryKey)
  if (!identities.length) throw new ScmError('repository_unmapped', `本机没有 ${parsed.repositoryKey} 的仓库归属：请先在客户端登记该仓库`)
  const run = await runCommitAttribution(deps, { repositoryKey: parsed.repositoryKey, number: parsed.number, userId: input.userId, refresh: true })
  return { repositoryKey: parsed.repositoryKey, number: parsed.number, run }
}

export async function runAttributionFor(
  deps: AttributionDeps,
  input: { repositoryKey: string; number: number; userId: string; refresh: boolean },
): Promise<AttributionRunResult> {
  return await runCommitAttribution(deps, input)
}

export interface MergedDiscoveryOutcome {
  discovered: number
  examined: number
  computed: number
  skipped: Array<{ number: number; reason: string }>
  isolated: Array<{ number: number; reason: string }>
  considered: number[]
  truncated: boolean
  nextPage: string | null
}

const PERMANENT_PER_MR_REASONS: ReadonlySet<string> = new Set<string>([
  'pull_request_not_found', 'unsupported_topology', 'scm_request_invalid',
])

const ISOLATED_RETRY_MS = 7 * 86_400_000
const MAX_TRANSIENT_ATTEMPTS = 3

const isolatedRetryDue = (updatedAt: string | null, row: { seenUpdatedAt: Date | null; lastAttemptAt: Date }, now: number): boolean => {
  if (updatedAt !== null && (row.seenUpdatedAt === null || Date.parse(updatedAt) > row.seenUpdatedAt.getTime())) return true
  return now - row.lastAttemptAt.getTime() >= ISOLATED_RETRY_MS
}

const parkedSkip = (row: { reason: string; attempts: number }): boolean =>
  PERMANENT_PER_MR_REASONS.has(row.reason) || row.attempts >= MAX_TRANSIENT_ATTEMPTS

interface IsolatedRow {
  number: number
  reason: string
  attempts: number
  seenUpdatedAt: Date | null
  lastAttemptAt: Date
}

async function retryParkedIsolated(
  deps: AttributionDeps,
  input: { repositoryKey: string; userId: string; budget: ScmRequestBudget; wallDeadlineMs: number; considered: ReadonlySet<number> },
  rows: IsolatedRow[],
  now: number,
  outcome: MergedDiscoveryOutcome,
): Promise<void> {
  for (const row of rows) {
    if (input.considered.has(row.number) || !parkedSkip(row) || !isolatedRetryDue(null, row, now)) continue
    if (Date.now() > input.wallDeadlineMs || input.budget.requests <= 0) return
    const existing = await deps.store.getPullRequest(input.repositoryKey, row.number)
    const runDeps: AttributionDeps = {
      ...deps,
      budget: { requests: Math.min(deps.budget.requests, input.budget.requests), durationMs: deps.budget.durationMs, maxPages: deps.budget.maxPages },
    }
    outcome.considered.push(row.number)
    try {
      const result = await runAttributionFor(runDeps, {
        repositoryKey: input.repositoryKey,
        number: row.number,
        userId: input.userId,
        refresh: existing !== undefined,
      })
      input.budget.requests -= result.requests
      outcome.examined += 1
      if (result.outcome === 'stored') outcome.computed += 1
      if (result.fetchReason === null) {
        if (existing === undefined && result.outcome !== 'undetermined') outcome.discovered += 1
        await deps.store.clearScanSkip({ repositoryKey: input.repositoryKey, number: row.number })
      } else {
        await deps.store.recordScanSkip({
          repositoryKey: input.repositoryKey,
          number: row.number,
          reason: row.reason,
          seenUpdatedAt: row.seenUpdatedAt,
        })
        outcome.isolated.push({ number: row.number, reason: result.fetchReason })
      }
    } catch (error) {
      input.budget.requests = 0
      outcome.isolated.push({ number: row.number, reason: error instanceof ScmError ? error.code : 'scm_unavailable' })
      deps.logger.warn('code-attribution.isolated-retry-failed', {
        repositoryKey: input.repositoryKey,
        number: row.number,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

export async function discoverAndJudgeMergedPullRequests(
  deps: AttributionDeps,
  input: {
    repositoryKey: string
    connection: ScmConnectionConfig
    apiPath: string
    updatedAfter: Date
    userId: string
    budget: ScmRequestBudget
    wallDeadlineMs: number
    page?: string
  },
): Promise<MergedDiscoveryOutcome> {
  const outcome: MergedDiscoveryOutcome = {
    discovered: 0,
    examined: 0,
    computed: 0,
    skipped: [],
    isolated: [],
    considered: [],
    truncated: false,
    nextPage: null,
  }
  let repositoryId = ''
  if (deps.registry.strategyFor(input.connection)?.requiresRepositoryLookup) {
    const repository = await deps.scm.repository(input.connection, input.apiPath, input.budget)
    repositoryId = repository.externalId
  }
  const listing = await deps.scm.listPullRequests(
    input.connection,
    repositoryId,
    input.apiPath,
    { updatedAfter: input.updatedAfter, ...(input.page === undefined ? {} : { page: input.page }) },
    input.budget,
  )
  outcome.truncated = listing.truncated
  outcome.nextPage = listing.nextPage
  const isolatedRows = new Map((await deps.store.scanSkips({ repositoryKey: input.repositoryKey })).map(row => [row.number, row]))
  const now = Date.now()
  for (const item of listing.items) {
    if (item.mergedAt === null) continue
    outcome.considered.push(item.number)
    const existing = await deps.store.getPullRequest(input.repositoryKey, item.number)
    const storedUpdatedAt = existing?.updated_at
    const fresh = existing !== undefined && existing.fetch_state === 'complete' && existing.diff_state === 'complete'
      && storedUpdatedAt instanceof Date && item.updatedAt !== null
      && storedUpdatedAt.getTime() >= Date.parse(item.updatedAt)
    if (fresh) continue
    const isolated = isolatedRows.get(item.number)
    if (isolated !== undefined && parkedSkip(isolated) && !isolatedRetryDue(item.updatedAt, isolated, now)) {
      outcome.isolated.push({ number: item.number, reason: isolated.reason })
      continue
    }
    outcome.examined += 1
    if (Date.now() > input.wallDeadlineMs || input.budget.requests <= 0) {
      outcome.skipped.push({ number: item.number, reason: 'budget_exceeded' })
      continue
    }
    const runDeps: AttributionDeps = {
      ...deps,
      budget: { requests: Math.min(deps.budget.requests, input.budget.requests), durationMs: deps.budget.durationMs, maxPages: deps.budget.maxPages },
    }
    try {
      const result = await runAttributionFor(runDeps, {
        repositoryKey: input.repositoryKey,
        number: item.number,
        userId: input.userId,
        refresh: existing !== undefined,
      })
      input.budget.requests -= result.requests
      if (result.outcome === 'stored') outcome.computed += 1
      if (result.fetchReason === null) {
        if (existing === undefined && result.outcome !== 'undetermined') outcome.discovered += 1
        if (isolated !== undefined) await deps.store.clearScanSkip({ repositoryKey: input.repositoryKey, number: item.number })
      } else {
        const keepReason = isolated !== undefined && parkedSkip(isolated) && !PERMANENT_PER_MR_REASONS.has(result.fetchReason)
          ? isolated.reason
          : result.fetchReason
        const { attempts } = await deps.store.recordScanSkip({
          repositoryKey: input.repositoryKey,
          number: item.number,
          reason: keepReason,
          seenUpdatedAt: item.updatedAt === null ? null : new Date(item.updatedAt),
        })
        if (parkedSkip({ reason: keepReason, attempts })) {
          outcome.isolated.push({ number: item.number, reason: result.fetchReason })
        } else {
          outcome.skipped.push({ number: item.number, reason: result.fetchReason })
        }
      }
    } catch (error) {
      input.budget.requests = 0
      outcome.skipped.push({ number: item.number, reason: error instanceof ScmError ? error.code : 'scm_unavailable' })
    }
  }
  await retryParkedIsolated(deps, {
    repositoryKey: input.repositoryKey,
    userId: input.userId,
    budget: input.budget,
    wallDeadlineMs: input.wallDeadlineMs,
    considered: new Set(outcome.considered),
  }, [...isolatedRows.values()], now, outcome)
  return outcome
}

export { parseUnifiedDiff }
