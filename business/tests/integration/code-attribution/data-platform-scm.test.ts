// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { type ScmConnectionConfig } from '../../../../framework/shared/scm/contract.js'
import { ScmClient } from '../../../../framework/shared/scm/scm-client.js'
import { checkConnections, loadConnections } from '../../../../business/domain/code-attribution/src/service/scm-registry.js'


interface RecordedRequest {
  method: string
  path: string
  query: URLSearchParams
  headers: Record<string, string | string[] | undefined>
}

async function loopbackScm(handler: (request: IncomingMessage, url: URL, response: ServerResponse) => boolean | Promise<boolean>): Promise<{ server: Server; origin: string; requests: RecordedRequest[]; close(): Promise<void> }> {
  const requests: RecordedRequest[] = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push({ method: request.method ?? '', path: url.pathname, query: url.searchParams, headers: { ...request.headers } })
    const handled = await handler(request, url, response)
    if (!handled) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ message: `no route for ${url.pathname}` }))
    }
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    server, origin, requests,
    close: async () => { server.close(); await once(server, 'close') },
  }
}

const connectionOver = (origin: string, overrides: Partial<ScmConnectionConfig> = {}): ScmConnectionConfig => ({
  id: 'conn-1', provider: 'codehub', apiUrl: origin, token: 'stub-token',
  repositoryHosts: ['codehub.example.test'], requestsPerSecond: 50, syncWindowDays: 90, ...overrides,
})

const json = (response: ServerResponse, body: unknown, headers: Record<string, string> = {}): void => {
  response.writeHead(200, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

const codehubMr = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  iid: 1, title: 'stub', state: 'merged', author: { username: 'dev' }, assignees: [],
  target_branch: 'main', source_branch: 'feat', sha: 'head-sha', merge_commit_sha: 'm-sha',
  created_at: '2026-10-01T08:00:00+08:00', updated_at: '2026-10-02T08:00:00+08:00',
  merged_at: '2026-10-02T08:00:00+08:00', closed_at: '2026-10-02T08:00:00+08:00',
  web_url: 'https://codehub.example.test/mr/1', id: 'ext-1',
  ...overrides,
})

caseTest('代码归因：SCM 取消 · 令牌桶等待可取消，停止后不再向代码仓发出请求', {
  category: 'unit', reason: 'Exhausts a real SCM connector token bucket and cancels its next request before it reaches loopback HTTP.',
  timeout: 10_000,
}, async () => {
  const stub = await loopbackScm((_request, url, response) => {
    if (url.pathname !== '/projects/Div%2FTeam%2FRepo') return false
    json(response, { id: 42, path_with_namespace: 'Div/Team/Repo', full_path: 'Div/Team/Repo', default_branch: 'main', visibility: 'internal' })
    return true
  })
  try {
    const connection = connectionOver(stub.origin, { requestsPerSecond: 1 })
    const scm = new ScmClient()
    await scm.repository(connection, 'Div/Team/Repo')
    const controller = new AbortController()
    const pending = scm.repository(connection, 'Div/Team/Repo', { requests: 2, deadlineMs: Date.now() + 8000, signal: controller.signal })
    controller.abort()
    await checkpoint.rejects(pending, { name: 'AbortError' })
    checkpoint.equal(stub.requests.length, 1)
  } finally { await stub.close() }
})

caseTest('代码归因：MR 发现（09 §3.1/§3.5）· CodeHub 列表：state=all + updated_after（+08:00 ISO）+ 降序 x-next-page 续跑，未合入条目留给发现阶段过滤', {
  category: 'unit', reason: 'Drives the real SCM connector against a loopback HTTP stub; no external service or database is exercised.',
  timeout: 20_000,
}, async () => {
  const pages: Record<string, Record<string, unknown>[]> = {
    '1': [
      codehubMr({ iid: 13, updated_at: '2026-10-20T09:00:00+08:00' }),
      codehubMr({ iid: 11, state: 'opened', merged_at: null, closed_at: null, updated_at: '2026-10-19T09:00:00+08:00' }),
      codehubMr({ iid: 12, state: 'closed', merged_at: null, closed_at: '2026-10-18T09:00:00+08:00', updated_at: '2026-10-18T09:00:00+08:00' }),
    ],
    '2': [codehubMr({ iid: 14, updated_at: '2026-10-17T09:00:00+08:00' })],
  }
  const stub = await loopbackScm((_request, url, response) => {
    if (url.pathname === '/projects/Div%2FTeam%2FRepo') { json(response, { id: 42, path_with_namespace: 'Div/Team/Repo', full_path: 'Div/Team/Repo', default_branch: 'main', visibility: 'internal' }); return true }
    if (url.pathname === '/projects/42/isource/merge_requests') {
      const page = url.searchParams.get('page') ?? '1'
      const body = pages[page] ?? []
      json(response, body, page === '1' ? { 'x-next-page': '2' } : {})
      return true
    }
    return false
  })
  try {
    const client = new ScmClient()
    const connection = connectionOver(stub.origin)
    const updatedAfter = new Date('2026-10-01T00:00:00Z')
    const listed = await client.listPullRequests(connection, '42', 'Div/Team/Repo', { updatedAfter }, { requests: 12, deadlineMs: Date.now() + 8_000 })
    checkpoint.deepEqual(listed.items.map(item => item.number), [13, 11, 12, 14])
    checkpoint.equal(listed.items.filter(item => item.mergedAt === null).length, 2, '连接器不再丢弃未合入条目')
    checkpoint.equal(listed.truncated, false, '两页就到底的列表不是截断')
    checkpoint.equal(listed.nextPage, null)
    const listing = stub.requests.filter(request => request.path === '/projects/42/isource/merge_requests')
    checkpoint.equal(listing.length, 2, '必须跟随 x-next-page 翻到第二页')
    const first = listing[0]!.query
    checkpoint.equal(first.get('state'), 'all', 'state=merged 待实测（D9）：用 state=all + 本地过滤，不做运行期能力探测')
    checkpoint.equal(first.get('order_by'), 'updated_at')
    checkpoint.equal(first.get('sort'), 'desc', '降序：第 1 页是窗口内最新的一段，截断只发生在更旧的区间')
    checkpoint.equal(first.get('per_page'), '100')
    checkpoint.match(first.get('updated_after') ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/, 'updated_after 必须是 +08:00 ISO')
    checkpoint.equal(new Date(`2026-10-01T08:00:00${first.get('updated_after')!.slice(-6)}`).getTime(), updatedAfter.getTime(), 'updated_after 表示的是同一时刻')
    checkpoint.equal(listing[1]!.query.get('page'), '2')
    checkpoint.equal(stub.requests[0]!.headers['private-token'], 'stub-token', 'CodeHub 连接必须带 Private-Token 头')
  } finally {
    await stub.close()
  }
})

caseTest('代码归因：MR 发现（09 §3.1/§3.5）· GitHub 列表：state=closed + 降序 + 客户端在窗口起点停下（不翻全历史）', {
  category: 'unit', reason: 'Drives the real SCM connector against a loopback HTTP stub; no external service or database is exercised.',
  timeout: 20_000,
}, async () => {
  const pr = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    number: 1, title: 'stub', state: 'closed', user: { login: 'dev' }, requested_reviewers: [],
    head: { ref: 'feat', sha: 'head-sha' }, base: { ref: 'main', sha: 'base-sha' }, merge_commit_sha: 'm-sha',
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-18T00:00:00Z',
    merged_at: '2026-10-18T00:00:00Z', closed_at: '2026-10-18T00:00:00Z',
    html_url: 'https://github.example.test/pr/1', id: 1,
    ...overrides,
  })
  const pages: Record<string, Record<string, unknown>[]> = {
    '1': [
      pr({ number: 21, updated_at: '2026-10-20T00:00:00Z', merged_at: '2026-10-20T00:00:00Z' }),
      pr({ number: 22, updated_at: '2026-10-19T00:00:00Z', merged_at: null, closed_at: '2026-10-19T00:00:00Z' }),
      pr({ number: 23, updated_at: '2026-10-18T00:00:00Z' }),
      pr({ number: 24, updated_at: '2026-09-01T00:00:00Z', merged_at: '2026-09-01T00:00:00Z' }),
      pr({ number: 25, updated_at: '2026-08-01T00:00:00Z', merged_at: '2026-08-01T00:00:00Z' }),
    ],
    '2': [pr({ number: 26, updated_at: '2026-07-01T00:00:00Z', merged_at: '2026-07-01T00:00:00Z' })],
  }
  const stub = await loopbackScm((_request, url, response) => {
    if (url.pathname === '/repos/div/team-repo/pulls') {
      const page = url.searchParams.get('page') ?? '1'
      json(response, pages[page] ?? [])
      return true
    }
    return false
  })
  try {
    const client = new ScmClient()
    const connection = connectionOver(stub.origin, { id: 'gh-1', provider: 'github', repositoryHosts: ['github.example.test'] })
    const updatedAfter = new Date('2026-10-10T00:00:00Z')
    const listed = await client.listPullRequests(connection, '', 'div/team-repo', { updatedAfter }, { requests: 12, deadlineMs: Date.now() + 8_000 })
    checkpoint.deepEqual(listed.items.map(item => item.number), [21, 22, 23])
    checkpoint.equal(listed.truncated, false)
    const listing = stub.requests.filter(request => request.path === '/repos/div/team-repo/pulls')
    checkpoint.equal(listing.length, 1, '降序下第一个窗口外条目就是边界：立即停止，不翻更旧的页')
    const first = listing[0]!.query
    checkpoint.equal(first.get('state'), 'closed', 'open 的 PR 不可能已合入：用 state=closed 缩小列表')
    checkpoint.equal(first.get('sort'), 'updated')
    checkpoint.equal(first.get('direction'), 'desc', '降序：升序在无 updated_after 的提供方上会从全历史最旧一条开始翻页')
    checkpoint.equal(first.get('per_page'), '100')
    checkpoint.equal(first.get('page'), '1')
    checkpoint.equal(stub.requests[0]!.headers.authorization, 'Bearer stub-token', 'GitHub 连接必须带 Bearer 头')
  } finally {
    await stub.close()
  }
})

caseTest('代码归因：MR 发现（09 §3.1/§3.5）· 分页上限到顶时显式报告截断与续跑令牌：不把"只看了前 3 页"当成"窗口内就这么多"', {
  category: 'unit', reason: 'Drives the real SCM connector pagination cap against a loopback HTTP stub; no external service or database is exercised.',
  timeout: 20_000,
}, async () => {
  const page = (index: number): Record<string, unknown>[] => Array.from({ length: 100 }, (_, offset) => codehubMr({
    iid: (index - 1) * 100 + offset + 1,
    updated_at: `2026-10-${String(21 - index).padStart(2, '0')}T09:00:00+08:00`,
  }))
  const stub = await loopbackScm((_request, url, response) => {
    if (url.pathname === '/projects/Div%2FTeam%2FRepo') { json(response, { id: 42, path_with_namespace: 'Div/Team/Repo', full_path: 'Div/Team/Repo', default_branch: 'main', visibility: 'internal' }); return true }
    if (url.pathname === '/projects/42/isource/merge_requests') {
      const index = Number(url.searchParams.get('page') ?? '1')
      json(response, page(index), { 'x-next-page': String(index + 1) })
      return true
    }
    return false
  })
  try {
    const client = new ScmClient()
    const listed = await client.listPullRequests(connectionOver(stub.origin), '42', 'Div/Team/Repo', { updatedAfter: new Date('2026-10-01T00:00:00Z') }, { requests: 12, deadlineMs: Date.now() + 8_000 })
    checkpoint.equal(listed.items.length, 300, '分页上限决定本轮最多看到 3 页')
    checkpoint.equal(listed.truncated, true, '还有下一页却停在分页上限：必须显式报告截断')
    checkpoint.equal(listed.nextPage, '4', '续跑令牌指向下一页，而不是从头再来')
    checkpoint.equal(stub.requests.filter(request => request.path === '/projects/42/isource/merge_requests').length, 3, '到顶即停，不为截断额外取数')
    checkpoint.equal(
      Date.parse(listed.items[listed.items.length - 1]!.updatedAt ?? ''),
      Date.parse('2026-10-18T09:00:00+08:00'),
      '降序：已见条目的最小 updated_at 才是第 3 页的位置（更旧的区间还没列）',
    )
    stub.requests.length = 0
    const resumed = await client.listPullRequests(connectionOver(stub.origin), '42', 'Div/Team/Repo', { updatedAfter: new Date('2026-10-01T00:00:00Z'), page: '4' }, { requests: 12, deadlineMs: Date.now() + 8_000 })
    const resumedRequests = stub.requests.filter(request => request.path === '/projects/42/isource/merge_requests')
    checkpoint.equal(resumedRequests[0]!.query.get('page'), '4', '续跑必须从游标页开始，不能回到第 1 页')
    checkpoint.equal(resumed.nextPage, '7', '续跑后仍截断时游标继续前移')
  } finally {
    await stub.close()
  }
})

caseTest('scm 连接文件校验 · 拒绝缺项与不受支持的 TLS/代理配置，合法条目按默认值归一', {
  category: 'unit', reason: 'Pure config validation over plain objects; no HTTP service or database is exercised.',
}, () => {
  const base = { id: 'c1', provider: 'codehub', api_url: 'https://codehub.example.test/', token: 't', repository_hosts: ['CodeHub.Example.TEST'] }
  const parsed = checkConnections([base])[0]!
  checkpoint.equal(parsed.provider, 'codehub')
  checkpoint.equal(parsed.apiUrl, 'https://codehub.example.test', 'api_url 去尾部斜杠')
  checkpoint.equal(parsed.repositoryHosts[0]!, 'codehub.example.test', 'host 模式整体小写')
  checkpoint.equal(parsed.requestsPerSecond, 5, 'requests_per_second 默认 5')
  checkpoint.equal(parsed.syncWindowDays, 90, 'sync_window_days 默认 90')
  for (const [label, override] of [
    ['ca_cert_path', { ca_cert_path: '/etc/ca.pem' }],
    ['verify_tls=false', { verify_tls: false }],
    ['proxy_url', { proxy_url: 'http://proxy.example.test' }],
  ] as const) {
    checkpoint.throws(() => checkConnections([{ ...base, ...override }]), /scm_config_unsupported|不受支持/, `配了 ${label} 必须显式拒绝`)
  }
  checkpoint.throws(() => checkConnections('not-array'), /必须是 JSON 数组/)
  checkpoint.throws(() => checkConnections([{ ...base, id: '' }]), /id is required/)
  checkpoint.throws(() => checkConnections([{ ...base, provider: 'gitlab' }]), /provider must be codehub or github/)
  checkpoint.throws(() => checkConnections([{ ...base, api_url: '  ' }]), /api_url is required/)
  checkpoint.throws(() => checkConnections([{ ...base, token: '' }]), /token is required/)
  checkpoint.throws(() => checkConnections([{ ...base, repository_hosts: [] }]), /at least one host pattern/)
})

caseTest('scm 连接文件加载 · 未配置为空，配置路径读不到显式失败，合法文件解析入注册表', {
  category: 'unit', reason: 'File loading against a temp directory; no external service or database is exercised.',
}, async () => {
  checkpoint.deepEqual(await loadConnections(undefined), [], '未配置不是启动失败（02 §7.5）')
  const dir = await mkdtemp(join(tmpdir(), 'scm-connections-'))
  try {
    await checkpoint.rejects(loadConnections(join(dir, 'missing.json')), /无法读取 ICODE_CODE_ATTRIBUTION_SCM_CONNECTIONS_FILE/, '显式配置却读不到：显式失败，不当作未配置')
    const file = join(dir, 'connections.json')
    await writeFile(file, JSON.stringify([{ id: 'gh-1', provider: 'github', api_url: 'https://github.example.test', token: 't', repository_hosts: ['github.example.test'] }]), 'utf8')
    const loaded = await loadConnections(file)
    checkpoint.equal(loaded.length, 1)
    checkpoint.equal(loaded[0]!.provider, 'github')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
