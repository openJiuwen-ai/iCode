// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import http from 'node:http'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { CodehubScmProvider } from '../../../../framework/shared/scm/codehub.js'
import { MAX_RESPONSE_BYTES, MAX_SYNC_RESPONSE_BYTES, ScmTransport } from '../../../../framework/shared/scm/transport.js'
import { scmCapabilityProbe, ScmBudgetExceeded, ScmError, type ScmConnectionConfig, type ScmRequestBudget, type ScmWriteCallContext } from '../../../../framework/shared/scm/contract.js'
import { startFakeScmCodeHub, type FakeCodehubRepoData, type FakeScmCodeHub } from '../../support/scm/fake-codehub.js'

const runExecFile = promisify(execFile)


const provider = new CodehubScmProvider()
const transport = new ScmTransport()

const connectWith = (fake: FakeScmCodeHub, token: string, requests = 60): { connection: ScmConnectionConfig; budget: ScmRequestBudget; call: ScmWriteCallContext } => {
  const connection: ScmConnectionConfig = {
    id: 'scm-codehub-capability-test', provider: 'codehub', apiUrl: fake.url, token,
    repositoryHosts: ['codehub.example.test'], requestsPerSecond: 50, syncWindowDays: 90,
  }
  const budget: ScmRequestBudget = { requests, deadlineMs: Date.now() + 10_000 }
  const call = transport.context(connection, budget, options => provider.headersFor(connection, options))
  return { connection, budget, call }
}

const connect = (fake: FakeScmCodeHub, requests = 60): { connection: ScmConnectionConfig; budget: ScmRequestBudget; call: ScmWriteCallContext } =>
  connectWith(fake, fake.token, requests)

const scmError = async (promise: Promise<unknown>): Promise<ScmError> => {
  try {
    await promise
  } catch (thrown) {
    checkpoint.ok(thrown instanceof ScmError, `必须抛 ScmError，实际：${String(thrown)}`)
    return thrown as ScmError
  }
  throw new Error('上一行必须抛错')
}

const issueRow = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  id: 100_231, iid: 42, project_id: 8891,
  title: '登录页在 Safari 下白屏', description: '复现步骤…',
  state: 'opened',
  labels: [{ id: 12, name: 'bug', title: 'bug', color: '#d9534f', text_color: '#ffffff', type: 'project', is_expired: false }],
  author: { id: 51, name: '张三', username: 'z0001' },
  assignee: { id: 52, name: '李四', username: 'l0002' },
  assignees: [{ id: 52, name: '李四', username: 'l0002' }],
  milestone: { id: 31, iid: 3, title: '2026.11', state: 'active', due_date: '2026-11-30' },
  created_at: '2026-10-12T09:31:04.000+08:00',
  updated_at: '2026-11-03T17:05:22.000+08:00',
  closed_at: null,
  web_url: 'https://codehub.example.test/Division/Team/Repo/issues/42',
  ...overrides,
})

const mrRow = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  iid: 1, title: 'stub mr', state: 'merged',
  author: { username: 'dev' }, assignees: [],
  target_branch: 'main', source_branch: 'feat', sha: 'head-sha', merge_commit_sha: 'm-sha',
  created_at: '2026-10-19T08:00:00+08:00', updated_at: '2026-10-20T08:00:00+08:00',
  merged_at: '2026-10-20T08:00:00+08:00', closed_at: '2026-10-20T08:00:00+08:00',
  web_url: 'https://codehub.example.test/mr/1', id: 'ext-1',
  pipeline_status: '', gate_check: '', head_pipeline_id: '',
  ...overrides,
})

caseTest('scm-connector CodeHub 能力 · accountIdentity（接口1）+ 仓库读（接口2/3）：/projects/{urlencoded full_path} 整段编码、visibility 派生 private、跨实例账号 id 隔离、401 显式失败不换头重试', {
  category: 'unit', reason: 'Drives the real provider over shared transport against a local fake CodeHub; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub({ accountId: 63301, username: 'z0001' })
  try {
    fake.setRepo('Example-Org/Sample-Project/example-plugins', { id: 5001000, visibility: 'internal', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00' })
    fake.setRepo('Example-Org/open-demo', { id: 5001001, visibility: 'public', updatedAt: '2026-12-01T10:00:00+08:00' })
    const { connection, call } = connect(fake)

    checkpoint.deepEqual(await provider.accountIdentity(call, connection), { accountId: '63301', login: 'z0001' }, '接口1：实例内稳定数字 id + username')
    checkpoint.equal(await provider.checkIdentity(call, connection), 'z0001', 'checkIdentity 等价于 accountIdentity().login')

    const other = await startFakeScmCodeHub({ accountId: 99002, username: 'z0001' })
    try {
      const otherConnect = connect(other)
      checkpoint.deepEqual(await provider.accountIdentity(otherConnect.call, otherConnect.connection), { accountId: '99002', login: 'z0001' })
    } finally {
      await other.close()
    }

    const repo = await provider.repository(call, connection, 'Example-Org/Sample-Project/example-plugins')
    checkpoint.deepEqual(repo, {
      externalId: '5001000',
      fullPath: 'Example-Org/Sample-Project/example-plugins',
      webUrl: 'https://codehub.example.test/Example-Org/Sample-Project/example-plugins',
      defaultBranch: 'master',
      updatedAt: '2026-11-16T08:54:39.000Z',
      private: true,
    }, '接口2：internal 由 visibility 派生 private=true，web_url/default_branch/updatedAt 如实映射')
    const byPath = fake.requests.find(request => request.path === '/projects/Example-Org%2FSample-Project%2Fexample-plugins')
    checkpoint.ok(byPath !== undefined, '按路径查仓必须打 /projects/{encodeURIComponent(full_path)}（/ → %2F）')
    checkpoint.equal(byPath!.query.toString(), '', '不得追加 ?view=all（实测 404）')
    checkpoint.equal(fake.requests.some(request => request.path === '/resource/detail'), false, '不再使用 /resource/detail')
    checkpoint.equal((await provider.repository(call, connection, 'Example-Org/open-demo')).private, false, 'public → private=false')

    const byId = await provider.getRepositoryById(call, connection, '5001000')
    checkpoint.equal(byId.externalId, '5001000')
    checkpoint.equal(byId.fullPath, 'Example-Org/Sample-Project/example-plugins', '接口3：与按路径查仓同构')

    const unauthorized = await scmError(connectWith(fake, fake.revokedToken).call.json('/user'))
    checkpoint.equal(unauthorized.code, 'authentication_failed')
    checkpoint.equal(unauthorized.httpStatus, 401)
    const userFetches = fake.requests.filter(request => request.path === '/user').length
    const revoked = connectWith(fake, fake.revokedToken)
    await scmError(provider.accountIdentity(revoked.call, revoked.connection))
    checkpoint.equal(fake.requests.filter(request => request.path === '/user').length - userFetches, 1, '401 后不换头重试：只发一次请求')

    fake.setRepo('Example-Org/broken', { id: 5001002, omitVisibility: true })
    checkpoint.equal((await scmError(provider.repository(call, connection, 'Example-Org/broken'))).code, 'schema_incompatible')
    fake.breakRepoIdentity = true
    checkpoint.equal((await scmError(provider.getRepositoryById(call, connection, '5001001'))).code, 'schema_incompatible', '响应 id 与请求不一致显式失败')
    fake.breakRepoIdentity = false

    fake.userBody = { username: 'z0001' }
    checkpoint.equal((await scmError(provider.accountIdentity(call, connection))).code, 'schema_incompatible')
    fake.userBody = { id: 63301 }
    checkpoint.equal((await scmError(provider.accountIdentity(call, connection))).code, 'schema_incompatible')
    fake.userBody = null

    fake.setRepo('Example-Org/denied', { id: 5001003, noAccess: true })
    checkpoint.equal((await scmError(provider.repository(call, connection, 'Example-Org/denied'))).code, 'scm_forbidden')
    checkpoint.equal((await scmError(provider.repository(call, connection, 'Example-Org/missing'))).code, 'pull_request_not_found')
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector CodeHub 能力 · listRepositories（接口4）：membership+last_activity_at 降序、perPage 缺省 50 上限 100、末页 "0"/"" 都是末页、updatedAt 回退 last_activity_at、整页无分页头显式失败', {
  category: 'unit', reason: 'Repository listing pagination and clamping over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub()
  try {
    fake.setRepo('Example-Org/alpha', { id: 633001, visibility: 'internal', lastActivityAt: '2026-12-10T19:25:30.000+08:00', updatedAt: '2026-11-01T09:00:00+08:00' })
    fake.setRepo('Example-Org/beta', { id: 633002, visibility: 'public', lastActivityAt: '2026-12-09T09:00:00+08:00' })
    fake.setRepo('Example-Org/gamma', { id: 633003, visibility: 'private', lastActivityAt: '2026-12-08T09:00:00+08:00' })
    const { connection, call } = connect(fake)

    await provider.listRepositories(call, connection)
    const listed = fake.requests.filter(request => request.path === '/projects')
    const first = listed[0]!.query
    checkpoint.equal(first.get('membership'), 'true')
    checkpoint.equal(first.get('order_by'), 'last_activity_at')
    checkpoint.equal(first.get('sort'), 'desc')
    checkpoint.equal(first.get('per_page'), '50', 'perPage 缺省 50')
    checkpoint.equal(first.get('page'), '1')

    const page1 = await provider.listRepositories(call, connection, { perPage: 2 })
    checkpoint.deepEqual(page1.items.map(item => item.externalId), ['633001', '633002'], '降序：最近活动在前')
    checkpoint.equal(page1.truncated, true)
    checkpoint.equal(page1.nextPage, '2')
    checkpoint.equal(page1.items[0]!.private, true, 'internal → private=true')
    checkpoint.equal(page1.items[1]!.private, false, 'public → private=false')
    checkpoint.equal(page1.items[0]!.updatedAt, '2026-11-01T01:00:00.000Z', '优先 updated_at')
    checkpoint.equal(page1.items[1]!.updatedAt, '2026-12-09T01:00:00.000Z', '缺 updated_at 回退 last_activity_at')
    const page2 = await provider.listRepositories(call, connection, { perPage: 2, page: '2' })
    checkpoint.deepEqual(page2.items.map(item => item.externalId), ['633003'])
    checkpoint.equal(page2.truncated, false, '末页 "0" 是明确末页')
    checkpoint.equal(page2.nextPage, null)
    fake.projectsLastPageToken = ''
    checkpoint.deepEqual(await provider.listRepositories(call, connection, { perPage: 2, page: '2' }), { items: page2.items, truncated: false, nextPage: null }, '末页 "" 同样是明确末页（两种实测形态统一）')
    fake.projectsLastPageToken = '0'

    await provider.listRepositories(call, connection, { perPage: 500 })
    checkpoint.equal(fake.requests.filter(request => request.path === '/projects').at(-1)!.query.get('per_page'), '100')

    fake.invalidNextPage = '1'
    checkpoint.equal((await scmError(provider.listRepositories(call, connection, { perPage: 2 }))).code, 'schema_incompatible')
    fake.invalidNextPage = null
    fake.omitNextPage = true
    checkpoint.equal((await scmError(provider.listRepositories(call, connection, { perPage: 2 }))).code, 'schema_incompatible', '整页（=perPage）却无分页头：下一页存在性不可判定，不得静默截断')
    checkpoint.deepEqual(await provider.listRepositories(call, connection, { perPage: 2, page: '2' }), { items: page2.items, truncated: false, nextPage: null }, '少于 perPage 且无分页头 → 自然结束')
    fake.omitNextPage = false
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector CodeHub 能力 · listIssues/getIssue（接口5/6）：包裹对象严格校验（不兼容裸数组）、iid 编号与 state 映射、labels/assignees/milestone 归一、updated_after 真过滤、单页一调用与契约破坏分支', {
  category: 'unit', reason: 'Issue listing/detail mapping and upstream-contract violations over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub()
  try {
    const repoData: FakeCodehubRepoData = {
      id: 8891,
      issues: [
        issueRow({ iid: 44, id: 100233, title: '工单 44', updated_at: '2026-11-01T09:00:00+08:00', labels: [], description: null, milestone: null, author: null, assignee: null, assignees: [] }),
        issueRow({ iid: 42, id: 100231 }),
        issueRow({
          iid: 43, id: 100232, title: '评论楼层错位', state: 'closed', description: null, labels: ['p1', '  '],
          assignees: undefined, milestone: null, created_at: '2026-11-01T10:00:00+08:00',
          updated_at: '2026-11-05T17:00:00+08:00', web_url: 'https://codehub.example.test/Division/Team/Repo/issues/43',
        }),
      ],
    }
    fake.setRepo('Division/Team/Repo', repoData)
    const { connection, call } = connect(fake)

    const page1 = await provider.listIssues(call, connection, '8891', '', { perPage: 2 })
    checkpoint.deepEqual(page1.items.map(item => item.number), [44, 42], 'updated_at 升序：单调水位方向')
    checkpoint.equal(page1.truncated, true)
    checkpoint.equal(page1.nextPage, '2')
    checkpoint.deepEqual(page1.items[1], {
      number: 42,
      title: '登录页在 Safari 下白屏',
      state: 'open',
      labels: ['bug'],
      updatedAt: '2026-11-03T09:05:22.000Z',
      webUrl: 'https://codehub.example.test/Division/Team/Repo/issues/42',
      body: '复现步骤…',
      author: 'z0001',
      assignees: ['l0002'],
      milestone: { title: '2026.11', dueOn: '2026-11-30' },
      createdAt: '2026-10-12T01:31:04.000Z',
    }, '接口5 映射：对象 labels、assignees、milestone due_date → dueOn、+08:00 时间归一')
    checkpoint.equal(page1.items[0]!.pullRequest, undefined, 'CodeHub issue 流不混返 MR：pullRequest 恒缺席')
    const page2 = await provider.listIssues(call, connection, '8891', '', { perPage: 2, page: page1.nextPage! })
    checkpoint.deepEqual(page2.items.map(item => item.number), [43])
    checkpoint.equal(page2.truncated, false, '末页 "" 是明确末页')
    checkpoint.equal(page2.nextPage, null)
    checkpoint.deepEqual(page2.items[0], {
      number: 43,
      title: '评论楼层错位',
      state: 'closed',
      labels: ['p1'],
      updatedAt: '2026-11-05T09:00:00.000Z',
      webUrl: 'https://codehub.example.test/Division/Team/Repo/issues/43',
      body: '',
      author: 'z0001',
      assignees: ['l0002'],
      createdAt: '2026-11-01T02:00:00.000Z',
    }, 'closed 映射、字符串 labels（空白项丢弃）、description null → body \'\'、assignees 缺席回退单个 assignee')

    const listed = () => fake.requests.filter(request => request.path === '/projects/8891/issues')
    const shape = listed()[0]!.query
    checkpoint.equal(shape.get('state'), 'all')
    checkpoint.equal(shape.get('order_by'), 'updated_at')
    checkpoint.equal(shape.get('sort'), 'asc', '缺省 asc：同步引擎单调水位')
    checkpoint.equal(shape.get('per_page'), '2')
    checkpoint.equal(shape.get('page'), '1')
    checkpoint.equal(listed()[1]!.query.get('page'), '2')
    const updatedAfter = new Date('2026-11-02T00:00:00Z')
    const windowedListing = await provider.listIssues(call, connection, '8891', '', { updatedAfter, perPage: 100 })
    const windowed = listed()[2]!.query
    checkpoint.match(windowed.get('updated_after') ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/, 'updated_after 必须是 +08:00 ISO')
    checkpoint.equal(new Date(`2026-11-02T08:00:00${windowed.get('updated_after')!.slice(-6)}`).getTime(), updatedAfter.getTime(), 'updated_after 表示同一时刻')
    checkpoint.deepEqual(windowedListing.items.map(item => item.number), [42, 43], '服务端真过滤：窗口外的 44 不再返回')
    await provider.listIssues(call, connection, '8891', '', { perPage: 500, sort: 'created', direction: 'desc' })
    const created = listed().at(-1)!.query
    checkpoint.equal(created.get('order_by'), 'created_at', 'sort=created → order_by=created_at')
    checkpoint.equal(created.get('sort'), 'desc')
    checkpoint.equal(created.get('per_page'), '100', 'perPage 500 钳制到 100')
    checkpoint.deepEqual(await provider.listIssues(call, connection, '8891', '', { sort: 'created', direction: 'desc', perPage: 100 }).then(listing => listing.items.map(item => item.number)), [43, 42, 44], 'created 降序')

    const detail = await provider.getIssue(call, connection, '8891', '', 42)
    checkpoint.equal(detail.number, 42)
    checkpoint.equal(detail.body, '复现步骤…')
    checkpoint.equal(detail.milestone!.title, '2026.11')
    repoData.issueDetailOverrides = { '43': { iid: 999 } }
    checkpoint.equal((await scmError(provider.getIssue(call, connection, '8891', '', 43))).code, 'schema_incompatible', '响应 iid 与请求编号不一致显式失败')
    checkpoint.equal((await scmError(provider.getIssue(call, connection, '8891', '', 99))).code, 'pull_request_not_found', '不存在的 iid 按上游 404 分类')

    fake.issuesBodyShape = 'array'
    checkpoint.equal((await scmError(provider.listIssues(call, connection, '8891', '', {}))).code, 'schema_incompatible', '裸数组不兼容（严格包裹对象）')
    fake.issuesBodyShape = 'no-issues'
    checkpoint.equal((await scmError(provider.listIssues(call, connection, '8891', '', {}))).code, 'schema_incompatible')
    fake.issuesBodyShape = 'wrapper'
    const brokenRows: Array<Record<string, unknown>> = [
      issueRow({ iid: null, title: '缺 iid' }),
      issueRow({ iid: 2, title: '' }),
      issueRow({ iid: 3, title: 'locked 态', state: 'locked' }),
      issueRow({ iid: 4, title: '缺 updated_at', updated_at: null }),
    ]
    for (const [index, row] of brokenRows.entries()) {
      fake.setRepo(`Div/Broken${index}`, { id: 8900 + index, issues: [row] })
      checkpoint.equal((await scmError(provider.listIssues(call, connection, String(8900 + index), '', {}))).code, 'schema_incompatible', `契约破坏第 ${index + 1} 项必须显式失败，不静默丢行`)
    }

    fake.issuesLastPageToken = '0'
    checkpoint.deepEqual(await provider.listIssues(call, connection, '8891', '', { perPage: 2, page: '2' }), { items: page2.items, truncated: false, nextPage: null }, 'issues 末页 "0" 形态同样收束')
    fake.issuesLastPageToken = ''
    fake.omitNextPage = true
    await checkpoint.rejects(provider.listIssues(call, connection, '8891', '', { perPage: 2 }), /缺少 x-next-page/, '整页（=perPage）却无分页头 → schema_incompatible')
    checkpoint.deepEqual(await provider.listIssues(call, connection, '8891', '', { perPage: 5 }), { items: page1.items.concat(page2.items), truncated: false, nextPage: null }, '少于 perPage 且无分页头 → 自然结束')
    fake.omitNextPage = false
    fake.invalidNextPage = '1'
    checkpoint.equal((await scmError(provider.listIssues(call, connection, '8891', '', { perPage: 2 }))).code, 'schema_incompatible', 'x-next-page 非严格递增 → schema_incompatible')
    fake.invalidNextPage = null

    const recorded = fake.requests[0]!
    checkpoint.equal(recorded.privateToken, fake.token, 'CodeHub 连接必须带 private-token 头')
    checkpoint.equal(recorded.xAuthToken, undefined, '绝不发 x-auth-token')
    const probe = await fetch(`${fake.url}/user`, { headers: { 'x-auth-token': fake.token } })
    checkpoint.equal(probe.status, 401, 'x-auth-token 一律 401（实测：PAT 走 x-auth-token 不被接受）')
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector CodeHub 能力 · addIssueComment（接口8）经写上下文扣减预算；getCommit（接口9）40 位 sha 门禁与 id 一致性', {
  category: 'unit', reason: 'Comment write path and commit identity verification over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub()
  try {
    fake.setRepo('Division/Team/Repo', { id: 8891, issues: [issueRow({})], commits: { [`${'a'.repeat(40)}`]: { parentIds: ['p1', 'p2'] }, [`${'b'.repeat(40)}`]: {} } })
    const { connection, call, budget } = connect(fake)
    const before = budget.requests

    const written = await provider.addIssueComment(call, connection, '8891', '', 42, '任务执行摘要')
    checkpoint.equal(written.commentId, '90001')
    checkpoint.deepEqual(fake.comments, [{ projectId: 8891, issue: 42, body: '任务执行摘要' }])
    checkpoint.equal(budget.requests, before - 1, 'POST 与 GET 共享同一预算扣减')
    fake.omitNoteId = true
    checkpoint.equal((await scmError(provider.addIssueComment(call, connection, '8891', '', 42, 'x'))).code, 'schema_incompatible', '评论响应缺 id 显式失败')
    fake.omitNoteId = false
    fake.failComments = true
    checkpoint.equal((await scmError(provider.addIssueComment(call, connection, '8891', '', 42, 'x'))).code, 'scm_unavailable', '上游 500 归类为 scm_unavailable')
    fake.failComments = false

    const merge = await provider.getCommit(call, connection, '8891', '', 'b'.repeat(40))
    checkpoint.equal(merge.sha, 'b'.repeat(40))
    checkpoint.equal(merge.isMerge, false, 'parent_ids ≤ 1 → 非合并提交')
    const mergeCommit = await provider.getCommit(call, connection, '8891', '', 'a'.repeat(40))
    checkpoint.equal(mergeCommit.isMerge, true, 'parent_ids > 1 派生 isMerge')
    checkpoint.equal(mergeCommit.authoredAt, '2026-10-19T00:00:00.000Z')
    checkpoint.equal(mergeCommit.authorExternalId, 'dev@example.test')
    checkpoint.equal((await scmError(provider.getCommit(call, connection, '8891', '', 'short'))).code, 'scm_request_invalid', '非完整 sha 显式拒绝')
    checkpoint.equal((await scmError(provider.getCommit(call, connection, '8891', '', 'A'.repeat(40)))).code, 'scm_request_invalid', '大写 sha 显式拒绝')
    fake.setRepo('Div/BrokenCommit', { id: 8999, commits: { [`${'c'.repeat(40)}`]: { idOverride: 'd'.repeat(40) } } })
    checkpoint.equal((await scmError(provider.getCommit(call, connection, '8999', '', 'c'.repeat(40)))).code, 'schema_incompatible', '响应 id 与请求 sha 不一致 → 契约破坏')
    checkpoint.equal((await scmError(provider.getCommit(call, connection, '8891', '', 'e'.repeat(40)))).code, 'pull_request_not_found', '未知 sha 按上游 404 分类')
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector CodeHub 能力 · getChecksRollup（接口10）：pullNumber 主路径失败优先（不再请求 gate）、success 才问门禁、其余状态 pending；仅 sha 路径 is_latest 优先/最大 id 回退；上游故障 degraded 且绝不判 passed；预算耗尽向上传播', {
  category: 'unit', reason: 'CI/gate rollup derivation, failure-first ordering and degradation semantics over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub()
  const shaNone = '1'.repeat(40)
  const shaLatest = '2'.repeat(40)
  const shaMaxId = '3'.repeat(40)
  const shaRunning = '4'.repeat(40)
  const shaFailed = '5'.repeat(40)
  try {
    fake.setRepo('Division/Team/Repo', {
      id: 8891,
      cicd: {
        '11': { pipelineStatus: 'failed', pipelineId: 901 },
        '12': { pipelineStatus: 'canceled' },
        '13': { pipelineStatus: 'success', pipelineId: 903 },
        '14': { pipelineStatus: 'running', pipelineId: 904 },
        '16': { pipelineStatus: 'success', pipelineId: 906 },
        '17': { pipelineStatus: 'success', pipelineId: 907 },
      },
      gates: {
        '13': { passed: true, pipelineId: 903 },
        '16': { passed: false, pipelineId: 906 },
        '17': { pipelineId: 907 },
      },
      pipelines: {
        [shaNone]: [],
        [shaLatest]: [{ id: 5, status: 'running' }, { id: 3, status: 'success', isLatest: true }],
        [shaMaxId]: [{ id: 9, status: 'failed' }, { id: 4, status: 'success' }],
        [shaRunning]: [{ id: 2, status: 'running' }],
        [shaFailed]: [{ id: 7, status: 'timeout' }],
      },
    })
    const { connection, call } = connect(fake)
    const rollup = (pullNumber?: number, sha?: string) => provider.getChecksRollup(call, connection, '8891', '', { ...(pullNumber === undefined ? {} : { pullNumber }), ...(sha === undefined ? {} : { sha }) })

    checkpoint.deepEqual(await rollup(11), { rollup: 'failed', degraded: false }, 'pipeline 失败 → failed（最高优先）')
    checkpoint.equal(fake.gateFetches, 0, '失败优先：不再额外请求门禁')
    checkpoint.deepEqual(await rollup(12), { rollup: 'failed', degraded: false }, 'canceled 属失败态集合')
    checkpoint.deepEqual(await rollup(13), { rollup: 'passed', degraded: false }, 'success + 门禁通过 → passed')
    checkpoint.equal(fake.gateFetches, 1, '只有 success 才补问 gate')
    checkpoint.deepEqual(await rollup(16), { rollup: 'pending', degraded: false }, '流水线成功但门禁未过 → pending（不是 passed）')
    const gateFetchesAfterSuccess = fake.gateFetches
    checkpoint.deepEqual(await rollup(14), { rollup: 'pending', degraded: false }, 'running 等其余状态 → pending')
    checkpoint.equal(fake.gateFetches, gateFetchesAfterSuccess, 'pending 不请求门禁')
    checkpoint.deepEqual(await rollup(15), { rollup: 'none', degraded: false }, '无 pipeline_status 且无 pipeline id → none')

    fake.failCicd = true
    checkpoint.deepEqual(await rollup(13), { rollup: 'pending', degraded: true }, 'latest_cicd_data 故障 → 降级 pending')
    fake.failCicd = false
    fake.failGate = true
    checkpoint.deepEqual(await rollup(13), { rollup: 'pending', degraded: true }, 'gate 故障 → 降级 pending，绝不据此判 passed')
    fake.failGate = false
    checkpoint.equal((await scmError(rollup(17))).code, 'schema_incompatible', 'gate 缺布尔 passed 是契约破坏，显式抛 schema_incompatible 不降级')
    checkpoint.equal(fake.gateFetches, gateFetchesAfterSuccess + 2, '只有 success 才补问 gate（含上述两次）')

    checkpoint.deepEqual(await rollup(undefined, shaNone), { rollup: 'none', degraded: false }, '空数组 → none')
    checkpoint.deepEqual(await rollup(undefined, shaLatest), { rollup: 'passed', degraded: false }, 'is_latest 优先（即使数字 id 更小的才是最新）')
    checkpoint.deepEqual(await rollup(undefined, shaMaxId), { rollup: 'failed', degraded: false }, '无 is_latest → 数字 id 最大的一条')
    checkpoint.deepEqual(await rollup(undefined, shaRunning), { rollup: 'pending', degraded: false })
    checkpoint.deepEqual(await rollup(undefined, shaFailed), { rollup: 'failed', degraded: false }, 'timedout/timeout 属失败态集合')
    const pipelinesFetches = fake.pipelinesFetches
    await rollup(undefined, shaNone)
    const pipelineRequest = fake.requests.filter(request => request.path === '/projects/8891/pipelines')[0]!
    checkpoint.equal(pipelineRequest.query.get('sha'), shaNone)
    checkpoint.equal(pipelineRequest.query.get('per_page'), '100')
    checkpoint.equal(fake.pipelinesFetches, pipelinesFetches + 1)
    fake.failPipelines = true
    checkpoint.deepEqual(await rollup(undefined, shaLatest), { rollup: 'pending', degraded: true }, 'pipelines 故障 → 降级 pending')
    fake.failPipelines = false

    checkpoint.equal((await scmError(provider.getChecksRollup(call, connection, '8891', '', {}))).code, 'scm_request_invalid', 'sha 与 pullNumber 均缺 → 显式拒绝')
    const exhausted = connect(fake, 0)
    await checkpoint.rejects(provider.getChecksRollup(exhausted.call, exhausted.connection, '8891', '', { pullNumber: 13 }), (error: unknown) => {
      checkpoint.ok(error instanceof ScmBudgetExceeded, '预算耗尽向上传播（由调用方推迟），不得降级成 pending 冒充')
      return true
    })
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector CodeHub 能力 · listPullRequests（接口7）：窗口发现列表（updated_after + 降序 + x-next-page 续跑）与 state=all 全量遍历（不传 updated_after）、isource 列表免费填充 checksRollup（失败优先）、MR 详情不读 CI', {
  category: 'unit', reason: 'Window discovery vs full-walk listing, free isource checks rollup and MR detail mapping over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub()
  try {
    fake.setRepo('Division/Team/Repo', {
      id: 8891,
      perPageCap: 2,
      mergeRequests: [
        mrRow({ iid: 1, updated_at: '2026-10-20T09:00:00+08:00', pipeline_status: 'failed', gate_check: true, head_pipeline_id: 901 }),
        mrRow({ iid: 2, updated_at: '2026-10-19T09:00:00+08:00' }),
        mrRow({ iid: 3, updated_at: '2026-10-18T09:00:00+08:00', pipeline_status: 'success', gate_check: true, head_pipeline_id: 903, state: 'opened', merged_at: null, closed_at: null }),
        mrRow({ iid: 4, updated_at: '2026-10-17T09:00:00+08:00', pipeline_status: 'success', gate_check: false, head_pipeline_id: 904 }),
        mrRow({ iid: 5, updated_at: '2026-10-16T09:00:00+08:00', pipeline_status: 'running', head_pipeline_id: 905 }),
        mrRow({ iid: 9, updated_at: '2026-10-15T09:00:00+08:00', title: 'super mr 待展开' }),
        mrRow({ iid: 6, updated_at: '2026-10-14T09:00:00+08:00', title: '更旧的 mr' }),
      ],
      mrDetailOverrides: {
        '3': { description: 'MR 正文', labels: [{ name: 'p1' }, 'infra'], milestone: { title: '2026.12', due_date: '2026-12-31' }, web_url: 'https://codehub.example.test/mr/3' },
        '9': { super_merge_request: { id: 1 } },
      },
    })
    const { connection, call } = connect(fake)

    const first = await provider.listPullRequests(call, connection, '8891', '', { updatedAfter: new Date('2026-10-01T00:00:00Z') })
    checkpoint.deepEqual(first.items.map(item => item.number), [1, 2, 3, 4, 5, 9], '降序：最新在前；未合入条目留给发现阶段过滤')
    checkpoint.equal(first.truncated, true, '分页上限（3 页）到顶显式截断')
    checkpoint.equal(first.nextPage, '4')
    checkpoint.deepEqual(first.items[0]!.checksRollup, { rollup: 'failed', degraded: false }, '失败优先：即使 gate_check=true 仍判 failed')
    checkpoint.deepEqual(first.items[1]!.checksRollup, { rollup: 'none', degraded: false }, '无流水线 → none')
    checkpoint.deepEqual(first.items[2]!.checksRollup, { rollup: 'passed', degraded: false }, 'success + gate_check=true → passed')
    checkpoint.deepEqual(first.items[3]!.checksRollup, { rollup: 'pending', degraded: false }, 'success + gate_check=false → pending')
    checkpoint.deepEqual(first.items[4]!.checksRollup, { rollup: 'pending', degraded: false }, 'running → pending')
    checkpoint.deepEqual(first.items[5]!.checksRollup, { rollup: 'none', degraded: false }, 'CI 字段空串且无 head_pipeline_id → none')
    const listed = fake.requests.filter(request => request.path === '/projects/8891/isource/merge_requests')
    checkpoint.equal(listed.length, 3, '到顶即停，不为截断额外取数')
    const shape = listed[0]!.query
    checkpoint.equal(shape.get('state'), 'all')
    checkpoint.equal(shape.get('order_by'), 'updated_at')
    checkpoint.equal(shape.get('sort'), 'desc', '降序：第 1 页是窗口内最新的一段')
    checkpoint.equal(shape.get('per_page'), '100')
    checkpoint.match(shape.get('updated_after') ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/, 'updated_after 必须是 +08:00 ISO')
    checkpoint.ok(!listed.some(request => request.query.get('view') === 'basic'), '严禁 view=basic（实测丢弃 gate_check 与 diff_refs）')

    fake.requests.length = 0
    const resumed = await provider.listPullRequests(call, connection, '8891', '', { updatedAfter: new Date('2026-10-01T00:00:00Z'), page: '4' })
    checkpoint.equal(fake.requests[0]!.query.get('page'), '4', '续跑必须从游标页开始，不回到第 1 页')
    checkpoint.deepEqual(resumed.items.map(item => item.number), [6], '续跑只列游标页之后的更旧区间')
    checkpoint.equal(resumed.truncated, false)
    checkpoint.equal(resumed.nextPage, null, '末页 "" 是明确末页')

    fake.requests.length = 0
    const walk = await provider.listPullRequests(call, connection, '8891', '', { state: 'all' })
    checkpoint.equal(fake.requests[0]!.query.get('updated_after'), null, '全量遍历不传 updated_after')
    checkpoint.equal(fake.requests[0]!.query.get('sort'), 'desc', '缺省方向仍为 desc（保护 data-platform 窗口遍历）')
    checkpoint.equal(walk.truncated, true)
    checkpoint.equal(walk.nextPage, '4')
    fake.requests.length = 0
    const ascWalk = await provider.listPullRequests(call, connection, '8891', '', { state: 'all', direction: 'asc' })
    checkpoint.equal(fake.requests[0]!.query.get('sort'), 'asc', '显式 direction=asc 发 sort=asc')
    checkpoint.deepEqual(ascWalk.items.map(item => item.number), [6, 9, 5, 4, 3, 2], '升序：最旧在前，中途被更新的 MR 只会前移进未扫后缀')
    fake.mrLastPageToken = '0'
    checkpoint.equal((await provider.listPullRequests(call, connection, '8891', '', { state: 'all', page: '4' })).truncated, false, '末页 "0" 同样收束（两种实测形态统一）')
    fake.mrLastPageToken = ''

    fake.omitNextPage = true
    const absent = await provider.listPullRequests(call, connection, '8891', '', { updatedAfter: new Date('2026-10-01T00:00:00Z') })
    checkpoint.equal(absent.truncated, false, '响应头缺席：不足一页（2 < 100）即自然结束')
    fake.omitNextPage = false
    fake.invalidNextPage = '1'
    checkpoint.equal((await scmError(provider.listPullRequests(call, connection, '8891', '', { updatedAfter: new Date('2026-10-01T00:00:00Z') }))).code, 'schema_incompatible', 'x-next-page 非严格递增 → schema_incompatible')
    fake.invalidNextPage = null

    const detail = await provider.pullRequest(call, connection, '8891', '', 3)
    checkpoint.equal(detail.number, 3)
    checkpoint.equal(detail.body, 'MR 正文')
    checkpoint.deepEqual(detail.labels, ['p1', 'infra'])
    checkpoint.deepEqual(detail.milestone, { title: '2026.12', dueOn: '2026-12-31' })
    checkpoint.equal(detail.webUrl, 'https://codehub.example.test/mr/3')
    checkpoint.equal(detail.checksRollup, undefined, 'MR 详情端点不携带可信 CI：checksRollup 缺席，由消费方按需经 getChecksRollup 补取')
    checkpoint.equal((await scmError(provider.pullRequest(call, connection, '8891', '', 9))).code, 'unsupported_topology', 'super MR（跨项目）显式拒绝')
  } finally {
    await fake.close()
  }
})

caseTest('scm 能力矩阵 · CodeHub 已实现五个可选能力组（含新增仓库读）；verifyWebhook/normalizeWebhookEvent 结构化缺席（P1-10 暂缓）', {
  category: 'unit', reason: 'Structural capability probe over the provider object; pins the honest capability matrix (02 §5.4 explicit-absence semantics).',
}, () => {
  const probe = scmCapabilityProbe(provider)
  checkpoint.deepEqual(probe, {
    listIssues: true,
    getIssue: true,
    addIssueComment: true,
    getCommit: true,
    getChecksRollup: true,
    verifyWebhook: false,
    normalizeWebhookEvent: false,
    getRepositoryById: true,
    listRepositories: true,
  }, '9 键中除 Webhook 两键外全部在场（结构化缺席：成员不存在，不是 false 实现）')
  const webhook = provider as Partial<Record<'verifyWebhook' | 'normalizeWebhookEvent', unknown>>
  checkpoint.equal(webhook.verifyWebhook, undefined, 'verifyWebhook 结构化缺席')
  checkpoint.equal(webhook.normalizeWebhookEvent, undefined, 'normalizeWebhookEvent 结构化缺席')
})

caseTest('scm-connector 传输层 · Node --use-env-proxy 下 CodeHub GET/POST 直连旁路代理，GitHub 仍走环境代理', {
  category: 'unit', reason: 'Reproduces the Node 24 --use-env-proxy + HTTP(S)_PROXY intranet 504 incident against real local proxy and target servers; verifies CodeHub bypasses ambient proxy while GitHub continues honoring it.',
  timeout: 20_000,
}, async () => {
  const proxyRequests: string[] = []
  const proxy = http.createServer((req, res) => {
    proxyRequests.push(`${req.method ?? 'GET'} ${req.url ?? ''}`)
    res.writeHead(504, { 'content-type': 'text/plain', connection: 'close' })
    res.end('Gateway Time-out (simulated external corporate proxy)')
  })
  proxy.on('connect', (req, socket) => {
    proxyRequests.push(`CONNECT ${req.url ?? ''}`)
    socket.end('HTTP/1.1 504 Gateway Time-out\r\nConnection: close\r\n\r\n')
  })
  const githubHits: string[] = []
  const githubTarget = http.createServer((req, res) => {
    githubHits.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 1, login: 'direct-github-unexpected' }))
  })
  const fakeCodehub = await startFakeScmCodeHub({ accountId: 63301, username: 'z0001' })
  fakeCodehub.setRepo('Example-Org/Sample-Project/demo', { id: 8891, issues: [issueRow({ iid: 42 })] })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => githubTarget.listen(0, '127.0.0.1', resolve))
  try {
    const proxyPort = (proxy.address() as { port: number }).port
    const githubPort = (githubTarget.address() as { port: number }).port
    const proxyUrl = `http://127.0.0.1:${proxyPort}`
    const githubUrl = `http://127.0.0.1:${githubPort}`
    const transportUrl = new URL('../../../../framework/shared/scm/transport.ts', import.meta.url).href
    const codehubUrl = new URL('../../../../framework/shared/scm/codehub.ts', import.meta.url).href
    const githubProviderUrl = new URL('../../../../framework/shared/scm/github.ts', import.meta.url).href

    const childScript = `
import { ScmTransport } from ${JSON.stringify(transportUrl)}
import { CodehubScmProvider } from ${JSON.stringify(codehubUrl)}
import { GitHubScmProvider } from ${JSON.stringify(githubProviderUrl)}

const transport = new ScmTransport()
const codehub = new CodehubScmProvider()
const github = new GitHubScmProvider()
const codehubConn = {
  id: 'proxy-test-codehub', provider: 'codehub', apiUrl: process.env.TEST_CODEHUB_URL,
  token: process.env.TEST_CODEHUB_TOKEN, repositoryHosts: [], requestsPerSecond: 50, syncWindowDays: 90,
}
const codehubCall = transport.context(codehubConn, { requests: 10, deadlineMs: Date.now() + 8000 }, o => codehub.headersFor(codehubConn, o))
const identity = await codehub.accountIdentity(codehubCall, codehubConn)
const comment = await codehub.addIssueComment(codehubCall, codehubConn, '8891', 'Example-Org/Sample-Project/demo', 42, '直连回写验证')

const githubConn = {
  id: 'proxy-test-github', provider: 'github', apiUrl: process.env.TEST_GITHUB_URL,
  token: 'ghp_test', repositoryHosts: [], requestsPerSecond: 50, syncWindowDays: 90,
}
const githubCall = transport.context(githubConn, { requests: 10, deadlineMs: Date.now() + 8000 }, o => github.headersFor(githubConn, o))
let githubFailure = null
try {
  await github.accountIdentity(githubCall, githubConn)
} catch (error) {
  githubFailure = { code: error?.code, httpStatus: error?.httpStatus, message: error?.message }
}
console.log(JSON.stringify({ identity, comment, githubFailure }))
`
    const childEnv: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY'].includes(key.toUpperCase())) continue
      if (value !== undefined) childEnv[key] = value
    }
    childEnv.HTTP_PROXY = proxyUrl
    childEnv.HTTPS_PROXY = proxyUrl
    childEnv.NO_PROXY = ''
    childEnv.NODE_OPTIONS = '--use-env-proxy'
    childEnv.TEST_CODEHUB_URL = fakeCodehub.url
    childEnv.TEST_CODEHUB_TOKEN = fakeCodehub.token
    childEnv.TEST_GITHUB_URL = githubUrl

    const { stdout } = await runExecFile(process.execPath, ['--use-env-proxy', '--import', 'tsx', '--input-type=module', '-e', childScript], {
      cwd: process.cwd(),
      env: childEnv,
      timeout: 15_000,
    })
    const result = JSON.parse(stdout.trim()) as {
      identity: { accountId: string; login: string }
      comment: { commentId: string }
      githubFailure: { code?: string; httpStatus?: number; message?: string } | null
    }
    checkpoint.deepEqual(result.identity, { accountId: '63301', login: 'z0001' }, 'CodeHub GET 在 --use-env-proxy + HTTP_PROXY 下直连成功')
    checkpoint.ok(Boolean(result.comment.commentId), 'CodeHub POST 在 --use-env-proxy + HTTP_PROXY 下直连成功')
    checkpoint.equal(fakeCodehub.comments.length, 1, 'CodeHub POST 实际送达目标服务')
    checkpoint.equal(result.githubFailure?.code, 'scm_unavailable', '同进程 GitHub 仍走环境代理并因代理 504 归类为 scm_unavailable')
    checkpoint.equal(proxyRequests.length, 1, '只有 GitHub 请求命中代理，CodeHub 零次经过代理')
    checkpoint.ok(proxyRequests[0]!.includes(String(githubPort)), `代理收到的唯一请求应指向 GitHub 目标，实际：${proxyRequests[0]}`)
    checkpoint.equal(githubHits.length, 0, 'GitHub 未绕过代理直连')
  } finally {
    await new Promise<void>(resolve => proxy.close(() => resolve()))
    await new Promise<void>(resolve => githubTarget.close(() => resolve()))
    await fakeCodehub.close()
  }
})

caseTest('scm-connector 传输层 · CodeHub 直连契约边界：禁 3xx 重定向、gzip 透明解压、拒绝未知压缩编码、流式 4 MiB 上界、半截断连与 AbortSignal', {
  category: 'unit', reason: 'Pins directFetch transport contract parity with fetch(..., { redirect: error, signal }) and MAX_RESPONSE_BYTES guardrails.',
  timeout: 20_000,
}, async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1/elsewhere' })
      res.end()
      return
    }
    if (req.url === '/gzip') {
      const zipped = gzipSync(Buffer.from(JSON.stringify({ id: 7, username: 'gzip-user' })))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(zipped.length) })
      res.end(zipped)
      return
    }
    if (req.url === '/unknown-encoding') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'x-unknown-codec' })
      res.end('raw')
      return
    }
    if (req.url === '/oversized') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1024, 0x61))
      return
    }
    if (req.url === '/truncated') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' })
      res.write('{"partial":true')
      res.socket?.destroy()
      return
    }
    if (req.url === '/hang') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"slow":')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    const connection: ScmConnectionConfig = {
      id: 'direct-fetch-edges', provider: 'codehub', apiUrl: `http://127.0.0.1:${port}`,
      token: 'tok', repositoryHosts: [], requestsPerSecond: 100, syncWindowDays: 90,
    }
    const call = transport.context(connection, { requests: 20, deadlineMs: Date.now() + 10_000 }, o => provider.headersFor(connection, o))

    checkpoint.equal((await scmError(call.get('/redirect'))).code, 'scm_unavailable', '302 重定向必须被拒绝（对齐 redirect: error）')
    checkpoint.deepEqual(await call.json('/gzip'), { id: 7, username: 'gzip-user' }, 'gzip 响应透明解压并解析')
    checkpoint.equal((await scmError(call.json('/unknown-encoding'))).code, 'schema_incompatible', '未知 content-encoding 显式 schema_incompatible')
    checkpoint.equal((await scmError(call.get('/oversized'))).code, 'scm_diff_unavailable', '超 MAX_RESPONSE_BYTES 流式中断并报 scm_diff_unavailable')
    checkpoint.equal((await scmError(call.json('/truncated'))).code, 'scm_unavailable', '半截 TCP 断连绝不当作合法响应')

    const controller = new AbortController()
    const abortCall = transport.context(connection, { requests: 5, deadlineMs: Date.now() + 10_000, signal: controller.signal }, o => provider.headersFor(connection, o))
    const pending = abortCall.get('/hang')
    setTimeout(() => controller.abort(new DOMException('caller cancelled', 'AbortError')), 50)
    await checkpoint.rejects(pending, error => !(error instanceof ScmError) && (error as { name?: string })?.name === 'AbortError', '调用方 AbortSignal 取消时透传取消，不误判成 scm_unavailable')
  } finally {
    await new Promise<void>(resolve => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  }
})

caseTest('scm-connector CodeHub 能力 · listIssues 的 maxResponseBytes：直连流式上界缺省 4 MiB；传 MAX_SYNC_RESPONSE_BYTES（8 MiB）放行 5 条大正文 issue 整页；超 8 MiB 或越界参数显式失败', {
  category: 'unit', reason: 'Pins per-call response cap override across CodeHub directFetch streaming and listIssues (5 × 1 MiB sync page > 4 MiB default and <= 8 MiB cap) over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmCodeHub()
  try {
    const largeBody = 'c'.repeat(1_048_576)
    fake.setRepo('Example-Org/Sample-Project/large-sync', {
      id: 8895, visibility: 'internal', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00',
      issues: Array.from({ length: 5 }, (_, index) => issueRow({
        id: 200_001 + index, iid: 101 + index, project_id: 8895, description: largeBody,
        created_at: `2026-11-0${index + 1}T09:00:00.000+08:00`,
        updated_at: `2026-11-0${index + 1}T09:00:00.000+08:00`,
      })),
    })
    fake.setRepo('Example-Org/Sample-Project/too-large-sync', {
      id: 8896, visibility: 'internal', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00',
      issues: Array.from({ length: 9 }, (_, index) => issueRow({
        id: 200_101 + index, iid: 201 + index, project_id: 8896, description: largeBody,
        created_at: `2026-11-${String(index + 1).padStart(2, '0')}T09:00:00.000+08:00`,
        updated_at: `2026-11-${String(index + 1).padStart(2, '0')}T09:00:00.000+08:00`,
      })),
    })
    const { connection, call } = connect(fake)
    checkpoint.equal(
      (await scmError(provider.listIssues(call, connection, '8895', '', { perPage: 5 }))).code,
      'scm_diff_unavailable',
      '缺省 4 MiB 流式上界拒绝 5 条 1 MiB 正文整页',
    )
    const synced = await provider.listIssues(call, connection, '8895', '', {
      sort: 'created', direction: 'asc', perPage: 5, maxResponseBytes: MAX_SYNC_RESPONSE_BYTES,
    })
    checkpoint.deepEqual(synced.items.map(item => item.number), [101, 102, 103, 104, 105], 'directFetch 流式上界与 readJsonObject 均遵循 8 MiB 同步上界')
    checkpoint.ok(synced.items.every(item => item.body?.length === 1_048_576), '每条正文完整保留')
    checkpoint.equal(
      (await scmError(provider.listIssues(call, connection, '8896', '', { perPage: 9, maxResponseBytes: MAX_SYNC_RESPONSE_BYTES }))).code,
      'scm_diff_unavailable',
      '超 8 MiB 流式上界立即中断并报 scm_diff_unavailable',
    )
    const requestsBefore = fake.requests.length
    for (const invalid of [0, -1, 1.5, MAX_SYNC_RESPONSE_BYTES + 1]) {
      checkpoint.equal(
        (await scmError(provider.listIssues(call, connection, '8895', '', { perPage: 5, maxResponseBytes: invalid }))).code,
        'scm_request_invalid',
        `非法 maxResponseBytes（${invalid}）显式拒绝（不静默钳制）`,
      )
    }
    checkpoint.equal(fake.requests.length, requestsBefore, '非法 maxResponseBytes 在出站前拦截，零请求发往上游')
  } finally {
    await fake.close()
  }
})
