// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'

export type FakeGitCodePaginationMode = 'total_page' | 'link' | 'x-next-page' | 'x-total-pages' | 'x-total' | 'none'

export interface FakeGitCodeRepoData {
  id?: number
  private?: boolean | 0 | 1
  public?: boolean
  omitPrivacy?: boolean
  issues: Array<Record<string, unknown>>
  pulls?: Record<string, Record<string, unknown>>
  perPageCap?: number
}

export interface FakeScmGitCode {
  url: string
  origin: string
  token: string
  revokedToken: string
  paginationMode: FakeGitCodePaginationMode
  crossOriginNextLink: boolean
  rateLimitOnce: { retryAfter?: string; reset?: string } | null
  user: Record<string, unknown>
  issueListRequests: Array<{ sort: string; direction: string; perPage: string; page: string; since: string | null }>
  repoListRequests: Array<{ perPage: string | null; page: string | null; sort: string | null; direction: string | null }>
  repoRequests: string[]
  repoIds: Map<string, number>
  setRepo(owner: string, repo: string, data: FakeGitCodeRepoData): void
  removeRepo(owner: string, repo: string): void
  close(): Promise<void>
}

export async function startFakeScmGitCode(userOverrides: Record<string, unknown> = {}): Promise<FakeScmGitCode> {
  const repos = new Map<string, FakeGitCodeRepoData>()
  const repoIds = new Map<string, number>()
  let nextRepoId = 20_000
  const state: FakeScmGitCode = {
    url: '',
    origin: '',
    token: 'gc_pat_test',
    revokedToken: 'gc_pat_revoked',
    paginationMode: 'total_page',
    crossOriginNextLink: false,
    rateLimitOnce: null,
    user: { id: '64e5ed8f7e20aa73efcbc302', login: 'gitcode-tester', ...userOverrides },
    issueListRequests: [],
    repoListRequests: [],
    repoRequests: [],
    repoIds,
    setRepo(owner, repo, data) {
      const key = `${owner}/${repo}`
      repos.set(key, data)
      if (data.id !== undefined) repoIds.set(key, data.id)
      else if (!repoIds.has(key)) repoIds.set(key, nextRepoId++)
    },
    removeRepo(owner, repo) {
      const key = `${owner}/${repo}`
      repos.delete(key)
    },
    async close() {
      await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
    },
  }

  const repoPayload = (key: string, data: FakeGitCodeRepoData): Record<string, unknown> => ({
    id: data.id ?? repoIds.get(key),
    full_name: key,
    web_url: `${state.origin}/${key}`,
    default_branch: 'main',
    updated_at: '2026-11-01T08:00:00+08:00',
    ...(data.omitPrivacy ? {} : data.private !== undefined ? { private: data.private } : data.public !== undefined ? { public: data.public } : { private: false }),
  })

  const paginationHeaders = (pathname: string, queryOf: (targetPage: number) => string, page: number, perPage: number, total: number): Record<string, string> => {
    const totalPages = Math.ceil(total / perPage)
    const hasMore = page * perPage < total
    if (state.paginationMode === 'none') return {}
    if (state.paginationMode === 'total_page') {
      return { total_count: String(total), total_page: String(totalPages) }
    }
    if (state.paginationMode === 'x-next-page') {
      return { 'x-next-page': hasMore ? String(page + 1) : '' }
    }
    if (state.paginationMode === 'x-total-pages') {
      return { 'x-total-pages': String(totalPages) }
    }
    if (state.paginationMode === 'x-total') {
      return { 'x-total': String(total) }
    }
    const baseOrigin = state.crossOriginNextLink ? 'https://evil.example.invalid' : state.origin
    const links: string[] = []
    if (page > 1) links.push(`<${state.origin}${pathname}?${queryOf(page - 1)}>; rel="prev"`)
    if (hasMore) links.push(`<${baseOrigin}${pathname}?${queryOf(page + 1)}>; rel="next"`)
    return links.length > 0 ? { link: links.join(', ') } : {}
  }

  const listPage = (items: Array<Record<string, unknown>>, url: URL, cap?: number): { body: Array<Record<string, unknown>>; headers: Record<string, string> } => {
    const since = url.searchParams.get('since')
    const sort = url.searchParams.get('sort') ?? 'created'
    const direction = url.searchParams.get('direction') ?? 'desc'
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '20'), cap ?? Number.MAX_SAFE_INTEGER)
    const page = Number(url.searchParams.get('page') ?? '1')
    let rows = items.slice()
    if (since) rows = rows.filter(item => String(item.updated_at ?? '') > since)
    if (sort === 'updated') rows.sort((left, right) => String(left.updated_at ?? '').localeCompare(String(right.updated_at ?? '')))
    else rows.sort((left, right) => String(left.created_at ?? left.updated_at ?? '').localeCompare(String(right.created_at ?? right.updated_at ?? '')))
    if (direction === 'desc') rows.reverse()
    const start = (page - 1) * perPage
    const body = rows.slice(start, start + perPage)
    const queryOf = (targetPage: number) => [
      `page=${targetPage}`,
      `per_page=${perPage}`,
      `sort=${sort}`,
      `direction=${direction}`,
      since ? `since=${encodeURIComponent(since)}` : '',
    ].filter(Boolean).join('&')
    const headers = paginationHeaders(url.pathname, queryOf, page, perPage, rows.length)
    return { body, headers }
  }

  const server = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify(value))
    }
    if (!url.pathname.startsWith('/api/v5/')) return json(404, { message: 'Not Found' })
    const relative = url.pathname.slice('/api/v5'.length)
    const parts = relative.split('/').filter(Boolean).map(decodeURIComponent)
    const auth = request.headers.authorization ?? ''
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!bearer || bearer === state.revokedToken || bearer !== state.token) {
      return json(401, { message: '401 Unauthorized' })
    }
    if (state.rateLimitOnce !== null) {
      const limit = state.rateLimitOnce
      state.rateLimitOnce = null
      return json(429, { message: 'Too Many Requests' }, {
        ...(limit.retryAfter === undefined ? {} : { 'retry-after': limit.retryAfter }),
        ...(limit.reset === undefined ? {} : { 'x-ratelimit-reset': limit.reset }),
      })
    }
    if (parts[0] === 'user' && parts.length === 1 && request.method === 'GET') {
      return json(200, state.user)
    }
    if (parts[0] === 'user' && parts[1] === 'repos' && parts.length === 2 && request.method === 'GET') {
      state.repoListRequests.push({
        perPage: url.searchParams.get('per_page'),
        page: url.searchParams.get('page'),
        sort: url.searchParams.get('sort'),
        direction: url.searchParams.get('direction'),
      })
      const perPage = Math.max(1, Number(url.searchParams.get('per_page') ?? '20'))
      const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
      const direction = url.searchParams.get('direction') === 'desc' ? 'desc' : 'asc'
      const rows = [...repos.entries()]
        .map(([key, data]) => repoPayload(key, data))
        .sort((left, right) => String(left.full_name).localeCompare(String(right.full_name)) * (direction === 'desc' ? -1 : 1))
      const start = (page - 1) * perPage
      const body = rows.slice(start, start + perPage)
      const sort = url.searchParams.get('sort') ?? 'full_name'
      const headers = paginationHeaders(
        url.pathname,
        targetPage => `page=${targetPage}&per_page=${perPage}&sort=${sort}&direction=${direction}`,
        page,
        perPage,
        rows.length,
      )
      return json(200, body, headers)
    }
    if (parts[0] === 'repos' && parts.length >= 3) {
      const [owner, repo] = [parts[1]!, parts[2]!]
      const key = `${owner}/${repo}`
      const data = repos.get(key)
      if (parts.length === 3 && request.method === 'GET') {
        state.repoRequests.push(key)
        if (!data) return json(404, { message: 'Repository not found' })
        return json(200, repoPayload(key, data))
      }
      if (parts.length === 4 && parts[3] === 'issues' && request.method === 'GET') {
        if (!data) return json(404, { message: 'Repository not found' })
        state.issueListRequests.push({
          sort: url.searchParams.get('sort') ?? '',
          direction: url.searchParams.get('direction') ?? '',
          perPage: url.searchParams.get('per_page') ?? '',
          page: url.searchParams.get('page') ?? '',
          since: url.searchParams.get('since'),
        })
        const page = listPage(data.issues, url, data.perPageCap)
        return json(200, page.body, page.headers)
      }
      if (parts.length === 5 && parts[3] === 'issues' && request.method === 'GET') {
        const item = data?.issues.find(entry => String(entry.number) === parts[4])
        if (!item) return json(404, { message: 'Issue not found' })
        return json(200, item)
      }
      if (parts.length === 5 && parts[3] === 'pulls' && request.method === 'GET') {
        const detail = data?.pulls?.[parts[4]!]
        if (!detail) return json(404, { message: 'Pull request not found' })
        return json(200, detail)
      }
    }
    return json(404, { message: 'Not Found' })
  })

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  state.origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  state.url = `${state.origin}/api/v5`
  return state
}
