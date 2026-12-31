// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export { normalizeRemote, type RemoteIdentity } from '@icode-teams/plugin-sdk/host/scm'

export type AuthorNoteFormat = 'github' | 'codehub'
export type AttributionMode = 'teams' | 'git-ai'
export type AuthState = 'ready' | 'required' | 'plugin-missing' | 'not-configured'
export type ServerState = 'unchecked' | 'ready' | 'unavailable' | 'plugin-missing'
export type StorageState = 'ok' | 'corrupt'
export type HookEntryState = 'installed' | 'missing' | 'drifted' | 'conflict' | 'disabled' | 'unregistered' | 'stale'
export type HookState = 'installed' | 'missing' | 'drifted' | 'disabled' | 'unconfigured' | 'unwritable' | 'unsupported'
export type HookBindingReasonCode = 'repository-undeclared' | 'repository-vanished' | 'binding-changed' | 'provider-unavailable'
export type HookBindingState = 'healthy' | 'undeclared' | 'vanished' | 'unsupported' | 'unknown'

export interface AttributionHookEntryReport {
  id: string
  registrationId: string
  nativeId: string
  tool: 'git'
  kind: 'post-commit'
  label: string
  repository?: string
  target?: string
  state: HookEntryState
  status: HookEntryState
  enabled?: boolean
  detail?: string
  reasonCode?: HookBindingReasonCode
  revision?: string
}

export interface AttributionHookRepositoryReport {
  root: string
  declared: boolean
  binding?: { state: HookBindingState; reason?: string }
}

export interface AttributionHookInspection {
  state: 'healthy' | 'attention' | 'disabled' | 'unavailable'
  mode: AttributionMode
  consentEnabled: boolean
  detail?: string
  entries: AttributionHookEntryReport[]
  registrations: AttributionHookEntryReport[]
  repositories: AttributionHookRepositoryReport[]
}

export interface HookExecutionRow {
  id: string
  registrationId: string
  event: string
  state: 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled'
  startedAt: string
  endedAt?: string
  detail?: string
}

export interface HookExecutionsResult {
  executions: HookExecutionRow[]
  total: number
}

export type GitAiInstallerPlatform = 'win32' | 'darwin' | 'linux'

export interface GitAiInstallerConfig {
  profile: 'external' | 'internal'
  available: boolean
  scriptUrl?: string
  detail?: string
}

export interface GitAiHookInspection {
  state: 'installed' | 'attention' | 'unavailable' | 'unconfigured'
  detail?: string
  target?: string
  entries: Array<{
    registrationId: string
    label: string
    state: HookEntryState
    detail?: string
  }>
}

export interface GitAiInspection {
  state: 'installed' | 'missing'
  detail?: string
  executable?: string
  version?: string
  install: GitAiInstallerConfig
  hooks: GitAiHookInspection
}

export interface GitAiInstallResult {
  installed: boolean
  detail?: string
  executable?: string
  version?: string
  inspection: GitAiInspection
}

export interface GitAiHookResult {
  inspection: GitAiInspection
  changed: number
}

export interface GitAiUninstallResult {
  removed: boolean
  detail?: string
}

export interface AdoptionStatus {
  state: 'ready' | 'unavailable' | 'disabled'
  detail?: string
  candidates: number
  matchedFiles: number
  adoptedLines: number
  unmatchedStagedFiles: number
  deferred: number
  lastMatchAt?: string
}

export interface AdoptionRow {
  repositoryIdentity: string
  commitSha: string
  path: string
  sessionId: string
  turnId?: string
  match: string
  evidenceQuality: string
  adoptedLines: number
  diffAddedLines?: number
  observedAt: string
}

export interface AdoptionPage {
  items: AdoptionRow[]
  nextCursor?: string
}

export interface IndexStatus {
  entryCount: number
  entryBudget: number
  evictedSessions: number
  evictedEntries: number
  overBudget: boolean
  indexedSessions: number
  pendingSessions: number
  failedSessions: number
  excludedSessions: number
  sizeBytes: number
}

export interface AttributionConfig {
  attributionMode: AttributionMode
  authorNote?: AuthorNoteFormat
  sessionsRoot?: string
  icodeConfigRoot?: string
}

export interface AttributionConfigResult {
  config: AttributionConfig
  gitAiUninstall?: GitAiUninstallResult
}

export interface AttributionStatusProjection {
  auth: AuthState
  server: ServerState
  serverCheckedAt?: string
  storage: StorageState
  consentEnabled: boolean
  attributionMode: AttributionMode
  authorNote?: AuthorNoteFormat
  adoption: AdoptionStatus
  index?: IndexStatus
  repositories: number
  lastError?: string
}

export type AttributionVerdict = 'caused' | 'partially_caused' | 'not_caused' | 'undetermined'
export type AttributionSource = 'commit' | 'local_session'
export type EvidenceLevel = 'line_exact' | 'line_derived' | 'file_only'
export type EvidenceQuality = 'exact' | 'derived'
export type AttributionAlignment = 'head_commit' | 'sole_modifier' | 'content_identity' | 'none' | 'local_block'
export type CoverageState = 'complete' | 'partial' | 'none'
export type LineCompleteness = 'complete' | 'partial' | 'unknown'
export type ActorState = 'matched' | 'conflict' | 'unresolved'
export type SupersededReason = 'commit_available' | 'newer_same_source'

export interface SimilarityPolicyView {
  state: 'calibrated' | 'uncalibrated'
  algorithmVersion: number
  thresholdSetId?: string
  minMrGrams?: number
  minSharedGrams?: number
  coverageAccept?: number
  coverageAcceptPostImage?: number
  coverageWeak?: number
  uniqueMargin?: number
  maxCandidateSessions?: number
  windowDays?: number
}

export interface LocalJudgementPrecondition {
  hasCommitClaim: boolean
  verdict: AttributionVerdict
  coverageState: CoverageState
  eligible: boolean
}

export interface AttributionRunView {
  verdict: AttributionVerdict
  attributedAddedLines: number
  totalAddedLines: number
  bySource: { commit?: number; local_session?: number }
  sourceOfTruth: 'commit' | 'local_session' | 'mixed'
  coverageState: CoverageState
  lineCompleteness: LineCompleteness
  actorState: ActorState
  reasons: string[]
  supersededReason?: SupersededReason
}

export interface AttributionFileView {
  path: string
  changeKind: string
  additions: number
  deletions: number
  binary: boolean
  addedRanges: Array<[number, number]>
  attributedLines: number
}

export interface AttributionSessionView {
  sessionId: string
  source: AttributionSource
  lines: number
  files: number
  title?: string
}

export interface AttributionPullRequestView {
  repositoryKey: string
  number: number
  title?: string
  state?: string
  webUrl?: string
  headRef?: string
  baseRef?: string
  headSha?: string
  changesDigest?: string
  updatedAt?: string
  changedFiles?: number
  diffState: string
}

export interface AttributionListItem {
  repositoryKey: string
  number: number
  verdict: AttributionVerdict
  attributedAddedLines: number
  totalAddedLines: number
  bySource: { commit?: number; local_session?: number }
  sourceOfTruth: 'commit' | 'local_session' | 'mixed'
  lineCompleteness: LineCompleteness
  coverageState: CoverageState
  reasons: string[]
  title?: string
  webUrl?: string
  headRef?: string
  baseRef?: string
  headSha?: string
  updatedAt?: string
  sessionCount: number
  attributedFiles: number
  totalFiles: number
  excludedFiles: number
  hasCommitClaim: boolean
}

export interface AttributionListResult {
  items: AttributionListItem[]
  nextCursor?: string
  repositoryAuthority: string[]
}

export interface AttributionRefreshResult extends AttributionListResult {
  sweep: {
    discovered: number
    examined: number
    computed: number
    remaining: number
    skipped: Array<{ number: number; reason: string }>
  }
}

export interface AttributionDetailResult {
  pullRequest: AttributionPullRequestView
  run: AttributionRunView
  files: AttributionFileView[]
  sessions: { mine: AttributionSessionView[]; others: { declarations: number; lines: number } }
  similarityPolicy: SimilarityPolicyView
  precondition: LocalJudgementPrecondition
  candidateLocalIdentities: string[]
  reasons?: string[]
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
  source: AttributionSource
  evidenceLevel: EvidenceLevel
  alignment: AttributionAlignment
  localSimilarity?: { coverage: number; thresholdSetId: string }
}

export interface DiffPageResult {
  path: string
  changeKind: string
  mode: 'full' | 'added'
  hunks: DiffHunkView[]
  claims: ClaimView[]
  cursor?: string
  eof: boolean
}

export interface BlockLineView {
  path: string
  newLine: number
  text: string
  segmented?: { index: number; count: number; chars: number }
}

export interface BlocksPageResult {
  blocks: BlockLineView[]
  cursor?: string
  eof: boolean
  remaining: { files: number; bytes: number }
  bytes: number
}

export type AssociateOutcome =
  | { outcome: 'associated'; repositoryKey: string; number: number; sessions: number; lines: number; verdict: AttributionVerdict; superseded: number }
  | {
    outcome: 'cancelled'; repositoryKey: string; number: number; reason: string
    candidates: number
    screened: number
    bands?: { accepted: number; weak: number; rejected: number; ambiguous: number; tooShort: number }
    failures?: Array<{ sessionId: string; path: string; reason: string }>
  }
  | { outcome: 'blocked'; reason: string; detail: string }
  | { outcome: 'interrupted'; repositoryKey: string; number: number; cursor: string; remaining: { files: number; bytes: number } }

export interface CalibrationResult {
  outcome: 'reported' | 'nothing-to-do'
  samples: number
  state: string
  contributors: number
  thresholdSetId?: string
}

export interface AttributionStatsRow {
  bucket: string
  mrs: number
  caused: number
  partiallyCaused: number
  notCaused: number
  undetermined: number
  attributedLines: number
  totalLines: number
  commitLines: number
  localLines: number
  localMrs: number
  supersededByCommit: number
}

export interface AttributionStatsPage {
  from: string
  to: string
  items: AttributionStatsRow[]
}

export type CodeAttributionCommand =
  | { action: 'status'; refresh?: boolean }
  | { action: 'config.get' }
  | { action: 'config.set'; attributionMode?: AttributionMode | null; authorNote?: AuthorNoteFormat | 'off' | null; uninstallGitAi?: boolean; sessionsRoot?: string | null; icodeConfigRoot?: string | null }
  | { action: 'gitAi.inspect'; refresh?: boolean }
  | { action: 'gitAi.install' }
  | { action: 'gitAi.hooks.install' }
  | { action: 'gitAi.hooks.remove' }
  | { action: 'hooks.inspect'; refresh?: boolean }
  | { action: 'hooks.install'; repository?: string }
  | { action: 'hooks.remove'; repository?: string }
  | { action: 'hooks.executions'; limit?: number }
  | { action: 'report.adoptions'; repositoryIdentity?: string; commitSha?: string; sessionId?: string; pageCursor?: string; limit?: number }
  | { action: 'attribution.stats'; from: string; to: string }
  | { action: 'attribution.list'; repositoryKey?: string; verdict?: AttributionVerdict; source?: AttributionSource; from?: string; to?: string; pageCursor?: string; limit?: number }
  | { action: 'attribution.refresh'; repositoryKey?: string; verdict?: AttributionVerdict; source?: AttributionSource; from?: string; to?: string; limit?: number; budgetMs?: number; windowDays?: number }
  | { action: 'attribution.get'; repositoryKey: string; number: number }
  | { action: 'attribution.diff'; repositoryKey: string; number: number; path: string; mode: 'full' | 'added'; cursor?: string; maxBytes?: number }
  | { action: 'attribution.locate'; url: string }
  | { action: 'attribution.commit'; repository: string; sha: string }
  | { action: 'attribution.associate'; url: string; budgetMs?: number; cursor?: string }
  | { action: 'attribution.calibrate'; limit?: number; budgetMs?: number }

export const MAX_PAGE_LIMIT = 200
export const MAX_FLUSH_BUDGET_MS = 20_000
export const MAX_PATH_LENGTH = 1024
export const MAX_HOOK_REPOSITORIES = 50
export const STARTUP_HOOKS_ENSURE_DELAY_MS = 10_000
export const MAX_OBJECT_BYTES = 256 * 1024 * 1024
export const TICKET_TTL_SECONDS = 300
export const PENDING_TTL_SECONDS = 600

function invalid(message: string): never {
  throw new Error(`invalid code-attribution command: ${message}`)
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('command must be an object')
  return value as Record<string, unknown>
}

function optionalLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) invalid(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`)
  return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid(`${field} must be a boolean`)
  return value
}

function optionalCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value || value.length > 512) invalid('pageCursor must be a non-empty string of at most 512 characters')
  return value
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid(`${field} must be a non-empty string of at most ${max} characters`)
  return value
}

function optionalPath(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PATH_LENGTH) invalid(`${field} must be null or a non-empty path of at most ${MAX_PATH_LENGTH} characters`)
  return value
}

const COMMIT_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const REPOSITORY_KEY = /^[a-z0-9][a-z0-9._/-]{0,255}$/

function commitShaText(value: unknown): string {
  if (typeof value !== 'string' || !COMMIT_SHA.test(value)) invalid('sha must be a 40 or 64 hex character commit sha')
  return value
}

function repositoryKeyText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !REPOSITORY_KEY.test(value)) invalid(`${field} must be a lowercase repository key`)
  return value
}

function pullNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100_000_000) invalid('number must be a positive integer')
  return value
}

function attributionVerdict(value: unknown): AttributionVerdict {
  if (value !== 'caused' && value !== 'partially_caused' && value !== 'not_caused' && value !== 'undetermined') invalid('verdict must be a known attribution verdict')
  return value
}

function attributionSource(value: unknown): AttributionSource {
  if (value !== 'commit' && value !== 'local_session') invalid('source must be commit or local_session')
  return value
}

function pullRequestUrl(value: unknown): string {
  const text = requiredText(value, 'url', 2048)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    invalid('url must be an absolute URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') invalid('url must use http or https')
  const segments = url.pathname.split('/').filter(Boolean)
  const marker = segments.findIndex(segment => segment === 'pull' || segment === 'pulls' || segment === 'merge_requests')
  if (marker < 2 || marker !== segments.length - 2) invalid('url must look like host/<repo path>/{pull|pulls|merge_requests}/<number>')
  if (!/^[1-9]\d*$/.test(segments[segments.length - 1] ?? '')) invalid('url must end with a positive pull request number')
  return text
}

export function checkedCommand(value: unknown): CodeAttributionCommand {
  const command = object(value)
  const action = command.action
  switch (action) {
    case 'status': {
      const refresh = optionalBoolean(command.refresh, 'refresh')
      return refresh === true ? { action, refresh } : { action }
    }
    case 'config.get':
    case 'gitAi.install':
    case 'gitAi.hooks.install':
    case 'gitAi.hooks.remove':
      return { action }
    case 'hooks.inspect': {
      const refresh = optionalBoolean(command.refresh, 'refresh')
      return refresh === true ? { action, refresh } : { action }
    }
    case 'hooks.install':
    case 'hooks.remove': {
      const repository = command.repository === undefined ? undefined : requiredText(command.repository, 'repository', MAX_PATH_LENGTH)
      return repository === undefined ? { action } : { action, repository }
    }
    case 'hooks.executions': {
      const limit = optionalLimit(command.limit)
      return limit === undefined ? { action } : { action, limit }
    }
    case 'gitAi.inspect': {
      const refresh = optionalBoolean(command.refresh, 'refresh')
      return refresh === true ? { action, refresh } : { action }
    }
    case 'config.set': {
      const authorNote = command.authorNote
      if (authorNote !== undefined && authorNote !== null && authorNote !== 'off' && authorNote !== 'github' && authorNote !== 'codehub') {
        invalid('authorNote must be off, github or codehub')
      }
      const attributionMode = command.attributionMode
      if (attributionMode !== undefined && attributionMode !== null && attributionMode !== 'teams' && attributionMode !== 'git-ai') {
        invalid('attributionMode must be teams or git-ai')
      }
      if (command.uninstallGitAi !== undefined && (typeof command.uninstallGitAi !== 'boolean' || attributionMode !== 'teams')) {
        invalid('uninstallGitAi requires attributionMode teams and a boolean')
      }
      const sessionsRoot = optionalPath(command.sessionsRoot, 'sessionsRoot')
      const icodeConfigRoot = optionalPath(command.icodeConfigRoot, 'icodeConfigRoot')
      return {
        action,
        ...(command.uninstallGitAi === true ? { uninstallGitAi: true } : {}),
        ...(authorNote === undefined ? {} : { authorNote: authorNote as AuthorNoteFormat | 'off' | null }),
        ...(attributionMode === undefined ? {} : { attributionMode: attributionMode as AttributionMode | null }),
        ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
        ...(icodeConfigRoot === undefined ? {} : { icodeConfigRoot }),
      }
    }
    case 'report.adoptions': {
      const pageCursor = optionalCursor(command.pageCursor)
      const limit = optionalLimit(command.limit)
      const repositoryIdentity = command.repositoryIdentity === undefined ? undefined : requiredText(command.repositoryIdentity, 'repositoryIdentity', 128)
      const commitSha = command.commitSha === undefined ? undefined : requiredText(command.commitSha, 'commitSha', 128)
      const sessionId = command.sessionId === undefined ? undefined : requiredText(command.sessionId, 'sessionId', 128)
      return {
        action,
        ...(pageCursor === undefined ? {} : { pageCursor }),
        ...(limit === undefined ? {} : { limit }),
        ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
        ...(commitSha === undefined ? {} : { commitSha }),
        ...(sessionId === undefined ? {} : { sessionId }),
      }
    }
    case 'attribution.stats':
      return { action, from: requiredText(command.from, 'from', 64), to: requiredText(command.to, 'to', 64) }
    case 'attribution.list': {
      const pageCursor = optionalCursor(command.pageCursor)
      const limit = optionalLimit(command.limit)
      const repositoryKey = command.repositoryKey === undefined ? undefined : repositoryKeyText(command.repositoryKey, 'repositoryKey')
      const verdict = command.verdict === undefined ? undefined : attributionVerdict(command.verdict)
      const source = command.source === undefined ? undefined : attributionSource(command.source)
      const from = command.from === undefined ? undefined : requiredText(command.from, 'from', 64)
      const to = command.to === undefined ? undefined : requiredText(command.to, 'to', 64)
      return {
        action,
        ...(pageCursor === undefined ? {} : { pageCursor }),
        ...(limit === undefined ? {} : { limit }),
        ...(repositoryKey === undefined ? {} : { repositoryKey }),
        ...(verdict === undefined ? {} : { verdict }),
        ...(source === undefined ? {} : { source }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      }
    }
    case 'attribution.get':
      return { action, repositoryKey: repositoryKeyText(command.repositoryKey, 'repositoryKey'), number: pullNumber(command.number) }
    case 'attribution.commit':
      return { action, repository: requiredText(command.repository, 'repository', 1024), sha: commitShaText(command.sha) }
    case 'attribution.refresh': {
      const limit = optionalLimit(command.limit)
      const budgetMs = command.budgetMs
      if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_FLUSH_BUDGET_MS)) invalid(`budgetMs must be an integer between 1 and ${MAX_FLUSH_BUDGET_MS}`)
      const windowDays = command.windowDays
      if (windowDays !== undefined && (typeof windowDays !== 'number' || !Number.isInteger(windowDays) || windowDays < 1 || windowDays > 365)) invalid('windowDays must be an integer between 1 and 365')
      const repositoryKey = command.repositoryKey === undefined ? undefined : repositoryKeyText(command.repositoryKey, 'repositoryKey')
      const verdict = command.verdict === undefined ? undefined : attributionVerdict(command.verdict)
      const source = command.source === undefined ? undefined : attributionSource(command.source)
      const from = command.from === undefined ? undefined : requiredText(command.from, 'from', 64)
      const to = command.to === undefined ? undefined : requiredText(command.to, 'to', 64)
      return {
        action,
        ...(repositoryKey === undefined ? {} : { repositoryKey }),
        ...(verdict === undefined ? {} : { verdict }),
        ...(source === undefined ? {} : { source }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(limit === undefined ? {} : { limit }),
        ...(budgetMs === undefined ? {} : { budgetMs: budgetMs as number }),
        ...(windowDays === undefined ? {} : { windowDays: windowDays as number }),
      }
    }
    case 'attribution.diff': {
      const mode = command.mode
      if (mode !== 'full' && mode !== 'added') invalid('mode must be full or added')
      const cursor = optionalCursor(command.cursor)
      const maxBytes = command.maxBytes
      if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 4096 || maxBytes > 256 * 1024)) invalid('maxBytes must be an integer between 4096 and 262144')
      return {
        action,
        repositoryKey: repositoryKeyText(command.repositoryKey, 'repositoryKey'),
        number: pullNumber(command.number),
        path: requiredText(command.path, 'path', MAX_PATH_LENGTH),
        mode,
        ...(cursor === undefined ? {} : { cursor }),
        ...(maxBytes === undefined ? {} : { maxBytes: maxBytes as number }),
      }
    }
    case 'attribution.locate':
      return { action, url: pullRequestUrl(command.url) }
    case 'attribution.associate': {
      const budgetMs = command.budgetMs
      if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_FLUSH_BUDGET_MS)) invalid(`budgetMs must be an integer between 1 and ${MAX_FLUSH_BUDGET_MS}`)
      const cursor = optionalCursor(command.cursor)
      return { action, url: pullRequestUrl(command.url), ...(budgetMs === undefined ? {} : { budgetMs: budgetMs as number }), ...(cursor === undefined ? {} : { cursor }) }
    }
    case 'attribution.calibrate': {
      const limit = optionalLimit(command.limit)
      const budgetMs = command.budgetMs
      if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_FLUSH_BUDGET_MS)) invalid(`budgetMs must be an integer between 1 and ${MAX_FLUSH_BUDGET_MS}`)
      return { action, ...(limit === undefined ? {} : { limit }), ...(budgetMs === undefined ? {} : { budgetMs: budgetMs as number }) }
    }
    default:
      return invalid(`unknown action ${typeof action === 'string' ? action : typeof action}`)
  }
}
