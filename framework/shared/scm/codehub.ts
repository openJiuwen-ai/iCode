// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ScmError, type DiffFile, type ScmAccountIdentity, type ScmBase, type ScmCallContext, type ScmChanges, type ScmChecksReader, type ScmChecksRollup, type ScmCommit, type ScmCommitReader, type ScmConnectionConfig, type ScmErrorCode, type ScmIssue, type ScmIssueCommenter, type ScmIssueListOptions, type ScmIssueListing, type ScmIssueReader, type ScmMilestone, type ScmPullRequest, type ScmPullRequestListing, type ScmRepository, type ScmRepositoryListing, type ScmRepositoryReader, type ScmWriteCallContext } from './contract.js'
import { diffFileFromParsed, gitBlobSha, parseScmTime, parseUnifiedDiff, sha256Hex } from './pure.js'
import { MAX_RESPONSE_BYTES, asArray, asRecord, asText, checkedMaxResponseBytes, readBounded, readJsonArray } from './transport.js'

const MAX_PAGES_PER_RESOURCE = 3
const PER_PAGE = 100
const DEFAULT_REPOSITORIES_PER_PAGE = 50
const FAILED_PIPELINE_STATUSES = new Set(['failed', 'canceled', 'cancelled', 'timedout', 'timeout'])
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const SHA_40 = /^[a-f0-9]{40}$/

function plus8Iso(value: Date): string {
  return new Date(value.getTime() + 8 * 3_600_000).toISOString().replace(/\.\d+Z$/, '+08:00')
}

const UPSTREAM_REQUEST_FAULTS: ReadonlySet<ScmErrorCode> = new Set<ScmErrorCode>(['scm_unavailable', 'rate_limited', 'authentication_failed', 'scm_forbidden', 'pull_request_not_found'])

function isUpstreamRequestFault(error: unknown): boolean {
  return error instanceof ScmError && UPSTREAM_REQUEST_FAULTS.has(error.code)
}

function changeKindOf(record: Record<string, unknown>, oldPath: string | null, path: string): 'create' | 'delete' | 'rename' | 'modify' {
  if (record.new_file === true) return 'create'
  if (record.deleted_file === true) return 'delete'
  if (record.renamed_file === true || (oldPath !== null && oldPath !== path)) return 'rename'
  return 'modify'
}

function asJsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ScmError('schema_incompatible', 'CodeHub 响应不是 JSON 对象')
  return value as Record<string, unknown>
}

function nextPageFromHeader(response: Response, currentPage: number): string | null | undefined {
  const raw = response.headers.get('x-next-page')
  if (raw === null) return undefined
  const next = raw.trim()
  if (next === '' || next === '0') return null
  const nextNumber = Number(next)
  if (!Number.isInteger(nextNumber) || nextNumber <= 0 || !(nextNumber > currentPage)) {
    throw new ScmError('schema_incompatible', `x-next-page 不是严格递增的正整数页码：${raw}`)
  }
  return String(nextNumber)
}

function singlePageListing<T>(response: Response, page: number, perPage: number, items: T[]): { items: T[]; truncated: boolean; nextPage: string | null } {
  const next = nextPageFromHeader(response, page)
  if (next === undefined) {
    if (items.length >= perPage) throw new ScmError('schema_incompatible', `CodeHub 返回整页（${perPage} 条）却缺少 x-next-page 分页头`)
    return { items, truncated: false, nextPage: null }
  }
  return { items, truncated: next !== null, nextPage: next }
}

function positivePage(value: string | undefined): number {
  const page = Number(value ?? '1')
  if (!Number.isInteger(page) || page < 1) throw new ScmError('schema_incompatible', `续跑游标不是正整数页码：${value}`)
  return page
}

function positiveIntegerId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 0) return value
  return undefined
}

function accountIdString(value: unknown): string | undefined {
  if (typeof value === 'number') return positiveIntegerId(value)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function codehubRepository(body: Record<string, unknown>, apiPath: string, options: { updatedAtFallback?: string } = {}): ScmRepository {
  const id = body.id
  if (typeof id !== 'number' && typeof id !== 'string') throw new ScmError('schema_incompatible', 'codehub 仓库响应缺少 id')
  let isPrivate: boolean
  if (typeof body.private === 'boolean') isPrivate = body.private
  else if (body.visibility === 'public') isPrivate = false
  else if (body.visibility === 'internal' || body.visibility === 'private') isPrivate = true
  else throw new ScmError('schema_incompatible', `codehub 仓库响应缺少 private 布尔字段且 visibility 不可派生：${JSON.stringify(body.visibility ?? null)}`)
  const updatedAt = asText(body.updated_at) ?? (options.updatedAtFallback ? asText(body[options.updatedAtFallback]) : null)
  return {
    externalId: String(id),
    fullPath: asText(body.path_with_namespace) ?? asText(body.full_path) ?? apiPath,
    webUrl: asText(body.web_url),
    defaultBranch: asText(body.default_branch),
    updatedAt: parseScmTime(updatedAt, 'codehub'),
    private: isPrivate,
  }
}

function codehubLabels(value: unknown): string[] {
  return asArray(value)
    .map(label => typeof label === 'string' ? label : asText(asRecord(label).name))
    .filter((name): name is string => !!name)
    .map(name => name.trim())
    .filter(name => name !== '')
}

function codehubMilestone(value: unknown): ScmMilestone | undefined {
  const record = asRecord(value)
  const title = asText(record.title)
  if (!title) return undefined
  const dueOn = asText(record.due_date)
  return { title, ...(dueOn !== null && DATE_ONLY.test(dueOn) ? { dueOn } : {}) }
}

function descriptionBody(value: unknown): string | null | undefined {
  return typeof value === 'string' ? value : value === null ? '' : undefined
}

function codehubAssignees(row: Record<string, unknown>): string[] | undefined {
  const names: string[] = []
  const collect = (value: unknown): void => {
    const record = asRecord(value)
    const name = asText(record.username) ?? asText(record.name)
    if (name && !names.includes(name)) names.push(name)
  }
  if (Array.isArray(row.assignees)) for (const item of row.assignees) collect(item)
  else if (row.assignees === undefined || row.assignees === null) collect(row.assignee)
  return Array.isArray(row.assignees) || names.length > 0 ? names : undefined
}

function codehubPullRequest(body: Record<string, unknown>): ScmPullRequest {
  const number = typeof body.iid === 'number' ? body.iid : Number(body.iid)
  if (!Number.isInteger(number)) throw new ScmError('schema_incompatible', 'CodeHub MR 响应缺少 iid')
  const author = asRecord(body.author)
  const milestone = codehubMilestone(body.milestone)
  const bodyText = descriptionBody(body.description)
  return {
    number,
    title: asText(body.title),
    state: asText(body.state),
    authorExternalId: asText(author.username) ?? asText(author.name),
    participantIds: asArray(body.assignees).map(item => asText(asRecord(item).username) ?? '').filter(Boolean),
    baseRef: asText(body.target_branch),
    baseSha: asText(body.base_sha) ?? asText(body.target_branch_sha),
    headRef: asText(body.source_branch),
    headSha: asText(body.sha) ?? asText(body.source_branch_sha),
    mergeCommitSha: asText(body.merge_commit_sha),
    createdAt: parseScmTime(asText(body.created_at), 'codehub'),
    updatedAt: parseScmTime(asText(body.updated_at), 'codehub'),
    mergedAt: parseScmTime(asText(body.merged_at), 'codehub'),
    closedAt: parseScmTime(asText(body.closed_at), 'codehub'),
    webUrl: asText(body.web_url),
    externalId: asText(body.id),
    kind: 'merge_request',
    ...(bodyText !== undefined ? { body: bodyText } : {}),
    ...(body.labels !== undefined ? { labels: codehubLabels(body.labels) } : {}),
    ...(milestone ? { milestone } : {}),
  }
}

function isourceChecksRollup(row: Record<string, unknown>): ScmChecksRollup {
  const status = asText(row.pipeline_status)
  if (status !== null && FAILED_PIPELINE_STATUSES.has(status)) return { rollup: 'failed', degraded: false }
  if (!status || !asText(row.head_pipeline_id)) return { rollup: 'none', degraded: false }
  if (status === 'success' && row.gate_check === true) return { rollup: 'passed', degraded: false }
  return { rollup: 'pending', degraded: false }
}

function codehubIssue(row: Record<string, unknown>): ScmIssue {
  const number = typeof row.iid === 'number' ? row.iid : Number(row.iid)
  if (!Number.isInteger(number) || number <= 0) throw new ScmError('schema_incompatible', 'CodeHub issue 响应缺少正整数 iid')
  const title = asText(row.title)
  if (!title) throw new ScmError('schema_incompatible', 'CodeHub issue 响应缺少 title')
  if (row.state !== 'opened' && row.state !== 'closed') throw new ScmError('schema_incompatible', `CodeHub issue 响应缺少合法 state：${JSON.stringify(row.state ?? null)}`)
  const updatedAt = parseScmTime(asText(row.updated_at), 'codehub')
  if (updatedAt === null) throw new ScmError('schema_incompatible', 'CodeHub issue 响应缺少 updated_at')
  const authorRecord = asRecord(row.author)
  const author = asText(authorRecord.username) ?? asText(authorRecord.name)
  const milestone = codehubMilestone(row.milestone)
  const bodyText = descriptionBody(row.description)
  const assignees = codehubAssignees(row)
  return {
    number,
    title: title.slice(0, 4000),
    state: row.state === 'opened' ? 'open' : 'closed',
    labels: codehubLabels(row.labels),
    updatedAt,
    webUrl: asText(row.web_url),
    ...(bodyText !== undefined ? { body: bodyText } : {}),
    ...(author ? { author } : {}),
    ...(assignees ? { assignees } : {}),
    ...(milestone ? { milestone } : {}),
    createdAt: parseScmTime(asText(row.created_at), 'codehub'),
  }
}

async function readJsonObject(response: Response, maxBytes: number = MAX_RESPONSE_BYTES): Promise<Record<string, unknown>> {
  const text = await readBounded(response, maxBytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ScmError('schema_incompatible', `代码仓响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  return asJsonObject(parsed)
}

export class CodehubScmProvider implements ScmBase, ScmRepositoryReader, ScmIssueReader, ScmIssueCommenter, ScmCommitReader, ScmChecksReader {
  readonly id = 'codehub' as const

  headersFor(connection: ScmConnectionConfig, options: { accept?: string }): Record<string, string> {
    return { accept: options.accept ?? 'application/json', 'private-token': connection.token }
  }

  async accountIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<ScmAccountIdentity> {
    const body = asJsonObject(await call.json('/user'))
    const accountId = accountIdString(body.id)
    if (!accountId) throw new ScmError('schema_incompatible', '`GET /user` 响应缺少正整数或非空 id')
    const login = asText(body.username) ?? asText(body.name)
    if (!login) throw new ScmError('schema_incompatible', '`GET /user` 响应缺少身份字段')
    return { accountId, login }
  }

  async checkIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<string> {
    return (await this.accountIdentity(call, connection)).login
  }

  async repository(call: ScmCallContext, connection: ScmConnectionConfig, apiPath: string): Promise<ScmRepository> {
    return codehubRepository(asJsonObject(await call.json(`/projects/${encodeURIComponent(apiPath)}`)), apiPath)
  }

  async getRepositoryById(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string): Promise<ScmRepository> {
    const repository = codehubRepository(asJsonObject(await call.json(`/projects/${repositoryId}`)), repositoryId)
    if (repository.externalId !== repositoryId) throw new ScmError('schema_incompatible', 'codehub 仓库响应与请求的 id 不一致')
    return repository
  }

  async listRepositories(call: ScmCallContext, connection: ScmConnectionConfig, options: { page?: string; perPage?: number } = {}): Promise<ScmRepositoryListing> {
    const page = positivePage(options.page)
    const perPage = Math.min(Math.max(options.perPage ?? DEFAULT_REPOSITORIES_PER_PAGE, 1), PER_PAGE)
    const query = new URLSearchParams({ membership: 'true', order_by: 'last_activity_at', sort: 'desc', per_page: String(perPage), page: String(page) })
    const response = await call.get(`/projects?${query.toString()}`)
    const rows = await readJsonArray(response)
    const items = rows.map(row => codehubRepository(asRecord(row), '', { updatedAtFallback: 'last_activity_at' }))
    return singlePageListing(response, page, perPage, items)
  }

  async listPullRequests(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: { updatedAfter?: Date; page?: string; state?: 'closed' | 'all'; direction?: 'asc' | 'desc' }): Promise<ScmPullRequestListing> {
    const results: ScmPullRequest[] = []
    let page = String(positivePage(options.page))
    const sort = options.direction === 'asc' ? 'asc' : 'desc'
    for (let pages = 0; ; pages += 1) {
      if (pages >= MAX_PAGES_PER_RESOURCE) return { items: results, truncated: true, nextPage: page }
      const query = new URLSearchParams({
        state: 'all', order_by: 'updated_at', sort, per_page: '100', page,
        ...(options.updatedAfter ? { updated_after: plus8Iso(options.updatedAfter) } : {}),
      })
      const response = await call.get(`/projects/${repositoryId}/isource/merge_requests?${query.toString()}`)
      const items = await readJsonArray(response)
      for (const item of items) results.push({ ...codehubPullRequest(asRecord(item)), checksRollup: isourceChecksRollup(asRecord(item)) })
      const next = nextPageFromHeader(response, Number(page))
      if (next === undefined) {
        if (items.length < PER_PAGE) return { items: results, truncated: false, nextPage: null }
        page = String(Number(page) + 1)
        continue
      }
      if (next === null) return { items: results, truncated: false, nextPage: null }
      page = next
    }
  }

  async pullRequest(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmPullRequest> {
    const body = asJsonObject(await call.json(`/projects/${repositoryId}/merge_requests/${number}`))
    if (body.super_merge_request !== undefined || body.omega !== undefined) throw new ScmError('unsupported_topology', 'CodeHub super MR（跨项目）本轮不支持：需要先展开子 MR 才能给出分母口径')
    return codehubPullRequest(body)
  }

  async commits(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmCommit[]> {
    const body = await call.json(`/projects/${repositoryId}/merge_requests/${number}/commits`)
    return asArray(body).map(item => {
      const record = asRecord(item)
      return {
        sha: asText(record.id) ?? asText(record.short_id) ?? '',
        authoredAt: parseScmTime(asText(record.authored_date) ?? asText(record.created_at), 'codehub'),
        committedAt: parseScmTime(asText(record.committed_date) ?? asText(record.created_at), 'codehub'),
        authorExternalId: asText(record.author_email) ?? asText(record.author_name),
        isMerge: asArray(record.parent_ids).length > 1,
      }
    }).filter(commit => !!commit.sha)
  }

  async changes(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmChanges> {
    const body = asRecord(await call.json(`/projects/${repositoryId}/merge_requests/${number}/changes`))
    const rawChanges = asArray(body.changes)
    const declared = typeof body.changes_count === 'number' ? body.changes_count : rawChanges.length
    if (declared !== rawChanges.length) throw new ScmError('scm_diff_unavailable', `changes_count(${declared}) 与 changes 长度(${rawChanges.length}) 不一致`)
    if (body.too_large === true) throw new ScmError('scm_diff_unavailable', 'CodeHub 标记本次 changes 过大（too_large），分母不完整')
    const files: DiffFile[] = []
    for (const item of rawChanges) {
      const record = asRecord(item)
      const path = asText(record.new_path) ?? asText(record.old_path)
      if (!path) continue
      const oldPath = asText(record.old_path) ?? null
      if (record.binary === true) {
        files.push({ path, oldPath, changeKind: changeKindOf(record, oldPath, path), binary: true, headBlobSha: null, hunks: [], patchDigest: sha256Hex('binary') })
        continue
      }
      if (record.collapsed === true || record.too_large === true) {
        const query = new URLSearchParams()
        if (oldPath) query.set('old_path', oldPath)
        query.set('new_path', path)
        const detail = asRecord(await call.json(`/projects/${repositoryId}/merge_requests/${number}/diff_for_path?${query.toString()}`))
        const expanded = asArray(detail.changes)[0]
        if (!expanded) throw new ScmError('scm_diff_unavailable', `collapsed diff 补取失败：${path}`)
        const expandedRecord = asRecord(expanded)
        if (expandedRecord.too_large === true || expandedRecord.collapsed === true) throw new ScmError('scm_diff_unavailable', `collapsed diff 补取后仍不完整：${path}`)
        files.push(diffFileFromParsed(parseUnifiedDiff(asText(expandedRecord.diff) ?? '', path)[0] ?? { path, oldPath, changeKind: changeKindOf(expandedRecord, oldPath, path), binary: false, hunks: [] }, null))
        continue
      }
      const parsed = parseUnifiedDiff(asText(record.diff) ?? '', path)[0]
      if (!parsed) throw new ScmError('scm_diff_unavailable', `无法解析变更文件：${path}`)
      files.push(diffFileFromParsed({ ...parsed, changeKind: changeKindOf(record, oldPath, path), path }, null))
    }
    return { files, changedFiles: rawChanges.length, filesTruncated: false }
  }

  async headBlobSha(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: string, path: string): Promise<string | undefined> {
    const response = await call.get(`/projects/${repositoryId}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    return gitBlobSha(bytes)
  }


  async listIssues(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: ScmIssueListOptions): Promise<ScmIssueListing> {
    const page = positivePage(options.page)
    const perPage = Math.min(Math.max(options.perPage ?? PER_PAGE, 1), PER_PAGE)
    const maxBytes = checkedMaxResponseBytes(options.maxResponseBytes)
    const query = new URLSearchParams({
      state: 'all',
      order_by: options.sort === 'created' ? 'created_at' : 'updated_at',
      sort: options.direction ?? 'asc',
      per_page: String(perPage),
      page: String(page),
      ...(options.updatedAfter ? { updated_after: plus8Iso(options.updatedAfter) } : {}),
    })
    const response = await call.get(`/projects/${repositoryId}/issues?${query.toString()}`, options.maxResponseBytes !== undefined ? { maxBytes } : undefined)
    const body = await readJsonObject(response, maxBytes)
    if (!Array.isArray(body.issues)) throw new ScmError('schema_incompatible', 'CodeHub issue 列表响应缺少 issues 数组（不兼容裸数组）')
    const items = body.issues.map(row => codehubIssue(asRecord(row)))
    return singlePageListing(response, page, perPage, items)
  }

  async getIssue(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmIssue> {
    const issue = codehubIssue(asJsonObject(await call.json(`/projects/${repositoryId}/issues/${number}`)))
    if (issue.number !== number) throw new ScmError('schema_incompatible', 'CodeHub issue 响应与请求的编号不一致')
    return issue
  }


  async addIssueComment(call: ScmWriteCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number, body: string): Promise<{ commentId: string }> {
    const created = asJsonObject(await call.post(`/projects/${repositoryId}/issues/${number}/notes`, { body }))
    const commentId = positiveIntegerId(created.id)
    if (!commentId) throw new ScmError('schema_incompatible', 'CodeHub 评论响应缺少正整数 id')
    return { commentId }
  }


  async getCommit(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, sha: string): Promise<ScmCommit> {
    if (!SHA_40.test(sha)) throw new ScmError('scm_request_invalid', 'CodeHub commit 读取需要完整 40 位 sha')
    const record = asJsonObject(await call.json(`/projects/${repositoryId}/repository/commits/${sha}`))
    const resolved = asText(record.id)
    if (resolved !== sha) throw new ScmError('schema_incompatible', 'CodeHub commit 响应与请求的 sha 不一致')
    return {
      sha: resolved,
      authoredAt: parseScmTime(asText(record.authored_date), 'codehub'),
      committedAt: parseScmTime(asText(record.committed_date), 'codehub'),
      authorExternalId: asText(record.author_email) ?? asText(record.author_name),
      isMerge: asArray(record.parent_ids).length > 1,
    }
  }


  async getChecksRollup(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: { sha?: string; pullNumber?: number }): Promise<ScmChecksRollup> {
    if (ref.pullNumber === undefined && !ref.sha) throw new ScmError('scm_request_invalid', 'CodeHub checks 汇总需要 pullNumber 或完整 sha')
    if (ref.pullNumber !== undefined) {
      try {
        const body = asJsonObject(await call.json(`/projects/${repositoryId}/merge_requests/${ref.pullNumber}/latest_cicd_data`))
        const pipeline = asRecord(body.pipeline)
        const status = asText(body.pipeline_status) ?? asText(pipeline.status)
        if (status !== null && FAILED_PIPELINE_STATUSES.has(status)) return { rollup: 'failed', degraded: false }
        if (!status && !asText(pipeline.id)) return { rollup: 'none', degraded: false }
        if (status === 'success') {
          const gate = asJsonObject(await call.json(`/projects/${repositoryId}/merge_requests/${ref.pullNumber}/gate`))
          if (gate.passed === true) return { rollup: 'passed', degraded: false }
          if (gate.passed === false) return { rollup: 'pending', degraded: false }
          throw new ScmError('schema_incompatible', 'CodeHub gate 响应缺少布尔 passed')
        }
        return { rollup: 'pending', degraded: false }
      } catch (error) {
        if (!isUpstreamRequestFault(error)) throw error
        return { rollup: 'pending', degraded: true }
      }
    }
    const sha = ref.sha!
    try {
      const body = await call.json(`/projects/${repositoryId}/pipelines?sha=${encodeURIComponent(sha)}&per_page=${PER_PAGE}`)
      if (!Array.isArray(body)) throw new ScmError('schema_incompatible', 'CodeHub pipelines 响应不是数组')
      if (!body.length) return { rollup: 'none', degraded: false }
      const latest = body.find(row => asRecord(row).is_latest === true)
        ?? body.reduce((best, row) => Number(asRecord(row).id) > Number(asRecord(best).id) ? row : best)
      const status = asText(asRecord(latest).status)
      if (status === 'success') return { rollup: 'passed', degraded: false }
      if (status !== null && FAILED_PIPELINE_STATUSES.has(status)) return { rollup: 'failed', degraded: false }
      return { rollup: 'pending', degraded: false }
    } catch (error) {
      if (!isUpstreamRequestFault(error)) throw error
      return { rollup: 'pending', degraded: true }
    }
  }
}
