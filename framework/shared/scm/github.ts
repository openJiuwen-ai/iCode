// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { ScmBudgetExceeded, ScmError, type ScmAccountIdentity, type ScmBase, type ScmCallContext, type ScmChanges, type ScmChecksReader, type ScmChecksRollup, type ScmChecksValue, type ScmCommit, type ScmCommitReader, type ScmConnectionConfig, type ScmIssue, type ScmIssueCommenter, type ScmIssueListOptions, type ScmIssueListing, type ScmIssueReader, type ScmMilestone, type ScmPullRequest, type ScmPullRequestListing, type ScmRepository, type ScmRepositoryListing, type ScmRepositoryReader, type ScmWebhookEvent, type ScmWebhookVerifier, type ScmWriteCallContext } from './contract.js'
import { diffFileFromParsed, parseScmTime, parseUnifiedDiff } from './pure.js'
import { MAX_RESPONSE_BYTES, asArray, asRecord, asText, checkedMaxResponseBytes, readBounded } from './transport.js'

const MAX_PAGES_PER_RESOURCE = 3
const PER_PAGE = 100
const MAX_CHECK_PAGES = 5
const GITHUB_WEBHOOK_EVENTS = new Set(['ping', 'issues', 'issue_comment', 'pull_request', 'check_suite', 'check_run', 'status'])
const MAX_SOURCE_BODY_CHARS = 1_048_576
const REPOSITORY_PAGE_SIZE = 50

const clampPerPage = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) throw new ScmError('schema_incompatible', `per_page 不是有限数值：${String(value)}`)
  return Math.min(100, Math.max(1, Math.floor(value)))
}

function splitGitHubPath(apiPath: string): { owner: string; repo: string } {
  const segments = apiPath.split('/').filter(Boolean)
  if (segments.length < 2) throw new ScmError('repository_unmapped', `GitHub 仓库路径至少需要 owner/repo：${apiPath}`)
  return { owner: segments[0]!, repo: segments[1]! }
}

const encodePath = (path: string): string => path.split('/').map(segment => encodeURIComponent(segment)).join('/')

function githubPullRequest(body: Record<string, unknown>): ScmPullRequest {
  const number = typeof body.number === 'number' ? body.number : Number(body.number)
  if (!Number.isInteger(number)) throw new ScmError('schema_incompatible', 'GitHub PR 响应缺少 number')
  const head = asRecord(body.head)
  const base = asRecord(body.base)
  const prBody = sourceBody(body.body)
  const milestone = sourceMilestone(body.milestone)
  return {
    number,
    title: asText(body.title),
    state: asText(body.state),
    ...(body.draft === true ? { draft: true as const } : {}),
    authorExternalId: asText(asRecord(body.user).login),
    participantIds: asArray(body.requested_reviewers).map(item => asText(asRecord(item).login) ?? '').filter(Boolean),
    baseRef: asText(base.ref),
    baseSha: asText(base.sha),
    headRef: asText(head.ref),
    headSha: asText(head.sha),
    mergeCommitSha: asText(body.merge_commit_sha),
    createdAt: parseScmTime(asText(body.created_at), 'github'),
    updatedAt: parseScmTime(asText(body.updated_at), 'github'),
    mergedAt: parseScmTime(asText(body.merged_at), 'github'),
    closedAt: parseScmTime(asText(body.closed_at), 'github'),
    webUrl: asText(body.html_url),
    externalId: asText(body.id),
    kind: 'pullrequest',
    ...(prBody !== undefined ? { body: prBody } : {}),
    labels: asArray(body.labels).map(label => typeof label === 'string' ? label : asText(asRecord(label).name)).filter((name): name is string => !!name),
    ...(milestone !== undefined ? { milestone } : {}),
  }
}

function sourceBody(value: unknown): string | undefined {
  if (value === null) return ''
  if (typeof value !== 'string') return undefined
  if (value.length > MAX_SOURCE_BODY_CHARS) throw new ScmError('schema_incompatible', `GitHub 来源正文超过 ${MAX_SOURCE_BODY_CHARS} 字符上限（${value.length}），不截断`)
  return value
}

function sourceMilestone(value: unknown): ScmMilestone | undefined {
  const milestone = asRecord(value)
  const title = asText(milestone.title)
  if (!title) return undefined
  const dueOn = asText(milestone.due_on)
  return { title, ...(dueOn ? { dueOn: dueOn.slice(0, 10) } : {}) }
}

function sourceAssignees(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const logins: string[] = []
  for (const item of value) {
    const login = asText(asRecord(item).login)?.trim()
    if (login && !logins.includes(login)) logins.push(login)
  }
  return logins
}

function githubRepository(body: Record<string, unknown>, pathFallback?: string): ScmRepository {
  const id = body.id
  if (typeof id !== 'number' && typeof id !== 'string') throw new ScmError('schema_incompatible', 'GitHub 仓库详情缺少 id')
  const fullPath = asText(body.full_name) ?? pathFallback
  if (!fullPath) throw new ScmError('schema_incompatible', 'GitHub 仓库详情缺少 full_name')
  return {
    externalId: String(id), fullPath, webUrl: asText(body.html_url),
    defaultBranch: asText(body.default_branch), updatedAt: parseScmTime(asText(body.updated_at), 'github'),
    ...(typeof body.private === 'boolean' ? { private: body.private } : {}),
  }
}

function githubIssue(body: Record<string, unknown>): ScmIssue {
  const number = typeof body.number === 'number' ? body.number : Number(body.number)
  if (!Number.isInteger(number)) throw new ScmError('schema_incompatible', 'GitHub issue 响应缺少 number')
  if (body.state !== 'open' && body.state !== 'closed') throw new ScmError('schema_incompatible', 'GitHub issue 响应缺少合法 state')
  const title = asText(body.title)
  if (!title) throw new ScmError('schema_incompatible', 'GitHub issue 响应缺少 title')
  const updatedAt = parseScmTime(asText(body.updated_at), 'github')
  if (updatedAt === null) throw new ScmError('schema_incompatible', 'GitHub issue 响应缺少 updated_at')
  const issueBody = sourceBody(body.body)
  const author = asText(asRecord(body.user).login)
  const assignees = sourceAssignees(body.assignees)
  const milestone = sourceMilestone(body.milestone)
  const createdAt = parseScmTime(asText(body.created_at), 'github')
  return {
    number,
    title: title.slice(0, 4000),
    state: body.state,
    labels: asArray(body.labels)
      .map(label => typeof label === 'string' ? label : asText(asRecord(label).name))
      .filter((name): name is string => !!name),
    updatedAt,
    webUrl: asText(body.html_url),
    ...(body.pull_request ? { pullRequest: true } : {}),
    ...(issueBody !== undefined ? { body: issueBody } : {}),
    ...(author !== null ? { author } : {}),
    ...(assignees !== undefined ? { assignees } : {}),
    ...(milestone !== undefined ? { milestone } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
  }
}

async function parseListBody(response: Response, maxBytes: number = MAX_RESPONSE_BYTES): Promise<unknown[]> {
  const text = await readBounded(response, maxBytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ScmError('schema_incompatible', `代码仓响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) throw new ScmError('schema_incompatible', 'GitHub 列表响应不是数组')
  return parsed
}

function hasNextLink(header: string | null, origin: string): boolean {
  if (!header) return false
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim())
    if (!match) continue
    if (!match[1].startsWith(`${origin}/`)) throw new ScmError('schema_incompatible', 'GitHub next link 指向跨源主机')
    return true
  }
  return false
}

function hasMorePages(response: Response, origin: string, page: number, itemsLength: number, perPage: number, path: string): boolean {
  const linkHeader = response.headers.get('link')
  const more = hasNextLink(linkHeader, origin)
  if (!more && page > 1 && itemsLength === perPage && !linkHeader) {
    throw new ScmError('schema_incompatible', `GitHub 第 ${page} 页返回整页却缺少 Link 头：${path}`)
  }
  return more
}

function deriveChecksRollup(runs: ReadonlyArray<{ conclusion?: unknown }>): ScmChecksValue {
  if (!runs.length) return 'none'
  if (runs.some(run => run.conclusion === 'failure')) return 'failed'
  if (runs.every(run => run.conclusion === 'success')) return 'passed'
  return 'pending'
}

const degradedRollup = (runs: ReadonlyArray<{ conclusion?: unknown }>): ScmChecksRollup =>
  ({ rollup: runs.some(run => run.conclusion === 'failure') ? 'failed' : 'pending', degraded: true })

export class GitHubScmProvider implements ScmBase, ScmRepositoryReader, ScmIssueReader, ScmIssueCommenter, ScmCommitReader, ScmChecksReader, ScmWebhookVerifier {
  readonly id = 'github' as const

  headersFor(connection: ScmConnectionConfig, options: { accept?: string }): Record<string, string> {
    return {
      accept: options.accept ?? 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      authorization: `Bearer ${connection.token}`,
    }
  }

  async accountIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<ScmAccountIdentity> {
    const body = asRecord(await call.json('/user'))
    const id = body.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new ScmError('schema_incompatible', '`GET /user` 响应缺少合法 id（正安全整数）')
    const login = asText(body.login)
    if (!login) throw new ScmError('schema_incompatible', '`GET /user` 响应缺少 login')
    return { accountId: String(id), login }
  }

  async checkIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<string> {
    return (await this.accountIdentity(call, connection)).login
  }

  async repository(call: ScmCallContext, connection: ScmConnectionConfig, apiPath: string): Promise<ScmRepository> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}`))
    return githubRepository(body, apiPath)
  }

  async getRepositoryById(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string): Promise<ScmRepository> {
    const body = asRecord(await call.json(`/repositories/${encodeURIComponent(repositoryId)}`))
    const resolved = typeof body.id === 'number' || typeof body.id === 'string' ? String(body.id) : null
    if (resolved === null || resolved !== repositoryId) throw new ScmError('schema_incompatible', `GitHub 仓库响应与请求的 repositoryId 不一致：${repositoryId}`)
    return githubRepository(body)
  }

  async listRepositories(call: ScmCallContext, connection: ScmConnectionConfig, options: { page?: string; perPage?: number }): Promise<ScmRepositoryListing> {
    const perPage = clampPerPage(options.perPage, REPOSITORY_PAGE_SIZE)
    const page = Number(options.page ?? '1')
    if (!Number.isInteger(page) || page < 1) throw new ScmError('schema_incompatible', `续跑游标不是正整数页码：${options.page}`)
    const path = `/user/repos?per_page=${perPage}&page=${page}&sort=full_name&direction=asc`
    const response = await call.get(path)
    const items = await parseListBody(response)
    const more = hasMorePages(response, connection.apiUrl, page, items.length, perPage, path)
    return { items: items.map(item => githubRepository(asRecord(item))), truncated: more, nextPage: more ? String(page + 1) : null }
  }

  async listPullRequests(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: { updatedAfter?: Date; page?: string; state?: 'closed' | 'all'; direction?: 'asc' | 'desc' }): Promise<ScmPullRequestListing> {
    const results: ScmPullRequest[] = []
    const { owner, repo } = splitGitHubPath(apiPath)
    let page = Number(options.page ?? '1')
    if (!Number.isInteger(page) || page < 1) throw new ScmError('schema_incompatible', `续跑游标不是正整数页码：${options.page}`)
    if (options.state === 'all' && options.updatedAfter === undefined) {
      for (let pages = 0; ; pages += 1) {
        if (pages >= MAX_PAGES_PER_RESOURCE) return { items: results, truncated: true, nextPage: String(page) }
        const path = `/repos/${owner}/${repo}/pulls?state=all&sort=updated&direction=asc&per_page=${PER_PAGE}&page=${page}`
        const response = await call.get(path)
        const items = await parseListBody(response)
        for (const item of items) results.push(githubPullRequest(asRecord(item)))
        const more = hasMorePages(response, connection.apiUrl, page, items.length, PER_PAGE, path)
        if (!more) return { items: results, truncated: false, nextPage: null }
        page += 1
      }
    }
    for (let pages = 0; ; pages += 1) {
      if (pages >= MAX_PAGES_PER_RESOURCE) return { items: results, truncated: true, nextPage: String(page) }
      const body = await call.json(`/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`)
      const items = asArray(body)
      let passedWindowStart = false
      for (const item of items) {
        const parsed = githubPullRequest(asRecord(item))
        if (options.updatedAfter && parsed.updatedAt !== null && Date.parse(parsed.updatedAt) < options.updatedAfter.getTime()) { passedWindowStart = true; continue }
        results.push(parsed)
      }
      if (passedWindowStart || items.length < 100) return { items: results, truncated: false, nextPage: null }
      page += 1
    }
  }

  async pullRequest(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmPullRequest> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}/pulls/${number}`))
    return githubPullRequest(body)
  }

  async commits(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmCommit[]> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const body = await call.json(`/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`)
    return asArray(body).map(item => {
      const record = asRecord(item)
      const commit = asRecord(record.commit)
      const author = asRecord(commit.author)
      return {
        sha: asText(record.sha) ?? '',
        authoredAt: parseScmTime(asText(author.date), 'github'),
        committedAt: parseScmTime(asText(asRecord(commit.committer).date), 'github'),
        authorExternalId: asText(author.email) ?? asText(author.name),
        isMerge: asArray(record.parents).length > 1,
      }
    }).filter(commit => !!commit.sha)
  }

  async changes(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmChanges> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const response = await call.get(`/repos/${owner}/${repo}/pulls/${number}`, { accept: 'application/vnd.github.v3.diff' })
    const text = await readBounded(response, MAX_RESPONSE_BYTES)
    const parsedFiles = parseUnifiedDiff(text)
    const files = parsedFiles.map(parsed => diffFileFromParsed(parsed, null))
    return { files, changedFiles: files.length, filesTruncated: false }
  }

  async headBlobSha(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: string, path: string): Promise<string | undefined> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`))
    const sha = asText(body.sha)
    if (!sha) throw new ScmError('schema_incompatible', `contents 响应缺少 sha：${path}`)
    return sha
  }


  async listIssues(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, options: ScmIssueListOptions): Promise<ScmIssueListing> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const page = Number(options.page ?? '1')
    if (!Number.isInteger(page) || page < 1) throw new ScmError('schema_incompatible', `续跑游标不是正整数页码：${options.page}`)
    const perPage = clampPerPage(options.perPage, PER_PAGE)
    const maxBytes = checkedMaxResponseBytes(options.maxResponseBytes)
    const sort = options.sort === 'created' ? 'created' : 'updated'
    const direction = options.direction === 'desc' ? 'desc' : 'asc'
    const since = options.updatedAfter ? `&since=${encodeURIComponent(options.updatedAfter.toISOString())}` : ''
    const path = `/repos/${owner}/${repo}/issues?state=all${since}&sort=${sort}&direction=${direction}&per_page=${perPage}&page=${page}`
    const response = await call.get(path, options.maxResponseBytes !== undefined ? { maxBytes } : undefined)
    const items = await parseListBody(response, maxBytes)
    const more = hasMorePages(response, connection.apiUrl, page, items.length, perPage, path)
    return { items: items.map(item => githubIssue(asRecord(item))), truncated: more, nextPage: more ? String(page + 1) : null }
  }

  async getIssue(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number): Promise<ScmIssue> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}/issues/${number}`))
    return githubIssue(body)
  }


  async addIssueComment(call: ScmWriteCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, number: number, body: string): Promise<{ commentId: string }> {
    const { owner, repo } = splitGitHubPath(apiPath)
    const created = asRecord(await call.post(`/repos/${owner}/${repo}/issues/${number}/comments`, { body }))
    const id = asText(created.id)
    if (!id) throw new ScmError('schema_incompatible', 'GitHub 评论响应缺少 id')
    return { commentId: id }
  }


  async getCommit(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, sha: string): Promise<ScmCommit> {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new ScmError('scm_request_invalid', 'GitHub commit 读取需要完整 40 位 sha')
    const { owner, repo } = splitGitHubPath(apiPath)
    const record = asRecord(await call.json(`/repos/${owner}/${repo}/commits/${sha}`))
    const resolved = asText(record.sha)
    if (resolved !== sha) throw new ScmError('schema_incompatible', 'GitHub commit 响应与请求的 sha 不一致')
    const commit = asRecord(record.commit)
    const author = asRecord(commit.author)
    return {
      sha: resolved,
      authoredAt: parseScmTime(asText(author.date), 'github'),
      committedAt: parseScmTime(asText(asRecord(commit.committer).date), 'github'),
      authorExternalId: asText(author.email) ?? asText(author.name),
      isMerge: asArray(record.parents).length > 1,
    }
  }


  async getChecksRollup(call: ScmCallContext, connection: ScmConnectionConfig, repositoryId: string, apiPath: string, ref: { sha?: string; pullNumber?: number }): Promise<ScmChecksRollup> {
    const sha = ref.sha
    if (!sha) throw new ScmError('scm_request_invalid', 'GitHub checks 汇总需要 head sha')
    const { owner, repo } = splitGitHubPath(apiPath)
    const base = `/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}/check-runs`
    const runs: Array<{ conclusion?: unknown }> = []
    try {
      let next: string | null = `${base}?per_page=${PER_PAGE}`
      for (let page = 0; next !== null; page += 1) {
        if (page >= MAX_CHECK_PAGES) return degradedRollup(runs)
        const response = await call.get(next)
        const text = await readBounded(response, MAX_RESPONSE_BYTES)
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch (error) {
          throw new ScmError('schema_incompatible', `代码仓响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
        }
        const payload = asRecord(parsed)
        const checkRuns = payload.check_runs
        if (!Array.isArray(checkRuns)) throw new ScmError('schema_incompatible', 'GitHub check-runs 响应缺少 check_runs 数组')
        const totalCount = payload.total_count
        if (totalCount !== undefined && (typeof totalCount !== 'number' || !Number.isInteger(totalCount) || totalCount < 0)) {
          throw new ScmError('schema_incompatible', 'GitHub check-runs 响应 total_count 非法')
        }
        runs.push(...(checkRuns as Array<{ conclusion?: unknown }>))
        if (checkRuns.length === 0) break
        const link = hasMorePages(response, connection.apiUrl, page + 1, checkRuns.length, PER_PAGE, next)
        if (!link) {
          if (typeof totalCount === 'number' && totalCount > runs.length) {
            throw new ScmError('schema_incompatible', `GitHub check-runs 返回 ${runs.length}/${totalCount} 条却缺少 next link`)
          }
          if (typeof totalCount !== 'number' && checkRuns.length === PER_PAGE) {
            throw new ScmError('schema_incompatible', 'GitHub check-runs 返回整页且缺少 total_count 与 next link')
          }
        }
        next = link ? `${base}?per_page=${PER_PAGE}&page=${page + 2}` : null
      }
      return { rollup: deriveChecksRollup(runs), degraded: false }
    } catch (error) {
      if (error instanceof ScmBudgetExceeded) throw error
      return degradedRollup(runs)
    }
  }


  verifyWebhook(secret: string, headers: Record<string, string>, rawBody: string): void {
    const signature = headers['x-hub-signature-256'] ?? ''
    const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
    const a = Buffer.from(signature, 'utf8')
    const b = Buffer.from(expected, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ScmError('scm_forbidden', 'GitHub webhook 验签失败', 401)
  }

  normalizeWebhookEvent(headers: Record<string, string>, payload: unknown): ScmWebhookEvent | null {
    const event = headers['x-github-event']
    const delivery = headers['x-github-delivery']
    if (!event || !delivery) throw new ScmError('scm_request_invalid', 'GitHub webhook 缺少 x-github-event 或 x-github-delivery', 400)
    if (!GITHUB_WEBHOOK_EVENTS.has(event)) return null
    const kind = event === 'ping' ? 'ping' : event === 'issues' || event === 'issue_comment' ? 'issue_changed' : event === 'pull_request' ? 'pr_changed' : 'checks_changed'
    const repositoryPath = asText(asRecord(asRecord(payload).repository).full_name)
    return { kind, dedupKey: delivery, ...(repositoryPath ? { repositoryPath } : {}) }
  }
}
