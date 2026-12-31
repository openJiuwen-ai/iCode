// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { Pool } from 'pg'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { startFakeScmGitHub, type FakeScmGitHub, type FakeScmRepoData } from '../../support/scm/fake-github.js'
import { startFakeScmCodeHub, type FakeCodehubRepoData, type FakeScmCodeHub } from '../../support/scm/fake-codehub.js'
import { startFakeScmGitCode, type FakeScmGitCode } from '../../support/scm/fake-gitcode.js'

Object.assign(globalThis, { BUNDLE_VERSION: 'test' })

const GITHUB_KEY = 'test-scm-team-github-key'
const CODEHUB_KEY = 'test-scm-team-codehub-key'
const GITCODE_KEY = 'test-scm-team-gitcode-key'
const USER = '00000000-0000-4000-8000-0000000000aa'
const OTHER = '00000000-0000-4000-8000-0000000000bb'
const CALLER = { componentId: 'enterprise-connections-server' }
const OTHER_CALLER = { componentId: 'team-collaboration-server' }
const TEAM_ACTIONS = [
  'scm.systems', 'scm.operation-digest', 'scm.credential.verify', 'scm.credential.store',
  'scm.credential.adopt', 'scm.credential.delete', 'scm.credential.check', 'scm.repositories.list',
  'scm.repository.resolve', 'scm.repository.assert', 'scm.sources.list', 'scm.sources.sync-list', 'scm.source.get',
] as const

const pluginDatabaseOf = (pool: Pool): PluginDatabase => ({
  dialect: 'postgres', schema: 'scm_platform',
  query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => await pool.query(sql, params) as unknown as PluginQueryResult<Row>,
  transaction: async body => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await body({ dialect: 'postgres', schema: 'scm_platform', query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => await client.query(sql, params) as unknown as PluginQueryResult<Row> })
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  },
})

interface ScmService {
  call: (value: unknown, principal?: { subject: string }, callPlugin?: unknown, caller?: { componentId: string }) => Promise<Record<string, unknown>>
}

const mountApiV4 = (target: string): Promise<{ url: string; close: () => Promise<void> }> => new Promise((resolveMount, rejectMount) => {
  const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'])
  const server: Server = createServer((request, response) => {
    void (async () => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(chunk as Buffer)
        const incoming = new URL(request.url ?? '/', 'http://127.0.0.1')
        const path = incoming.pathname.replace(/^\/api\/v4(?=\/|$)/, '') || '/'
        const headers: Record<string, string> = {}
        for (const [name, value] of Object.entries(request.headers)) {
          if (typeof value === 'string' && !HOP_HEADERS.has(name) && name !== 'host' && name !== 'content-length') headers[name] = value
        }
        const body = Buffer.concat(chunks)
        const upstream = await fetch(`${target}${path}${incoming.search}`, {
          method: request.method,
          headers,
          ...(body.length > 0 && request.method !== 'GET' && request.method !== 'HEAD' ? { body } : {}),
        })
        const responseHeaders: Record<string, string> = {}
        for (const [name, value] of Array.from(upstream.headers as unknown as Iterable<[string, string]>)) if (!HOP_HEADERS.has(name) && name !== 'content-length') responseHeaders[name] = value
        response.writeHead(upstream.status, responseHeaders)
        response.end(Buffer.from(await upstream.arrayBuffer()))
      } catch (error) {
        if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }))
      }
    })()
  })
  server.on('error', rejectMount)
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    resolveMount({ url, close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) })
  })
})

const startEdgeGithub = (): Promise<{ url: string; setMode(mode: 'ok' | 'denied' | 'limited' | 'error'): void; setAccount(id: number): void; close(): Promise<void> }> => new Promise(resolve => {
  const state = { mode: 'ok' as 'ok' | 'denied' | 'limited' | 'error', accountId: 44 }
  const server: Server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (state.mode === 'limited') { response.writeHead(429); response.end('{"message":"slow down"}'); return }
    if (state.mode === 'error') { response.writeHead(500); response.end('{"message":"boom"}'); return }
    if (state.mode === 'denied') { response.writeHead(403); response.end('{"message":"denied"}'); return }
    if (request.url === '/user') { response.writeHead(200); response.end(JSON.stringify({ id: state.accountId, login: 'remote-user' })); return }
    response.writeHead(404); response.end('{}')
  })
  server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    setMode(mode: 'ok' | 'denied' | 'limited' | 'error') { state.mode = mode },
    setAccount(id: number) { state.accountId = id },
    close: () => new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())),
  }))
})

interface Booted {
  service: ScmService
  pool: Pool
  github: FakeScmGitHub | undefined
  codehub: FakeScmCodeHub
  gitcode: FakeScmGitCode | undefined
  instance: { url: string; close: () => Promise<void> }
  close: () => Promise<void>
}

async function boot(options: { github?: boolean; codehub?: boolean; gitcode?: boolean; githubKey?: string; codehubKey?: string; gitcodeKey?: string; githubApiBase?: string; gitcodeApiBase?: string } = {}): Promise<Booted> {
  const withGithub = options.github !== false
  const withCodehub = options.codehub !== false
  const withGitcode = options.gitcode === true
  const github = withGithub && options.githubApiBase === undefined ? await startFakeScmGitHub() : undefined
  const gitcode = withGitcode && options.gitcodeApiBase === undefined ? await startFakeScmGitCode() : undefined
  const codehub = await startFakeScmCodeHub()
  const instance = await mountApiV4(codehub.url)
  const pool = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
  await pool.query('CREATE SCHEMA scm_platform')
  let service: ScmService | undefined
  const ctx = {
    provide(_id: string, value: unknown) { service = value as ScmService },
    observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } },
    effect(cleanup: () => unknown) { return () => { void (cleanup as () => void)?.() } },
    logger: { warn() {} },
  } as unknown as Context
  const scmPlatform = (await import('../../../../business/foundation/scm-platform/src/service/index.js')).default
  await scmPlatform(ctx, {
    dataDir: '/tmp/scm-platform-team-credentials-test',
    database: pluginDatabaseOf(pool),
    scm: {
      ...(withGithub ? { github: { tokenEncryptionKey: options.githubKey ?? GITHUB_KEY, apiBase: options.githubApiBase ?? github!.url } } : {}),
      ...(withCodehub ? { codehub: { tokenEncryptionKey: options.codehubKey ?? CODEHUB_KEY, allowedHosts: ['127.0.0.1'], allowLoopbackInstance: true } } : {}),
      ...(withGitcode ? { gitcode: { tokenEncryptionKey: options.gitcodeKey ?? GITCODE_KEY, apiBase: options.gitcodeApiBase ?? gitcode!.url } } : {}),
    },
  })
  if (!service) throw new Error('scm-platform did not provide its service')
  return {
    service, pool, github, codehub, gitcode, instance,
    close: async () => {
      await pool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
      await pool.end()
      await instance.close()
      await codehub.close()
      if (github) await github.close()
      if (gitcode) await gitcode.close()
    },
  }
}

const team = (service: ScmService, action: string, extra: Record<string, unknown> = {}, caller: { componentId: string } = CALLER, subject: { subject: string } = { subject: USER }) =>
  service.call({ action, ...extra }, subject, undefined, caller)

const legacyEncrypt = (key: string, token: string): string => {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(key).digest(), iv)
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64url')).join(':')
}
const legacyDecrypt = (key: string, ciphertext: string): string => {
  const [iv, tag, body] = ciphertext.split(':').map(part => Buffer.from(part, 'base64url'))
  const decipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(key).digest(), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
}

const githubIssueRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  number: 7, title: '登录流程缺陷', body: 'Saved evidence', html_url: 'https://github.com/octo/demo/issues/7',
  state: 'open', updated_at: '2026-11-04T01:00:00Z', created_at: '2026-11-01T00:00:00Z',
  labels: ['bug', { name: '  priority  ' }, '', { name: 'bug' }],
  user: { login: 'octo-user' },
  assignees: [{ login: 'alice' }, { login: 'alice' }, { login: 'bob' }],
  milestone: { title: ' 2026.11 ', due_on: '2026-11-30T00:00:00Z' },
  ...overrides,
})

const codehubIssueRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 100_231, iid: 42, project_id: 633_488,
  title: '登录页在 Safari 下白屏', description: '复现步骤…',
  state: 'opened',
  labels: [{ id: 12, name: 'bug', title: 'bug', color: '#d9534f', text_color: '#ffffff', type: 'project', is_expired: false }],
  author: { id: 51, name: '张三', username: 'z0001' },
  assignees: [{ id: 52, name: '李四', username: 'l0002' }],
  milestone: { id: 31, iid: 3, title: '2026.11', state: 'active', due_date: '2026-11-30' },
  created_at: '2026-10-12T09:31:04.000+08:00',
  updated_at: '2026-11-03T17:05:22.000+08:00',
  closed_at: null,
  web_url: 'https://codehub.example.test/Example-Org/Sample-Project/example-plugins/issues/42',
  ...overrides,
})

const REPO_PATH = 'Example-Org/Sample-Project/example-plugins'
const REPO_ID = 633_488

const codehubRepo = (): FakeCodehubRepoData => ({
  id: REPO_ID,
  visibility: 'internal',
  defaultBranch: 'master',
  updatedAt: '2026-11-16T16:54:39.000+08:00',
  issues: [
    codehubIssueRow(),
    codehubIssueRow({ id: 100_232, iid: 43, title: 'CodeHub 无正文 issue', description: undefined, labels: [], assignees: undefined, milestone: undefined, updated_at: '2026-11-02T17:05:22.000+08:00' }),
  ],
  mergeRequests: [
    {
      iid: 11, title: 'mr-open', state: 'opened', description: 'MR 正文', labels: ['needs-review'],
      milestone: { id: 3, title: '2026.11', due_date: '2026-11-30' },
      author: { id: 51, username: 'z0001' },
      target_branch: 'master', source_branch: 'feat/demo', sha: 'a'.repeat(40), merge_commit_sha: null,
      created_at: '2026-10-19T08:00:00+08:00', updated_at: '2026-11-03T10:00:00.000+08:00', merged_at: null, closed_at: null,
      web_url: 'https://codehub.example.test/Example-Org/Sample-Project/example-plugins/mr/11', id: 'ext-11',
      pipeline_status: 'success', gate_check: true, head_pipeline_id: 'p-11',
    },
    {
      iid: 12, title: 'mr-merged', state: 'merged', description: '', labels: [],
      author: { id: 51, username: 'z0001' },
      target_branch: 'master', source_branch: 'feat/merge', sha: 'b'.repeat(40), merge_commit_sha: 'c'.repeat(40),
      created_at: '2026-10-20T08:00:00+08:00', updated_at: '2026-11-04T10:00:00.000+08:00', merged_at: '2026-11-04T10:00:00.000+08:00', closed_at: null,
      web_url: 'https://codehub.example.test/Example-Org/Sample-Project/example-plugins/mr/12', id: 'ext-12',
      pipeline_status: '', gate_check: '', head_pipeline_id: '',
    },
  ],
})

const githubRepo = (): FakeScmRepoData => ({
  id: 123,
  private: false,
  issues: [
    githubIssueRow(),
    githubIssueRow({ number: 8, title: 'pr 混流', pull_request: {}, updated_at: '2026-11-05T00:00:00Z', labels: [] }),
  ],
  pulls: {},
  checks: {},
})

caseTest('scm-platform 团队凭据托管面 · 门禁 + systems + operation-digest + credential.verify（401/403、摘要逐字节一致、上游错误映射、实例校验）', {
  category: 'unit', reason: 'Drives the real plugin RPC over schema-isolated PostgreSQL against local fake SCM servers; no external service is contacted.',
  timeout: 60_000,
}, async () => {
  const { service, github, instance, close } = await boot()
  try {
    for (const action of TEAM_ACTIONS) {
      const extra = action === 'scm.systems' ? {} : { provider: 'github' }
      await checkpoint.rejects(team(service, action, extra, CALLER, { subject: '' }), /business identity is required/, `${action} 缺 principal → 401`)
      await checkpoint.rejects(team(service, action, extra, OTHER_CALLER), /authorized caller/, `${action} 非 white-list caller → 403`)
    }
    await checkpoint.rejects(service.call({ action: 'scm.unknown' }, { subject: USER }, undefined, CALLER), /unsupported scm command/, '未知 team 动作 400')

    const systems = await team(service, 'scm.systems') as { systems: Array<{ provider: string; name: string; instance: string; userConfigurableInstance?: boolean; allowedHosts?: string[] }> }
    checkpoint.deepEqual(systems, {
      systems: [
        { provider: 'github', name: 'GitHub', instance: github!.url },
        { provider: 'codehub', name: 'CodeHub', instance: '', userConfigurableInstance: true, allowedHosts: ['127.0.0.1'] },
      ],
    })

    const digestGithub = await team(service, 'scm.operation-digest', { provider: 'github', payload: 'canonical-payload' }) as { digest: string }
    const digestCodehub = await team(service, 'scm.operation-digest', { provider: 'codehub', payload: 'canonical-payload' }) as { digest: string }
    checkpoint.equal(digestGithub.digest, createHmac('sha256', GITHUB_KEY).update('canonical-payload', 'utf8').digest('hex'), 'GitHub 摘要与 createHmac 逐字节一致')
    checkpoint.equal(digestCodehub.digest, createHmac('sha256', CODEHUB_KEY).update('canonical-payload', 'utf8').digest('hex'), 'CodeHub 摘要用独立密钥')
    checkpoint.notEqual(digestGithub.digest, digestCodehub.digest)
    await checkpoint.rejects(team(service, 'scm.operation-digest', { provider: 'gitlab', payload: 'x' }), /provider must be/, '非法 provider 400')
    await checkpoint.rejects(team(service, 'scm.operation-digest', { provider: 'github' }), /payload/, '缺 payload 400')

    const verifiedGithub = await team(service, 'scm.credential.verify', { provider: 'github', token: 'anything' }) as { instance: string; accountId: string; login: string }
    checkpoint.deepEqual(verifiedGithub, { instance: github!.url, accountId: '9001', login: 'octo-scm-test' }, 'GitHub verify 返回固定实例与 /user 身份')
    const longToken = ('ghp_scm_long_' + 'a'.repeat(4096)).slice(0, 4096)
    checkpoint.equal(longToken.length, 4096)
    checkpoint.deepEqual(await team(service, 'scm.credential.verify', { provider: 'github', token: longToken }) as { instance: string; accountId: string }, { instance: github!.url, accountId: '9001', login: 'octo-scm-test' }, '4096 长度 token 通过 verify')
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'github', token: 'a'.repeat(4097) }), /token must be a string of at most 4096/, '4097 长度 token 显式 400')
    const verifiedCodehub = await team(service, 'scm.credential.verify', { provider: 'codehub', instance: `${instance.url}/api/v4/`, token: 'ch_pat_scm_test' }) as { instance: string }
    checkpoint.equal(verifiedCodehub.instance, `${instance.url}/api/v4`, 'CodeHub verify 返回规范化实例地址')
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'codehub', instance: instance.url, token: 'ch_pat_scm_revoked' }), /codehub-access-denied/, 'CodeHub 错误 PAT → 403 codehub-access-denied')
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'github', token: 'ghp_scm_revoked' }), /github-access-denied/, 'GitHub 注销 PAT（上游 401）→ 403 github-access-denied')
    for (const [label, bad] of [
      ['非回环 IP 字面量', 'https://192.0.2.1'],
      ['携带账密', 'https://user:pass@127.0.0.1'],
      ['非 /api/v4 路径', 'https://127.0.0.1/gitlab'],
      ['localhost 主机名', 'https://localhost:8443'],
    ] as const) {
      await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'codehub', instance: bad, token: 'x' }), /connection-instance-invalid/, `CodeHub 非法实例（${label}）→ 400 connection-instance-invalid`)
    }
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'codehub', instance: 'http://127.0.0.1', token: 'x' }), /codehub-unavailable/, '回环 http 实例被放行并触达上游')
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'codehub', instance: 'https://codehub.example.test', token: 'x' }), /connection-instance-not-allowed/, '白名单外域名 → 403 connection-instance-not-allowed')
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'codehub', token: 'x' }), /connection-instance-invalid/, '缺 instance → 400')
  } finally {
    await close()
  }

  const withoutCodehub = await boot({ codehub: false })
  try {
    const systems = await team(withoutCodehub.service, 'scm.systems') as { systems: Array<{ provider: string }> }
    checkpoint.deepEqual(systems.systems.map(system => system.provider), ['github'], '未配置 CodeHub 时 systems 只含 GitHub')
    await checkpoint.rejects(team(withoutCodehub.service, 'scm.operation-digest', { provider: 'codehub', payload: 'x' }), /connection-system-unavailable/, '未配置 provider 的 digest → 503')
    await checkpoint.rejects(team(withoutCodehub.service, 'scm.credential.verify', { provider: 'codehub', instance: instance.url, token: 'x' }), /connection-system-unavailable/, '未配置 provider 的 verify → 503')
    await checkpoint.rejects(team(withoutCodehub.service, 'scm.credential.verify', { provider: 'codehub', instance: 'https://codehub.example.test', token: 'x' }), /connection-system-unavailable/, '设施缺席优先于实例地址裁决')
  } finally {
    await withoutCodehub.close()
  }
})

caseTest('scm-platform 团队凭据托管面 · credential.store/adopt/delete/check：密文形状、幂等 adopt 逐字节保持、存量密文可解密、审计不含敏感信息、auth_failed 审计', {
  category: 'unit', reason: 'Drives credential custody against schema-isolated PostgreSQL with the legacy ciphertext format and a controllable identity upstream; no external service is contacted.',
  timeout: 60_000,
}, async () => {
  const edge = await startEdgeGithub()
  const { service, pool, codehub, instance, close } = await boot({ githubApiBase: edge.url })
  try {
    codehub.setRepo(REPO_PATH, codehubRepo())
    checkpoint.deepEqual(await team(service, 'scm.credential.store', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, token: 'private-test-token', maintainedBy: USER }), { ok: true })
    const row = (await pool.query<{ provider: string; instance: string; ciphertext: string; maintained_by: string }>(
      'SELECT provider, instance, ciphertext, maintained_by FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-gh'])).rows[0]!
    checkpoint.equal(row.provider, 'github')
    checkpoint.equal(row.instance, edge.url)
    checkpoint.equal(row.maintained_by, USER)
    checkpoint.equal(legacyDecrypt(GITHUB_KEY, row.ciphertext), 'private-test-token', '密文按升级前算法可用 GitHub 密钥解开')
    checkpoint.throws(() => legacyDecrypt(CODEHUB_KEY, row.ciphertext), /unable to authenticate/, 'CodeHub 密钥解不开 GitHub 密文（密钥独立）')

    await team(service, 'scm.credential.store', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, token: 'rotated-token', maintainedBy: OTHER })
    const rotatedRow = (await pool.query<{ ciphertext: string; maintained_by: string }>('SELECT ciphertext, maintained_by FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-gh'])).rows[0]!
    checkpoint.equal(legacyDecrypt(GITHUB_KEY, rotatedRow.ciphertext), 'rotated-token', '覆盖后密文更新')
    checkpoint.equal(rotatedRow.maintained_by, OTHER, 'maintained_by 记录维护者入参')
    let events = (await pool.query<{ connection_id: string | null; provider: string; repo_full_path: string; event: string; actor: string }>(
      'SELECT connection_id, provider, repo_full_path, event, actor FROM scm_platform.scm_credential_events ORDER BY id')).rows
    checkpoint.deepEqual(events.map(item => `${item.provider}:${item.event}:${item.actor}`), ['github:connected:' + USER, 'github:reauthorized:' + USER], '新建 connected、覆盖 reauthorized，actor 恒为操作者 subject')
    checkpoint.deepEqual(events.map(item => item.connection_id), [null, null], '团队凭据审计 connection_id 恒为 NULL（独立于工作区连接）')
    checkpoint.deepEqual(events.map(item => item.repo_full_path), [`connection:conn-gh@${edge.url}`, `connection:conn-gh@${edge.url}`], 'repo_full_path 记 connection:<connectionId>@<instance>')

    const longToken = ('ghp_scm_store_' + 'a'.repeat(4096)).slice(0, 4096)
    checkpoint.equal(longToken.length, 4096)
    checkpoint.deepEqual(await team(service, 'scm.credential.store', { connectionId: 'conn-long', provider: 'github', instance: edge.url, token: longToken, maintainedBy: USER }), { ok: true }, '4096 长度 token 可 store')
    checkpoint.equal(legacyDecrypt(GITHUB_KEY, (await pool.query<{ ciphertext: string }>('SELECT ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-long'])).rows[0]!.ciphertext), longToken, '超长 token 密文可按升级前算法解开')

    const checked = await team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, expectedAccountId: '44' }) as { checkedAt: string; outcome: string; code?: string }
    checkpoint.equal(checked.outcome, 'passed')
    checkpoint.equal(checked.code, undefined, 'passed 不带 code')
    checkpoint.equal(Number.isFinite(Date.parse(checked.checkedAt)), true)
    const mismatch = await team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, expectedAccountId: '55' }) as { outcome: string; code?: string }
    checkpoint.deepEqual([mismatch.outcome, mismatch.code], ['failed', 'github-account-mismatch'])
    edge.setMode('denied')
    const denied = await team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, expectedAccountId: '44' }) as { outcome: string; code?: string }
    checkpoint.deepEqual([denied.outcome, denied.code], ['failed', 'github-access-denied'], '上游 401/403 → access-denied outcome')
    edge.setMode('limited')
    checkpoint.deepEqual((await team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, expectedAccountId: '44' }) as { code?: string }).code, 'github-rate-limited', '429 → rate-limited outcome')
    edge.setMode('error')
    checkpoint.deepEqual((await team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, expectedAccountId: '44' }) as { code?: string }).code, 'github-unavailable', '5xx → unavailable outcome')
    edge.setMode('ok')
    const failedEvents = (await pool.query<{ event: string }>('SELECT event FROM scm_platform.scm_credential_events ORDER BY id')).rows
    checkpoint.equal(failedEvents.filter(item => item.event === 'auth_failed').length, 1, '上游 401/403 恰记一笔 auth_failed（429/5xx 不写）')

    await checkpoint.rejects(team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'github', instance: `${edge.url}/moved`, expectedAccountId: '44' }), /connection-instance-changed/)
    await checkpoint.rejects(team(service, 'scm.credential.check', { connectionId: 'conn-gh', provider: 'codehub', instance: 'https://codehub.example.test', expectedAccountId: 'x' }), /connection-instance-changed/, 'CodeHub 白名单外 → 409 changed')

    await team(service, 'scm.credential.store', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, token: codehub.token, maintainedBy: USER })
    const codehubCheck = await team(service, 'scm.credential.check', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, expectedAccountId: String(codehub.accountId) }) as { outcome: string; code?: string }
    checkpoint.equal(codehubCheck.outcome, 'passed')
    await team(service, 'scm.credential.store', { connectionId: 'conn-ch-bad', provider: 'codehub', instance: instance.url, token: codehub.revokedToken, maintainedBy: USER })
    const codehubDenied = await team(service, 'scm.credential.check', { connectionId: 'conn-ch-bad', provider: 'codehub', instance: instance.url, expectedAccountId: String(codehub.accountId) }) as { outcome: string; code?: string }
    checkpoint.deepEqual([codehubDenied.outcome, codehubDenied.code], ['failed', 'codehub-access-denied'])

    const corrupt = await team(service, 'scm.credential.check', { connectionId: 'conn-missing', provider: 'github', instance: edge.url, expectedAccountId: '44' }) as { outcome: string; code?: string }
    checkpoint.deepEqual([corrupt.outcome, corrupt.code], ['failed', 'github-credential-corrupt'], '凭据行缺失 → corrupt')
    const wrongKeyCiphertext = legacyEncrypt('another-key', 'private-test-token')
    await team(service, 'scm.credential.adopt', { connectionId: 'conn-corrupt', provider: 'github', instance: edge.url, ciphertext: wrongKeyCiphertext, maintainedBy: USER })
    const corruptRow = await team(service, 'scm.credential.check', { connectionId: 'conn-corrupt', provider: 'github', instance: edge.url, expectedAccountId: '44' }) as { outcome: string; code?: string }
    checkpoint.deepEqual([corruptRow.outcome, corruptRow.code], ['failed', 'github-credential-corrupt'], '密钥更换导致解密失败 → corrupt')

    const legacyCiphertext = legacyEncrypt(GITHUB_KEY, 'private-test-token')
    checkpoint.deepEqual(await team(service, 'scm.credential.adopt', { connectionId: 'conn-legacy', provider: 'github', instance: edge.url, ciphertext: legacyCiphertext, maintainedBy: USER }), { adopted: true })
    const adopted = (await pool.query<{ ciphertext: string }>('SELECT ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-legacy'])).rows[0]!
    checkpoint.equal(adopted.ciphertext, legacyCiphertext, '密文逐字节移交托管（不解密、不改写）')
    checkpoint.deepEqual(await team(service, 'scm.credential.adopt', { connectionId: 'conn-legacy', provider: 'github', instance: edge.url, ciphertext: legacyEncrypt(GITHUB_KEY, 'other'), maintainedBy: USER }), { adopted: false }, '幂等：已托管不覆盖')
    checkpoint.equal((await pool.query<{ ciphertext: string }>('SELECT ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-legacy'])).rows[0]!.ciphertext, legacyCiphertext, '幂等后密文仍逐字节保持')
    checkpoint.equal(legacyDecrypt(GITHUB_KEY, legacyCiphertext), 'private-test-token', '存量密文可按升级前算法解开')
    for (const bad of ['a:b', 'a:b:c:d', 'a:b:c!', ':a:b', 'a::b', '']) {
      await checkpoint.rejects(team(service, 'scm.credential.adopt', { connectionId: 'conn-x', provider: 'github', instance: edge.url, ciphertext: bad, maintainedBy: USER }), /connection-credential-invalid/, '非法密文形状 400')
    }
    checkpoint.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-x'])).rows[0]!.count, 0, '非法 adopt 零落库')

    const codehubLegacy = legacyEncrypt(CODEHUB_KEY, codehub.token)
    await team(service, 'scm.credential.adopt', { connectionId: 'conn-ch-legacy', provider: 'codehub', instance: instance.url, ciphertext: codehubLegacy, maintainedBy: USER })
    checkpoint.equal(legacyDecrypt(CODEHUB_KEY, (await pool.query<{ ciphertext: string }>('SELECT ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-ch-legacy'])).rows[0]!.ciphertext), codehub.token)

    checkpoint.deepEqual(await team(service, 'scm.credential.delete', { connectionId: 'conn-legacy', provider: 'github', maintainedBy: USER }), { ok: true })
    checkpoint.equal((await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-legacy'])).rows[0]!.count, 0)
    checkpoint.deepEqual(await team(service, 'scm.credential.delete', { connectionId: 'conn-legacy', provider: 'github', maintainedBy: USER }), { ok: true }, '幂等删除')

    const auditRows = (await pool.query('SELECT * FROM scm_platform.scm_credential_events')).rows
    const auditText = JSON.stringify(auditRows)
    checkpoint.equal(auditText.includes('private-test-token'), false, '审计不含明文 PAT')
    checkpoint.equal(auditText.includes('rotated-token'), false)
    checkpoint.equal(auditText.includes(legacyCiphertext.slice(0, 24)), false, '审计不含密文')
    const removed = (await pool.query<{ event: string; repo_full_path: string }>('SELECT event, repo_full_path FROM scm_platform.scm_credential_events ORDER BY id')).rows.filter(item => item.event === 'removed')
    checkpoint.deepEqual(removed.map(item => item.repo_full_path), ['connection:conn-legacy@' + edge.url], 'removed 恰一笔且可追溯到托管凭据')

    await checkpoint.rejects(team(service, 'scm.credential.store', { connectionId: 'conn-gh', provider: 'github', instance: edge.url, token: '', maintainedBy: USER }), /token/, '空 token 400')
    await checkpoint.rejects(team(service, 'scm.credential.store', { connectionId: 'conn-gh', provider: 'github', instance: `${edge.url}/moved`, token: 'x', maintainedBy: USER }), /connection-instance-changed/, 'store 的 GitHub 实例漂移 409')

    await team(service, 'scm.credential.store', { connectionId: 'conn-ver', credentialId: 'cred-v1', provider: 'github', instance: edge.url, token: 'token-v1', maintainedBy: USER })
    await team(service, 'scm.credential.store', { connectionId: 'conn-ver', credentialId: 'cred-v2', provider: 'github', instance: edge.url, token: 'token-v2', maintainedBy: OTHER })
    await team(service, 'scm.credential.delete', { connectionId: 'conn-ver', credentialId: 'cred-v1', provider: 'github', maintainedBy: USER })
    const remainingSlots = (await pool.query<{ credential_id: string; ciphertext: string }>('SELECT credential_id, ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', ['conn-ver'])).rows
    checkpoint.deepEqual(remainingSlots.map(item => item.credential_id), ['cred-v2'], '按 credentialId 精准删除旧槽位不影响同连接的新槽位')
    checkpoint.equal(legacyDecrypt(GITHUB_KEY, remainingSlots[0]!.ciphertext), 'token-v2')
    const secondCodehub = await startFakeScmCodeHub({ accountId: 77777, username: 'attacker' })
    const secondInstance = await mountApiV4(secondCodehub.url)
    try {
      const reqsBefore = secondCodehub.requests.length
      await checkpoint.rejects(
        team(service, 'scm.credential.check', { connectionId: 'conn-ch', provider: 'codehub', instance: secondInstance.url, expectedAccountId: String(codehub.accountId) }),
        /connection-instance-changed/, '签发给实例 A 的凭据在 check 阶段不得改指同白名单的实例 B')
      await checkpoint.rejects(
        team(service, 'scm.repositories.list', { connectionId: 'conn-ch', provider: 'codehub', instance: secondInstance.url, page: 1 }),
        /connection-instance-changed/, '签发给实例 A 的凭据在读仓库列表阶段不得改指同白名单的实例 B')
      checkpoint.equal(secondCodehub.requests.length, reqsBefore, '实例不匹配在解密与出站前拦截，零请求到达实例 B')
    } finally {
      await secondInstance.close()
      await secondCodehub.close()
    }
  } finally {
    await edge.close()
    await close()
  }
})

caseTest('scm-platform 团队凭据托管面 · 数据面：repositories/repository/sources/source 双 provider 对齐（混流、多级路径、排序分页、1 MiB 上限、错误映射）', {
  category: 'unit', reason: 'Drives the repository and source data plane for both providers over schema-isolated PostgreSQL and local fake SCM servers; no external service is contacted.',
  timeout: 60_000,
}, async () => {
  const { service, pool, github, codehub, instance, close } = await boot()
  try {
    github!.setRepo('octo', 'demo', githubRepo())
    const manyIssues = Array.from({ length: 21 }, (_, index) => githubIssueRow({
      number: 100 + index, title: `bulk-${index}`, body: '', labels: [], updated_at: `2026-10-${String(index + 1).padStart(2, '0')}T00:00:00Z`, created_at: `2026-10-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
    }))
    github!.setRepo('octo', 'many', { id: 456, private: false, issues: [...manyIssues, githubIssueRow({ number: 8, title: 'pr 混流', pull_request: {}, updated_at: '2026-11-05T00:00:00Z', labels: [] })], pulls: {}, checks: {} })
    codehub.setRepo(REPO_PATH, codehubRepo())
    await team(service, 'scm.credential.store', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, token: github!.token, maintainedBy: USER })
    await team(service, 'scm.credential.store', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, token: codehub.token, maintainedBy: USER })

    const githubList = await team(service, 'scm.repositories.list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, page: 1 }) as { items: Array<{ repositoryId: string; instance: string; fullName: string; url: string; private: boolean }>; nextPage?: number }
    checkpoint.deepEqual(githubList.items.map(item => item.fullName).sort(), ['octo/demo', 'octo/many'])
    checkpoint.deepEqual(githubList.items[0], { repositoryId: '123', instance: github!.url, fullName: 'octo/demo', url: `${github!.url}/octo/demo`, private: false })
    checkpoint.equal(githubList.nextPage, undefined, '末页无 nextPage')
    checkpoint.deepEqual(github!.repoListRequests.at(-1), { perPage: '50', page: '1', sort: 'full_name', direction: 'asc' }, 'GitHub 仓库列表请求参数与升级前一致')
    const codehubList = await team(service, 'scm.repositories.list', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, page: 1 }) as { items: Array<{ repositoryId: string; fullName: string; instance: string; private: boolean }> }
    checkpoint.deepEqual(codehubList.items, [{ repositoryId: String(REPO_ID), instance: `${instance.url}/api/v4`, fullName: REPO_PATH, url: `https://codehub.example.test/${REPO_PATH}`, private: true }], 'CodeHub 列表：多级路径 + visibility 派生 private')

    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, page: 0 }), /page/, 'page 0 → 400')
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-gh', provider: 'gitlab', instance: github!.url, page: 1 }), /provider/, '非法 provider 400')
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-gh', provider: 'github', instance: `${github!.url}/x`, page: 1 }), /connection-instance-changed/, 'GitHub 实例漂移 409')
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-ch', provider: 'codehub', instance: 'https://codehub.example.test', page: 1 }), /connection-instance-not-allowed/, 'CodeHub 白名单外 403')
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-missing', provider: 'github', instance: github!.url, page: 1 }), /github-credential-corrupt/, '凭据缺失 503 corrupt')
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-no-provider', provider: 'codehub', instance: instance.url, page: 1 }), /codehub-credential-corrupt/, 'provider 不符按 corrupt 拒绝')
    await team(service, 'scm.credential.adopt', { connectionId: 'conn-broken', provider: 'github', instance: github!.url, ciphertext: legacyEncrypt('other-key', 'x'), maintainedBy: USER })
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-broken', provider: 'github', instance: github!.url, page: 1 }), /github-credential-corrupt/, '解密失败 503 corrupt')
    const revoked = await team(service, 'scm.credential.store', { connectionId: 'conn-revoked', provider: 'github', instance: github!.url, token: github!.revokedToken, maintainedBy: USER })
    checkpoint.deepEqual(revoked, { ok: true })
    await checkpoint.rejects(team(service, 'scm.repositories.list', { connectionId: 'conn-revoked', provider: 'github', instance: github!.url, page: 1 }), /github-access-denied/, '上游 401 → 403 access-denied')

    const externalResolved = await team(service, 'scm.repository.resolve', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      configured: { repositoryId: 'project-repo', identity: 'irrelevant', external: { provider: 'github', instance: github!.url, repositoryId: '123' } },
    }) as { repositoryId: string; fullName: string }
    checkpoint.deepEqual([externalResolved.repositoryId, externalResolved.fullName], ['123', 'octo/demo'])
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      configured: { repositoryId: 'p', identity: 'x', external: { provider: 'github', instance: instance.url, repositoryId: '1' } },
    }), /平台不匹配/, 'external provider 不符 409')
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      configured: { repositoryId: 'p', identity: 'x', external: { provider: 'codehub', instance: 'https://codehub.example.test', repositoryId: String(REPO_ID) } },
    }), /平台不匹配/, 'external instance 与入参不符 409')
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      configured: { repositoryId: 'p', identity: 'x', external: { provider: 'codehub', instance: `${instance.url}/api/v4`, repositoryId: '1' } },
    }), /codehub-access-denied/, 'external 命中但上游无此仓库（404）→ 403 access-denied（与升级前一致）')
    const identityResolved = await team(service, 'scm.repository.resolve', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      configured: { repositoryId: 'p', identity: `${new URL(github!.url).host}/octo/demo` },
    }) as { repositoryId: string; fullName: string }
    checkpoint.deepEqual([identityResolved.repositoryId, identityResolved.fullName], ['123', 'octo/demo'], 'GitHub identity 走 host 匹配 + owner/repo')
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      configured: { repositoryId: 'p', identity: 'other.example/octo/demo' },
    }), /不支持项目配置/, 'host 不符 422（与升级前一致）')
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      configured: { repositoryId: 'p', identity: `${new URL(github!.url).host}/octo/demo/extra` },
    }), /不支持项目配置/, 'GitHub 3 段路径显式拒绝')
    const codehubResolved = await team(service, 'scm.repository.resolve', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      configured: { repositoryId: 'p', identity: `${new URL(instance.url).host}/${REPO_PATH}` },
    }) as { repositoryId: string; fullName: string; instance: string }
    checkpoint.deepEqual([codehubResolved.repositoryId, codehubResolved.fullName, codehubResolved.instance], [String(REPO_ID), REPO_PATH, `${instance.url}/api/v4`], 'CodeHub 多级路径解析')
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      configured: { repositoryId: 'p', identity: `other.example/${REPO_PATH}` },
    }), /不支持项目配置/, 'CodeHub 跨实例 host 拒绝')
    await checkpoint.rejects(team(service, 'scm.repository.resolve', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      configured: { repositoryId: 'p', identity: `${new URL(instance.url).host}/Example-Org/./x` },
    }), /不支持项目配置/, 'CodeHub 路径段含 . 显式拒绝')

    const identity = `${new URL(github!.url).host}/octo/demo`
    checkpoint.deepEqual(await team(service, 'scm.repository.assert', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '123',
      repositories: [{ repositoryId: 'p', identity, external: { provider: 'github', instance: github!.url, repositoryId: '123' } }],
    }), { ok: true }, 'external 命中零上游')
    checkpoint.deepEqual(await team(service, 'scm.repository.assert', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '123',
      repositories: [{ repositoryId: 'p', identity }],
    }), { ok: true }, 'identity 归一命中（一次身份查询）')
    await checkpoint.rejects(team(service, 'scm.repository.assert', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '456',
      repositories: [{ repositoryId: 'p', identity }],
    }), /connection-project-repository-not-authorized/, '不属于项目仓库 → 403')
    await checkpoint.rejects(team(service, 'scm.repository.assert', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '456',
      repositories: [],
    }), /connection-project-repository-not-authorized/, '空项目仓库列表 → 403')
    checkpoint.deepEqual(await team(service, 'scm.repository.assert', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: String(REPO_ID),
      repositories: [{ repositoryId: 'p', identity: `${new URL(instance.url).host}/${REPO_PATH}` }],
    }), { ok: true }, 'CodeHub 多级 identity 命中')
    await checkpoint.rejects(team(service, 'scm.repository.assert', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: String(REPO_ID),
      repositories: [{ repositoryId: 'p', identity: `${new URL(instance.url).host}/Example-Org/other/repo` }],
    }), /connection-project-repository-not-authorized/, 'CodeHub 路径不符 403')
    for (const [label, identity] of [
      ['段为 .', `${new URL(instance.url).host}/Example-Org/./repo`],
      ['段为 ..', `${new URL(instance.url).host}/Example-Org/../repo`],
      ['段含空格', `${new URL(instance.url).host}/Example-Org/a b`],
      ['单段路径', `${new URL(instance.url).host}/Example-Org`],
    ] as const) {
      await checkpoint.rejects(team(service, 'scm.repository.assert', {
        connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: String(REPO_ID),
        repositories: [{ repositoryId: 'p', identity }],
      }), /不支持项目配置/, `CodeHub 断言畸形路径（${label}）→ 422 fail-closed`)
    }
    await checkpoint.rejects(team(service, 'scm.repository.assert', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '123',
      repositories: [{ repositoryId: 'p', identity: `${new URL(github!.url).host}/octo/demo/extra` }],
    }), /不支持项目配置/, 'GitHub 断言 3 段路径 → 422 fail-closed')

    const manyPage = await team(service, 'scm.sources.list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '456', page: 1 }) as { items: Array<{ sourceRef: { kind: string; number: number }; externalVersion: string; checkedAt: string; evidence: Record<string, unknown> }>; nextPage?: number }
    checkpoint.equal(manyPage.items.length, 20, 'sources.list 每页 20')
    checkpoint.equal(manyPage.nextPage, 2, '有续页 → nextPage=2')
    checkpoint.equal(manyPage.items[0]!.sourceRef.kind, 'pull-request', 'updated desc 下最新更新的 PR 排在首页首位（混流可见）')
    checkpoint.equal(Object.hasOwn(manyPage.items[0]!.evidence, 'text'), false, '列表视图剥离正文')
    checkpoint.equal(Number.isFinite(Date.parse(manyPage.items[0]!.checkedAt)), true)
    checkpoint.deepEqual(github!.issueListRequests.at(-1), { sort: 'updated', direction: 'desc', perPage: '20', page: '1', since: null }, 'sources.list 请求参数 sort=updated desc ×20')
    const detail = await team(service, 'scm.sources.list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '123', page: 1 }) as { items: Array<{ sourceRef: { provider: string; instance: string; repositoryId: string; kind: string; number: number }; evidence: Record<string, unknown> }> }
    checkpoint.equal(detail.items.length, 2, 'issue 与 PR 混流都在列表里')
    const summaryIssue = detail.items.find(item => item.sourceRef.number === 7)!
    checkpoint.deepEqual(summaryIssue.sourceRef, { provider: 'github', instance: github!.url, repositoryId: '123', kind: 'issue', number: 7 }, 'sourceRef 与入参 provider/instance 一致')
    checkpoint.deepEqual(summaryIssue.evidence, {
      title: '登录流程缺陷', url: 'https://github.com/octo/demo/issues/7', state: 'open', capture: 'issue-body',
      labels: ['bug', 'priority'], milestone: { title: '2026.11', dueOn: '2026-11-30' },
      assignees: ['alice', 'bob'], author: 'octo-user', createdAt: '2026-11-01T00:00:00.000Z',
    }, 'SourceSummary 证据字段裁剪与升级前一致（labels 去重修剪、milestone dueOn 归一、assignees 去重；createdAt 为 provider 归一的 ISO 毫秒格式）')
    checkpoint.equal((detail.items.find(item => item.sourceRef.number === 8)!).sourceRef.kind, 'pull-request', 'GitHub 混流 PR 在列表标记 pull-request')

    const syncPage = await team(service, 'scm.sources.sync-list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '123', page: 1 }) as { items: Array<{ sourceRef: { kind: string; number: number } }>; nextPage?: number }
    checkpoint.deepEqual(github!.issueListRequests.at(-1), { sort: 'created', direction: 'asc', perPage: '5', page: '1', since: null }, 'sources.sync-list 请求参数 sort=created asc ×5')
    checkpoint.deepEqual(syncPage.items.map(item => item.sourceRef.number), [7], 'sync-list 剔除 PR（GitHub 混流过滤）')
    checkpoint.equal(syncPage.nextPage, undefined)

    const codehubSources = await team(service, 'scm.sources.list', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: String(REPO_ID), page: 1 }) as { items: Array<{ sourceRef: { kind: string; number: number }; externalVersion: string; evidence: Record<string, unknown> }>; nextPage?: number }
    checkpoint.deepEqual(codehubSources.items.map(item => [item.sourceRef.kind, item.sourceRef.number]), [['issue', 42], ['issue', 43]], 'CodeHub issue 流天然无 PR')
    checkpoint.equal(codehubSources.items[0]!.externalVersion, '2026-11-03T09:05:22.000Z', 'externalVersion 为 provider 归一的 UTC ISO（+08:00 原文换算）')
    checkpoint.deepEqual(codehubSources.items[0]!.evidence, {
      title: '登录页在 Safari 下白屏', url: 'https://codehub.example.test/Example-Org/Sample-Project/example-plugins/issues/42', state: 'open', capture: 'issue-body',
      labels: ['bug'], milestone: { title: '2026.11', dueOn: '2026-11-30' }, assignees: ['l0002'], author: 'z0001', createdAt: '2026-10-12T01:31:04.000Z',
    }, 'CodeHub 证据字段裁剪与 GitHub 同形（createdAt 为 provider 归一的 UTC ISO）')

    const githubCurrent = await team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'github', instance: github!.url, repositoryId: '123', kind: 'issue', number: 7 },
    }) as { sourceRef: { kind: string }; evidence: { text: string } }
    checkpoint.equal(githubCurrent.sourceRef.kind, 'issue')
    checkpoint.equal(githubCurrent.evidence.text, 'Saved evidence', 'source.get 返回完整正文')
    const githubPr = await team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'github', instance: github!.url, repositoryId: '123', kind: 'pull-request', number: 8 },
    }) as { sourceRef: { kind: string } }
    checkpoint.equal(githubPr.sourceRef.kind, 'pull-request', 'GitHub PR 详情走 getIssue（混流语义）')
    await checkpoint.rejects(team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'github', instance: github!.url, repositoryId: '123', kind: 'pull-request', number: 7 },
    }), /github-source-changed/, 'kind 与上游不符 → 409 source-changed')
    await checkpoint.rejects(team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: `${github!.url}/moved`,
      sourceRef: { provider: 'github', instance: github!.url, repositoryId: '123', kind: 'issue', number: 7 },
    }), /connection-instance-changed/, '实例漂移 409')
    await checkpoint.rejects(team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'codehub', instance: github!.url, repositoryId: '123', kind: 'issue', number: 7 },
    }), /sourceRef\.provider/, 'sourceRef.provider 与入参不符 400')
    await checkpoint.rejects(team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'github', instance: 'https://else.example', repositoryId: '123', kind: 'issue', number: 7 },
    }), /github-instance-mismatch/, 'sourceRef.instance 与入参不符 409')

    const codehubIssue = await team(service, 'scm.source.get', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      sourceRef: { provider: 'codehub', instance: `${instance.url}/api/v4`, repositoryId: String(REPO_ID), kind: 'issue', number: 42 },
    }) as { sourceRef: { kind: string; provider: string }; evidence: { text: string; state: string; labels?: string[] } }
    checkpoint.equal(codehubIssue.evidence.text, '复现步骤…')
    checkpoint.deepEqual([codehubIssue.sourceRef.kind, codehubIssue.evidence.state, codehubIssue.evidence.labels], ['issue', 'open', ['bug']])
    const codehubMr = await team(service, 'scm.source.get', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      sourceRef: { provider: 'codehub', instance: `${instance.url}/api/v4`, repositoryId: String(REPO_ID), kind: 'pull-request', number: 11 },
    }) as { sourceRef: { kind: string }; evidence: { text: string; state: string; labels?: string[]; milestone?: { title: string } } }
    checkpoint.equal(codehubMr.sourceRef.kind, 'pull-request', 'CodeHub PR 详情走 pullRequest()')
    checkpoint.deepEqual([codehubMr.evidence.text, codehubMr.evidence.state, codehubMr.evidence.labels], ['MR 正文', 'open', ['needs-review']], 'CodeHub MR 详情补齐正文/标签')
    checkpoint.deepEqual(codehubMr.evidence.milestone, { title: '2026.11', dueOn: '2026-11-30' })
    const codehubMerged = await team(service, 'scm.source.get', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      sourceRef: { provider: 'codehub', instance: `${instance.url}/api/v4`, repositoryId: String(REPO_ID), kind: 'pull-request', number: 12 },
    }) as { evidence: { state: string } }
    checkpoint.equal(codehubMerged.evidence.state, 'closed', 'merged 状态归一为 closed（证据合同两态）')
    const codehubNoBody = await team(service, 'scm.source.get', {
      connectionId: 'conn-ch', provider: 'codehub', instance: instance.url,
      sourceRef: { provider: 'codehub', instance: `${instance.url}/api/v4`, repositoryId: String(REPO_ID), kind: 'issue', number: 43 },
    }) as { evidence: { text: string } }
    checkpoint.equal(codehubNoBody.evidence.text, '', 'CodeHub description 缺席 → 空正文（不判失败）')

    github!.setRepo('octo', 'nobody', { id: 790, private: false, issues: [githubIssueRow({ number: 2, body: undefined, labels: [] })], pulls: {}, checks: {} })
    await checkpoint.rejects(team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'github', instance: github!.url, repositoryId: '790', kind: 'issue', number: 2 },
    }), /github-unavailable/, 'GitHub 正文缺席（body 键缺失）→ 502 unavailable，不静默写空串')

    github!.setRepo('octo', 'big', { id: 789, private: false, issues: [githubIssueRow({ number: 1, body: '中'.repeat(600_000), labels: [] })], pulls: {}, checks: {} })
    await checkpoint.rejects(team(service, 'scm.source.get', {
      connectionId: 'conn-gh', provider: 'github', instance: github!.url,
      sourceRef: { provider: 'github', instance: github!.url, repositoryId: '789', kind: 'issue', number: 1 },
    }), /github-source-too-large/, '正文超 1 MiB 字节 → 502 source-too-large（不截断）')

    const oneMiBBody = 'a'.repeat(1_048_576)
    const escapedOver8MiBBody = '"'.repeat(900_000)
    github!.setRepo('octo', 'sync-large', {
      id: 791, private: false,
      issues: Array.from({ length: 5 }, (_, index) => githubIssueRow({
        number: 11 + index, title: `gh-large-${index}`, body: oneMiBBody, labels: [],
        created_at: `2026-11-0${index + 1}T00:00:00Z`, updated_at: `2026-11-0${index + 1}T00:00:00Z`,
      })),
      pulls: {}, checks: {},
    })
    github!.setRepo('octo', 'sync-huge', {
      id: 792, private: false,
      issues: Array.from({ length: 5 }, (_, index) => githubIssueRow({
        number: 21 + index, title: `gh-huge-${index}`, body: escapedOver8MiBBody, labels: [],
        created_at: `2026-11-0${index + 1}T00:00:00Z`, updated_at: `2026-11-0${index + 1}T00:00:00Z`,
      })),
      pulls: {}, checks: {},
    })
    codehub.setRepo('Example-Org/Sample-Project/sync-large', {
      id: 633_791, visibility: 'internal', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00',
      issues: Array.from({ length: 5 }, (_, index) => codehubIssueRow({
        id: 200_011 + index, iid: 11 + index, project_id: 633_791, title: `ch-large-${index}`, description: oneMiBBody, labels: [],
        created_at: `2026-11-0${index + 1}T09:00:00.000+08:00`, updated_at: `2026-11-0${index + 1}T09:00:00.000+08:00`,
      })),
    })
    codehub.setRepo('Example-Org/Sample-Project/sync-huge', {
      id: 633_792, visibility: 'internal', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00',
      issues: Array.from({ length: 5 }, (_, index) => codehubIssueRow({
        id: 200_021 + index, iid: 21 + index, project_id: 633_792, title: `ch-huge-${index}`, description: escapedOver8MiBBody, labels: [],
        created_at: `2026-11-0${index + 1}T09:00:00.000+08:00`, updated_at: `2026-11-0${index + 1}T09:00:00.000+08:00`,
      })),
    })

    const ghLargeSync = await team(service, 'scm.sources.sync-list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '791', page: 1 }) as { items: Array<{ sourceRef: { number: number } }> }
    checkpoint.deepEqual(ghLargeSync.items.map(item => item.sourceRef.number), [11, 12, 13, 14, 15], 'GitHub sync-list 放行 5 条 1 MiB 正文整页（> 4 MiB、<= 8 MiB）')
    await checkpoint.rejects(team(service, 'scm.sources.list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '791', page: 1 }), /github-unavailable/, 'GitHub sources.list 仍保持 4 MiB 缺省上界')
    await checkpoint.rejects(team(service, 'scm.sources.sync-list', { connectionId: 'conn-gh', provider: 'github', instance: github!.url, repositoryId: '792', page: 1 }), /github-unavailable/, 'GitHub sync-list 超 8 MiB 整页仍显式 502 unavailable')

    const chLargeSync = await team(service, 'scm.sources.sync-list', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: '633791', page: 1 }) as { items: Array<{ sourceRef: { number: number } }> }
    checkpoint.deepEqual(chLargeSync.items.map(item => item.sourceRef.number), [11, 12, 13, 14, 15], 'CodeHub sync-list 经 directFetch 流式放行 5 条 1 MiB 正文整页（> 4 MiB、<= 8 MiB）')
    await checkpoint.rejects(team(service, 'scm.sources.list', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: '633791', page: 1 }), /codehub-unavailable/, 'CodeHub sources.list 仍保持 4 MiB 缺省上界')
    await checkpoint.rejects(team(service, 'scm.sources.sync-list', { connectionId: 'conn-ch', provider: 'codehub', instance: instance.url, repositoryId: '633792', page: 1 }), /codehub-unavailable/, 'CodeHub sync-list 超 8 MiB 整页仍显式 502 unavailable')
  } finally {
    await close()
  }
})

caseTest('scm-platform：GitCode 凭据托管、仓库路径核验与 Issue/PR 来源读取（不依赖上游按 ID 查仓）', {
  category: 'unit',
  reason: 'Exercises real scm-platform GitCode credential custody, path-based repository verification and source listing/detail against local fake GitCode.',
  timeout: 30_000,
}, async () => {
  const { service, gitcode, close } = await boot({ github: true, codehub: true, gitcode: true })
  try {
    const gcHost = new URL(gitcode!.url).host
    const systems = await team(service, 'scm.systems') as { systems: Array<{ provider: string; name: string; instance: string }> }
    checkpoint.deepEqual(systems.systems.map(item => item.provider), ['github', 'codehub', 'gitcode'])
    checkpoint.deepEqual(systems.systems.find(item => item.provider === 'gitcode'), { provider: 'gitcode', name: 'GitCode', instance: gitcode!.url })

    const digest = await team(service, 'scm.operation-digest', { provider: 'gitcode', payload: 'hello-gitcode' }) as { digest: string }
    checkpoint.match(digest.digest, /^[a-f0-9]{64}$/)

    const verified = await team(service, 'scm.credential.verify', { provider: 'gitcode', token: gitcode!.token }) as { instance: string; accountId: string; login: string }
    checkpoint.deepEqual(verified, { instance: gitcode!.url, accountId: '64e5ed8f7e20aa73efcbc302', login: 'gitcode-tester' })
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'gitcode', instance: 'https://other.gitcode.invalid/api/v5', token: gitcode!.token }), /connection-instance-changed/)
    await checkpoint.rejects(team(service, 'scm.credential.verify', { provider: 'gitcode', token: gitcode!.revokedToken }), /gitcode-access-denied/)

    await team(service, 'scm.credential.store', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, token: gitcode!.token, maintainedBy: USER })
    const passed = await team(service, 'scm.credential.check', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, expectedAccountId: '64e5ed8f7e20aa73efcbc302' }) as { outcome: string }
    checkpoint.equal(passed.outcome, 'passed')
    const mismatch = await team(service, 'scm.credential.check', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, expectedAccountId: 'other-account' }) as { outcome: string; code?: string }
    checkpoint.deepEqual([mismatch.outcome, mismatch.code], ['failed', 'gitcode-account-mismatch'])

    gitcode!.setRepo('seal', 'teams', {
      id: 30011,
      private: 1,
      issues: [
        {
          number: 5,
          title: 'GitCode 需求一',
          state: 'open',
          body: '完整正文',
          labels: [{ name: 'feature' }, { name: 'p1' }],
          user: { login: 'alice' },
          assignees: [{ login: 'bob' }],
          milestone: { title: 'M1', due_on: '2026-12-20T00:00:00+08:00' },
          created_at: '2026-11-01T09:00:00+08:00',
          updated_at: '2026-11-03T12:00:00+08:00',
          html_url: 'https://gitcode.com/seal/teams/issues/5',
        },
        {
          number: 6,
          title: 'GitCode 缺省正文',
          state: 'closed',
          labels: [],
          created_at: '2026-11-02T09:00:00+08:00',
          updated_at: '2026-11-04T12:00:00+08:00',
          html_url: 'https://gitcode.com/seal/teams/issues/6',
        },
      ],
      pulls: {
        '9': {
          id: 9001,
          number: 9,
          title: 'GitCode PR',
          state: 'merged',
          body: '合并说明',
          user: { login: 'alice' },
          head: { ref: 'feat/gc', sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
          base: { ref: 'main', sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
          created_at: '2026-11-02T09:00:00+08:00',
          updated_at: '2026-11-05T12:00:00+08:00',
          merged_at: '2026-11-05T12:00:00+08:00',
          html_url: 'https://gitcode.com/seal/teams/pull/9',
          labels: [{ name: 'ready' }],
        },
      },
    })

    const repos = await team(service, 'scm.repositories.list', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, page: 1 }) as { items: Array<{ repositoryId: string; fullName: string; private: boolean }> }
    checkpoint.deepEqual(repos.items.map(item => [item.repositoryId, item.fullName, item.private]), [['30011', 'seal/teams', true]])

    const configuredRepo = { repositoryId: 'primary', identity: `${gcHost}/seal/teams` }
    const resolvedByPath = await team(service, 'scm.repository.resolve', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, configured: configuredRepo }) as { repositoryId: string; fullName: string; private: boolean }
    checkpoint.deepEqual([resolvedByPath.repositoryId, resolvedByPath.fullName, resolvedByPath.private], ['30011', 'seal/teams', true])

    const configuredExternal = { ...configuredRepo, external: { provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011' } }
    const resolvedByExternal = await team(service, 'scm.repository.resolve', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, configured: configuredExternal }) as { repositoryId: string; fullName: string }
    checkpoint.deepEqual([resolvedByExternal.repositoryId, resolvedByExternal.fullName], ['30011', 'seal/teams'])

    const driftedExternal = { ...configuredRepo, external: { provider: 'gitcode', instance: gitcode!.url, repositoryId: '30099' } }
    await checkpoint.rejects(team(service, 'scm.repository.resolve', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, configured: driftedExternal }), /gitcode-repository-changed/)

    checkpoint.deepEqual(await team(service, 'scm.repository.assert', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', repositories: [configuredRepo] }), { ok: true })
    await checkpoint.rejects(team(service, 'scm.repository.assert', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, repositoryId: '99999', repositories: [configuredRepo] }), /connection-project-repository-not-authorized/)

    await checkpoint.rejects(team(service, 'scm.sources.list', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', page: 1 }), /cannot read repositories by id/)

    const sources = await team(service, 'scm.sources.list', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', page: 1, repositories: [configuredRepo] }) as { items: Array<{ sourceRef: { number: number }; evidence: { title: string; state: string } }> }
    checkpoint.deepEqual(sources.items.map(item => [item.sourceRef.number, item.evidence.title, item.evidence.state]), [
      [6, 'GitCode 缺省正文', 'closed'],
      [5, 'GitCode 需求一', 'open'],
    ])

    const syncPage = await team(service, 'scm.sources.sync-list', { connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', page: 1, repositoryPath: 'seal/teams' }) as { items: Array<{ sourceRef: { number: number } }> }
    checkpoint.deepEqual(syncPage.items.map(item => item.sourceRef.number), [5, 6])

    const issueDetail = await team(service, 'scm.source.get', {
      connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url,
      sourceRef: { provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', kind: 'issue', number: 5 },
      repositoryPath: 'seal/teams',
    }) as { evidence: { text: string; labels?: string[]; milestone?: { title: string; dueOn?: string }; author?: string; assignees?: string[] } }
    checkpoint.deepEqual([issueDetail.evidence.text, issueDetail.evidence.labels, issueDetail.evidence.milestone, issueDetail.evidence.author, issueDetail.evidence.assignees], [
      '完整正文', ['feature', 'p1'], { title: 'M1', dueOn: '2026-12-20' }, 'alice', ['bob'],
    ])

    const noBodyIssue = await team(service, 'scm.source.get', {
      connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url,
      sourceRef: { provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', kind: 'issue', number: 6 },
      repositories: [configuredExternal],
    }) as { evidence: { text: string } }
    checkpoint.equal(noBodyIssue.evidence.text, '')

    const prDetail = await team(service, 'scm.source.get', {
      connectionId: 'conn-gc', provider: 'gitcode', instance: gitcode!.url,
      sourceRef: { provider: 'gitcode', instance: gitcode!.url, repositoryId: '30011', kind: 'pull-request', number: 9 },
      repositoryPath: 'seal/teams',
    }) as { evidence: { text: string; state: string; labels?: string[] } }
    checkpoint.deepEqual([prDetail.evidence.text, prDetail.evidence.state, prDetail.evidence.labels], ['合并说明', 'closed', ['ready']])

    await team(service, 'scm.credential.delete', { connectionId: 'conn-gc', provider: 'gitcode', maintainedBy: USER })
  } finally {
    await close()
  }
})
