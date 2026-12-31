// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { GitHubScmProvider } from '../../../../framework/shared/scm/github.js'
import { CodehubScmProvider } from '../../../../framework/shared/scm/codehub.js'
import { MAX_SYNC_RESPONSE_BYTES, ScmTransport } from '../../../../framework/shared/scm/transport.js'
import { scmCapabilityProbe, ScmBudgetExceeded, ScmError, type ScmConnectionConfig, type ScmRequestBudget, type ScmWriteCallContext } from '../../../../framework/shared/scm/contract.js'
import { startFakeScmGitHub, fakeGithubWebhookSignature, type FakeScmGitHub } from '../../support/scm/fake-github.js'


const provider = new GitHubScmProvider()
const transport = new ScmTransport()

const connect = (fake: FakeScmGitHub, requests = 60): { connection: ScmConnectionConfig; budget: ScmRequestBudget; call: ScmWriteCallContext } => {
  const connection: ScmConnectionConfig = {
    id: 'scm-capability-test', provider: 'github', apiUrl: fake.url, token: fake.token,
    repositoryHosts: ['github.com'], requestsPerSecond: 50, syncWindowDays: 90,
  }
  const budget: ScmRequestBudget = { requests, deadlineMs: Date.now() + 10_000 }
  const call = transport.context(connection, budget, options => provider.headersFor(connection, options))
  return { connection, budget, call }
}

const issue = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  number: 1, title: 'issue', state: 'open', updated_at: '2026-11-01T00:00:00Z', labels: [], html_url: null,
  ...overrides,
})

caseTest('scm-connector GitHub 能力 · listIssues：/issues 连 PR 一起返回（pullRequest 标记）、since 窗口过滤、asc 单页一调用 + truncated/nextPage 续跑', {
  category: 'unit', reason: 'Drives the real provider over shared transport against a local fake GitHub; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', {
      perPageCap: 2,
      issues: [
        issue({ number: 101, title: 'issue-a', labels: [{ name: 'bug' }], updated_at: '2026-11-01T00:00:00Z' }),
        issue({ number: 102, title: 'pr-b', updated_at: '2026-11-02T00:00:00Z', pull_request: { url: 'https://api.github.test/repos/octo/demo/pulls/102' } }),
        issue({ number: 103, title: 'issue-c', state: 'closed', updated_at: '2026-11-03T00:00:00Z' }),
        issue({ number: 104, title: 'issue-d', updated_at: '2026-11-04T00:00:00Z' }),
        issue({ number: 105, title: 'pr-e', updated_at: '2026-11-05T00:00:00Z', pull_request: { url: 'https://api.github.test/repos/octo/demo/pulls/105' } }),
      ],
    })
    const { connection, call } = connect(fake)
    const first = await provider.listIssues(call, connection, '', 'octo/demo', { updatedAfter: new Date('2026-11-01T12:00:00Z') })
    checkpoint.equal(first.items.length, 2, 'since 过滤掉 101 后 asc 前两页元素是 102/103')
    checkpoint.equal(first.truncated, true)
    checkpoint.equal(first.nextPage, '2', '续跑令牌指向下一页')
    checkpoint.equal(first.items[0]!.number, 102)
    checkpoint.equal(first.items[0]!.pullRequest, true, '/issues 里的 PR 条目带 pullRequest 标记')
    checkpoint.equal(first.items[0]!.updatedAt, '2026-11-02T00:00:00.000Z')
    checkpoint.equal(first.items[1]!.pullRequest, undefined, '普通 issue 不带 pullRequest 字段')
    const second = await provider.listIssues(call, connection, '', 'octo/demo', { updatedAfter: new Date('2026-11-01T12:00:00Z'), page: first.nextPage! })
    checkpoint.deepEqual(second.items.map(item => item.number), [104, 105])
    checkpoint.equal(second.truncated, false, '走到底的列表不报告截断')
    checkpoint.equal(second.nextPage, null)
    checkpoint.equal(second.items[1]!.pullRequest, true)
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · getIssue 映射（labels 对象数组归一）；满页末页合法结束与 page>1 剥掉 Link 头判 schema_incompatible', {
  category: 'unit', reason: 'Provider mapping, exact-multiple full last page semantics, and proxy Link-stripping detection over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    const exact100 = [
      issue({ number: 201, title: 'issue-a', labels: [{ name: 'bug' }, { name: 'p1' }], updated_at: '2026-11-01T00:00:00Z', html_url: 'https://github.test/octo/demo/issues/201' }),
      ...Array.from({ length: 99 }, (_, index) => issue({
        number: 202 + index,
        updated_at: new Date(Date.parse('2026-11-02T00:00:00Z') + index * 1_000).toISOString(),
      })),
    ]
    fake.setRepo('octo', 'demo', { issues: exact100 })
    const { connection, call } = connect(fake)
    const detail = await provider.getIssue(call, connection, '', 'octo/demo', 201)
    checkpoint.equal(detail.number, 201)
    checkpoint.equal(detail.title, 'issue-a')
    checkpoint.equal(detail.state, 'open')
    checkpoint.deepEqual(detail.labels, ['bug', 'p1'], 'labels 对象数组归一为名字数组')
    checkpoint.equal(detail.webUrl, 'https://github.test/octo/demo/issues/201')

    const fullSingle = await provider.listIssues(call, connection, '', 'octo/demo', { perPage: 100 })
    checkpoint.equal(fullSingle.items.length, 100)
    checkpoint.equal(fullSingle.truncated, false, '单页满页末页无 Link 头属 GitHub 合法末页')
    checkpoint.equal(fullSingle.nextPage, null)

    fake.setRepo('octo', 'exact5', { issues: exact100.slice(0, 5) })
    const full5 = await provider.listIssues(call, connection, '', 'octo/exact5', { perPage: 5 })
    checkpoint.equal(full5.items.length, 5); checkpoint.equal(full5.truncated, false); checkpoint.equal(full5.nextPage, null)
    fake.setRepo('octo', 'exact20', { issues: exact100.slice(0, 20) })
    const full20 = await provider.listIssues(call, connection, '', 'octo/exact20', { perPage: 20 })
    checkpoint.equal(full20.items.length, 20); checkpoint.equal(full20.truncated, false); checkpoint.equal(full20.nextPage, null)
    fake.setRepo('octo', 'two-full-pages', { issues: exact100.slice(0, 10) })
    const page1 = await provider.listIssues(call, connection, '', 'octo/two-full-pages', { perPage: 5, page: '1' })
    checkpoint.equal(page1.items.length, 5); checkpoint.equal(page1.truncated, true); checkpoint.equal(page1.nextPage, '2')
    const page2 = await provider.listIssues(call, connection, '', 'octo/two-full-pages', { perPage: 5, page: '2' })
    checkpoint.equal(page2.items.length, 5); checkpoint.equal(page2.truncated, false, '第 2 页恰满页且带 rel="prev" 为合法末页'); checkpoint.equal(page2.nextPage, null)

    fake.omitNextLink = true
    await checkpoint.rejects(provider.listIssues(call, connection, '', 'octo/two-full-pages', { perPage: 5, page: '2' }), /缺少 Link 头/, 'page > 1 整页且完全缺 Link 头必须判契约破坏')
    fake.omitNextLink = false
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · issue 证据字段映射：body null → 空串、超 1 MiB 显式失败（不截断）、author/assignees/milestone/createdAt 归一、字段缺席即 undefined', {
  category: 'unit', reason: 'Evidence-field mapping and the 1 MiB body bound over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', {
      issues: [
        issue({
          number: 601, title: 'evidence', body: '正文', updated_at: '2026-11-01T00:00:00Z', html_url: 'https://github.test/octo/demo/issues/601',
          user: { login: 'alice' },
          assignees: [{ login: ' bob ' }, { login: 'bob' }, { login: 'carol' }],
          milestone: { title: '2026.11', due_on: '2026-11-30T08:00:00Z' },
          created_at: '2026-10-12T09:31:04Z',
        }),
        issue({ number: 602, title: 'null-body', body: null, updated_at: '2026-11-02T00:00:00Z' }),
        issue({ number: 603, title: 'bare', updated_at: '2026-11-03T00:00:00Z' }),
      ],
    })
    const { connection, call } = connect(fake)
    const full = await provider.getIssue(call, connection, '', 'octo/demo', 601)
    checkpoint.equal(full.body, '正文')
    checkpoint.equal(full.author, 'alice', 'author 取 user.login')
    checkpoint.deepEqual(full.assignees, ['bob', 'carol'], 'assignees 取 login 去空白去重')
    checkpoint.deepEqual(full.milestone, { title: '2026.11', dueOn: '2026-11-30' }, 'milestone 保留 title 与 due_on 的日期部分')
    checkpoint.equal(full.createdAt, '2026-10-12T09:31:04.000Z', 'createdAt 归一为 ISO')
    const empty = await provider.getIssue(call, connection, '', 'octo/demo', 602)
    checkpoint.equal(empty.body, '', 'body null → 空串（上游明确无正文）')
    checkpoint.equal(empty.author, undefined, '字段未携带即 undefined（不编造空值）')
    checkpoint.equal(empty.assignees, undefined)
    checkpoint.equal(empty.milestone, undefined)
    checkpoint.equal(empty.createdAt, undefined)
    const bare = await provider.getIssue(call, connection, '', 'octo/demo', 603)
    checkpoint.equal(bare.body, undefined, 'body 键缺席即 undefined')
    fake.setRepo('octo', 'edge', {
      issues: [issue({ number: 604, body: 'x'.repeat(1_048_576) }), issue({ number: 605, body: `${'x'.repeat(1_048_576)}!` })],
    })
    const bounded = await provider.getIssue(call, connection, '', 'octo/edge', 604)
    checkpoint.equal(bounded.body?.length, 1_048_576, '恰好 1 MiB 原样携带')
    await checkpoint.rejects(provider.getIssue(call, connection, '', 'octo/edge', 605), (error: unknown) => {
      checkpoint.ok(error instanceof ScmError && error.code === 'schema_incompatible', '超 1 MiB 显式失败，不截断')
      return true
    })
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · listIssues 的 sort/direction/perPage 反映到请求参数；缺省保持 updated/asc/100（同步引擎单调水位依赖该缺省）', {
  category: 'unit', reason: 'listIssues option plumbing, clamping and defaults over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', {
      issues: [
        issue({ number: 701, updated_at: '2026-11-01T00:00:00Z' }),
        issue({ number: 702, updated_at: '2026-11-02T00:00:00Z' }),
        issue({ number: 703, updated_at: '2026-11-03T00:00:00Z' }),
        issue({ number: 704, updated_at: '2026-11-04T00:00:00Z' }),
      ],
    })
    const { connection, call } = connect(fake)
    await provider.listIssues(call, connection, '', 'octo/demo', {})
    checkpoint.deepEqual(fake.issueListRequests[0], { sort: 'updated', direction: 'asc', perPage: '100', page: '1', since: null }, '缺省 sort=updated、direction=asc、per_page=100')
    await provider.listIssues(call, connection, '', 'octo/demo', { updatedAfter: new Date('2026-11-01T12:00:00Z') })
    checkpoint.equal(fake.issueListRequests[1]!.since, '2026-11-01T12:00:00.000Z', 'updatedAfter 仍走 since 增量游标')
    await provider.listIssues(call, connection, '', 'octo/demo', { sort: 'created', direction: 'desc', perPage: 5 })
    checkpoint.deepEqual(fake.issueListRequests[2], { sort: 'created', direction: 'desc', perPage: '5', page: '1', since: null }, '显式 sort/direction/perPage 如实反映到请求')
    await provider.listIssues(call, connection, '', 'octo/demo', { perPage: 500 })
    await provider.listIssues(call, connection, '', 'octo/demo', { perPage: 0 })
    checkpoint.deepEqual(fake.issueListRequests.slice(3).map(row => row.perPage), ['100', '1'], 'perPage 钳制 1..100')
    const paged = await provider.listIssues(call, connection, '', 'octo/demo', { perPage: 3 })
    checkpoint.deepEqual(paged.items.map(item => item.number), [701, 702, 703], 'perPage 生效：升序取前三条')
    checkpoint.equal(paged.truncated, true)
    checkpoint.equal(paged.nextPage, '2')
    const resumed = await provider.listIssues(call, connection, '', 'octo/demo', { perPage: 3, page: paged.nextPage! })
    checkpoint.deepEqual(resumed.items.map(item => item.number), [704], '续页接续')
    checkpoint.equal(resumed.truncated, false)
    await checkpoint.rejects(provider.listIssues(call, connection, '', 'octo/demo', { page: '0' }), /续跑游标/, '非法页码显式失败（既有行为不回归）')
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · accountIdentity：GET /user 的正安全整数 id + 非空 login；形状不符显式 schema_incompatible；checkIdentity 等价于 login', {
  category: 'unit', reason: 'Token identity mapping, contract-violation branches and 401 classification over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    const { connection, call } = connect(fake)
    checkpoint.deepEqual(await provider.accountIdentity(call, connection), { accountId: '9001', login: 'octo-scm-test' }, 'id 转字符串、login 原样')
    checkpoint.equal(await provider.checkIdentity(call, connection), 'octo-scm-test', 'checkIdentity 与 accountIdentity 同源')
    for (const broken of [
      { login: 'octo', id: -1 },
      { login: 'octo', id: 0 },
      { login: 'octo', id: 1.5 },
      { login: 'octo', id: '9001' },
      { login: 'octo' },
      { id: 9001 },
      { login: '', id: 9001 },
    ]) {
      fake.user = broken
      await checkpoint.rejects(provider.accountIdentity(call, connection), (error: unknown) => {
        checkpoint.ok(error instanceof ScmError && error.code === 'schema_incompatible', `非法身份形状 ${JSON.stringify(broken)} → schema_incompatible`)
        return true
      })
    }
    fake.user = { login: 'octo-scm-test', id: 9001 }
    const revoked = connect(fake)
    revoked.connection.token = fake.revokedToken
    await checkpoint.rejects(revoked.call.json('/user'), (error: unknown) => {
      checkpoint.ok(error instanceof ScmError && error.code === 'authentication_failed', '401 → authentication_failed')
      return true
    })
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · repository/getRepositoryById：private 字段布尔透传与缺席；按 id 查询校验响应 id 一致（不一致 → schema_incompatible）', {
  category: 'unit', reason: 'Repository mapping, visibility field and by-id identity verification over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', { id: 1001, private: true, issues: [] })
    fake.setRepo('octo', 'open', { issues: [] })
    const { connection, call } = connect(fake)
    const byPath = await provider.repository(call, connection, 'octo/demo')
    checkpoint.equal(byPath.externalId, '1001')
    checkpoint.equal(byPath.fullPath, 'octo/demo')
    checkpoint.equal(byPath.private, true, '布尔 private 原样透传')
    checkpoint.equal(byPath.webUrl, `${fake.url}/octo/demo`)
    const unmarked = await provider.repository(call, connection, 'octo/open')
    checkpoint.equal(unmarked.private, undefined, '上游未给 private 即缺席（不猜可见性）')
    const byId = await provider.getRepositoryById(call, connection, '1001')
    checkpoint.equal(byId.externalId, '1001')
    checkpoint.equal(byId.fullPath, 'octo/demo', '按 id 与按路径查到同一仓库身份')
    checkpoint.equal(byId.private, true)
    await checkpoint.rejects(provider.getRepositoryById(call, connection, '40404'), /拒绝访问/, '未知 id 按上游 404 分类')
    fake.repoIdOverride = 424242
    await checkpoint.rejects(provider.getRepositoryById(call, connection, '1001'), (error: unknown) => {
      checkpoint.ok(error instanceof ScmError && error.code === 'schema_incompatible', '响应 id 与请求不一致 → schema_incompatible（错仓即显式失败）')
      return true
    })
    fake.repoIdOverride = null
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · listRepositories：/user/repos 按 full_name 升序 + Link 续页；perPage 缺省 50、钳制 1..100 如实反映到请求', {
  category: 'unit', reason: 'Repository listing pagination, Link continuation and per_page clamping over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'zeta', { issues: [] })
    fake.setRepo('octo', 'alpha', { issues: [], private: true })
    fake.setRepo('octo', 'mid', { issues: [] })
    const { connection, call } = connect(fake)
    const first = await provider.listRepositories(call, connection, { perPage: 2 })
    checkpoint.deepEqual(first.items.map(item => item.fullPath), ['octo/alpha', 'octo/mid'], 'sort=full_name&direction=asc：跨页顺序稳定')
    checkpoint.deepEqual(first.items.map(item => item.externalId), ['1001', '1002'], '仓库稳定 id 随行')
    checkpoint.equal(first.items[0]!.private, true)
    checkpoint.equal(first.items[1]!.private, undefined)
    checkpoint.equal(first.truncated, true, '还有下一页时显式报告截断')
    checkpoint.equal(first.nextPage, '2')
    checkpoint.deepEqual(fake.repoListRequests[0], { perPage: '2', page: '1', sort: 'full_name', direction: 'asc' }, '请求参数如实携带排序与页码')
    const second = await provider.listRepositories(call, connection, { perPage: 2, page: first.nextPage! })
    checkpoint.deepEqual(second.items.map(item => item.fullPath), ['octo/zeta'], '续页接续')
    checkpoint.equal(second.truncated, false, '走到底即自然结束')
    checkpoint.equal(second.nextPage, null)
    await provider.listRepositories(call, connection, {})
    await provider.listRepositories(call, connection, { perPage: 1000 })
    await provider.listRepositories(call, connection, { perPage: 0 })
    checkpoint.deepEqual(fake.repoListRequests.slice(2), [
      { perPage: '50', page: '1', sort: 'full_name', direction: 'asc' },
      { perPage: '100', page: '1', sort: 'full_name', direction: 'asc' },
      { perPage: '1', page: '1', sort: 'full_name', direction: 'asc' },
    ], '缺省 per_page=50、钳制 1..100')
    await checkpoint.rejects(provider.listRepositories(call, connection, { page: '0' }), (error: unknown) => {
      checkpoint.ok(error instanceof ScmError && error.code === 'schema_incompatible', '非法续跑游标显式失败')
      return true
    })
    const exactRepos = await provider.listRepositories(call, connection, { perPage: 3 })
    checkpoint.equal(exactRepos.items.length, 3); checkpoint.equal(exactRepos.truncated, false); checkpoint.equal(exactRepos.nextPage, null)
    fake.setRepo('octo', 'omega', { issues: [] })
    const repoPage2 = await provider.listRepositories(call, connection, { perPage: 2, page: '2' })
    checkpoint.equal(repoPage2.items.length, 2); checkpoint.equal(repoPage2.truncated, false); checkpoint.equal(repoPage2.nextPage, null)
    fake.omitNextLink = true
    await checkpoint.rejects(provider.listRepositories(call, connection, { perPage: 2, page: '2' }), /缺少 Link 头/, '仓库列表 page > 1 整页缺 Link 头显式失败')
    fake.omitNextLink = false
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · getChecksRollup 四态派生 + 取不全降级（页上限保留见到的失败、上游故障降级 pending，绝不判 passed）', {
  category: 'unit', reason: 'Check-runs rollup derivation and degradation semantics over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', {
      issues: [],
      perPageCap: 1,
      checks: {
        shaEmpty: [],
        shaPassed: [{ conclusion: 'success' }, { conclusion: 'success' }],
        shaFailed: [{ conclusion: 'success' }, { conclusion: 'failure' }],
        shaPending: [{ conclusion: 'success' }, { conclusion: null }],
        shaCap: [{ conclusion: 'failure' }, ...Array.from({ length: 11 }, () => ({ conclusion: 'success' }))],
      },
    })
    const { connection, call } = connect(fake)
    const rollup = async (sha: string) => await provider.getChecksRollup(call, connection, '', 'octo/demo', { sha })
    checkpoint.deepEqual(await rollup('shaEmpty'), { rollup: 'none', degraded: false }, '无 runs → none')
    checkpoint.deepEqual(await rollup('shaPassed'), { rollup: 'passed', degraded: false })
    checkpoint.deepEqual(await rollup('shaFailed'), { rollup: 'failed', degraded: false })
    checkpoint.deepEqual(await rollup('shaPending'), { rollup: 'pending', degraded: false })
    checkpoint.deepEqual(await rollup('shaCap'), { rollup: 'failed', degraded: true }, '取不全时保留确实见到的失败')
    fake.failChecks = true
    checkpoint.deepEqual(await rollup('shaPassed'), { rollup: 'pending', degraded: true }, '上游故障降级 pending，不伪造 passed/failed')
    fake.failChecks = false

    const hundredSuccess = Array.from({ length: 100 }, () => ({ conclusion: 'success' as const }))
    fake.setRepo('octo', 'fullchecks', {
      issues: [],
      checks: {
        shaExact100: hundredSuccess,
        shaOver100: [...hundredSuccess, { conclusion: 'failure' }],
        shaOver100SeenFail: [{ conclusion: 'failure' }, ...Array.from({ length: 100 }, () => ({ conclusion: 'success' as const }))],
      },
    })
    const fullRollup = async (sha: string) => await provider.getChecksRollup(call, connection, '', 'octo/fullchecks', { sha })
    checkpoint.deepEqual(await fullRollup('shaExact100'), { rollup: 'passed', degraded: false }, '恰好 100 条且 total_count=100 无 Link 头合法通过')
    fake.omitNextLink = true
    checkpoint.deepEqual(await fullRollup('shaOver100'), { rollup: 'pending', degraded: true }, '101 条且代理剥掉首页 Link 头：total_count 对账触发降级，绝不误判 passed')
    checkpoint.deepEqual(await fullRollup('shaOver100SeenFail'), { rollup: 'failed', degraded: true }, '降级仍保留首页已见到的失败结论')
    fake.omitChecksTotalCount = true
    checkpoint.deepEqual(await fullRollup('shaExact100'), { rollup: 'pending', degraded: true }, '满 100 条且既缺 Link 又缺 total_count 无法证明完备，显式降级')
    fake.omitChecksTotalCount = false
    fake.omitNextLink = false
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · addIssueComment 走共享写上下文；verifyWebhook 常量时间验签；normalizeWebhookEvent 白名单归一', {
  category: 'unit', reason: 'Comment write path over local HTTP plus pure webhook verification/normalization; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', { issues: [issue({ number: 301, updated_at: '2026-11-01T00:00:00Z' })], commits: { ['a'.repeat(40)]: {}, ['b'.repeat(40)]: { parents: ['p1', 'p2'] } } })
    const { connection, call, budget } = connect(fake)
    const before = budget.requests
    const written = await provider.addIssueComment(call, connection, '', 'octo/demo', 301, '任务执行摘要')
    checkpoint.equal(written.commentId, '1')
    checkpoint.deepEqual(fake.comments, [{ owner: 'octo', repo: 'demo', issue: 301, body: '任务执行摘要' }])
    checkpoint.equal(budget.requests, before - 1, 'POST 与 GET 共享同一预算扣减')
    fake.failComments = true
    await checkpoint.rejects(provider.addIssueComment(call, connection, '', 'octo/demo', 301, 'x'), /scm_unavailable|代码仓不可用/, '上游 500 归类为 scm_unavailable')

    const merge = await provider.getCommit(call, connection, '', 'octo/demo', 'b'.repeat(40))
    checkpoint.equal(merge.sha, 'b'.repeat(40))
    checkpoint.equal(merge.isMerge, true, 'parents > 1 派生 isMerge')
    await checkpoint.rejects(provider.getCommit(call, connection, '', 'octo/demo', 'short'), /40 位 sha/, '非完整 sha 显式拒绝')
    await checkpoint.rejects(provider.getCommit(call, connection, '', 'octo/demo', 'c'.repeat(40)), /拒绝访问/, '未知 sha 按上游 404 分类（scm-platform 侧再映射为交付核实 409）')

    const payload = JSON.stringify({ repository: { full_name: 'octo/demo' } })
    const headers = { 'x-hub-signature-256': fakeGithubWebhookSignature(fake.webhookSecret, payload) }
    provider.verifyWebhook(fake.webhookSecret, headers, payload)
    checkpoint.throws(() => provider.verifyWebhook(fake.webhookSecret, { 'x-hub-signature-256': 'sha256=deadbeef' }, payload), /验签失败/, '签名不符显式抛错')
    checkpoint.deepEqual(
      provider.normalizeWebhookEvent({ 'x-github-event': 'issues', 'x-github-delivery': 'd-1' }, JSON.parse(payload)),
      { kind: 'issue_changed', dedupKey: 'd-1', repositoryPath: 'octo/demo' })
    checkpoint.equal(provider.normalizeWebhookEvent({ 'x-github-event': 'ping', 'x-github-delivery': 'd-2' }, JSON.parse(payload))!.kind, 'ping')
    checkpoint.equal(provider.normalizeWebhookEvent({ 'x-github-event': 'check_run', 'x-github-delivery': 'd-3' }, JSON.parse(payload))!.kind, 'checks_changed')
    checkpoint.equal(provider.normalizeWebhookEvent({ 'x-github-event': 'fork', 'x-github-delivery': 'd-4' }, JSON.parse(payload)), null, '白名单外事件归一为 null')
    checkpoint.throws(() => provider.normalizeWebhookEvent({ 'x-github-event': 'issues' }, JSON.parse(payload)), /x-github-delivery/, '缺投递 id 显式 400')
    checkpoint.deepEqual(scmCapabilityProbe(provider), {
      listIssues: true, getIssue: true, addIssueComment: true, getCommit: true, getChecksRollup: true, verifyWebhook: true, normalizeWebhookEvent: true, getRepositoryById: true, listRepositories: true,
    }, 'GitHub provider 九项可选能力全部在场（Spec §3.1.3 对称补齐仓库读）')
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitHub 能力 · listPullRequests state=all：Link 续页全量遍历 + 分页上限显式截断续跑；403 限流附上游可解析的 retryAfterMs', {
  category: 'unit', reason: 'Full-walk pagination and rate-limit classification over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'demo', {
      perPageCap: 1,
      issues: [
        issue({ number: 401, title: 'pr-1', updated_at: '2026-11-01T00:00:00Z', pull_request: {} }),
        issue({ number: 402, title: 'pr-2', updated_at: '2026-11-02T00:00:00Z', pull_request: {} }),
        issue({ number: 403, title: 'pr-3', updated_at: '2026-11-03T00:00:00Z', pull_request: {} }),
        issue({ number: 404, title: 'pr-4', updated_at: '2026-11-04T00:00:00Z', pull_request: {} }),
        issue({ number: 405, title: 'pr-5', updated_at: '2026-11-05T00:00:00Z', pull_request: {} }),
      ],
      pulls: {
        '401': { head: { ref: 'feat/1', sha: 'sha-1' }, merged_at: '2026-11-01T00:00:00Z', overrides: { body: 'PR 正文', labels: [{ name: 'bug' }, { name: 'p1' }], milestone: { title: 'v1', due_on: '2026-11-30T08:00:00Z' } } },
        '402': { head: { ref: 'feat/2', sha: 'sha-2' }, draft: true, overrides: { body: null } },
        '403': { head: { ref: 'feat/3', sha: 'sha-3' } },
        '404': { head: { ref: 'feat/4', sha: 'sha-4' } },
        '405': { head: { ref: 'feat/5', sha: 'sha-5' } },
      },
    })
    const { connection, call } = connect(fake)
    const first = await provider.listPullRequests(call, connection, '', 'octo/demo', { state: 'all' })
    checkpoint.deepEqual(first.items.map(item => item.number), [401, 402, 403], '升序：最旧在前（引擎全量核实 pass 的取数方向）')
    checkpoint.equal(first.truncated, true)
    checkpoint.equal(first.nextPage, '4')
    const resumed = await provider.listPullRequests(call, connection, '', 'octo/demo', { state: 'all', page: first.nextPage! })
    checkpoint.deepEqual(resumed.items.map(item => item.number), [404, 405])
    checkpoint.equal(resumed.truncated, false, '走到底即自然结束')
    checkpoint.equal(first.items.find(item => item.number === 402)!.draft, true, 'draft 标记仅在真值时出现')
    checkpoint.equal(first.items.find(item => item.number === 401)!.draft, undefined)
    checkpoint.equal(first.items.find(item => item.number === 401)!.mergedAt, '2026-11-01T00:00:00.000Z', 'merged_at 随行携带')
    checkpoint.equal(first.items.find(item => item.number === 401)!.body, 'PR 正文', 'PR 证据正文随行携带')
    checkpoint.deepEqual(first.items.find(item => item.number === 401)!.labels, ['bug', 'p1'], 'PR labels 对象数组归一为名字数组')
    checkpoint.deepEqual(first.items.find(item => item.number === 401)!.milestone, { title: 'v1', dueOn: '2026-11-30' }, 'PR milestone 保留 title 与 due_on 的日期部分')
    checkpoint.equal(first.items.find(item => item.number === 402)!.body, '', 'PR body null → 空串')
    checkpoint.equal(first.items.find(item => item.number === 403)!.body, undefined, '未携带 body 的 PR 缺席')
    checkpoint.deepEqual(first.items.find(item => item.number === 403)!.labels, [], 'PR labels 恒为数组（无标签即空）')
    checkpoint.equal(first.items.find(item => item.number === 403)!.milestone, undefined, '无里程碑的 PR 缺席')

    const makePulls = (count: number) => ({
      issues: Array.from({ length: count }, (_, index) => issue({
        number: 1 + index, title: `pr-${1 + index}`, updated_at: new Date(Date.parse('2026-10-01T00:00:00Z') + index * 1_000).toISOString(), pull_request: {},
      })),
      pulls: Object.fromEntries(Array.from({ length: count }, (_, index) => [String(1 + index), { head: { ref: 'b', sha: `sha-${index}` } }])),
    })
    fake.setRepo('octo', 'exact-100-pulls', makePulls(100))
    const exact100Pulls = await provider.listPullRequests(call, connection, '', 'octo/exact-100-pulls', { state: 'all' })
    checkpoint.equal(exact100Pulls.items.length, 100); checkpoint.equal(exact100Pulls.truncated, false); checkpoint.equal(exact100Pulls.nextPage, null)

    fake.setRepo('octo', 'full-page', makePulls(200))
    const twoFullPages = await provider.listPullRequests(call, connection, '', 'octo/full-page', { state: 'all' })
    checkpoint.equal(twoFullPages.items.length, 200); checkpoint.equal(twoFullPages.truncated, false, '2 页恰满 200 条带 rel="prev" 正常结束'); checkpoint.equal(twoFullPages.nextPage, null)

    fake.omitNextLink = true
    try {
      await provider.listPullRequests(call, connection, '', 'octo/full-page', { state: 'all', page: '2' })
      checkpoint.equal(true, false, '上一行必须抛 schema_incompatible（page > 1 整页且完全缺 Link 头）')
    } catch (error) {
      checkpoint.equal(error instanceof ScmError && error.code, 'schema_incompatible', 'page > 1 整页缺 Link 头 → schema_incompatible')
    }
    fake.omitNextLink = false

    fake.rateLimitOnce = { retryAfter: '2' }
    await checkpoint.rejects(provider.listIssues(call, connection, '', 'octo/demo', {}), /速率配额耗尽/)
    fake.rateLimitOnce = { retryAfter: '2' }
    try {
      await provider.listIssues(call, connection, '', 'octo/demo', {})
      checkpoint.equal(true, false, '上一行必须抛 rate_limited')
    } catch (error) {
      checkpoint.equal(error instanceof ScmError && error.code, 'rate_limited')
      checkpoint.equal(error instanceof ScmError ? error.retryAfterMs : undefined, 2_000, 'retry-after=2s 原样换算为毫秒')
    }
    fake.rateLimitOnce = {}
    try {
      await provider.listIssues(call, connection, '', 'octo/demo', {})
      checkpoint.equal(true, false, '上一行必须抛 rate_limited')
    } catch (error) {
      checkpoint.equal(error instanceof ScmError ? error.retryAfterMs : undefined, undefined, '两个表头都不可解析时不编造时长')
    }
  } finally {
    await fake.close()
  }
})

caseTest('scm 能力矩阵 · GitHub 九项可选能力全部在场；CodeHub 除 verifyWebhook/normalizeWebhookEvent（本期结构化缺席）外全部在场', {
  category: 'unit', reason: 'Structural capability probe over provider objects; pins the honest capability matrix (02 §5.4 explicit-absence semantics; Spec §3.1 双平台对称补齐 9 键).',
}, () => {
  const keys = ['listIssues', 'getIssue', 'addIssueComment', 'getCommit', 'getChecksRollup', 'verifyWebhook', 'normalizeWebhookEvent', 'getRepositoryById', 'listRepositories'] as const
  const github = scmCapabilityProbe(new GitHubScmProvider())
  const codehub = scmCapabilityProbe(new CodehubScmProvider())
  for (const key of keys) {
    checkpoint.equal(github[key], true, `github.${key}：GitHub 全部可选能力在场`)
    checkpoint.equal(codehub[key], key !== 'verifyWebhook' && key !== 'normalizeWebhookEvent', `codehub.${key}：P0+P1#7/#8/#9 在场；webhook 待抓到真实投递事件头后另立（未实现即成员不存在，结构性缺席）`)
  }
})

caseTest('scm-connector 传输层 · 轮预算裁剪的在途超时按预算耗尽分类，预算内的网络失败仍属上游不可用', {
  category: 'unit', reason: '第三轮外部评审 P1 的传输层判定面：deadline 到点触发的裁剪超时必须是 ScmBudgetExceeded（消费方据此走续跑语义），deadline 未到的网络失败仍是 scm_unavailable——两个方向都不得互相掩盖。',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    fake.setRepo('octo', 'clip', { issues: [issue({ number: 1 })] })
    fake.delayMs = 2_000
    const clipped = connect(fake)
    clipped.budget.deadlineMs = Date.now() + 300
    await checkpoint.rejects(clipped.call.get('/repos/octo/clip/issues?per_page=1&page=1'), (error: unknown) => {
      checkpoint.ok(error instanceof ScmBudgetExceeded, 'deadline 到点的裁剪超时 → ScmBudgetExceeded（预算耗尽，不是上游故障）')
      return true
    })
    fake.delayMs = 0
    await fake.close()
    const refused = connect(fake)
    await checkpoint.rejects(refused.call.get('/repos/octo/clip/issues?per_page=1&page=1'), (error: unknown) => {
      checkpoint.ok(error instanceof ScmError && error.code === 'scm_unavailable', 'deadline 未到的失败 → scm_unavailable')
      checkpoint.ok(!(error instanceof ScmBudgetExceeded), '不得把上游故障误报成预算耗尽（会无限软重试掩盖故障）')
      return true
    })
  } finally {
    await fake.close().catch((error: unknown) => {
      if (!/not running/i.test(String((error as Error)?.message))) throw error
    })
  }
})

caseTest('scm-connector GitHub 能力 · listIssues 的 maxResponseBytes：缺省保持 4 MiB；传 MAX_SYNC_RESPONSE_BYTES（8 MiB）放行 5 条大正文 issue 整页；超 8 MiB 或越界参数显式失败', {
  category: 'unit', reason: 'Pins per-call response cap override on GitHub listIssues (5 × 1 MiB sync page > 4 MiB default and <= 8 MiB cap) over local HTTP; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitHub()
  try {
    const largeBody = 'g'.repeat(1_048_576)
    fake.setRepo('octo', 'large-sync', {
      issues: Array.from({ length: 5 }, (_, index) => issue({
        number: 801 + index,
        body: largeBody,
        created_at: `2026-11-0${index + 1}T00:00:00Z`,
        updated_at: `2026-11-0${index + 1}T00:00:00Z`,
      })),
    })
    fake.setRepo('octo', 'too-large-sync', {
      issues: Array.from({ length: 9 }, (_, index) => issue({
        number: 901 + index,
        body: largeBody,
        created_at: `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
        updated_at: `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
      })),
    })
    const { connection, call } = connect(fake)
    await checkpoint.rejects(
      provider.listIssues(call, connection, '', 'octo/large-sync', { perPage: 5 }),
      (error: unknown) => error instanceof ScmError && error.code === 'scm_diff_unavailable',
      '未传 maxResponseBytes 时保持 4 MiB 缺省上界，5 条 1 MiB 正文整页显式失败',
    )
    const synced = await provider.listIssues(call, connection, '', 'octo/large-sync', {
      sort: 'created', direction: 'asc', perPage: 5, maxResponseBytes: MAX_SYNC_RESPONSE_BYTES,
    })
    checkpoint.deepEqual(synced.items.map(item => item.number), [801, 802, 803, 804, 805], '8 MiB 同步上界放行 5 条 1 MiB 正文整页')
    checkpoint.ok(synced.items.every(item => item.body?.length === 1_048_576), '每条正文完整保留')
    await checkpoint.rejects(
      provider.listIssues(call, connection, '', 'octo/too-large-sync', { perPage: 9, maxResponseBytes: MAX_SYNC_RESPONSE_BYTES }),
      (error: unknown) => error instanceof ScmError && error.code === 'scm_diff_unavailable',
      '超 8 MiB 同步上界仍显式拒绝（scm_diff_unavailable）',
    )
    for (const invalid of [0, -1, 1.5, MAX_SYNC_RESPONSE_BYTES + 1]) {
      await checkpoint.rejects(
        provider.listIssues(call, connection, '', 'octo/large-sync', { perPage: 5, maxResponseBytes: invalid }),
        (error: unknown) => error instanceof ScmError && error.code === 'scm_request_invalid',
        `非法 maxResponseBytes（${invalid}）显式拒绝（不静默钳制）`,
      )
    }
  } finally {
    await fake.close()
  }
})
