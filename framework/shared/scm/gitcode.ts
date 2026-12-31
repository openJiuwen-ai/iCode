// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ScmError, type ScmAccountIdentity, type ScmBase, type ScmCallContext, type ScmChanges, type ScmCommit, type ScmConnectionConfig, type ScmIssue, type ScmIssueListOptions, type ScmIssueListing, type ScmIssueReader, type ScmMilestone, type ScmPullRequest, type ScmPullRequestListing, type ScmRepository, type ScmRepositoryListing, type ScmRepositoryReader } from './contract.js'
import { parseScmTime } from './pure.js'
import { MAX_RESPONSE_BYTES, asArray, asRecord, asText, checkedMaxResponseBytes, readBounded } from './transport.js'

const PER_PAGE = 100
const REPOSITORY_PAGE_SIZE = 50
const MAX_SOURCE_BODY_CHARS = 1_048_576
const POSITIVE_INT_TEXT = /^[1-9][0-9]*$/
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

const clampPerPage = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) throw new ScmError('schema_incompatible', `per_page 不是有限数值：${String(value)}`)
  return Math.min(100, Math.max(1, Math.floor(value)))
}

function positivePage(value: string | undefined): number {
  const page = Number(value ?? '1')
  if (!Number.isInteger(page) || page < 1) throw new ScmError('schema_incompatible', `续跑游标不是正整数页码：${value}`)
  return page
}

function positiveIntegerId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  if (typeof value === 'string' && POSITIVE_INT_TEXT.test(value)) return value
  return undefined
}

function accountIdString(value: unknown): string | undefined {
  if (typeof value === 'number') return positiveIntegerId(value)
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value ? value : undefined
}

function positiveIssueNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 1 ? value : undefined
  if (typeof value === 'string' && POSITIVE_INT_TEXT.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
  }
  return undefined
}

function splitGitCodePath(apiPath: string): { owner: string; repo: string } {
  const segments = apiPath.split('/').filter(Boolean)
  if (segments.length !== 2) throw new ScmError('repository_unmapped', `GitCode 仓库路径必须是 owner/repo：${apiPath}`)
  return { owner: encodeURIComponent(segments[0]!), repo: encodeURIComponent(segments[1]!) }
}

function sourceBody(value: unknown): string | undefined {
  if (value === null) return ''
  if (typeof value !== 'string') return undefined
  if (value.length > MAX_SOURCE_BODY_CHARS) throw new ScmError('schema_incompatible', `GitCode 来源正文超过 ${MAX_SOURCE_BODY_CHARS} 字符上限（${value.length}），不截断`)
  return value
}

function sourceMilestone(value: unknown): ScmMilestone | undefined {
  const milestone = asRecord(value)
  const title = asText(milestone.title)
  if (!title) return undefined
  const rawDue = asText(milestone.due_on) ?? asText(milestone.due_date)
  const dueOn = rawDue ? rawDue.slice(0, 10) : undefined
  return { title, ...(dueOn && DATE_ONLY.test(dueOn) ? { dueOn } : {}) }
}

function sourceAssignees(row: Record<string, unknown>): string[] | undefined {
  const logins: string[] = []
  const collect = (value: unknown): void => {
    const record = asRecord(value)
    const login = (asText(record.login) ?? asText(record.username))?.trim()
    if (login && !logins.includes(login)) logins.push(login)
  }
  if (Array.isArray(row.assignees)) {
    for (const item of row.assignees) collect(item)
    return logins
  }
  if (row.assignee !== undefined && row.assignee !== null) {
    collect(row.assignee)
    return logins.length > 0 ? logins : undefined
  }
  return undefined
}

function repositoryPrivacy(body: Record<string, unknown>): boolean | undefined {
  if (typeof body.private === 'boolean') return body.private
  if (body.private === 0 || body.private === 1) return body.private === 1
  if (typeof body.public === 'boolean') return !body.public
  return undefined
}

function gitcodeRepository(body: Record<string, unknown>, pathFallback?: string): ScmRepository {
  const id = positiveIntegerId(body.id)
  if (!id) throw new ScmError('schema_incompatible', 'GitCode 仓库详情缺少合法 id')
  const fullPath = asText(body.full_name) ?? asText(body.path_with_namespace) ?? pathFallback
  if (!fullPath) throw new ScmError('schema_incompatible', 'GitCode 仓库详情缺少 full_name')
  const isPrivate = repositoryPrivacy(body)
  return {
    externalId: id,
    fullPath,
    webUrl: asText(body.web_url) ?? asText(body.html_url),
    defaultBranch: asText(body.default_branch),
    updatedAt: parseScmTime(asText(body.updated_at), 'gitcode'),
    ...(isPrivate !== undefined ? { private: isPrivate } : {}),
  }
}

function gitcodeIssue(body: Record<string, unknown>): ScmIssue {
  const number = positiveIssueNumber(body.number)
  if (number === undefined) throw new ScmError('schema_incompatible', 'GitCode issue 响应缺少合法正整数 number')
  if (body.state !== 'open' && body.state !== 'closed') throw new ScmError('schema_incompatible', 'GitCode issue 响应缺少合法 state')
  const title = asText(body.title)
  if (!title) throw new ScmError('schema_incompatible', 'GitCode issue 响应缺少 title')
  const updatedAt = parseScmTime(asText(body.updated_at), 'gitcode')
  if (updatedAt === null) throw new ScmError('schema_incompatible', 'GitCode issue 响应缺少 updated_at')
  const issueBody = sourceBody(body.body)
  const author = asText(asRecord(body.user).login) ?? asText(asRecord(body.user).username)
  const assignees = sourceAssignees(body)
  const milestone = sourceMilestone(body.milestone)
  const createdAt = parseScmTime(asText(body.created_at), 'gitcode')
  return {
    number,
    title: title.slice(0, 4000),
    state: body.state,
    labels: asArray(body.labels)
      .map(label => typeof label === 'string' ? label : asText(asRecord(label).name))
      .filter((name): name is string => !!name),
    updatedAt,
    webUrl: asText(body.html_url),
    ...(issueBody !== undefined ? { body: issueBody } : {}),
    ...(author !== null ? { author } : {}),
    ...(assignees !== undefined ? { assignees } : {}),
    ...(milestone !== undefined ? { milestone } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
  }
}

function gitcodePullRequest(body: Record<string, unknown>): ScmPullRequest {
  const number = positiveIssueNumber(body.number)
  if (number === undefined) throw new ScmError('schema_incompatible', 'GitCode PR 响应缺少合法正整数 number')
  const head = asRecord(body.head)
  const base = asRecord(body.base)
  const prBody = sourceBody(body.body)
  const milestone = sourceMilestone(body.milestone)
  return {
    number,
    title: asText(body.title),
    state: asText(body.state),
    ...(body.draft === true ? { draft: true as const } : {}),
    authorExternalId: asText(asRecord(body.user).login) ?? asText(asRecord(body.user).username),
    participantIds: asArray(body.requested_reviewers)
      .map(item => asText(asRecord(item).login) ?? asText(asRecord(item).username) ?? '')
      .filter(Boolean),
    baseRef: asText(base.ref),
    baseSha: asText(base.sha),
    headRef: asText(head.ref),
    headSha: asText(head.sha),
    mergeCommitSha: asText(body.merge_commit_sha),
    createdAt: parseScmTime(asText(body.created_at), 'gitcode'),
    updatedAt: parseScmTime(asText(body.updated_at), 'gitcode'),
    mergedAt: parseScmTime(asText(body.merged_at), 'gitcode'),
    closedAt: parseScmTime(asText(body.closed_at), 'gitcode'),
    webUrl: asText(body.html_url),
    externalId: asText(body.id),
    kind: 'pullrequest',
    ...(prBody !== undefined ? { body: prBody } : {}),
    labels: asArray(body.labels)
      .map(label => typeof label === 'string' ? label : asText(asRecord(label).name))
      .filter((name): name is string => !!name),
    ...(milestone !== undefined ? { milestone } : {}),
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
  if (!Array.isArray(parsed)) throw new ScmError('schema_incompatible', 'GitCode 列表响应不是数组')
  return parsed
}

function hasNextLink(header: string, apiUrl: string): boolean {
  let expectedOrigin: string
  try {
    expectedOrigin = new URL(apiUrl).origin
  } catch {
    throw new ScmError('scm_config_unsupported', `GitCode API 地址无效：${apiUrl}`)
  }
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part.trim())
    if (!match) continue
    let targetOrigin: string
    try {
      targetOrigin = new URL(match[1]!).origin
    } catch {
      throw new ScmError('schema_incompatible', 'GitCode next link 不是合法 URL')
    }
    if (targetOrigin !== expectedOrigin) throw new ScmError('schema_incompatible', 'GitCode next link 指向跨源主机')
    return true
  }
  return false
}

function parseNonNegativeIntegerHeader(raw: string, name: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) throw new ScmError('schema_incompatible', `GitCode ${name} 分页头不是非负整数：${raw}`)
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value)) throw new ScmError('schema_incompatible', `GitCode ${name} 分页头超出安全整数范围：${raw}`)
  return value
}

function hasMorePages(response: Response, apiUrl: string, page: number, itemsLength: number, perPage: number, path: string): boolean {
  const linkHeader = response.headers.get('link')
  if (linkHeader !== null) return hasNextLink(linkHeader, apiUrl)

  const nextPageHeader = response.headers.get('x-next-page')
  if (nextPageHeader !== null) {
    const next = nextPageHeader.trim()
    if (next === '' || next === '0') return false
    const nextNumber = parseNonNegativeIntegerHeader(next, 'x-next-page')
    if (nextNumber <= page) throw new ScmError('schema_incompatible', `x-next-page 不是严格递增的正整数页码：${nextPageHeader}`)
    return true
  }

  const totalPagesHeader = response.headers.get('x-total-pages') ?? response.headers.get('total_page')
  if (totalPagesHeader !== null) {
    const totalPages = parseNonNegativeIntegerHeader(totalPagesHeader, 'total_page')
    return page < totalPages
  }

  const totalCountHeader = response.headers.get('x-total') ?? response.headers.get('total_count')
  if (totalCountHeader !== null) {
    const totalCount = parseNonNegativeIntegerHeader(totalCountHeader, 'total_count')
    return page * perPage < totalCount
  }

  if (itemsLength < perPage || page === 1) return false
  throw new ScmError('schema_incompatible', `GitCode 第 ${page} 页返回整页（${perPage} 条）却缺少分页头：${path}`)
}

export class GitCodeScmProvider implements ScmBase, Pick<ScmRepositoryReader, 'listRepositories'>, ScmIssueReader {
  readonly id = 'gitcode' as const

  headersFor(connection: ScmConnectionConfig, options: { accept?: string }): Record<string, string> {
    return {
      accept: options.accept ?? 'application/json',
      authorization: `Bearer ${connection.token}`,
    }
  }

  async accountIdentity(call: ScmCallContext, _connection: ScmConnectionConfig): Promise<ScmAccountIdentity> {
    const body = asRecord(await call.json('/user'))
    const accountId = accountIdString(body.id)
    if (!accountId) throw new ScmError('schema_incompatible', '`GET /user` 响应缺少合法 id')
    const login = asText(body.login) ?? asText(body.username)
    if (!login) throw new ScmError('schema_incompatible', '`GET /user` 响应缺少 login')
    return { accountId, login }
  }

  async checkIdentity(call: ScmCallContext, connection: ScmConnectionConfig): Promise<string> {
    return (await this.accountIdentity(call, connection)).login
  }

  async repository(call: ScmCallContext, _connection: ScmConnectionConfig, apiPath: string): Promise<ScmRepository> {
    const { owner, repo } = splitGitCodePath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}`))
    return gitcodeRepository(body, apiPath)
  }

  async listRepositories(call: ScmCallContext, connection: ScmConnectionConfig, options: { page?: string; perPage?: number }): Promise<ScmRepositoryListing> {
    const perPage = clampPerPage(options.perPage, REPOSITORY_PAGE_SIZE)
    const page = positivePage(options.page)
    const path = `/user/repos?per_page=${perPage}&page=${page}&sort=full_name&direction=asc`
    const response = await call.get(path)
    const items = await parseListBody(response)
    const more = hasMorePages(response, connection.apiUrl, page, items.length, perPage, path)
    return { items: items.map(item => gitcodeRepository(asRecord(item))), truncated: more, nextPage: more ? String(page + 1) : null }
  }

  async listIssues(call: ScmCallContext, connection: ScmConnectionConfig, _repositoryId: string, apiPath: string, options: ScmIssueListOptions): Promise<ScmIssueListing> {
    const { owner, repo } = splitGitCodePath(apiPath)
    const page = positivePage(options.page)
    const perPage = clampPerPage(options.perPage, PER_PAGE)
    const maxBytes = checkedMaxResponseBytes(options.maxResponseBytes)
    const sort = options.sort === 'created' ? 'created' : 'updated'
    const direction = options.direction === 'desc' ? 'desc' : 'asc'
    const since = options.updatedAfter ? `&since=${encodeURIComponent(options.updatedAfter.toISOString())}` : ''
    const path = `/repos/${owner}/${repo}/issues?state=all${since}&sort=${sort}&direction=${direction}&per_page=${perPage}&page=${page}`
    const response = await call.get(path, options.maxResponseBytes !== undefined ? { maxBytes } : undefined)
    const items = await parseListBody(response, maxBytes)
    const more = hasMorePages(response, connection.apiUrl, page, items.length, perPage, path)
    return { items: items.map(item => gitcodeIssue(asRecord(item))), truncated: more, nextPage: more ? String(page + 1) : null }
  }

  async getIssue(call: ScmCallContext, _connection: ScmConnectionConfig, _repositoryId: string, apiPath: string, number: number): Promise<ScmIssue> {
    const { owner, repo } = splitGitCodePath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}/issues/${number}`))
    return gitcodeIssue(body)
  }

  async pullRequest(call: ScmCallContext, _connection: ScmConnectionConfig, _repositoryId: string, apiPath: string, number: number): Promise<ScmPullRequest> {
    const { owner, repo } = splitGitCodePath(apiPath)
    const body = asRecord(await call.json(`/repos/${owner}/${repo}/pulls/${number}`))
    return gitcodePullRequest(body)
  }

  async listPullRequests(): Promise<ScmPullRequestListing> {
    throw new ScmError('unsupported_provider', 'GitCode 本期不支持拉取 PR 列表')
  }

  async commits(): Promise<ScmCommit[]> {
    throw new ScmError('unsupported_provider', 'GitCode 本期不支持拉取 PR 提交列表')
  }

  async changes(): Promise<ScmChanges> {
    throw new ScmError('unsupported_provider', 'GitCode 本期不支持拉取 PR 变更差异')
  }

  async headBlobSha(): Promise<string | undefined> {
    throw new ScmError('unsupported_provider', 'GitCode 本期不支持读取文件 blob sha')
  }
}
