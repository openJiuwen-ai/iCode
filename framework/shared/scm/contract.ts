// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.


export interface RemoteIdentity {
  host: string
  path: string
  urlKind: 'https' | 'ssh'
}

export function normalizeRemote(remote: string): RemoteIdentity | undefined {
  const value = remote.trim()
  if (!value) return undefined
  const scp = /^(?<user>[^@/]+)@(?<host>[^:/]+):(?<path>.+)$/.exec(value)
  if (scp?.groups && !value.includes('://')) return remoteIdentityFrom(scp.groups.host, scp.groups.path, 'ssh')
  if (!value.includes('://')) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    // fallback-reviewed: remote-unparseable
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'ssh:') return undefined
  return remoteIdentityFrom(url.hostname, url.pathname, url.protocol === 'ssh:' ? 'ssh' : 'https')
}

function remoteIdentityFrom(host: string, rawPath: string, urlKind: 'https' | 'ssh'): RemoteIdentity | undefined {
  const path = rawPath.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  const normalizedHost = host.toLowerCase().replace(/\.$/, '')
  if (!normalizedHost || !path) return undefined
  const segments = path.split('/')
  if (segments.length < 2 || segments.some(segment => !segment || segment === '.' || segment === '..')) return undefined
  return { host: normalizedHost, path, urlKind }
}


export type ScmProvider = 'codehub' | 'github' | 'gitcode'

export interface ScmConnectionConfig {
  id: string
  provider: ScmProvider
  apiUrl: string
  token: string
  repositoryHosts: string[]
  requestsPerSecond: number
  syncWindowDays: number
}


export type ScmErrorCode =
  | 'scm_unconfigured'
  | 'unsupported_provider'
  | 'authentication_failed'
  | 'scm_forbidden'
  | 'rate_limited'
  | 'scm_request_invalid'
  | 'scm_unavailable'
  | 'schema_incompatible'
  | 'scm_diff_unavailable'
  | 'commit_lookup_ref_required'
  | 'pull_request_not_found'
  | 'unsupported_topology'
  | 'repository_unmapped'
  | 'ambiguous_connection'
  | 'pull_request_url_invalid'
  | 'scm_config_unsupported'

export class ScmError extends Error {
  readonly code: ScmErrorCode
  readonly httpStatus?: number
  readonly retryAfterMs?: number

  constructor(code: ScmErrorCode, message: string, httpStatus?: number, retryAfterMs?: number) {
    super(message)
    this.name = 'ScmError'
    this.code = code
    if (httpStatus !== undefined) this.httpStatus = httpStatus
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs
  }
}


export interface ScmRequestBudget {
  requests: number
  deadlineMs: number
  signal?: AbortSignal
}

export class ScmBudgetExceeded extends Error {
  constructor(message = '代码仓取数预算用尽') {
    super(message)
    this.name = 'ScmBudgetExceeded'
  }
}

export interface ScmCallContext {
  get(path: string, options?: { accept?: string; maxBytes?: number }): Promise<Response>
  json(path: string, options?: { accept?: string; maxBytes?: number }): Promise<unknown>
}

export interface ScmWriteCallContext extends ScmCallContext {
  post(path: string, body: unknown): Promise<unknown>
}


export interface DiffLine {
  kind: 'context' | 'add' | 'del'
  oldLine?: number
  newLine?: number
  text: string
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export type ChangeKind = 'create' | 'modify' | 'delete' | 'rename' | 'unknown'

export interface DiffFile {
  path: string
  oldPath: string | null
  changeKind: ChangeKind
  binary: boolean
  headBlobSha: string | null
  hunks: DiffHunk[]
  patchDigest: string
}

export interface ScmPullRequest {
  number: number
  title: string | null
  state: string | null
  draft?: boolean
  authorExternalId: string | null
  participantIds: string[]
  baseRef: string | null
  baseSha: string | null
  headRef: string | null
  headSha: string | null
  mergeCommitSha: string | null
  createdAt: string | null
  updatedAt: string | null
  mergedAt: string | null
  closedAt: string | null
  webUrl: string | null
  externalId: string | null
  kind: string
  checksRollup?: ScmChecksRollup | null
  body?: string | null
  labels?: string[]
  milestone?: ScmMilestone | null
}

export interface ScmPullRequestListing {
  items: ScmPullRequest[]
  truncated: boolean
  nextPage: string | null
}

export interface ScmCommit {
  sha: string
  authoredAt: string | null
  committedAt: string | null
  authorExternalId: string | null
  isMerge: boolean
}

export interface ScmChanges {
  files: DiffFile[]
  changedFiles: number
  filesTruncated: boolean
}

export interface ScmRepository {
  externalId: string
  fullPath: string
  webUrl: string | null
  defaultBranch: string | null
  updatedAt: string | null
  private?: boolean
}

export interface ScmAccountIdentity {
  accountId: string
  login: string
}


export type ScmChecksValue = 'passed' | 'failed' | 'pending' | 'none'

export interface ScmChecksRollup {
  rollup: ScmChecksValue
  degraded: boolean
}

export interface ScmMilestone {
  title: string
  dueOn?: string
}

export interface ScmIssue {
  number: number
  title: string
  state: 'open' | 'closed'
  labels: string[]
  updatedAt: string | null
  webUrl: string | null
  pullRequest?: boolean
  body?: string | null
  author?: string | null
  assignees?: string[]
  milestone?: ScmMilestone | null
  createdAt?: string | null
}

export interface ScmIssueListing {
  items: ScmIssue[]
  truncated: boolean
  nextPage: string | null
}

export interface ScmRepositoryListing {
  items: ScmRepository[]
  truncated: boolean
  nextPage: string | null
}

export type ScmWebhookEventKind = 'ping' | 'issue_changed' | 'pr_changed' | 'checks_changed'

export interface ScmWebhookEvent {
  kind: ScmWebhookEventKind
  dedupKey: string
  repositoryPath?: string
  number?: number
  headSha?: string | null
}


export interface ScmBase {
  readonly id: ScmProvider
  headersFor(connection: ScmConnectionConfig, options: { accept?: string }): Record<string, string>
  checkIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<string>
  accountIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<ScmAccountIdentity>
  repository(call: ScmCallContext, connection: ScmConnectionConfig, apiPath: string): Promise<ScmRepository>
  listPullRequests(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: { updatedAfter?: Date; page?: string; state?: 'closed' | 'all'; direction?: 'asc' | 'desc' }): Promise<ScmPullRequestListing>
  pullRequest(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmPullRequest>
  commits(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmCommit[]>
  changes(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmChanges>
  headBlobSha(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: string, path: string): Promise<string | undefined>
}

export interface ScmRepositoryReader {
  getRepositoryById(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string): Promise<ScmRepository>
  listRepositories(call: ScmCallContext, connection: ScmConnectionConfig, options: { page?: string; perPage?: number }): Promise<ScmRepositoryListing>
}

export interface ScmIssueListOptions {
  updatedAfter?: Date
  page?: string
  sort?: 'updated' | 'created'
  direction?: 'asc' | 'desc'
  perPage?: number
  maxResponseBytes?: number
}

export interface ScmIssueReader {
  listIssues(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: ScmIssueListOptions): Promise<ScmIssueListing>
  getIssue(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmIssue>
}

export interface ScmIssueCommenter {
  addIssueComment(call: ScmWriteCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number, body: string): Promise<{ commentId: string }>
}

export interface ScmCommitReader {
  getCommit(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, sha: string): Promise<ScmCommit>
}

export interface ScmChecksReader {
  getChecksRollup(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: { sha?: string; pullNumber?: number }): Promise<ScmChecksRollup>
}

export interface ScmWebhookVerifier {
  verifyWebhook(secret: string, headers: Record<string, string>, rawBody: string): void
  normalizeWebhookEvent(headers: Record<string, string>, payload: unknown): ScmWebhookEvent | null
}

export type ScmProviderObject = ScmBase & Partial<ScmRepositoryReader & ScmIssueReader & ScmIssueCommenter & ScmCommitReader & ScmChecksReader & ScmWebhookVerifier>

const CAPABILITY_KEYS = ['listIssues', 'getIssue', 'addIssueComment', 'getCommit', 'getChecksRollup', 'verifyWebhook', 'normalizeWebhookEvent', 'getRepositoryById', 'listRepositories'] as const

export type ScmCapabilityKey = typeof CAPABILITY_KEYS[number]

export function scmCapabilityProbe(provider: ScmProviderObject): Record<ScmCapabilityKey, boolean> {
  const probe = provider as Partial<Record<ScmCapabilityKey, unknown>>
  const result = {} as Record<ScmCapabilityKey, boolean>
  for (const key of CAPABILITY_KEYS) result[key] = typeof probe[key] === 'function'
  return result
}


const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/
const isIpLiteral = (host: string): boolean => IPV4_LITERAL.test(host) || host.includes(':') || host.startsWith('[')

export function parseCodehubAllowedHosts(raw: string | undefined): string[] {
  const entries: string[] = []
  for (const piece of (raw ?? '').split(',')) {
    const entry = piece.trim().toLowerCase()
    if (!entry) continue
    const host = entry.startsWith('*.') ? entry.slice(2) : entry
    const valid = host.length > 0 && host !== 'localhost' && !isIpLiteral(host) && host.split('.').every(label => HOST_LABEL.test(label))
    if (!valid) throw new Error(`ICODE_CODEHUB_ALLOWED_HOSTS: invalid entry ${JSON.stringify(piece.trim())}`)
    if (!entries.includes(entry)) entries.push(entry)
  }
  return entries
}

export function codehubHostAllowed(host: string, allowedHosts: readonly string[]): boolean {
  const hostname = host.toLowerCase()
  return allowedHosts.some(entry => {
    if (!entry.startsWith('*.')) return entry === hostname
    const suffix = entry.slice(1)
    const prefix = hostname.slice(0, -suffix.length)
    return hostname.endsWith(suffix) && prefix.length > 0 && prefix.split('.').every(label => HOST_LABEL.test(label))
  })
}

export type CodehubInstanceResolution =
  | { ok: true; apiBase: string; host: string }
  | { ok: false; code: 'connection-instance-invalid' | 'connection-instance-not-allowed'; status: 400 | 403; message: string }

export function normalizeCodehubApiBase(rawInput: string, allowedHosts: readonly string[], options: { allowLoopback?: boolean } = {}): CodehubInstanceResolution {
  const invalid = (message: string): CodehubInstanceResolution => ({ ok: false, code: 'connection-instance-invalid', status: 400, message })
  if (typeof rawInput !== 'string' || !rawInput || rawInput.length > 2048 || rawInput !== rawInput.trim() || /[\s\\]/.test(rawInput)) return invalid('instance address is required')
  const url = URL.parse(rawInput)
  if (!url) return invalid('instance address is not a valid URL')
  const host = url.hostname.toLowerCase()
  const loopback = options.allowLoopback === true && host === '127.0.0.1'
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return invalid('instance address must use https')
  if (url.username || url.password || url.search || url.hash) return invalid('instance address must not carry credentials, query or fragment')
  if (host === 'localhost' || (isIpLiteral(host) && !loopback)) return invalid('instance address must not be an IP literal or localhost')
  const path = url.pathname.replace(/\/+$/, '')
  if (path !== '' && path !== '/api/v4') return invalid('instance address path must be empty or /api/v4')
  if (!codehubHostAllowed(host, allowedHosts)) return { ok: false, code: 'connection-instance-not-allowed', status: 403, message: 'instance host is not in the allowed hosts' }
  return { ok: true, apiBase: `${url.origin}/api/v4`, host }
}
