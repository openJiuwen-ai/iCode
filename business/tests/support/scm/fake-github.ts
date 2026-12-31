// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'

export interface FakeScmRepoData {
  id?: number
  private?: boolean
  issues: Array<Record<string, unknown>>
  pulls?: Record<string, { head: { ref: string; sha: string }; merged_at?: string; draft?: boolean; overrides?: Record<string, unknown> }>
  checks?: Record<string, Array<{ conclusion: string | null }>>
  commits?: Record<string, { parents?: string[] }>
  perPageCap?: number
}

export interface FakeScmGitHub {
  url: string
  webhookSecret: string
  token: string
  revokedToken: string
  comments: Array<{ owner: string; repo: string; issue: number; body: string }>
  issueListFetches: number
  pullListFetches: number
  pullDetailFetches: number
  failChecks: boolean
  failComments: boolean
  delayMs: number
  rateLimitOnce: { retryAfter?: string; reset?: string } | null
  omitNextLink: boolean
  omitChecksTotalCount: boolean
  user: Record<string, unknown>
  repoIdOverride: string | number | null
  issueListRequests: Array<{ sort: string; direction: string; perPage: string; page: string; since: string | null }>
  repoListRequests: Array<{ perPage: string | null; page: string | null; sort: string | null; direction: string | null }>
  repoIds: Map<string, number>
  setRepo(owner: string, repo: string, data: FakeScmRepoData): void
  removeRepo(owner: string, repo: string): void
  close(): Promise<void>
}

const ISSUE_SINCE_FLOOR = '1971-01-01T00:00:00Z'

export async function startFakeScmGitHub(): Promise<FakeScmGitHub> {
  const repos = new Map<string, FakeScmRepoData>()
  const repoIds = new Map<string, number>()
  const reposById = new Map<number, string>()
  let nextRepoId = 1_000
  const state: FakeScmGitHub = {
    url: '', webhookSecret: 'whsec-scm-test', token: 'ghp_scm_test', revokedToken: 'ghp_scm_revoked',
    comments: [], issueListFetches: 0, pullListFetches: 0, pullDetailFetches: 0,
    failChecks: false, failComments: false, delayMs: 0, rateLimitOnce: null, omitNextLink: false, omitChecksTotalCount: false, repoIds,
    user: { login: 'octo-scm-test', id: 9001 }, repoIdOverride: null, issueListRequests: [], repoListRequests: [],
    setRepo(owner, repo, data) {
      const key = `${owner}/${repo}`
      repos.set(key, data)
      if (data.id !== undefined) repoIds.set(key, data.id)
      else if (!repoIds.has(key)) repoIds.set(key, nextRepoId++)
      reposById.set(repoIds.get(key)!, key)
    },
    removeRepo(owner, repo) {
      const key = `${owner}/${repo}`
      const id = repoIds.get(key)
      if (id !== undefined && reposById.get(id) === key) reposById.delete(id)
      repos.delete(key)
    },
    async close() { await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())) },
  }
  const repoPayload = (key: string, data: FakeScmRepoData): Record<string, unknown> => ({
    id: data.id ?? repoIds.get(key),
    full_name: key,
    html_url: `${state.url}/${key}`,
    default_branch: 'main',
    updated_at: '2026-11-01T00:00:00Z',
    ...(typeof data.private === 'boolean' ? { private: data.private } : {}),
  })
  const linkHeader = (pathname: string, queryOf: (targetPage: number) => string, page: number, hasMore: boolean): Record<string, string> => {
    if (state.omitNextLink) return {}
    const links: string[] = []
    if (page > 1) links.push(`<${state.url}${pathname}?${queryOf(page - 1)}>; rel="prev"`)
    if (hasMore) links.push(`<${state.url}${pathname}?${queryOf(page + 1)}>; rel="next"`)
    return links.length > 0 ? { link: links.join(', ') } : {}
  }
  const listPage = (items: Array<Record<string, unknown>>, url: URL, cap?: number): { body: Array<Record<string, unknown>>; headers: Record<string, string> } => {
    const since = url.searchParams.get('since')
    const sort = url.searchParams.get('sort') ?? 'created'
    const direction = url.searchParams.get('direction') ?? 'desc'
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '30'), cap ?? Number.MAX_SAFE_INTEGER)
    const page = Number(url.searchParams.get('page') ?? '1')
    let rows = items.slice()
    if (since) rows = rows.filter(item => String(item.updated_at ?? '') > since)
    if (sort === 'updated') rows.sort((left, right) => String(left.updated_at ?? '').localeCompare(String(right.updated_at ?? '')))
    if (direction === 'desc') rows.reverse()
    const start = (page - 1) * perPage
    const body = rows.slice(start, start + perPage)
    const hasMore = start + perPage < rows.length
    const queryOf = (targetPage: number) => [`page=${targetPage}`, `per_page=${perPage}`, sort === 'updated' ? 'sort=updated' : '', `direction=${direction}`, since ? `since=${encodeURIComponent(since)}` : ''].filter(Boolean).join('&')
    const headers = linkHeader(url.pathname, queryOf, page, hasMore)
    return { body, headers }
  }
  const pullList = (data: FakeScmRepoData): Array<Record<string, unknown>> =>
    data.issues.filter(item => item.pull_request).map(item => {
      const detail = data.pulls?.[String(item.number)]
      return { ...item, head: detail?.head ?? { ref: `feat/${item.number}`, sha: `sha${item.number}` }, merged_at: detail?.merged_at ?? null, draft: detail?.draft ?? item.draft === true, ...(detail?.overrides ?? {}) }
    })
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(value)) }
    const bearer = (request.headers.authorization ?? '').startsWith('Bearer ') ? (request.headers.authorization ?? '').slice(7) : ''
    if (parts[0] === 'user' && parts.length === 1 && request.method === 'GET') {
      if (bearer === state.revokedToken) return json(401, { message: 'Bad credentials' })
      return json(200, state.user)
    }
    if (parts[0] === 'user' && parts[1] === 'repos' && parts.length === 2 && request.method === 'GET') {
      if (bearer === state.revokedToken) return json(401, { message: 'Bad credentials' })
      state.repoListRequests.push({ perPage: url.searchParams.get('per_page'), page: url.searchParams.get('page'), sort: url.searchParams.get('sort'), direction: url.searchParams.get('direction') })
      const perPage = Math.max(1, Number(url.searchParams.get('per_page') ?? '30'))
      const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
      const direction = url.searchParams.get('direction') === 'desc' ? 'desc' : 'asc'
      const rows = [...repos.entries()]
        .map(([key, data]) => repoPayload(key, data))
        .sort((left, right) => String(left.full_name).localeCompare(String(right.full_name)) * (direction === 'desc' ? -1 : 1))
      const start = (page - 1) * perPage
      const body = rows.slice(start, start + perPage)
      const hasMore = start + perPage < rows.length
      const sort = url.searchParams.get('sort') ?? 'full_name'
      const headers = linkHeader('/user/repos', targetPage => `page=${targetPage}&per_page=${perPage}&sort=${sort}&direction=${direction}`, page, hasMore)
      return json(200, body, headers)
    }
    if (parts[0] === 'repositories' && parts.length === 2 && request.method === 'GET') {
      if (bearer === state.revokedToken) return json(401, { message: 'Bad credentials' })
      const key = reposById.get(Number(parts[1]))
      const data = key === undefined ? undefined : repos.get(key)
      if (!key || !data) return json(404, { message: 'Not Found' })
      const payload = repoPayload(key, data)
      return json(200, state.repoIdOverride !== null ? { ...payload, id: state.repoIdOverride } : payload)
    }
    if (parts[0] === 'repos' && parts.length >= 3) {
      if (state.delayMs > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, state.delayMs))
      const auth = request.headers.authorization ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      if (token === state.revokedToken) return json(401, { message: 'Bad credentials' })
      const [owner, repo] = [parts[1], parts[2]]
      const key = `${owner}/${repo}`
      const data = repos.get(key)
      if (state.rateLimitOnce !== null) {
        const limit = state.rateLimitOnce
        state.rateLimitOnce = null
        return json(403, { message: 'API rate limit exceeded' }, {
          'x-ratelimit-remaining': '0',
          ...(limit.retryAfter === undefined ? {} : { 'retry-after': limit.retryAfter }),
          ...(limit.reset === undefined ? {} : { 'x-ratelimit-reset': limit.reset }),
        })
      }
      if (parts.length === 3 && request.method === 'GET') {
        if (!data) return json(404, { message: 'Not Found' })
        return json(200, repoPayload(key, data))
      }
      if (parts.length === 4 && parts[3] === 'issues' && request.method === 'GET') {
        if (!data) return json(404, { message: 'Not Found' })
        state.issueListFetches += 1
        state.issueListRequests.push({ sort: url.searchParams.get('sort') ?? '', direction: url.searchParams.get('direction') ?? '', perPage: url.searchParams.get('per_page') ?? '', page: url.searchParams.get('page') ?? '', since: url.searchParams.get('since') })
        const since = url.searchParams.get('since')
        if (since !== null && since < ISSUE_SINCE_FLOOR) return json(200, [])
        const page = listPage(data.issues, url, data.perPageCap)
        return json(200, page.body, page.headers)
      }
      if (parts.length === 5 && parts[3] === 'issues' && request.method === 'GET') {
        const item = data?.issues.find(entry => String(entry.number) === parts[4])
        if (!item) return json(404, { message: 'Not Found' })
        return json(200, item)
      }
      if (parts.length === 4 && parts[3] === 'pulls' && request.method === 'GET') {
        if (!data) return json(404, { message: 'Not Found' })
        state.pullListFetches += 1
        const page = listPage(pullList(data), url, data.perPageCap)
        return json(200, page.body, page.headers)
      }
      if (parts.length === 5 && parts[3] === 'pulls' && request.method === 'GET') {
        state.pullDetailFetches += 1
        const detail = data?.pulls?.[parts[4]]
        if (!detail) return json(404, { message: 'Not Found' })
        const item = data?.issues.find(entry => String(entry.number) === parts[4]) ?? {}
        return json(200, {
          ...item, number: Number(parts[4]), head: detail.head, merged_at: detail.merged_at ?? null,
          draft: detail.draft ?? item.draft === true, state: item.state ?? 'open',
          title: item.title ?? `PR ${parts[4]}`, updated_at: item.updated_at ?? new Date(0).toISOString(),
          ...(detail.overrides ?? {}),
        })
      }
      if (parts.length === 5 && parts[3] === 'commits' && request.method === 'GET') {
        const entry = data?.commits?.[parts[4]]
        if (!entry) return json(404, { message: 'Not Found' })
        return json(200, {
          sha: parts[4],
          commit: { author: { name: 'fixture', email: 'fixture@scm.test', date: '2026-11-01T00:00:00Z' }, committer: { name: 'fixture', date: '2026-11-01T00:00:00Z' } },
          parents: entry.parents ?? [],
        })
      }
      if (parts.length === 6 && parts[3] === 'commits' && parts[5] === 'check-runs' && request.method === 'GET') {
        if (state.failChecks) return json(500, { message: 'fake check-runs outage' })
        const runs = data?.checks?.[parts[4]] ?? []
        const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '30'), data?.perPageCap ?? Number.MAX_SAFE_INTEGER)
        const page = Number(url.searchParams.get('page') ?? '1')
        const start = (page - 1) * perPage
        return json(200, { ...(state.omitChecksTotalCount ? {} : { total_count: runs.length }), check_runs: runs.slice(start, start + perPage) },
          linkHeader(url.pathname, targetPage => `page=${targetPage}&per_page=${perPage}`, page, start + perPage < runs.length))
      }
      if (parts.length === 6 && parts[3] === 'issues' && parts[5] === 'comments' && request.method === 'POST') {
        if (state.failComments) return json(500, { message: 'fake comments outage' })
        if (!data) return json(404, { message: 'Not Found' })
        state.comments.push({ owner, repo, issue: Number(parts[4]), body: (JSON.parse(body) as { body: string }).body })
        return json(201, { id: state.comments.length })
      }
    }
    return json(404, { message: 'Not Found' })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return state
}

export const fakeGithubWebhookSignature = (secret: string, body: string): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
