// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type Server } from 'node:http'

const PER_PAGE_CEILING = 100

export interface FakeCodehubRepoData {
  id?: number
  visibility?: 'public' | 'internal' | 'private'
  defaultBranch?: string
  updatedAt?: string
  lastActivityAt?: string
  omitWebUrl?: boolean
  omitVisibility?: boolean
  noAccess?: boolean
  issues?: Array<Record<string, unknown>>
  issueDetailOverrides?: Record<string, Record<string, unknown>>
  mergeRequests?: Array<Record<string, unknown>>
  mrDetailOverrides?: Record<string, Record<string, unknown>>
  cicd?: Record<string, { pipelineStatus?: string; pipelineId?: number; pipelineStatusInPipeline?: string }>
  gates?: Record<string, { passed?: boolean; pipelineId?: number }>
  pipelines?: Record<string, Array<{ id: number; status: string; isLatest?: boolean }>>
  commits?: Record<string, { parentIds?: string[]; idOverride?: string }>
  perPageCap?: number
}

export interface FakeScmCodeHub {
  url: string
  token: string
  revokedToken: string
  accountId: number
  username: string
  name: string
  comments: Array<{ projectId: number; issue: number; body: string }>
  requests: Array<{ method: string; path: string; query: URLSearchParams; privateToken: string | undefined; xAuthToken: string | undefined }>
  issueListFetches: number
  mrListFetches: number
  cicdFetches: number
  gateFetches: number
  pipelinesFetches: number
  notePosts: number
  failCicd: boolean
  failGate: boolean
  failPipelines: boolean
  failComments: boolean
  omitNextPage: boolean
  issuesLastPageToken: string
  projectsLastPageToken: string
  mrLastPageToken: string
  invalidNextPage: string | null
  issuesBodyShape: 'wrapper' | 'array' | 'no-issues'
  breakRepoIdentity: boolean
  omitNoteId: boolean
  userBody: Record<string, unknown> | null
  setRepo(fullPath: string, data: FakeCodehubRepoData): void
  removeRepo(fullPath: string): void
  close(): Promise<void>
}

export async function startFakeScmCodeHub(options: { accountId?: number; username?: string; name?: string; token?: string; revokedToken?: string } = {}): Promise<FakeScmCodeHub> {
  const repos = new Map<string, FakeCodehubRepoData>()
  let nextRepoId = 630_000
  const state: FakeScmCodeHub = {
    url: '', token: options.token ?? 'ch_pat_scm_test', revokedToken: options.revokedToken ?? 'ch_pat_scm_revoked',
    accountId: options.accountId ?? 63301, username: options.username ?? 'z0001', name: options.name ?? options.username ?? 'z0001',
    comments: [], requests: [], issueListFetches: 0, mrListFetches: 0, cicdFetches: 0, gateFetches: 0, pipelinesFetches: 0, notePosts: 0,
    failCicd: false, failGate: false, failPipelines: false, failComments: false, omitNextPage: false,
    issuesLastPageToken: '', projectsLastPageToken: '0', mrLastPageToken: '', invalidNextPage: null,
    issuesBodyShape: 'wrapper', breakRepoIdentity: false, omitNoteId: false, userBody: null,
    setRepo(fullPath, data) {
      if (data.id === undefined) data.id = nextRepoId++
      repos.set(fullPath, data)
    },
    removeRepo(fullPath) { repos.delete(fullPath) },
    async close() { await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())) },
  }
  const firstRepo = (): { fullPath: string; data: FakeCodehubRepoData } | undefined => {
    for (const [fullPath, data] of repos) return { fullPath, data }
    return undefined
  }
  const repoById = (id: string): { fullPath: string; data: FakeCodehubRepoData } | undefined => {
    for (const [fullPath, data] of repos) if (String(data.id) === id) return { fullPath, data }
    return undefined
  }
  const repoByKey = (key: string): { fullPath: string; data: FakeCodehubRepoData } | undefined => {
    const direct = repos.get(key)
    if (direct) return { fullPath: key, data: direct }
    return repoById(key)
  }
  const repoBody = (fullPath: string, data: FakeCodehubRepoData): Record<string, unknown> => ({
    id: data.id,
    path_with_namespace: fullPath,
    ...(data.omitWebUrl ? {} : { web_url: `https://codehub.example.test/${fullPath}` }),
    default_branch: data.defaultBranch ?? 'master',
    ...(data.omitVisibility ? {} : { visibility: data.visibility ?? 'internal' }),
    ...(data.updatedAt === undefined ? {} : { updated_at: data.updatedAt }),
    ...(data.lastActivityAt === undefined ? {} : { last_activity_at: data.lastActivityAt }),
    develop_mode: 'normal',
    archived: false,
  })
  const paginate = (rows: Array<Record<string, unknown>>, url: URL, cap: number | undefined, lastPageToken: string): { body: Array<Record<string, unknown>>; headers: Record<string, string> } => {
    const perPage = Math.min(Number(url.searchParams.get('per_page') ?? '20'), cap ?? PER_PAGE_CEILING, PER_PAGE_CEILING)
    const page = Number(url.searchParams.get('page') ?? '1')
    const start = (page - 1) * perPage
    const body = rows.slice(start, start + perPage)
    const headers: Record<string, string> = {
      'x-page': String(page),
      'x-per-page': String(perPage),
      'x-total': String(rows.length),
      'x-total-pages': String(Math.ceil(rows.length / perPage)),
    }
    if (page * perPage < rows.length) headers['x-next-page'] = state.invalidNextPage ?? String(page + 1)
    else headers['x-next-page'] = lastPageToken
    if (state.omitNextPage) delete headers['x-next-page']
    return { body, headers }
  }
  const listRows = (rows: Array<Record<string, unknown>>, url: URL): Array<Record<string, unknown>> => {
    let filtered = rows.slice()
    const updatedAfter = url.searchParams.get('updated_after')
    if (updatedAfter !== null) {
      const threshold = Date.parse(updatedAfter)
      filtered = filtered.filter(row => Date.parse(String(row.updated_at ?? '')) > threshold)
    }
    const orderBy = url.searchParams.get('order_by') ?? 'updated_at'
    const direction = url.searchParams.get('sort') ?? 'asc'
    filtered.sort((left, right) => String(left[orderBy] ?? '').localeCompare(String(right[orderBy] ?? '')))
    if (direction === 'desc') filtered.reverse()
    return filtered
  }
  const server: Server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const privateHeader = request.headers['private-token']
    const xAuthHeader = request.headers['x-auth-token']
    const first = (value: string | string[] | undefined): string | undefined => Array.isArray(value) ? value[0] : value
    state.requests.push({ method: request.method ?? '', path: url.pathname, query: url.searchParams, privateToken: first(privateHeader), xAuthToken: first(xAuthHeader) })
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify(value))
    }
    if (xAuthHeader !== undefined) return json(401, { message: 'x-auth-token is not accepted' })
    if (first(privateHeader) !== state.token) return json(401, { message: 'invalid private token' })
    if (url.pathname === '/user') return json(200, state.userBody ?? { id: state.accountId, username: state.username, name: state.name })
    if (parts[0] !== 'projects') return json(404, { message: `no route for ${url.pathname}` })
    if (parts.length === 1) {
      const rows = [...repos.entries()].map(([fullPath, data]) => repoBody(fullPath, data))
      const page = paginate(rows, url, undefined, state.projectsLastPageToken)
      return json(200, page.body, page.headers)
    }
    const repo = repoByKey(parts[1] ?? '')
    if (parts.length === 2) {
      if (url.searchParams.has('view')) return json(404, { message: 'CH.00402000' })
      const broken = state.breakRepoIdentity ? firstRepo() : undefined
      const resolved = parts[1].match(/^\d+$/) && broken ? broken : repo
      if (!resolved) return json(404, { message: 'CH.00402000' })
      if (resolved.data.noAccess) return json(403, { message: 'CH.00401008' })
      return json(200, repoBody(resolved.fullPath, resolved.data))
    }
    if (!repo) return json(404, { message: 'CH.00402000' })
    if (repo.data.noAccess) return json(403, { message: 'CH.00401008' })
    const projectId = Number(repo.data.id)
    const mrIid = parts[3]
    if (parts.length === 3 && parts[2] === 'issues' && request.method === 'GET') {
      state.issueListFetches += 1
      const filtered = listRows(repo.data.issues ?? [], url)
      const counts = {
        opened: filtered.filter(row => row.state === 'opened').length,
        closed: filtered.filter(row => row.state === 'closed').length,
        all: filtered.length,
      }
      const page = paginate(filtered, url, repo.data.perPageCap, state.issuesLastPageToken)
      if (state.issuesBodyShape === 'array') return json(200, page.body, page.headers)
      if (state.issuesBodyShape === 'no-issues') return json(200, counts, page.headers)
      return json(200, { ...counts, issues: page.body }, page.headers)
    }
    if (parts.length === 4 && parts[2] === 'issues' && request.method === 'GET') {
      const row = (repo.data.issues ?? []).find(item => String(item.iid) === mrIid)
      if (!row) return json(404, { message: 'CH.00402000' })
      return json(200, { ...row, ...(repo.data.issueDetailOverrides?.[mrIid] ?? {}) })
    }
    if (parts.length === 5 && parts[2] === 'issues' && parts[4] === 'notes' && request.method === 'POST') {
      state.notePosts += 1
      const row = (repo.data.issues ?? []).find(item => String(item.iid) === mrIid)
      if (!row) return json(404, { message: 'CH.00402000' })
      if (state.failComments) return json(500, { message: 'fake notes outage' })
      const parsed = JSON.parse(body || '{}') as { body?: unknown }
      const noteBody = typeof parsed.body === 'string' ? parsed.body : ''
      state.comments.push({ projectId, issue: Number(mrIid), body: noteBody })
      return json(201, {
        ...(state.omitNoteId ? {} : { id: 90_000 + state.comments.length }),
        body: noteBody,
        type: 'DiscussionNote',
        system: false,
        noteable_iid: Number(mrIid),
        noteable_type: 'Issue',
      })
    }
    if (parts.length === 4 && parts[2] === 'isource' && parts[3] === 'merge_requests' && request.method === 'GET') {
      state.mrListFetches += 1
      let rows = repo.data.mergeRequests ?? []
      if (url.searchParams.get('view') === 'basic') rows = rows.map(row => {
        const { gate_check: _dropped, ...rest } = row
        return rest
      })
      const page = paginate(listRows(rows, url), url, repo.data.perPageCap, state.mrLastPageToken)
      return json(200, page.body, page.headers)
    }
    if (parts.length === 4 && parts[2] === 'merge_requests' && request.method === 'GET') {
      const row = (repo.data.mergeRequests ?? []).find(item => String(item.iid) === mrIid)
      if (!row) return json(404, { message: 'CH.00402000' })
      return json(200, { pipeline_status: '', gate_check: '', head_pipeline_id: '', ...row, iid: Number(mrIid), ...(repo.data.mrDetailOverrides?.[mrIid] ?? {}) })
    }
    if (parts.length === 5 && parts[2] === 'merge_requests' && parts[4] === 'latest_cicd_data' && request.method === 'GET') {
      state.cicdFetches += 1
      if (state.failCicd) return json(500, { message: 'fake cicd outage' })
      const config = repo.data.cicd?.[mrIid] ?? {}
      const pipelineStatus = config.pipelineStatus ?? ''
      return json(200, {
        pipeline_status: pipelineStatus,
        mr_id: Number(mrIid),
        ...(config.pipelineId === undefined
          ? { pipeline: null }
          : { pipeline: { id: config.pipelineId, status: config.pipelineStatusInPipeline ?? pipelineStatus, stages: [] } }),
      })
    }
    if (parts.length === 5 && parts[2] === 'merge_requests' && parts[4] === 'gate' && request.method === 'GET') {
      state.gateFetches += 1
      if (state.failGate) return json(500, { message: 'fake gate outage' })
      const config = repo.data.gates?.[mrIid] ?? {}
      return json(200, {
        project: projectId,
        mr_id: Number(mrIid),
        pipeline_id: config.pipelineId ?? 1,
        ...(config.passed === undefined ? {} : { passed: config.passed }),
        codequality_check: [],
      })
    }
    if (parts.length === 3 && parts[2] === 'pipelines' && request.method === 'GET') {
      state.pipelinesFetches += 1
      if (state.failPipelines) return json(500, { message: 'fake pipelines outage' })
      const sha = url.searchParams.get('sha') ?? ''
      const rows = (repo.data.pipelines?.[sha] ?? []).map(pipeline => ({
        id: pipeline.id,
        sha,
        status: pipeline.status,
        ...(pipeline.isLatest === undefined ? {} : { is_latest: pipeline.isLatest }),
      }))
      return json(200, rows)
    }
    if (parts.length === 5 && parts[2] === 'repository' && parts[3] === 'commits' && request.method === 'GET') {
      const entry = repo.data.commits?.[parts[4] ?? '']
      if (!entry) return json(404, { message: 'CH.00402000' })
      return json(200, {
        id: entry.idOverride ?? parts[4],
        short_id: (parts[4] ?? '').slice(0, 8),
        authored_date: '2026-10-19T08:00:00.000+08:00',
        committed_date: '2026-10-19T08:00:00.000+08:00',
        created_at: '2026-10-19T08:00:00.000+08:00',
        author_email: 'dev@example.test',
        author_name: 'dev',
        parent_ids: entry.parentIds ?? [],
      })
    }
    return json(404, { message: `no route for ${url.pathname}` })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return state
}
