// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { flowTest, caseTest, checkpoint, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { Pool as GatewayPool } from '../../../../framework/service/business-host/src/database/pg.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { canonical, ddl, invokeEnterprise } from '../../../domain/enterprise-connections/src/service/store.js'
import { checkedCommand, checkedCurrentSource, type EnterpriseCommand } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { startFakeScmGitHub, type FakeScmGitHub, type FakeScmRepoData } from '../../support/scm/fake-github.js'
import { startFakeScmCodeHub, type FakeCodehubRepoData, type FakeScmCodeHub } from '../../support/scm/fake-codehub.js'

Object.assign(globalThis, { BUNDLE_VERSION: 'test' })


const GITHUB_KEY = 'align-scm-github-key'
const CODEHUB_KEY = 'align-scm-codehub-key'
const REPO_PATH = 'Example-Org/Sample-Project/example-plugins'
const GITHUB_REPO_ID = 123
const CODEHUB_REPO_ID_G = 5001000
const CODEHUB_REPO_ID_OPEN = 5001001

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

const mountApiV4 = (target: string): Promise<{ url: string; close: () => Promise<void> }> => new Promise((resolveMount, rejectMount) => {
  const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'])
  const server = createServer((request, response) => {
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

const githubIssueRow = (): Record<string, unknown> => ({
  number: 7, title: '登录流程缺陷', body: 'Saved evidence', html_url: 'https://github.com/org/repo/issues/7',
  state: 'open', updated_at: '2026-11-04T01:00:00Z', created_at: '2026-11-01T00:00:00Z',
  labels: ['bug'], user: { login: 'octo-user' }, assignees: [{ login: 'alice' }],
  milestone: { title: '2026.11', due_on: '2026-11-30T00:00:00Z' },
})

const githubRepo = (): FakeScmRepoData => ({
  id: GITHUB_REPO_ID, private: false,
  issues: [githubIssueRow(), { ...githubIssueRow(), number: 8, title: 'pr 混流', pull_request: {}, updated_at: '2026-11-05T00:00:00Z', labels: [], milestone: null, assignees: [] }],
  pulls: {}, checks: {},
})

const codehubRepo = (id: number): FakeCodehubRepoData => ({
  id, visibility: 'private', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00', issues: [], mergeRequests: [],
})

interface ScmService {
  call: (value: unknown, principal?: { subject: string }, callPlugin?: unknown, caller?: { componentId: string }) => Promise<unknown>
}

interface CodehubInstance { url: string; accountId: number; token: string; revokedToken: string; requests: Array<{ method: string; path: string; privateToken: string | undefined; xAuthToken: string | undefined }> }

interface Hosted {
  call: (command: Record<string, unknown>, subject?: string) => Promise<unknown>
  check: <T>(flow: Flow, action: string, body: (assert: Assertions) => Promise<T>, terminal?: 'ok' | 'error') => Promise<T>
  database: PluginDatabase
  github: FakeScmGitHub
  scmPlatformDatabase: Pool
  codehub: CodehubInstance
  openCodehub: CodehubInstance
  setRepository(identity: string): void
  setUpstreamCounter(): void
  upstreamDelta(): number
  close(): Promise<void>
}

async function setup(): Promise<Hosted> {
  const github = await startFakeScmGitHub()
  github.setRepo('org', 'repo', githubRepo())
  const codehub = await startFakeScmCodeHub({ accountId: 1001, username: 'z0001', name: 'z0001' })
  const openCodehub = await startFakeScmCodeHub({ accountId: 2002, username: 'z0002', name: 'z0002' })
  codehub.setRepo(REPO_PATH, codehubRepo(CODEHUB_REPO_ID_G))
  openCodehub.setRepo(REPO_PATH, codehubRepo(CODEHUB_REPO_ID_OPEN))
  const codehubMount = await mountApiV4(codehub.url)
  const openMount = await mountApiV4(openCodehub.url)

  const url = testPgOptions().url
  const admin = new GatewayPool({ connectionString: url, max: 1 })
  const scmPool = new Pool({ connectionString: url, max: 1 })
  const suffix = randomUUID().replaceAll('-', ''), componentId = `enterprise-align-${suffix}`, schema = `enterprise_${suffix}`
  await scmPool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
  await scmPool.query('CREATE SCHEMA scm_platform')

  let service: ScmService | undefined
  const pluginDatabase: PluginDatabase = {
    dialect: 'postgres', schema: 'scm_platform',
    query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => await scmPool.query(sql, params) as unknown as PluginQueryResult<Row>,
    transaction: async body => {
      const client = await scmPool.connect()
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
  }
  const ctx = {
    provide(_id: string, value: unknown) { service = value as ScmService },
    observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } },
    effect(cleanup: () => unknown) { return () => { void (cleanup as () => void)?.() } },
    logger: { warn() {} },
  } as unknown as import('@deepseek-ai/cordis').Context
  const scmPlatform = (await import('../../../../business/foundation/scm-platform/src/service/index.js')).default
  await scmPlatform(ctx, {
    dataDir: '/tmp/scm-platform-enterprise-alignment-test',
    database: pluginDatabase,
    scm: {
      github: { tokenEncryptionKey: GITHUB_KEY, apiBase: github.url },
      codehub: { tokenEncryptionKey: CODEHUB_KEY, allowedHosts: ['127.0.0.1'], allowLoopbackInstance: true },
    },
  })
  if (!service) throw new Error('scm-platform did not provide its service')

  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, url)
  const target = await gateway.provision(componentId, schema)
  let requestId = 0
  const request = async (method: string, args: unknown[]) => target.handle(++requestId, method, args)
  const database: PluginDatabase = {
    dialect: 'postgres', schema,
    query: async <Row>(sql: string, params?: unknown[]) => await request('db.query', [sql, params]) as Promise<PluginQueryResult<Row>>,
    transaction: async body => {
      const token = await request('db.transaction.begin', [])
      let committed = false
      try {
        const result = await body({ dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => await request('db.transaction.query', [token, sql, params]) as Promise<PluginQueryResult<Row>> })
        await request('db.transaction.commit', [token]); committed = true
        return result
      } catch (error) {
        if (!committed) await request('db.transaction.rollback', [token])
        throw error
      }
    },
  }
  for (const statement of ddl) await database.query(statement)

  const observed = observedTestContext('enterprise-align')
  const roles = new Map([['author', 'owner'], ['other', 'member']])
  let repository = { repositoryId: 'project-repo', remoteUrl: 'git@github.com:org/repo.git', identity: `${new URL(github.url).host}/org/repo` }
  let member = true, projectOwner = 'author'
  const upstreamSnapshot = (): number => github.issueListFetches + github.pullListFetches + github.pullDetailFetches + github.repoListRequests.length + github.issueListRequests.length
  let upstreamBefore = 0

  const call = (command: Record<string, unknown>, subject = 'author'): Promise<unknown> => {
    const teamId = typeof command.teamId === 'string' ? command.teamId : 'team-a'
    const peer: CallBusinessPlugin = async (component, input) => {
      const peerRequest = input as { action: string; projectId?: string; teamId?: string; groupId?: string }
      if (component === 'team-groups-server' && peerRequest.action === 'can-write') {
        const role = peerRequest.groupId === 'team-a' ? roles.get(subject) ?? null : null
        return { revision: 1, role, allowed: role === 'owner', capabilities: [] }
      }
      if (component === 'scm-platform-server') return await service!.call(input, { subject }, undefined, { componentId: 'enterprise-connections-server' })
      if (component !== 'project-management-server') throw new Error('unexpected peer')
      const project = { projectId: peerRequest.projectId ?? 'project-a', teamId: peerRequest.projectId === 'project-b' ? 'team-b' : 'team-a', name: 'Project A', repositories: [repository] }
      if (peerRequest.action === 'project.list') return { contractVersion: 1, subject, projects: [{ contractVersion: 1, subject, project: { ...project, projectId: peerRequest.teamId === 'team-b' ? 'project-b' : 'project-a' }, permissions: { read: true, write: subject === projectOwner } }] }
      if (peerRequest.action === 'project.get') return { contractVersion: 1, subject, project, permissions: { read: true, write: subject === projectOwner } }
      if (peerRequest.action !== 'project.access.resolve') throw new Error('unexpected peer')
      return { contractVersion: 1, subject, teamId: project.teamId, projectId: peerRequest.projectId, access: member ? 'member' : 'public', permissions: { read: true, contribute: member } }
    }
    return invokeEnterprise(observed.context.observe, 'test', database, { ...command, contractVersion: 2, teamId }, { subject }, peer)
  }
  const check = async <T>(flow: Flow, action: string, body: (assert: Assertions) => Promise<T>, terminal: 'ok' | 'error' = 'ok'): Promise<T> =>
    observedOperation(flow, () => observed.records, { name: `enterprise-connections.${action}`, componentId: 'enterprise-connections-server', terminal }, body)

  return {
    call, check, database, github, scmPlatformDatabase: scmPool,
    codehub: { url: codehubMount.url, accountId: codehub.accountId, token: codehub.token, revokedToken: codehub.revokedToken, requests: codehub.requests },
    openCodehub: { url: openMount.url, accountId: openCodehub.accountId, token: openCodehub.token, revokedToken: openCodehub.revokedToken, requests: openCodehub.requests },
    setRepository(identity: string) { repository = { ...repository, identity } },
    setUpstreamCounter() { upstreamBefore = upstreamSnapshot() },
    upstreamDelta() { return upstreamSnapshot() - upstreamBefore },
    close: async () => {
      await gateway.release(target, 5000)
      await gateway.close()
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`)
      await admin.end()
      await scmPool.query('DROP SCHEMA IF EXISTS scm_platform CASCADE')
      await scmPool.end()
      await codehubMount.close()
      await openMount.close()
      await codehub.close()
      await openCodehub.close()
      await github.close()
    },
  }
}

interface AlignmentConnection { connectionId: string; revision: number; instance: string; accountId: string; login: string; lastCheck?: { outcome: string; code?: string } }

flowTest('真实 scm-platform 服务支撑 GitHub 团队连接全链路：connect-once 落托管凭据、check、仓库列表/解析、来源列表与当前值逐字段对齐', { category: 'business', timeout: 120_000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const instance = host.github.url
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const list = await host.call({ action: 'connection.list' }) as { systems: Array<{ provider: string; name: string; instance: string; componentId: string; userConfigurableInstance?: boolean; allowedHosts?: string[] }>; connections: unknown[] }
    a.deepEqual(list.systems.map(system => [system.provider, system.instance, system.userConfigurableInstance === true]), [['github', instance, false], ['codehub', '', true]])
    a.deepEqual(list.systems[1]!.allowedHosts, ['127.0.0.1'])
    a.ok(list.systems.every(system => system.componentId === 'enterprise-connections-server'))
    a.deepEqual(list.connections, [])
  })
  await host.check(flow, 'connection.test', async (a: Assertions) => {
    const tested = await host.call({ action: 'connection.test', provider: 'github', token: 'anything' }) as { contractVersion: number; provider: string; instance: string; accountId: string; login: string; checkedAt: string }
    a.equal(tested.contractVersion, 2); a.equal(tested.instance, instance); a.equal(tested.accountId, '9001'); a.equal(tested.login, 'octo-scm-test')
    a.equal((await host.database.query('SELECT connection_id FROM team_connections')).rows.length, 0)
  })
  let connection!: AlignmentConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.connect-once', provider: 'github', name: 'Team authorization', projectIds: ['project-a'], token: 'anything', operationId: 'align-github-create', expectedRevision: 0 }) as { connection: AlignmentConnection }
    connection = receipt.connection
    a.equal(connection.login, 'octo-scm-test'); a.equal(connection.accountId, '9001'); a.equal(connection.instance, instance)
    a.equal(JSON.stringify(receipt).includes('anything'), false)
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections')).rows[0]!
    a.equal(row.ciphertext, null)
    const stored = (await host.scmPlatformDatabase.query<{ provider: string; instance: string; maintained_by: string; ciphertext: string }>(
      'SELECT provider, instance, maintained_by, ciphertext FROM scm_platform.scm_managed_credentials')).rows[0]!
    a.equal(stored.provider, 'github'); a.equal(stored.instance, instance); a.equal(stored.maintained_by, 'author')
    a.equal(legacyDecrypt(GITHUB_KEY, stored.ciphertext), 'anything')
    const events = (await host.scmPlatformDatabase.query<{ event: string }>('SELECT event FROM scm_platform.scm_credential_events')).rows
    a.deepEqual(events.map(item => item.event), ['connected'])
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 }) as AlignmentConnection
    a.equal(checked.lastCheck?.outcome, 'passed')
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    ;(host.github.user as { id: number }).id = 55
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 }) as AlignmentConnection
    a.equal(checked.lastCheck?.outcome, 'failed'); a.equal(checked.lastCheck?.code, 'github-account-mismatch')
    ;(host.github.user as { id: number }).id = 9001
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const restored = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 }) as AlignmentConnection
    a.equal(restored.lastCheck?.outcome, 'passed')
  })
  await host.check(flow, 'repository.list', async (a: Assertions) => {
    const result = await host.call({ action: 'repository.list', projectId: 'project-a', connectionId: connection.connectionId, page: 1 }) as { items: Array<{ repositoryId: string; fullName: string; instance: string; private: boolean }>; nextPage?: number }
    a.deepEqual(result.items.map(item => [item.repositoryId, item.fullName, item.instance, item.private]), [[String(GITHUB_REPO_ID), 'org/repo', instance, false]])
    a.equal(result.nextPage, undefined)
  })
  await host.check(flow, 'repository.resolve', async (a: Assertions) => {
    const resolved = await host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: connection.connectionId }) as { repositoryId: string; fullName: string; instance: string }
    a.equal(resolved.repositoryId, String(GITHUB_REPO_ID)); a.equal(resolved.fullName, 'org/repo'); a.equal(resolved.instance, instance)
  })
  await host.check(flow, 'source.list', async (a: Assertions) => {
    const result = await host.call({ action: 'source.list', projectId: 'project-a', connectionId: connection.connectionId, repositoryId: String(GITHUB_REPO_ID), page: 1 }) as { items: Array<{ sourceRef: { provider: string; instance: string; repositoryId: string; kind: string; number: number }; evidence: Record<string, unknown> }>; nextPage?: number }
    a.deepEqual(result.items.map(item => [item.sourceRef.provider, item.sourceRef.instance, item.sourceRef.kind, item.sourceRef.number]), [['github', instance, 'pull-request', 8], ['github', instance, 'issue', 7]])
    a.equal(Object.hasOwn(result.items[0]!.evidence, 'text'), false)
    a.equal(result.items.find(item => item.sourceRef.number === 7)!.evidence.title, '登录流程缺陷')
  })
  await host.check(flow, 'source.current', async (a: Assertions) => {
    const current = checkedCurrentSource(await host.call({ action: 'source.current', projectId: 'project-a', connectionId: connection.connectionId, sourceRef: { provider: 'github', instance, repositoryId: String(GITHUB_REPO_ID), kind: 'issue', number: 7 } } as EnterpriseCommand))
    a.equal(current.evidence.text, 'Saved evidence'); a.equal(current.evidence.state, 'open')
    a.deepEqual(current.evidence.labels, ['bug']); a.equal(current.evidence.author, 'octo-user')
  })
})

flowTest('真实 scm-platform 服务支撑 CodeHub 双实例并存：connection.test 规范化与白名单、connect-once、多级路径解析与跨实例拒绝', { category: 'business', timeout: 120_000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const failure = async (command: Record<string, unknown>, subject?: string): Promise<{ status: number; message: string }> => {
    try { await host.call(command, subject) } catch (error) { return { status: (error as { status?: number }).status ?? 0, message: error instanceof Error ? error.message : String(error) } }
    throw new Error('expected the command to fail')
  }
  await host.check(flow, 'connection.test', async (a: Assertions) => {
    const first = await host.call({ action: 'connection.test', provider: 'codehub', instance: host.codehub.url, token: host.codehub.token }) as { instance: string; accountId: string; login: string }
    a.equal(first.instance, `${host.codehub.url}/api/v4`); a.equal(first.accountId, '1001')
  })
  await host.check(flow, 'connection.test', async (a: Assertions) => {
    const second = await host.call({ action: 'connection.test', provider: 'codehub', instance: `${host.openCodehub.url}/api/v4/`, token: host.openCodehub.token }) as { instance: string; accountId: string }
    a.equal(second.instance, `${host.openCodehub.url}/api/v4`); a.equal(second.accountId, '2002')
  })
  for (const [command, status, message] of [
    [{ action: 'connection.test', provider: 'codehub', instance: host.codehub.url, token: host.codehub.revokedToken }, 403, 'codehub-access-denied'],
    [{ action: 'connection.test', provider: 'codehub', instance: 'https://codehub.example.test', token: 'x' }, 403, 'connection-instance-not-allowed'],
    [{ action: 'connection.test', provider: 'codehub', instance: 'https://192.0.2.1', token: 'x' }, 400, 'connection-instance-invalid'],
    [{ action: 'connection.test', provider: 'codehub', instance: 'https://user:pass@127.0.0.1', token: 'x' }, 400, 'connection-instance-invalid'],
    [{ action: 'connection.test', provider: 'codehub', instance: 'https://127.0.0.1/gitlab', token: 'x' }, 400, 'connection-instance-invalid'],
  ] as const) {
    await host.check(flow, 'connection.test', async (a: Assertions) => {
      const rejected = await failure(command)
      a.equal(rejected.status, status); a.equal(rejected.message, message)
    }, 'error')
  }
  let gConnection!: AlignmentConnection
  let openConnection!: AlignmentConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub G', projectIds: ['project-a'], token: host.codehub.token, expectedInstance: host.codehub.url, operationId: 'align-codehub-g', expectedRevision: 0 }) as { connection: AlignmentConnection }
    gConnection = receipt.connection
    a.equal(gConnection.instance, `${host.codehub.url}/api/v4`); a.equal(gConnection.accountId, '1001')
    const stored = (await host.scmPlatformDatabase.query<{ instance: string; ciphertext: string }>('SELECT instance, ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', [gConnection.connectionId])).rows[0]!
    a.equal(stored.instance, `${host.codehub.url}/api/v4`)
    a.equal(legacyDecrypt(CODEHUB_KEY, stored.ciphertext), host.codehub.token)
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub Open', projectIds: ['project-a'], token: host.openCodehub.token, expectedInstance: host.openCodehub.url, operationId: 'align-codehub-open', expectedRevision: 0 }) as { connection: AlignmentConnection }
    openConnection = receipt.connection
    a.notEqual(gConnection.connectionId, openConnection.connectionId); a.equal(openConnection.accountId, '2002')
  })
  await host.check(flow, 'repository.resolve', async (a: Assertions) => {
    host.setRepository(`${new URL(host.codehub.url).host}/${REPO_PATH}`)
    const resolved = await host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: gConnection.connectionId }) as { repositoryId: string; fullName: string; instance: string }
    a.equal(resolved.repositoryId, String(CODEHUB_REPO_ID_G)); a.equal(resolved.fullName, REPO_PATH); a.equal(resolved.instance, `${host.codehub.url}/api/v4`)
  })
  await host.check(flow, 'repository.resolve', async (a: Assertions) => {
    host.setRepository(`${new URL(host.openCodehub.url).host}/${REPO_PATH}`)
    await a.rejects(host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: gConnection.connectionId }), /不支持项目配置/)
  }, 'error')
})

flowTest('存量密文经 connection.check 逐字节移交真实托管（connection.list 保持纯只读），历史请求摘要经真实 operation-digest 收敛到既有回执', { category: 'business', timeout: 120_000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const legacyId = randomUUID(), legacyCiphertext = legacyEncrypt(GITHUB_KEY, 'anything')
  await host.database.query('INSERT INTO team_connections(connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12)', [legacyId, 'team-a', 'github', 'Team authorization', JSON.stringify(['project-a']), 'author', new Date().toISOString(), host.github.url, '9001', 'octo-scm-test', 1, legacyCiphertext])
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const result = await host.call({ action: 'connection.list' }) as { connections: AlignmentConnection[] }
    a.equal(result.connections.length, 1)
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]!
    a.equal(row.ciphertext, legacyCiphertext, 'connection.list 为纯只读查询，不触发存量密文迁移写库')
    const count = (await host.scmPlatformDatabase.query<{ count: number }>('SELECT count(*)::int AS count FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', [legacyId])).rows[0]!.count
    a.equal(count, 0)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const checked = await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand) as AlignmentConnection & { lastCheck?: { outcome: string } }
    a.equal(checked.lastCheck?.outcome, 'passed')
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]!
    a.equal(row.ciphertext, null)
    const adopted = (await host.scmPlatformDatabase.query<{ provider: string; instance: string; ciphertext: string }>('SELECT provider, instance, ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', [legacyId])).rows[0]!
    a.equal(adopted.ciphertext, legacyCiphertext)
    a.equal(adopted.provider, 'github'); a.equal(adopted.instance, host.github.url)
    a.equal(legacyDecrypt(GITHUB_KEY, adopted.ciphertext), 'anything')
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const eventsBefore = (await host.scmPlatformDatabase.query<{ count: number }>('SELECT count(*)::int AS count FROM scm_platform.scm_credential_events')).rows[0]!.count
    await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand)
    const eventsAfter = (await host.scmPlatformDatabase.query<{ count: number }>('SELECT count(*)::int AS count FROM scm_platform.scm_credential_events')).rows[0]!.count
    a.equal(eventsAfter, eventsBefore)
    const adopted = (await host.scmPlatformDatabase.query<{ ciphertext: string }>('SELECT ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', [legacyId])).rows[0]!
    a.equal(adopted.ciphertext, legacyCiphertext)
  })
  const command = { action: 'connection.connect-once', provider: 'github', name: 'Team authorization', projectIds: ['project-a'], token: 'anything', operationId: 'align-digest-replay', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand
  const digest = createHmac('sha256', GITHUB_KEY).update(canonical({ ...command, contractVersion: 2, teamId: 'team-a' })).digest('hex')
  const receipt = { contractVersion: 2, teamId: 'team-a', operationId: 'align-digest-replay', state: 'committed' as const, connectionId: legacyId, disconnected: true }
  await host.database.query('INSERT INTO team_connection_operations(team_id,subject,operation_id,request_digest,receipt) VALUES($1,$2,$3,$4,$5::jsonb)', ['team-a', 'author', 'align-digest-replay', digest, JSON.stringify(receipt)])
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    host.setUpstreamCounter()
    a.deepEqual(await host.call(command), receipt)
    a.equal(host.upstreamDelta(), 0)
    const adopted = (await host.scmPlatformDatabase.query<{ ciphertext: string }>('SELECT ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id = $1', [legacyId])).rows[0]!
    a.equal(adopted.ciphertext, legacyCiphertext)
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { await a.rejects(host.call({ ...command, token: 'different-token' } as EnterpriseCommand), /connection-operation-conflict/) }, 'error')
})

caseTest('alignment 辅助函数：legacyEncrypt/legacyDecrypt 与升级前算法互逆且密钥隔离', { category: 'unit', reason: 'Protects the legacy ciphertext format used to verify byte-for-byte custody adoption in the flows above.' }, () => {
  const ciphertext = legacyEncrypt('k1', 'token-value')
  checkpoint.equal(legacyDecrypt('k1', ciphertext), 'token-value')
  checkpoint.throws(() => legacyDecrypt('k2', ciphertext), /unable to authenticate/)
  checkpoint.throws(() => checkedCommand({ contractVersion: 1 }), /invalid-input/)
})
