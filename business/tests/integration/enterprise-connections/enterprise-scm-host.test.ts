// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { configureGroupAdministrators } from '../../../../engineering/testing/service-pg.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonical } from '../../../domain/enterprise-connections/src/service/store.js'
import { startFakeScmCodeHub } from '../../support/scm/fake-codehub.js'
import { startFakeScmGitCode } from '../../support/scm/fake-gitcode.js'
import { boot, type Booted } from '../../support/scm/enterprise-host.js'

const legacyEncrypt = (key: string, token: string): string => {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(key).digest(), iv)
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64url')).join(':')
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
        for (const [name, value] of upstream.headers.entries()) if (!HOP_HEADERS.has(name) && name !== 'content-length') responseHeaders[name] = value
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

const callerProbeArtifact = (): Buffer => {
  const code = `export const version='1.0.0';
export default ctx=>ctx.provide('scm-team-caller-probe',{version,health:()=>true,call:(input,_principal,callPlugin)=>callPlugin('scm-platform-server',input.command)})`
  return Buffer.from(JSON.stringify({
    componentId: 'scm-team-caller-probe', featureId: 'scm-team-caller-probe', version: '1.0.0',
    hostApi: 'server-v2', entry: 'business.mjs', contract: 'contract.mjs',
    pluginScope: { layer: 'business', id: 'scm-team-caller-probe' },
    dependencies: [{ componentId: 'scm-platform-server', range: '>=0.2.8-0 <1.0.0-0', actions: ['scm.systems'] }],
    files: { 'business.mjs': code, 'contract.mjs': 'export {}' },
  }))
}

async function seedTeamAndProject(booted: Booted, codehubInstance: string): Promise<{ teamId: string; projectId: string; ownerToken: string; memberToken: string; ownerId: string }> {
  const register = (username: string) => booted.ok('account-access-server', { action: 'register', username, password: username + '-password' })
  const owner = await register('ent-owner'), member = await register('ent-member')
  await configureGroupAdministrators(booted.app.url, 'management', [owner.userId])
  const team = await booted.ok('team-groups-server', { action: 'create', name: 'Enterprise SCM team' }, owner.accessToken)
  await booted.ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
  const projectId = randomUUID()
  const host = new URL(codehubInstance).host
  const definition = {
    name: 'CodeHub Sources', description: '', businessOwnerId: owner.userId, visibility: 'public', resources: [],
    repository: { repositoryId: 'primary', remoteUrl: `https://${host}/Example-Org/Sample-Project/example-plugins.git`, identity: `${host}/Example-Org/Sample-Project/example-plugins` },
  }
  await booted.ok('project-management-server', { action: 'project.create', operationId: 'project', projectId, teamId: team.id, definition }, owner.accessToken)
  return { teamId: team.id, projectId, ownerToken: owner.accessToken, memberToken: member.accessToken, ownerId: owner.userId }
}

flowTest('real host serves the CodeHub enterprise chain: injected scm config, caller gate, dual instances, multi-level repository and one-key Task sync', { category: 'business', timeout: 240_000 }, async flow => {
  const previousIndex = process.env.ICODE_DATA_PLATFORM_DATABASE_URL
  delete process.env.ICODE_DATA_PLATFORM_DATABASE_URL
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'enterprise-scm-host-'))
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { booted: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  const codehubG = await startFakeScmCodeHub({ accountId: 63301, username: 'z0001', name: 'z0001' })
  const codehubOpen = await startFakeScmCodeHub({ accountId: 64402, username: 'z0001', name: 'z0001' })
  const REPO_PATH = 'Example-Org/Sample-Project/example-plugins'
  codehubG.setRepo(REPO_PATH, {
    id: 5001000, visibility: 'internal', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00',
    issues: [
      { iid: 42, title: '登录页在 Safari 下白屏', state: 'opened', labels: [{ name: 'bug' }], description: '复现步骤：Safari 打开登录页', updated_at: '2026-11-03T17:05:22.000+08:00', created_at: '2026-10-12T09:31:04.000+08:00', web_url: `https://codehub.example.test/${REPO_PATH}/issues/42`, author: { id: 51, name: '张三', username: 'z0001' }, milestone: { id: 31, iid: 3, title: '2026.11', state: 'active', due_date: '2026-11-30' } },
      { iid: 43, title: '导出报表超时', state: 'opened', labels: ['协作'], description: '导出超过 60 秒', updated_at: '2026-11-04T10:00:00.000+08:00', created_at: '2026-10-13T09:31:04.000+08:00', web_url: `https://codehub.example.test/${REPO_PATH}/issues/43`, author: { id: 51, name: '张三', username: 'z0001' } },
    ],
  })
  codehubOpen.setRepo(REPO_PATH, { id: 5001001, visibility: 'private', defaultBranch: 'master', updatedAt: '2026-11-16T16:54:39.000+08:00', issues: [] })
  const gMount = await mountApiV4(codehubG.url), openMount = await mountApiV4(codehubOpen.url)
  const gInstance = `${gMount.url}/api/v4`, openInstance = `${openMount.url}/api/v4`
  let booted: Booted | undefined
  try {
    await witness.checkpoint('booted', async (a: Assertions) => {
      booted = await boot({ root, githubKey: 'isolated-host-github-key', codehubKey: 'isolated-host-codehub-key', records })
      await booted.install()
      await booted.applyArtifact('scm-team-caller-probe', '1.0.0', callerProbeArtifact())
      const { teamId, projectId, ownerToken, memberToken } = await seedTeamAndProject(booted, gInstance)
      const status = await booted.ok('scm-platform-server', { action: 'scm.status' }, ownerToken)
      a.deepEqual(status.providers, [
        { id: 'github', configured: true, patEncryption: true },
        { id: 'codehub', configured: true, patEncryption: true },
        { id: 'gitcode', configured: false, patEncryption: false },
      ])
      const anonymous = await booted.call('scm-platform-server', { action: 'scm.systems' })
      a.equal(anonymous.status, 401, 'entry call without a principal is 401')
      const direct = await booted.call('scm-platform-server', { action: 'scm.systems' }, ownerToken)
      a.equal(direct.status, 403); a.match(direct.body.error, /expected enterprise-connections-server/)
      const probeDenied = await booted.call('scm-team-caller-probe', { command: { action: 'scm.systems' } }, ownerToken)
      a.equal(probeDenied.status, 403); a.match(probeDenied.body.error, /expected enterprise-connections-server/)
      const listed = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.list' }, ownerToken) as { systems: Array<{ provider: string; instance: string; userConfigurableInstance?: boolean; allowedHosts?: string[] }> }
      a.deepEqual(listed.systems.map(system => [system.provider, system.instance, system.userConfigurableInstance === true, system.allowedHosts]),
        [['github', booted.github.url, false, undefined], ['codehub', '', true, ['127.0.0.1']]])
      const tested = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.test', provider: 'codehub', instance: gMount.url, token: codehubG.token }, ownerToken) as { provider: string; instance: string; accountId: string; login: string }
      a.deepEqual([tested.provider, tested.instance, tested.accountId, tested.login], ['codehub', gInstance, '63301', 'z0001'])
      const badToken = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.test', provider: 'codehub', instance: gMount.url, token: 'ch_pat_wrong' }, ownerToken)
      a.equal(badToken.status, 403); a.equal(badToken.body.error, 'codehub-access-denied')
      const outside = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.test', provider: 'codehub', instance: 'https://codehub.example.com', token: codehubG.token }, ownerToken)
      a.equal(outside.status, 403); a.equal(outside.body.error, 'connection-instance-not-allowed')
      const bareIp = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.test', provider: 'codehub', instance: 'http://192.0.2.3/api/v4', token: codehubG.token }, ownerToken)
      a.equal(bareIp.status, 400); a.equal(bareIp.body.error, 'connection-instance-invalid')
      const badPath = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.test', provider: 'codehub', instance: `${openMount.url}/admin`, token: codehubG.token }, ownerToken)
      a.equal(badPath.status, 400); a.equal(badPath.body.error, 'connection-instance-invalid')
      const gReceipt = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub G', projectIds: [projectId], token: codehubG.token, expectedInstance: gMount.url, operationId: 'host-codehub-g', expectedRevision: 0 }, ownerToken) as { connection: { connectionId: string; revision: number; instance: string; accountId: string; login: string } }
      a.equal(JSON.stringify(gReceipt).includes(codehubG.token), false)
      a.deepEqual([gReceipt.connection.instance, gReceipt.connection.accountId, gReceipt.connection.login, gReceipt.connection.revision], [gInstance, '63301', 'z0001', 1])
      const openReceipt = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub Open', projectIds: [projectId], token: codehubOpen.token, expectedInstance: openMount.url, operationId: 'host-codehub-open', expectedRevision: 0 }, ownerToken) as { connection: { connectionId: string; instance: string; accountId: string } }
      a.notEqual(gReceipt.connection.connectionId, openReceipt.connection.connectionId)
      a.deepEqual([openReceipt.connection.instance, openReceipt.connection.accountId], [openInstance, '64402'])
      const swap = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub G', projectIds: [projectId], token: codehubG.token, connectionId: gReceipt.connection.connectionId, expectedInstance: openMount.url, operationId: 'host-codehub-swap', expectedRevision: gReceipt.connection.revision }, ownerToken)
      a.equal(swap.status, 409); a.equal(swap.body.error, 'connection-instance-changed')
      const crossResolve = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'repository.resolve', projectId, projectRepositoryId: 'primary', connectionId: openReceipt.connection.connectionId }, ownerToken)
      a.equal(crossResolve.status, 422); a.equal(crossResolve.body.error, '当前连接不支持项目配置的代码平台，请检查项目仓库地址')
      const crossList = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'source.list', projectId, connectionId: openReceipt.connection.connectionId, repositoryId: '5001000', page: 1 }, ownerToken)
      a.equal(crossList.status, 403); a.equal(crossList.body.error, 'connection-project-repository-not-authorized')
      const crossRef = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId, action: 'source.current', projectId, connectionId: gReceipt.connection.connectionId, sourceRef: { provider: 'codehub', instance: openInstance, repositoryId: '5001000', kind: 'issue', number: 42 } }, ownerToken)
      a.equal(crossRef.status, 409); a.equal(crossRef.body.error, 'codehub-instance-mismatch')
      const resolved = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'repository.resolve', projectId, projectRepositoryId: 'primary', connectionId: gReceipt.connection.connectionId }, ownerToken) as { repositoryId: string; fullName: string; instance: string }
      a.deepEqual([resolved.repositoryId, resolved.fullName, resolved.instance], ['5001000', REPO_PATH, gInstance])
      const sources = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'source.list', projectId, connectionId: gReceipt.connection.connectionId, repositoryId: '5001000', page: 1 }, ownerToken) as { items: Array<{ sourceRef: { provider: string; instance: string; repositoryId: string; kind: string; number: number } }> }
      a.deepEqual(sources.items.map(item => [item.sourceRef.provider, item.sourceRef.instance, item.sourceRef.repositoryId, item.sourceRef.kind, item.sourceRef.number]),
        [['codehub', gInstance, '5001000', 'issue', 43], ['codehub', gInstance, '5001000', 'issue', 42]])
      const current = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'source.current', projectId, connectionId: gReceipt.connection.connectionId, sourceRef: { provider: 'codehub', instance: gInstance, repositoryId: '5001000', kind: 'issue', number: 42 } }, ownerToken) as { evidence: { title: string; state: string; text: string; labels?: string[]; milestone?: { title: string; dueOn?: string } } }
      a.deepEqual([current.evidence.title, current.evidence.state, current.evidence.text, current.evidence.labels, current.evidence.milestone?.title, current.evidence.milestone?.dueOn],
        ['登录页在 Safari 下白屏', 'open', '复现步骤：Safari 打开登录页', ['bug'], '2026.11', '2026-11-30'])
      const taskId = randomUUID(), scope = { projectId, taskId }
      await booted.ok('team-collaboration-server', { contractVersion: 1, action: 'task.create', scope, operationId: 'create', input: { title: 'CodeHub sync target', goal: 'Goal', completionCriteria: 'Criteria' } }, memberToken)
      const sync = (action: string, input: Record<string, unknown>) => booted!.ok('team-collaboration-server', { contractVersion: 1, action, scope: { projectId }, input }, memberToken)
      await sync('task.sync.start', { jobId: 'host-codehub-sync', connectionId: gReceipt.connection.connectionId, connectionRevision: gReceipt.connection.revision })
      let done: any
      for (let attempt = 0; attempt < 200; attempt++) {
        done = await sync('task.sync.status', { jobId: 'host-codehub-sync' })
        if (done.background.state === 'complete' || done.background.state === 'failed') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      a.equal(done.background.state, 'complete', JSON.stringify(done))
      a.equal(done.created, 2)
      const tasks = await witness.run(() => booted!.ok('team-collaboration-server', { contractVersion: 1, action: 'task.list', scope: { projectId }, input: { limit: 100 } }, memberToken)) as { tasks: Array<{ title: string }> }
      a.deepEqual(['登录页在 Safari 下白屏', '导出报表超时'].map(title => tasks.tasks.some(task => task.title === title)), [true, true])
      await sync('task.sync.start', { jobId: 'host-codehub-sync-2', connectionId: gReceipt.connection.connectionId, connectionRevision: gReceipt.connection.revision })
      let again: any
      for (let attempt = 0; attempt < 200; attempt++) {
        again = await sync('task.sync.status', { jobId: 'host-codehub-sync-2' })
        if (again.background.state === 'complete' || again.background.state === 'failed') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      a.equal(again.background.state, 'complete'); a.equal(again.created, 0); a.equal(again.unchanged, 2)
    })
  } finally {
    await booted?.close()
    await gMount.close(); await openMount.close()
    await codehubG.close(); await codehubOpen.close()
    await rm(root, { recursive: true, force: true })
    if (previousIndex === undefined) delete process.env.ICODE_DATA_PLATFORM_DATABASE_URL; else process.env.ICODE_DATA_PLATFORM_DATABASE_URL = previousIndex
  }
})

flowTest('real host migrates legacy team_connections ciphertext into scm-platform custody on first list/check without re-entering the PAT', { category: 'business', timeout: 240_000 }, async flow => {
  const previousIndex = process.env.ICODE_DATA_PLATFORM_DATABASE_URL
  delete process.env.ICODE_DATA_PLATFORM_DATABASE_URL
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'enterprise-scm-host-legacy-'))
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { booted: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  const githubKey = 'isolated-host-github-key-legacy'
  let booted: Booted | undefined
  try {
    await witness.checkpoint('booted', async (a: Assertions) => {
      booted = await boot({ root, githubKey, codehubKey: 'isolated-host-codehub-key-legacy', records })
      await booted.install()
      booted.github.user = { id: 77, login: 'member' }
      const { teamId, projectId, ownerToken, ownerId } = await seedTeamAndProject(booted, booted.github.url)
      const legacyId = randomUUID(), legacyCiphertext = legacyEncrypt(githubKey, 'ghp_legacy_member_pat')
      await booted.data.query(
        `INSERT INTO enterprise_connections.team_connections
           (connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext)
         VALUES ($1,$2,'github','Legacy GitHub',$3::jsonb,$4,'2026-11-01T00:00:00.000Z',$5,'77','member',1,$6)`,
        [legacyId, teamId, JSON.stringify([projectId]), ownerId, booted.github.url, legacyCiphertext])
      const replayCommand = { contractVersion: 2 as const, teamId, action: 'connection.connect-once' as const, provider: 'github' as const, name: 'Legacy GitHub', projectIds: [projectId], token: 'ghp_legacy_member_pat', connectionId: legacyId, operationId: 'legacy-operation', expectedRevision: 1 }
      const legacyReceipt = { contractVersion: 2, teamId, operationId: 'legacy-operation', state: 'committed', connectionId: legacyId, connection: { connectionId: legacyId, login: 'member', revision: 1 } }
      const legacyDigest = createHmac('sha256', githubKey).update(canonical(replayCommand), 'utf8').digest('hex')
      await booted.data.query(
        'INSERT INTO enterprise_connections.team_connection_operations (team_id,subject,operation_id,request_digest,receipt) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [teamId, ownerId, 'legacy-operation', legacyDigest, JSON.stringify(legacyReceipt)])
      const list = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.list' }, ownerToken) as { connections: Array<{ connectionId: string; provider: string; instance: string; accountId: string; login: string; revision: number }> }
      const migrated = list.connections.find(connection => connection.connectionId === legacyId)
      a.deepEqual(migrated && [migrated.provider, migrated.instance, migrated.accountId, migrated.login, migrated.revision], ['github', booted.github.url, '77', 'member', 1])
      const beforeCheck = await booted.data.query<{ ciphertext: string | null }>('SELECT ciphertext FROM enterprise_connections.team_connections WHERE connection_id=$1', [legacyId])
      a.equal(beforeCheck.rows[0]?.ciphertext, legacyCiphertext, 'connection.list stays pure read-only and does not mutate legacy ciphertext')
      const checked = await witness.run(() => booted!.ok('enterprise-connections-server', { contractVersion: 2, teamId, action: 'connection.check', connectionId: legacyId, expectedRevision: 1 }, ownerToken)) as { lastCheck: { outcome: string } }
      a.equal(checked.lastCheck.outcome, 'passed')
      const oldRow = await booted.data.query<{ ciphertext: string | null }>('SELECT ciphertext FROM enterprise_connections.team_connections WHERE connection_id=$1', [legacyId])
      a.equal(oldRow.rows[0]?.ciphertext ?? null, null, 'legacy column is cleared after single-connection lazy adoption')
      const custody = await booted.data.query<{ provider: string; instance: string; ciphertext: string }>('SELECT provider,instance,ciphertext FROM scm_platform.scm_managed_credentials WHERE connection_id=$1', [legacyId])
      a.deepEqual(custody.rows.map(row => [row.provider, row.instance]), [['github', booted.github.url]])
      a.equal(custody.rows[0]?.ciphertext, legacyCiphertext, 'adoption moves the ciphertext byte-for-byte without decrypting or rewriting it')
      const events = await booted.data.query<{ event: string }>('SELECT event FROM scm_platform.scm_credential_events WHERE repo_full_path=$1', [`connection:${legacyId}@${booted.github.url}`])
      a.deepEqual(events.rows.map(row => row.event), ['connected'])
      const replay = await booted.ok('enterprise-connections-server', replayCommand, ownerToken)
      a.deepEqual(replay, legacyReceipt)
      const conflict = await booted.call('enterprise-connections-server', { ...replayCommand, token: 'ghp_different_pat' }, ownerToken)
      a.equal(conflict.status, 409); a.equal(conflict.body.error, 'connection-operation-conflict')
    })
  } finally {
    await booted?.close()
    await rm(root, { recursive: true, force: true })
    if (previousIndex === undefined) delete process.env.ICODE_DATA_PLATFORM_DATABASE_URL; else process.env.ICODE_DATA_PLATFORM_DATABASE_URL = previousIndex
  }
})

flowTest('real host serves GitCode alongside GitHub and CodeHub: three-provider list, credentials, repositories, issues and one-key Task sync', { category: 'business', timeout: 240_000 }, async flow => {
  const previousIndex = process.env.ICODE_DATA_PLATFORM_DATABASE_URL
  delete process.env.ICODE_DATA_PLATFORM_DATABASE_URL
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'enterprise-scm-host-gitcode-'))
  const records: TelemetryRecord[] = []
  const witness = bindObservedOperation(flow, () => records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok', checkpoints: { booted: { event: 'http.request.result', attributes: { 'http.response.status_code': 200 } } } })
  const gitcode = await startFakeScmGitCode({ id: '64e5ed8f7e20aa73efcbc302', login: 'gc-owner' })
  const codehub = await startFakeScmCodeHub({ accountId: 63309, username: 'ch-owner', name: 'ch-owner' })
  const codehubMount = await mountApiV4(codehub.url)
  const REPO_PATH = 'seal/gitcode-demo'
  gitcode.setRepo('seal', 'gitcode-demo', {
    id: 50021,
    private: 1,
    issues: [
      {
        number: 101,
        title: 'GitCode 首条同步需求',
        state: 'open',
        body: '通过企业连接拉取的 GitCode Issue 正文',
        labels: [{ name: 'p1' }, { name: 'gitcode' }],
        user: { login: 'gc-owner' },
        assignees: [{ login: 'dev-a' }],
        milestone: { title: '2026.12', due_on: '2026-12-30T00:00:00+08:00' },
        created_at: '2026-12-01T10:00:00+08:00',
        updated_at: '2026-12-02T11:30:00+08:00',
        html_url: `https://gitcode.com/${REPO_PATH}/issues/101`,
      },
      {
        number: 102,
        title: 'GitCode 已关闭历史事项',
        state: 'closed',
        body: null,
        labels: [],
        user: { login: 'gc-owner' },
        created_at: '2026-12-02T10:00:00+08:00',
        updated_at: '2026-12-03T11:30:00+08:00',
        html_url: `https://gitcode.com/${REPO_PATH}/issues/102`,
      },
    ],
  })
  let booted: Booted | undefined
  try {
    await witness.checkpoint('booted', async (a: Assertions) => {
      booted = await boot({
        root,
        githubKey: 'isolated-host-github-key-3p',
        codehubKey: 'isolated-host-codehub-key-3p',
        gitcodeKey: 'isolated-host-gitcode-key-3p',
        gitcodeApiBase: gitcode.url,
        records,
      })
      await booted.install()
      const register = (username: string) => booted!.ok('account-access-server', { action: 'register', username, password: username + '-password' })
      const owner = await register('gc-ent-owner'), member = await register('gc-ent-member')
      await configureGroupAdministrators(booted.app.url, 'management', [owner.userId])
      const team = await booted.ok('team-groups-server', { action: 'create', name: 'GitCode SCM team' }, owner.accessToken)
      await booted.ok('team-groups-server', { action: 'add-member', groupId: team.id, userId: member.userId }, owner.accessToken)
      const projectId = randomUUID()
      const gcHost = new URL(gitcode.url).host
      const definition = {
        name: 'GitCode Sources',
        description: '',
        businessOwnerId: owner.userId,
        visibility: 'public',
        resources: [],
        repository: { repositoryId: 'primary', remoteUrl: `https://${gcHost}/${REPO_PATH}.git`, identity: `${gcHost}/${REPO_PATH}` },
      }
      await booted.ok('project-management-server', { action: 'project.create', operationId: 'gc-project', projectId, teamId: team.id, definition }, owner.accessToken)
      const ownerToken = owner.accessToken, memberToken = member.accessToken

      const status = await booted.ok('scm-platform-server', { action: 'scm.status' }, ownerToken)
      a.deepEqual(status.providers, [
        { id: 'github', configured: true, patEncryption: true },
        { id: 'codehub', configured: true, patEncryption: true },
        { id: 'gitcode', configured: true, patEncryption: true },
      ])

      const initial = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.list' }, ownerToken) as { systems: Array<{ provider: string; instance: string; userConfigurableInstance?: boolean }> }
      a.deepEqual(initial.systems.map(item => [item.provider, item.instance, item.userConfigurableInstance === true]), [
        ['github', booted.github.url, false],
        ['codehub', '', true],
        ['gitcode', gitcode.url, false],
      ])

      const tested = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.test', provider: 'gitcode', token: gitcode.token }, ownerToken) as { provider: string; instance: string; accountId: string; login: string }
      a.deepEqual([tested.provider, tested.instance, tested.accountId, tested.login], ['gitcode', gitcode.url, '64e5ed8f7e20aa73efcbc302', 'gc-owner'])
      const badTest = await booted.call('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.test', provider: 'gitcode', token: gitcode.revokedToken }, ownerToken)
      a.equal(badTest.status, 403); a.equal(badTest.body.error, 'gitcode-access-denied')

      await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.connect-once', provider: 'github', name: 'GH Conn', projectIds: [projectId], token: booted.github.token, operationId: 'conn-gh', expectedRevision: 0 }, ownerToken)
      await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.connect-once', provider: 'codehub', name: 'CH Conn', projectIds: [projectId], token: codehub.token, expectedInstance: codehubMount.url, operationId: 'conn-ch', expectedRevision: 0 }, ownerToken)
      const gcReceipt = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.connect-once', provider: 'gitcode', name: 'GC Conn', projectIds: [projectId], token: gitcode.token, operationId: 'conn-gc', expectedRevision: 0 }, ownerToken) as { connection: { connectionId: string; revision: number; provider: string; instance: string; accountId: string; login: string } }
      a.equal(JSON.stringify(gcReceipt).includes(gitcode.token), false)
      a.deepEqual([gcReceipt.connection.provider, gcReceipt.connection.instance, gcReceipt.connection.accountId, gcReceipt.connection.login, gcReceipt.connection.revision], ['gitcode', gitcode.url, '64e5ed8f7e20aa73efcbc302', 'gc-owner', 1])

      const listed = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.list' }, ownerToken) as { connections: Array<{ provider: string; name: string }> }
      a.deepEqual(listed.connections.map(item => [item.provider, item.name]), [
        ['codehub', 'CH Conn'],
        ['gitcode', 'GC Conn'],
        ['github', 'GH Conn'],
      ])

      const checked = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'connection.check', connectionId: gcReceipt.connection.connectionId, expectedRevision: 1 }, ownerToken) as { lastCheck: { outcome: string } }
      a.equal(checked.lastCheck.outcome, 'passed')

      const repos = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'repository.list', projectId, connectionId: gcReceipt.connection.connectionId, page: 1 }, ownerToken) as { items: Array<{ repositoryId: string; fullName: string; private: boolean }> }
      a.deepEqual(repos.items.map(item => [item.repositoryId, item.fullName, item.private]), [['50021', REPO_PATH, true]])

      const resolved = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'repository.resolve', projectId, projectRepositoryId: 'primary', connectionId: gcReceipt.connection.connectionId }, ownerToken) as { repositoryId: string; fullName: string; instance: string }
      a.deepEqual([resolved.repositoryId, resolved.fullName, resolved.instance], ['50021', REPO_PATH, gitcode.url])

      const sources = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'source.list', projectId, connectionId: gcReceipt.connection.connectionId, repositoryId: '50021', page: 1 }, ownerToken) as { items: Array<{ sourceRef: { provider: string; number: number }; evidence: { title: string } }> }
      a.deepEqual(sources.items.map(item => [item.sourceRef.provider, item.sourceRef.number, item.evidence.title]), [
        ['gitcode', 102, 'GitCode 已关闭历史事项'],
        ['gitcode', 101, 'GitCode 首条同步需求'],
      ])

      const current = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'source.current', projectId, connectionId: gcReceipt.connection.connectionId, sourceRef: { provider: 'gitcode', instance: gitcode.url, repositoryId: '50021', kind: 'issue', number: 101 } }, ownerToken) as { evidence: { title: string; text: string; labels?: string[]; milestone?: { title: string; dueOn?: string } } }
      a.deepEqual([current.evidence.title, current.evidence.text, current.evidence.labels, current.evidence.milestone], [
        'GitCode 首条同步需求', '通过企业连接拉取的 GitCode Issue 正文', ['p1', 'gitcode'], { title: '2026.12', dueOn: '2026-12-30' },
      ])

      const observed = await booted.ok('enterprise-connections-server', { contractVersion: 2, teamId: team.id, action: 'source.observe', projectId, connectionId: gcReceipt.connection.connectionId, sourceRef: { provider: 'gitcode', instance: gitcode.url, repositoryId: '50021', kind: 'issue', number: 101 }, operationId: 'gc-observe-101', shareScope: 'project-members' }, memberToken) as { observationId: string; sourceRef: { provider: string; number: number } }
      a.deepEqual([observed.sourceRef.provider, observed.sourceRef.number], ['gitcode', 101])

      const sync = (action: string, input: Record<string, unknown>) => booted!.ok('team-collaboration-server', { contractVersion: 1, action, scope: { projectId }, input }, memberToken)
      await sync('task.sync.start', { jobId: 'host-gitcode-sync', connectionId: gcReceipt.connection.connectionId, connectionRevision: gcReceipt.connection.revision })
      let done: any
      for (let attempt = 0; attempt < 200; attempt++) {
        done = await sync('task.sync.status', { jobId: 'host-gitcode-sync' })
        if (done.background.state === 'complete' || done.background.state === 'failed') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      a.equal(done.background.state, 'complete', JSON.stringify(done))
      a.equal(done.created, 2)
      const tasks = await witness.run(() => booted!.ok('team-collaboration-server', { contractVersion: 1, action: 'task.list', scope: { projectId }, input: { limit: 100 } }, memberToken)) as { tasks: Array<{ title: string; externalSource?: { providerId: string; providerName: string } }> }
      a.deepEqual(['GitCode 首条同步需求', 'GitCode 已关闭历史事项'].map(title => tasks.tasks.some(task => task.title === title)), [true, true])
      const synced = tasks.tasks.find(task => task.title === 'GitCode 首条同步需求')
      a.deepEqual([synced?.externalSource?.providerId, synced?.externalSource?.providerName], ['gitcode', 'GitCode'])

      await sync('task.sync.start', { jobId: 'host-gitcode-sync-2', connectionId: gcReceipt.connection.connectionId, connectionRevision: gcReceipt.connection.revision })
      let again: any
      for (let attempt = 0; attempt < 200; attempt++) {
        again = await sync('task.sync.status', { jobId: 'host-gitcode-sync-2' })
        if (again.background.state === 'complete' || again.background.state === 'failed') break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      a.equal(again.background.state, 'complete'); a.equal(again.created, 0); a.equal(again.unchanged, 2)
    })
  } finally {
    await booted?.close()
    await codehubMount.close()
    await codehub.close()
    await gitcode.close()
    await rm(root, { recursive: true, force: true })
    if (previousIndex === undefined) delete process.env.ICODE_DATA_PLATFORM_DATABASE_URL; else process.env.ICODE_DATA_PLATFORM_DATABASE_URL = previousIndex
  }
})
