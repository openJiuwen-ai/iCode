// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { GitCodeScmProvider } from '../../../../framework/shared/scm/gitcode.js'
import { MAX_SYNC_RESPONSE_BYTES, ScmTransport } from '../../../../framework/shared/scm/transport.js'
import { scmCapabilityProbe, ScmError, type ScmConnectionConfig, type ScmRequestBudget, type ScmWriteCallContext } from '../../../../framework/shared/scm/contract.js'
import { startFakeScmGitCode, type FakeScmGitCode } from '../../support/scm/fake-gitcode.js'

const provider = new GitCodeScmProvider()
const transport = new ScmTransport()

const connect = (fake: FakeScmGitCode, token = fake.token, requests = 60): { connection: ScmConnectionConfig; budget: ScmRequestBudget; call: ScmWriteCallContext } => {
  const connection: ScmConnectionConfig = {
    id: 'scm-gitcode-capability-test',
    provider: 'gitcode',
    apiUrl: fake.url,
    token,
    repositoryHosts: ['gitcode.com'],
    requestsPerSecond: 50,
    syncWindowDays: 90,
  }
  const budget: ScmRequestBudget = { requests, deadlineMs: Date.now() + 10_000 }
  const call = transport.context(connection, budget, options => provider.headersFor(connection, options))
  return { connection, budget, call }
}

const issueRow = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  number: 1,
  title: 'gitcode issue',
  state: 'open',
  body: 'issue body',
  updated_at: '2026-11-01T10:00:00+08:00',
  created_at: '2026-11-01T08:00:00+08:00',
  labels: [],
  html_url: 'https://gitcode.com/org/demo/issues/1',
  ...overrides,
})

caseTest('scm-connector GitCode 能力 · 能力探针与账号身份（支持字符串 ObjectId 与正整数 ID，拒绝非法字段与 401）', {
  category: 'unit',
  reason: 'Verifies GitCode capability probe and accountIdentity over local HTTP; no external GitCode service is contacted.',
  timeout: 20_000,
}, async () => {
  checkpoint.deepEqual(scmCapabilityProbe(provider), {
    listIssues: true,
    getIssue: true,
    addIssueComment: false,
    getCommit: false,
    getChecksRollup: false,
    verifyWebhook: false,
    normalizeWebhookEvent: false,
    getRepositoryById: false,
    listRepositories: true,
  })
  const fake = await startFakeScmGitCode()
  try {
    const { connection, call } = connect(fake)
    checkpoint.deepEqual(await provider.accountIdentity(call, connection), {
      accountId: '64e5ed8f7e20aa73efcbc302',
      login: 'gitcode-tester',
    })
    checkpoint.equal(await provider.checkIdentity(call, connection), 'gitcode-tester')

    fake.user = { id: 90551, login: 'numeric-user' }
    checkpoint.deepEqual(await provider.accountIdentity(call, connection), {
      accountId: '90551',
      login: 'numeric-user',
    })

    fake.user = { id: '', login: 'empty-id' }
    await checkpoint.rejects(provider.accountIdentity(call, connection), /缺少合法 id/)
    fake.user = { id: '64e5ed8f7e20aa73efcbc302' }
    await checkpoint.rejects(provider.accountIdentity(call, connection), /缺少 login/)

    const revoked = connect(fake, fake.revokedToken)
    await checkpoint.rejects(provider.accountIdentity(revoked.call, revoked.connection), (error: unknown) =>
      error instanceof ScmError && error.code === 'authentication_failed')
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitCode 能力 · 仓库详情、列表、隐私字段映射与四种分页头及防跨源/缺头校验', {
  category: 'unit',
  reason: 'Drives repository and listRepositories pagination modes against local fake GitCode; no external service is contacted.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitCode()
  try {
    fake.setRepo('org', 'alpha', { id: 1001, private: 1, issues: [] })
    fake.setRepo('org', 'beta', { id: 1002, private: 0, issues: [] })
    fake.setRepo('org', 'gamma', { id: 1003, public: false, issues: [] })
    fake.setRepo('org', 'delta', { id: 1004, omitPrivacy: true, issues: [] })
    const { connection, call } = connect(fake)

    const alpha = await provider.repository(call, connection, 'org/alpha')
    checkpoint.deepEqual([alpha.externalId, alpha.fullPath, alpha.private, alpha.defaultBranch, alpha.updatedAt],
      ['1001', 'org/alpha', true, 'main', '2026-11-01T00:00:00.000Z'])
    checkpoint.equal((await provider.repository(call, connection, 'org/beta')).private, false)
    checkpoint.equal((await provider.repository(call, connection, 'org/gamma')).private, true)
    checkpoint.equal((await provider.repository(call, connection, 'org/delta')).private, undefined)
    await checkpoint.rejects(provider.repository(call, connection, 'too/many/segments'), /owner\/repo/)

    for (const mode of ['total_page', 'link', 'x-next-page', 'x-total-pages', 'x-total'] as const) {
      fake.paginationMode = mode
      const page1 = await provider.listRepositories(call, connection, { page: '1', perPage: 2 })
      checkpoint.deepEqual(page1.items.map(item => item.fullPath), ['org/alpha', 'org/beta'], `${mode} page 1`)
      checkpoint.equal(page1.truncated, true, `${mode} page 1 has more`)
      checkpoint.equal(page1.nextPage, '2', `${mode} nextPage`)
      const page2 = await provider.listRepositories(call, connection, { page: '2', perPage: 2 })
      checkpoint.deepEqual(page2.items.map(item => item.fullPath), ['org/delta', 'org/gamma'], `${mode} page 2`)
      checkpoint.equal(page2.truncated, false, `${mode} page 2 terminal`)
      checkpoint.equal(page2.nextPage, null, `${mode} terminal nextPage`)
    }

    fake.paginationMode = 'link'
    fake.crossOriginNextLink = true
    await checkpoint.rejects(provider.listRepositories(call, connection, { page: '1', perPage: 2 }), /跨源主机/)
    fake.crossOriginNextLink = false

    fake.paginationMode = 'none'
    const partial = await provider.listRepositories(call, connection, { page: '1', perPage: 10 })
    checkpoint.equal(partial.items.length, 4)
    checkpoint.equal(partial.nextPage, null)
    const singleExact = await provider.listRepositories(call, connection, { page: '1', perPage: 4 })
    checkpoint.equal(singleExact.items.length, 4)
    checkpoint.equal(singleExact.nextPage, null)
    await checkpoint.rejects(provider.listRepositories(call, connection, { page: '2', perPage: 2 }), /缺少分页头/)
  } finally {
    await fake.close()
  }
})

caseTest('scm-connector GitCode 能力 · listIssues/getIssue/pullRequest 映射、边界错误与不支持能力显式失败', {
  category: 'unit',
  reason: 'Verifies GitCode issue/PR mapping, strict number/state/timezone/size validation and unsupported_provider rejection.',
  timeout: 20_000,
}, async () => {
  const fake = await startFakeScmGitCode()
  try {
    fake.setRepo('org', 'demo', {
      issues: [
        issueRow({
          number: '11',
          title: '首个事项',
          body: '详细说明',
          state: 'open',
          user: { login: 'alice' },
          assignees: [{ login: ' bob ' }, { login: 'bob' }, { username: 'carol' }],
          labels: [{ name: 'bug' }, 'p1'],
          milestone: { title: 'v1.0', due_on: '2026-12-31T00:00:00+08:00' },
          created_at: '2026-11-01T08:00:00+08:00',
          updated_at: '2026-11-02T10:30:00+08:00',
          html_url: 'https://gitcode.com/org/demo/issues/11',
        }),
        issueRow({
          number: 12,
          title: '单指派空正文',
          body: null,
          state: 'closed',
          user: { username: 'dave' },
          assignee: { login: 'erin' },
          created_at: '2026-11-02T08:00:00+08:00',
          updated_at: '2026-11-03T10:30:00+08:00',
          html_url: 'https://gitcode.com/org/demo/issues/12',
        }),
        issueRow({
          number: 13,
          title: '第三条',
          body: 'body-13',
          state: 'open',
          created_at: '2026-11-03T08:00:00+08:00',
          updated_at: '2026-11-04T10:30:00+08:00',
          html_url: 'https://gitcode.com/org/demo/issues/13',
        }),
      ],
      pulls: {
        '7': {
          id: 7001,
          number: 7,
          title: '修复连接',
          state: 'merged',
          body: 'PR 正文',
          user: { login: 'alice' },
          head: { ref: 'feat/gc', sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
          base: { ref: 'main', sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
          created_at: '2026-11-01T08:00:00+08:00',
          updated_at: '2026-11-02T08:00:00+08:00',
          merged_at: '2026-11-02T08:00:00+08:00',
          html_url: 'https://gitcode.com/org/demo/pull/7',
          labels: [{ name: 'enhancement' }],
          milestone: { title: 'v1.0', due_date: '2026-12-31' },
        },
      },
    })
    const { connection, call } = connect(fake)
    const page1 = await provider.listIssues(call, connection, '20000', 'org/demo', { sort: 'created', direction: 'asc', perPage: 2, page: '1' })
    checkpoint.deepEqual(page1.items.map(item => item.number), [11, 12])
    checkpoint.equal(page1.truncated, true)
    checkpoint.equal(page1.nextPage, '2')
    checkpoint.deepEqual(page1.items[0], {
      number: 11,
      title: '首个事项',
      state: 'open',
      labels: ['bug', 'p1'],
      updatedAt: '2026-11-02T02:30:00.000Z',
      webUrl: 'https://gitcode.com/org/demo/issues/11',
      body: '详细说明',
      author: 'alice',
      assignees: ['bob', 'carol'],
      milestone: { title: 'v1.0', dueOn: '2026-12-31' },
      createdAt: '2026-11-01T00:00:00.000Z',
    })
    checkpoint.equal(page1.items[1]!.body, '')
    checkpoint.deepEqual(page1.items[1]!.assignees, ['erin'])
    checkpoint.equal(page1.items[1]!.author, 'dave')

    const page2 = await provider.listIssues(call, connection, '20000', 'org/demo', { sort: 'created', direction: 'asc', perPage: 2, page: '2' })
    checkpoint.deepEqual(page2.items.map(item => item.number), [13])
    checkpoint.equal(page2.truncated, false)
    checkpoint.equal(page2.nextPage, null)

    const detail = await provider.getIssue(call, connection, '20000', 'org/demo', 11)
    checkpoint.equal(detail.number, 11)
    checkpoint.equal(detail.body, '详细说明')

    const pr = await provider.pullRequest(call, connection, '20000', 'org/demo', 7)
    checkpoint.equal(pr.number, 7)
    checkpoint.equal(pr.state, 'merged')
    checkpoint.equal(pr.body, 'PR 正文')
    checkpoint.deepEqual(pr.milestone, { title: 'v1.0', dueOn: '2026-12-31' })

    fake.setRepo('org', 'bad-number', { issues: [issueRow({ number: 'I9ABC' })] })
    await checkpoint.rejects(provider.listIssues(call, connection, '20001', 'org/bad-number', { perPage: 2 }), /正整数 number/)

    fake.setRepo('org', 'bad-state', { issues: [issueRow({ number: 1, state: 'progressing' })] })
    await checkpoint.rejects(provider.listIssues(call, connection, '20002', 'org/bad-state', { perPage: 2 }), /合法 state/)

    fake.setRepo('org', 'bad-tz', { issues: [issueRow({ number: 1, updated_at: '2026-11-02T10:30:00' })] })
    await checkpoint.rejects(provider.listIssues(call, connection, '20003', 'org/bad-tz', { perPage: 2 }), /缺少时区/)

    const bigBody = 'x'.repeat(1_048_576)
    fake.setRepo('org', 'sync-large', {
      issues: Array.from({ length: 5 }, (_, index) => issueRow({ number: 30 + index, body: bigBody })),
    })
    const largePage = await provider.listIssues(call, connection, '20004', 'org/sync-large', { perPage: 5, page: '1', maxResponseBytes: MAX_SYNC_RESPONSE_BYTES })
    checkpoint.equal(largePage.items.length, 5)
    await checkpoint.rejects(provider.listIssues(call, connection, '20004', 'org/sync-large', { perPage: 5, page: '1' }), /超过上限/)

    await checkpoint.rejects(provider.listPullRequests(), (error: unknown) => error instanceof ScmError && error.code === 'unsupported_provider')
    await checkpoint.rejects(provider.commits(), (error: unknown) => error instanceof ScmError && error.code === 'unsupported_provider')
    await checkpoint.rejects(provider.changes(), (error: unknown) => error instanceof ScmError && error.code === 'unsupported_provider')
    await checkpoint.rejects(provider.headBlobSha(), (error: unknown) => error instanceof ScmError && error.code === 'unsupported_provider')
  } finally {
    await fake.close()
  }
})
