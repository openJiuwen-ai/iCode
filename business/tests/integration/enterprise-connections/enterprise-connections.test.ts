// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID, createHash, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, caseTest, checkpoint, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { checkedServerRelease } from '../../../../operations/applications/deployment/service/src/release-validation.js'
import { checkedPluginSchema } from '../../../../framework/shared/plugin-validation/database-schema.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { Pool } from '../../../../framework/service/business-host/src/database/pg.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import type { PluginDatabase, PluginQueryResult } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { CallBusinessPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { canonical, ddl, invokeEnterprise } from '../../../domain/enterprise-connections/src/service/store.js'
import { checkedCommand, checkedCurrentSource, checkedObservation, observationDigestPayload, type EnterpriseCommand, type EnterpriseConnection, type Page, type SourceObservation, type SourceRef, type SourceSummary } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { packEnterpriseConnections, packEnterpriseConnectionsService } from '../../../domain/enterprise-connections/pack.js'
import { createScmPlatformStub } from '../../support/enterprise-connections/scm-platform-stub.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }

caseTest('connection CLI reads only the selected team, preserves actionable error codes without leaking tokens, and exposes repository and source commands without expanding bound Agent scope', { category: 'unit', reason: 'Protects declared CLI routes, error diagnostics, token redaction, --project/--expected-instance/resolvePath UX, and bound-scope isolation before dispatch.' }, async t => {
  const { enterpriseCliContributions, executeEnterpriseCli } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const { enterpriseAssistantContributions, enterpriseAssistantCliResolver } = await import('../../../domain/enterprise-connections/src/assistant-contributions.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { createContractSchemaValidator } = await import('../../../../engineering/testing/plugin-cli-harness.js')
  const checked = checkedCliContributions(enterpriseCliContributions)
  checkpoint.equal(checked.length, 12)
  checkpoint.ok(Buffer.byteLength(JSON.stringify(checked.map(item => item.documentation))) <= 128 * 1024)
  const validator = createContractSchemaValidator(enterpriseCliContributions)
  for (const item of checked) {
    for (const example of item.documentation?.examples ?? []) validator.validateInput(item.action, example.values)
  }

  const connectDef = checked.find(item => item.id === 'connection-connect')!
  checkpoint.equal(connectDef.definition.options?.find(o => o.name === 'token-file')?.resolvePath, 'cwd')
  checkpoint.equal(connectDef.definition.options?.find(o => o.name === 'project')?.repeatable, true)
  checkpoint.ok(connectDef.definition.options?.some(o => o.name === 'expected-instance'))

  const originalBoundIds = ['connection-list', 'connection-operation', 'connection-check', 'connection-connect', 'connection-disconnect']
  for (const contribution of enterpriseAssistantContributions) {
    checkpoint.deepEqual(contribution.data.commands.map(c => c.commandId), originalBoundIds)
  }
  checkpoint.deepEqual(enterpriseAssistantCliResolver.commands.map(c => c.commandId), originalBoundIds)

  let calls = 0
  const forward = async (command: unknown) => { calls++; return command }
  checkpoint.deepEqual(await executeEnterpriseCli({ action: 'enterprise-cli.connection-list', values: { team: 'team-a' } }, forward), { status: 'ok', value: { contractVersion: 2, teamId: 'team-a', action: 'connection.list' } })
  checkpoint.equal((await executeEnterpriseCli({ action: 'enterprise-cli.connection-list', values: { team: 'team-a', actor: 'other' } }, forward)).status, 'rejected')
  checkpoint.equal((await executeEnterpriseCli({ action: 'enterprise-cli.connection-connect', values: {} }, forward)).status, 'rejected')

  for (const [status, serverMessage, expectedCode] of [
    [409, 'connection-name-conflict', 'revision-conflict'],
    [403, 'github-access-denied: reconnect with access to this repository', 'permission-denied'],
    [409, 'connection-account-mismatch', 'revision-conflict'],
    [409, 'connection-instance-changed', 'revision-conflict'],
    [503, 'connection-system-unavailable', 'unsupported'],
  ] as const) {
    const res = await executeEnterpriseCli({ action: 'enterprise-cli.connection-list', values: { team: 'team-a' } }, async () => {
      throw Object.assign(new Error(serverMessage), { status })
    })
    checkpoint.equal(res.status, 'rejected')
    if (res.status === 'rejected') {
      checkpoint.equal(res.error.code, expectedCode)
      checkpoint.equal(res.error.message, serverMessage)
    }
  }
  checkpoint.equal(calls, 1)

  const root = await mkdtemp(join(tmpdir(), 'enterprise-cli-unit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tokenPath = join(root, 'pat.txt')
  const secretToken = 'ghp_super_secret_unit_token_12345'
  await writeFile(tokenPath, `${secretToken}\n`, { mode: 0o600 })

  const connectWithProject = await executeEnterpriseCli({
    action: 'enterprise-cli.connection-connect',
    values: {
      team: 'team-a', provider: 'github', name: 'Dev', project: ['proj-1', 'proj-2'],
      'expected-instance': 'https://api.github.com', 'token-file': tokenPath, 'operation-id': 'op-1', 'expected-revision': 0,
    },
  }, forward)
  checkpoint.equal(connectWithProject.status, 'ok')
  if (connectWithProject.status === 'ok') {
    const cmd = connectWithProject.value as Record<string, unknown>
    checkpoint.deepEqual(cmd.projectIds, ['proj-1', 'proj-2'])
    checkpoint.equal(cmd.expectedInstance, 'https://api.github.com')
  }

  const callsBeforeBadProjects = calls
  const bothProjects = await executeEnterpriseCli({
    action: 'enterprise-cli.connection-connect',
    values: {
      team: 'team-a', provider: 'github', name: 'Dev', project: ['proj-1'], projects: '["proj-1"]',
      'token-file': tokenPath, 'operation-id': 'op-2', 'expected-revision': 0,
    },
  }, forward)
  checkpoint.equal(bothProjects.status, 'rejected')
  const neitherProjects = await executeEnterpriseCli({
    action: 'enterprise-cli.connection-connect',
    values: {
      team: 'team-a', provider: 'github', name: 'Dev',
      'token-file': tokenPath, 'operation-id': 'op-3', 'expected-revision': 0,
    },
  }, forward)
  checkpoint.equal(neitherProjects.status, 'rejected')
  checkpoint.equal(calls, callsBeforeBadProjects)

  const leakedErr = await executeEnterpriseCli({
    action: 'enterprise-cli.connection-connect',
    values: {
      team: 'team-a', provider: 'github', name: 'Dev', project: ['proj-1'],
      'token-file': tokenPath, 'operation-id': 'op-4', 'expected-revision': 0,
    },
  }, async () => { throw Object.assign(new Error(`failed with ${secretToken}`), { status: 403 }) })
  checkpoint.equal(leakedErr.status, 'rejected')
  checkpoint.equal(JSON.stringify(leakedErr).includes(secretToken), false)

  const repoList = await executeEnterpriseCli({
    action: 'enterprise-cli.repository-list',
    values: { team: 'team-a', project: 'proj-1', connection: 'conn-1', page: 2, query: 'alpha', limit: 1 },
  }, async cmd => {
    checkpoint.deepEqual(cmd, { contractVersion: 2, teamId: 'team-a', action: 'repository.list', projectId: 'proj-1', connectionId: 'conn-1', page: 2 })
    return {
      items: [
        { repositoryId: '1', instance: 'https://api.github.com', fullName: 'org/beta', url: 'https://github.com/org/beta', private: true },
        { repositoryId: '2', instance: 'https://api.github.com', fullName: 'org/alpha-one', url: 'https://github.com/org/alpha-one', private: false },
        { repositoryId: '3', instance: 'https://api.github.com', fullName: 'org/alpha-two', url: 'https://github.com/org/alpha-two', private: false },
      ],
      nextPage: 3,
    }
  })
  checkpoint.deepEqual(repoList, {
    status: 'ok',
    value: {
      items: [{ repositoryId: '2', instance: 'https://api.github.com', fullName: 'org/alpha-one', url: 'https://github.com/org/alpha-one', private: false }],
      nextPage: 3,
    },
  })

  const repoResolve = await executeEnterpriseCli({
    action: 'enterprise-cli.repository-resolve',
    values: { team: 'team-a', project: 'proj-1', connection: 'conn-1', repository: 'proj-repo-1' },
  }, forward)
  checkpoint.deepEqual(repoResolve, {
    status: 'ok',
    value: { contractVersion: 2, teamId: 'team-a', action: 'repository.resolve', projectId: 'proj-1', connectionId: 'conn-1', projectRepositoryId: 'proj-repo-1' },
  })

  const sourceList = await executeEnterpriseCli({
    action: 'enterprise-cli.source-list',
    values: { team: 'team-a', project: 'proj-1', connection: 'conn-1', repository: '123', query: 'login', limit: 1 },
  }, async cmd => {
    checkpoint.deepEqual(cmd, { contractVersion: 2, teamId: 'team-a', action: 'source.list', projectId: 'proj-1', connectionId: 'conn-1', repositoryId: '123', page: 1 })
    return {
      items: [
        { sourceRef: { provider: 'github', instance: 'https://api.github.com', repositoryId: '123', kind: 'issue', number: 1 }, externalVersion: 'v1', checkedAt: '2026-11-28T00:00:00Z', evidence: { title: 'Login flow bug', url: 'https://github.com/org/repo/issues/1', state: 'open', capture: 'issue-body' } },
        { sourceRef: { provider: 'github', instance: 'https://api.github.com', repositoryId: '123', kind: 'issue', number: 2 }, externalVersion: 'v1', checkedAt: '2026-11-28T00:00:00Z', evidence: { title: 'Other task', url: 'https://github.com/org/repo/issues/2', state: 'open', capture: 'issue-body' } },
      ],
    }
  })
  checkpoint.equal(sourceList.status, 'ok')
  if (sourceList.status === 'ok') checkpoint.equal(((sourceList.value as { items: unknown[] }).items).length, 1)

  const sampleSourceRef = { provider: 'github', instance: 'https://api.github.com', repositoryId: '123', kind: 'issue', number: 7 }
  const sourceGet = await executeEnterpriseCli({
    action: 'enterprise-cli.source-current',
    values: { team: 'team-a', project: 'proj-1', connection: 'conn-1', source: JSON.stringify(sampleSourceRef) },
  }, forward)
  checkpoint.deepEqual(sourceGet, {
    status: 'ok',
    value: { contractVersion: 2, teamId: 'team-a', action: 'source.current', projectId: 'proj-1', connectionId: 'conn-1', sourceRef: sampleSourceRef },
  })

  const sourceObserve = await executeEnterpriseCli({
    action: 'enterprise-cli.source-observe',
    values: { team: 'team-a', project: 'proj-1', connection: 'conn-1', source: JSON.stringify(sampleSourceRef), 'operation-id': 'obs-op-1' },
  }, forward)
  checkpoint.deepEqual(sourceObserve, {
    status: 'ok',
    value: { contractVersion: 2, teamId: 'team-a', action: 'source.observe', projectId: 'proj-1', connectionId: 'conn-1', sourceRef: sampleSourceRef, operationId: 'obs-op-1', shareScope: 'project-members' },
  })

  const sourceObsGet = await executeEnterpriseCli({
    action: 'enterprise-cli.source-observation',
    values: { team: 'team-a', project: 'proj-1', observation: 'obs-id-1' },
  }, forward)
  checkpoint.deepEqual(sourceObsGet, {
    status: 'ok',
    value: { contractVersion: 2, teamId: 'team-a', action: 'source.observation.get', projectId: 'proj-1', observationId: 'obs-id-1' },
  })

  const { checkedConnections } = await import('@icode-teams/plugin-sdk/foundation/connection-vault')
  const codehubSystem = { provider: 'codehub', componentId: 'scm-codehub', name: 'CodeHub', instance: '', userConfigurableInstance: true, allowedHosts: ['*.codehub.example'] }
  checkpoint.equal(checkedConnections({ contractVersion: 2, teamId: 'team-a', canManage: true, systems: [codehubSystem], connections: [], projects: [] }, 'team-a').systems.length, 1, 'CodeHub 系统空占位 instance 通过 checkedConnections')
  try {
    checkedConnections({ contractVersion: 2, teamId: 'team-a', canManage: true, systems: [{ provider: 'github', componentId: 'scm-github', name: 'GitHub', instance: '' }], connections: [], projects: [] }, 'team-a')
    checkpoint.ok(false, 'GitHub 系统 instance 空串必须被 checkedConnections 拒绝')
  } catch (error) {
    checkpoint.ok(String((error as Error).message).includes('invalid-input: instance'), 'GitHub 系统 instance 空串被拒绝')
  }
})

caseTest('connection CLI preserves its configuration invocation and rejects another business before dispatch', { category: 'unit', reason: 'Checks the native invocation boundary and failed check observation through the production CLI parser without claiming a provider or native Agent run.' }, async () => {
  const { executeEnterpriseCli } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const requestId = randomUUID(), invocation = { contractVersion: 1, componentId: 'enterprise-connections', scope: { kind: 'configuration', configurationId: 'a'.repeat(64) + '.' + requestId }, authority: { subject: 'author', serviceBindingId: 'sha256:' + 'b'.repeat(64) }, source: { sessionId: 'original-native', cwd: '/private/configuration', owner: { adapterId: 'chrys', environment: 'local', instanceId: '/private/icode' } }, locator: { componentId: 'enterprise-connections', requestId } }
  let calls = 0
  const values = { team: 'team-a', connection: 'selected', 'expected-revision': 2, context: JSON.stringify(invocation) }
  const observation = { connectionId: 'selected', lastCheck: { checkedAt: '2026-11-07T00:00:00Z', outcome: 'failed', code: 'github-access-denied' } }
  const result = await executeEnterpriseCli({ action: 'enterprise-cli.connection-check', values }, async (command, original, commandId) => {
    calls++
    checkpoint.deepEqual(command, { contractVersion: 2, teamId: 'team-a', action: 'connection.check', connectionId: 'selected', expectedRevision: 2 })
    checkpoint.deepEqual(original, invocation); checkpoint.equal(commandId, 'connection-check')
    return observation
  })
  checkpoint.deepEqual(result, { status: 'ok', value: observation })
  const other = { ...invocation, componentId: 'team-collaboration', locator: { ...invocation.locator, componentId: 'team-collaboration' } }
  for (const context of [JSON.stringify(other), '{', JSON.stringify({ ...invocation, scope: { ...invocation.scope, projectId: 'borrowed-project' } })]) {
    const rejected = await executeEnterpriseCli({ action: 'enterprise-cli.connection-check', values: { ...values, context } }, async () => { calls++; throw new Error('Rejected context reached the service') })
    checkpoint.equal(rejected.status, 'rejected')
  }
  checkpoint.equal(calls, 1)
})

flowTest('connection CLI reconciles an unknown write using the original receipt and enforces revision ownership', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(), root = await mkdtemp(join(tmpdir(), 'connection-cli-'))
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }) })
  const { executeEnterpriseCli } = await import('../../../domain/enterprise-connections/src/client/cli.js')
  const file = join(root, 'token'); await writeFile(file, 'private-test-token\n', { mode: 0o600 })
  const request = { action: 'enterprise-cli.connection-connect', values: { team: 'team-a', provider: 'github', name: 'Team authorization', projects: '["project-a"]', 'token-file': file, 'operation-id': 'connect-once', 'expected-revision': 0 } }
  let receipt: any
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const unknown = await executeEnterpriseCli(request, async command => { receipt = await host.call(command as EnterpriseCommand); throw new Error('simulated lost response') })
    a.equal(unknown.status, 'unknown'); a.equal(receipt.state, 'committed'); a.equal(receipt.connection.revision, 1)
    a.equal(JSON.stringify(unknown).includes('private-test-token'), false)
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const replay = await executeEnterpriseCli(request, command => host.call(command as EnterpriseCommand))
    a.deepEqual(replay, { status: 'ok', value: receipt })
    const stored = await host.database.query<{ request_digest: string; receipt: unknown }>('SELECT request_digest,receipt FROM team_connection_operations')
    a.equal(JSON.stringify(stored.rows).includes('private-test-token'), false)
  })
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const result = await executeEnterpriseCli({ action: 'enterprise-cli.connection-operation', values: { team: 'team-a', 'operation-id': 'connect-once' } }, command => host.call(command as EnterpriseCommand))
    a.deepEqual(result, { status: 'ok', value: receipt })
  })
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => { await a.rejects(host.call({ action: 'connection.operation.get', operationId: 'connect-once' } as EnterpriseCommand, 'other'), /not-found/) }, 'error')
  const concurrent = { action: 'enterprise-cli.connection-connect', values: { team: 'team-a', provider: 'github', name: 'Team authorization', projects: '["project-a"]', 'token-file': file, 'operation-id': 'connect-concurrent', connection: receipt.connection.connectionId, 'expected-revision': 1 } }
  const replies = await Promise.all([0, 1].map(() => host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const result = await executeEnterpriseCli(concurrent, command => host.call(command as EnterpriseCommand))
    a.equal(result.status, 'ok'); return result
  })))
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const saved = await host.call({ action: 'connection.operation.get', operationId: 'connect-concurrent' } as EnterpriseCommand) as any
    a.deepEqual(replies, [{ status: 'ok', value: saved }, { status: 'ok', value: saved }]); a.equal(saved.connection.revision, 2)
  })
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    const stale = await executeEnterpriseCli({ action: 'enterprise-cli.connection-disconnect', values: { team: 'team-a', connection: receipt.connection.connectionId, 'operation-id': 'disconnect-stale', 'expected-revision': 1 } }, command => host.call(command as EnterpriseCommand))
    a.equal(stale.status, 'rejected'); if (stale.status === 'rejected') a.equal(stale.error.code, 'revision-conflict')
  }, 'error')
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    const disconnected = await executeEnterpriseCli({ action: 'enterprise-cli.connection-disconnect', values: { team: 'team-a', connection: receipt.connection.connectionId, 'operation-id': 'disconnect-once', 'expected-revision': 2 } }, command => host.call(command as EnterpriseCommand))
    a.equal(disconnected.status, 'ok')
  })
})

flowTest('a connect whose local commit fails after the peer stored the credential replays onto the same connection id without orphaned ciphertext', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const request = { action: 'connection.connect-once', token: 'private-test-token', operationId: 'replay-same-connection', expectedRevision: 0 } as EnterpriseCommand
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    host.failTransactionCommitAt(2)
    await a.rejects(host.call(request), /simulated commit failure/)
    a.deepEqual((await host.database.query<{ connection_id: string }>('SELECT connection_id FROM team_connections')).rows, [], '本地回滚后 team_connections 不残留任何行')
    a.equal(host.scm.credentials.size, 1, 'peer 侧已提交一份托管密文（本地失败不能回滚 peer）')
  }, 'error')
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const receipt = await host.call(request) as { state: string; connection: EnterpriseConnection }
    a.equal(receipt.state, 'committed')
    a.deepEqual((await host.database.query<{ connection_id: string }>('SELECT connection_id FROM team_connections')).rows.map(row => row.connection_id), [receipt.connection.connectionId], '重放收敛到同一 connectionId（确定性派生），不产生第二行')
    a.deepEqual([...host.scm.credentials.keys()], [receipt.connection.connectionId], '重放复用 peer 已提交的凭据键，无孤儿密文')
    a.equal((await host.database.query<{ operation_id: string }>('SELECT operation_id FROM team_connection_operations')).rows.length, 1)
  })
})
async function setup() {
  const requests: string[] = []; let allowed = true, limited = false, title = 'Original title', body = 'Saved evidence', member = true, syncFixture = false
  let connectionLockGate: { entered(): void; wait: Promise<void> } | undefined
  let projectOwner = 'author', repositoryGate: { entered(): void; wait: Promise<void> } | undefined
  let accountId = 44, identityGate: { entered(): void; wait: Promise<void> } | undefined, currentGate: { entered(): void; wait: Promise<void> } | undefined
  let distortedPeerReply: ((action: string, reply: unknown) => unknown) | undefined
  const forcedPeerFailures = new Map<string, Error>()
  const server = createServer((req, res) => {
    requests.push(req.url!)
    res.setHeader('content-type', 'application/json')
    if (limited) { res.writeHead(429); res.end('{"message":"slow down"}'); return }
    if (!allowed || req.headers.authorization !== 'Bearer private-test-token') { res.writeHead(403); res.end('{"message":"denied"}'); return }
    const repo = { id: 123, full_name: 'org/repo', html_url: 'https://github.com/org/repo', private: true }
    const issue = { number: 7, title, body, html_url: 'https://github.com/org/repo/issues/7', state: 'open', updated_at: '2026-11-04T01:00:00Z' }
    if (req.url === '/user') { const identity = { id: accountId, login: accountId === 44 ? 'remote-user' : 'another-user' }, gate = identityGate; identityGate = undefined; if (gate) { gate.entered(); void gate.wait.then(() => res.end(JSON.stringify(identity))) } else res.end(JSON.stringify(identity)) }
    else if (req.url?.startsWith('/user/repos?')) { if (req.url.includes('page=1&')) res.setHeader('link', '<https://api.github.com/user/repos?page=2>; rel="next"'); const value = JSON.stringify(req.url.includes('page=2&') ? [] : [repo]), gate = repositoryGate; repositoryGate = undefined; if (gate) { gate.entered(); void gate.wait.then(() => res.end(value)) } else res.end(value) }
    else if (req.url === '/repos/org/repo') res.end(JSON.stringify(repo))
    else if (req.url === '/repositories/123') res.end(JSON.stringify(repo))
    else if (req.url?.startsWith('/repos/org/repo/issues?')) {
      if (syncFixture && req.url.includes('sort=created')) {
        if (req.url.includes('page=1&')) res.setHeader('link', '<https://api.github.com/repos/org/repo/issues?page=2>; rel="next"')
        const pull = { ...issue, number: 8, pull_request: { url: 'https://api.github.com/pulls/8' } }
        res.end(JSON.stringify(req.url.includes('page=1&') ? [pull] : [{ ...issue, body: null, state: 'closed' }]))
      } else res.end(JSON.stringify([issue]))
    }
    else if (req.url === '/repos/org/repo/issues/7') { const gate = currentGate; currentGate = undefined; if (gate) { gate.entered(); void gate.wait.then(() => res.end(JSON.stringify(issue))) } else res.end(JSON.stringify(issue)) }
    else { res.writeHead(404); res.end('{}') }
  }); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('HTTP fixture unavailable')
  const github = { tokenEncryptionKey: 'host-test-encryption-key', apiBase: `http://127.0.0.1:${address.port}` }
  const scm = createScmPlatformStub({
    github,
    codehub: {
      tokenEncryptionKey: 'codehub-test-encryption-key',
      allowedHosts: ['*.codehub.example'],
      instances: [
        { host: 'g.codehub.example', token: 'codehub-token-g', accountId: '1001', login: 'codehub-user', repositories: [{ id: 5001000, path: 'Example-Org/Sample-Project/example-plugins', visibility: 'private', webUrl: 'https://g.codehub.example/Example-Org/Sample-Project/example-plugins' }] },
        { host: 'open.codehub.example', token: 'codehub-token-open', accountId: '2002', login: 'codehub-user', repositories: [{ id: 5001001, path: 'Example-Org/Sample-Project/example-plugins', visibility: 'public', webUrl: 'https://open.codehub.example/Example-Org/Sample-Project/example-plugins' }] },
      ],
    },
  })
  let repository = { repositoryId: 'project-repo', remoteUrl: 'git@github.com:org/repo.git', identity: `${new URL(github.apiBase).host}/org/repo` }
  const url = testPgOptions().url, admin = new Pool({ connectionString: url, max: 1 })
  const suffix = randomUUID().replaceAll('-', ''), componentId = `enterprise-test-${suffix}`, schema = `enterprise_${suffix}`
  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, url), target = await gateway.provision(componentId, schema); let requestId = 0, loseCommitReply = 0, failCommit = 0
  const request = async (method: string, args: unknown[]) => {
    if (method === 'db.transaction.query' && typeof args[1] === 'string' && args[1].includes(`FROM "${schema}"."team_connections"`) && args[1].endsWith('FOR UPDATE') && connectionLockGate) { const gate = connectionLockGate; connectionLockGate = undefined; gate.entered(); await gate.wait }
    return target.handle(++requestId, method, args)
  }
  const database: PluginDatabase = { dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => request('db.query', [sql, params]) as Promise<PluginQueryResult<Row>>, transaction: async body => { const token = await request('db.transaction.begin', []); let committed = false; try { const result = await body({ dialect: 'postgres', schema, query: async <Row>(sql: string, params?: unknown[]) => request('db.transaction.query', [token, sql, params]) as Promise<PluginQueryResult<Row>> }); if (failCommit > 0 && --failCommit === 0) throw new Error('simulated commit failure'); await request('db.transaction.commit', [token]); committed = true; if (loseCommitReply > 0 && --loseCommitReply === 0) throw new Error('simulated unknown commit'); return result } catch (error) { if (!committed) await request('db.transaction.rollback', [token]); throw error } } }
  for (const statement of ddl) await database.query(statement)
  const observed = observedTestContext('enterprise-test')
  const roles = new Map([['author', 'owner'], ['other', 'member']])
  const call = (command: {action:string; [key:string]:unknown}, subject = 'author', systems: { github?: boolean; codehub?: boolean } = {}) => {
    const teamId = typeof command.teamId === 'string' ? command.teamId : 'team-a'
    const peer: CallBusinessPlugin = async (component, input) => {
      const request = input as { action: string; projectId: string; teamId?: string; groupId?: string }
      if (component === 'team-groups-server' && request.action === 'can-write') { const role = request.groupId === 'team-a' ? roles.get(subject) ?? null : request.groupId === 'team-b' && subject === 'author' ? 'owner' : null; return { revision: 1, role, allowed: role === 'owner', capabilities: [] } }
      if (component === 'scm-platform-server') {
        const action = String(request.action), forced = forcedPeerFailures.get(action)
        if (forced) throw forced
        const reply = await scm.handle(request as Record<string, unknown>, systems.github !== false, systems.codehub !== false)
        return distortedPeerReply ? distortedPeerReply(action, reply) : reply
      }
      if (component !== 'project-management-server') throw new Error('unexpected peer')
      const project = { projectId: request.projectId ?? 'project-a', teamId: request.projectId === 'project-b' ? 'team-b' : 'team-a', name: 'Project A', repositories: [repository] }
      if (request.action === 'project.list') return { contractVersion: 1, subject, projects: [{ contractVersion: 1, subject, project: { ...project, teamId: request.teamId!, projectId: request.teamId === 'team-b' ? 'project-b' : 'project-a' }, permissions: { read: true, write: subject === projectOwner } }] }
      if (request.action === 'project.get') return { contractVersion: 1, subject, project, permissions: { read: true, write: subject === projectOwner } }
      if (request.action !== 'project.access.resolve') throw new Error('unexpected peer')
      return { contractVersion: 1, subject, teamId: project.teamId, projectId: request.projectId, access: member ? 'member' : 'public', permissions: { read: true, contribute: member } }
    }
    const defaults = command.action === 'connection.connect-once' ? { provider: 'github', name: 'Team authorization', projectIds: ['project-a'] } : {}
    return invokeEnterprise(observed.context.observe, 'test', database, { ...defaults, ...command, contractVersion: 2, teamId }, { subject }, peer)
  }
  const connect = async (current?: EnterpriseConnection) => (await call({ action: 'connection.connect-once', token: 'private-test-token', operationId: randomUUID(), expectedRevision: current?.revision ?? 0, ...(current ? {connectionId:current.connectionId} : {}) }) as {connection:EnterpriseConnection}).connection
  const check = <T>(flow: Flow, action: string, body: (assert: Assertions) => Promise<T>, terminal: 'ok' | 'error' = 'ok') => observedOperation(flow, () => observed.records, { name: `enterprise-connections.${action}`, componentId: 'enterprise-connections-server', terminal }, body)
  return { call, connect, check, database, scm, distortPeerReplies(hook: ((action: string, reply: unknown) => unknown) | undefined) { distortedPeerReply = hook }, failPeerAction(action: string, error?: Error) { if (error) forcedPeerFailures.set(action, error); else forcedPeerFailures.delete(action) }, pauseConnectionLock() { let entered!: () => void, release!: () => void; const ready = new Promise<void>(resolve => { entered = resolve }); const wait = new Promise<void>(resolve => { release = resolve }); connectionLockGate = { entered, wait }; return { ready, release } }, setProjectOwner(subject: string) { projectOwner = subject }, pauseRepositories() { let entered!: () => void, release!: () => void; const ready = new Promise<void>(resolve => { entered = resolve }); const wait = new Promise<void>(resolve => { release = resolve }); repositoryGate = { entered, wait }; return { ready, release } }, setRole(subject: string, role: string | null) { if (role) roles.set(subject, role); else roles.delete(subject) }, requests, github, setInstance(value: string) { github.apiBase = value }, loseCommitReplyAfter(commits: number) { loseCommitReply = commits }, failTransactionCommitAt(commits: number) { failCommit = commits }, setAccount(value: number) { accountId = value }, pauseIdentity() { let entered!: () => void, release!: () => void; const ready = new Promise<void>(resolve => { entered = resolve }); const wait = new Promise<void>(resolve => { release = resolve }); identityGate = { entered, wait }; return { ready, release } }, setSyncFixture() { syncFixture = true }, setRepository(identity: string) { repository = { ...repository, identity } }, pauseCurrent() { let entered!: () => void, release!: () => void; const ready = new Promise<void>(resolve => { entered = resolve }); const wait = new Promise<void>(resolve => { release = resolve }); currentGate = { entered, wait }; return { ready, release } }, setAllowed(value: boolean) { allowed = value }, setLimited(value: boolean) { limited = value }, setPublic() { member = false }, change() { title = 'Changed title'; body = 'Current body differs' }, async close() { await observed.context.fiber.dispose(); await gateway.release(target, 5000); await gateway.close(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}

flowTest('connection management records lightweight identity checks, shares team configurations while isolating management authority and binds credential replacement to its original connection', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.connect-once', token: 'private-test-token', operationId: 'management-create', expectedRevision: 0 } as EnterpriseCommand) as { connection: EnterpriseConnection }
    connection = receipt.connection; a.equal(connection.lastCheck?.outcome, 'passed')
    a.deepEqual(host.requests, ['/user'])
  })
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const before = host.requests.length
    const result = await host.call({ action: 'connection.list', offset: 0, limit: 20 } as EnterpriseCommand) as { connections: EnterpriseConnection[]; systems: Array<{instance:string}> }
    a.equal(result.connections.length, 1); a.equal(result.connections[0].lastCheck?.outcome, 'passed'); a.equal(result.systems[0].instance, host.github.apiBase)
    a.equal(host.requests.length, before); a.equal(JSON.stringify(result).includes('private-test-token'), false)
    a.equal(JSON.stringify(result).includes('ciphertext'), false)
  })
  await host.check(flow, 'connection.list', async (a: Assertions) => { const result = await host.call({ action: 'connection.list' }, 'other') as { connections: EnterpriseConnection[] }; a.equal(result.connections.length, 1); a.equal(result.connections[0].canManage, false) })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const before = host.requests.length
    await a.rejects(host.call({ action: 'connection.connect-once', token: 'private-test-token', operationId: 'management-stale-instance', expectedRevision: 0, expectedInstance: `${host.github.apiBase}/unexpected` } as EnterpriseCommand), /connection-instance-changed/)
    a.equal(host.requests.length, before)
  }, 'error')
  const originalInstance = host.github.apiBase
  host.setInstance(`${originalInstance}/moved`)
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const before = host.requests.length
    await a.rejects(host.call({ action: 'connection.connect-once', token: 'private-test-token', connectionId: connection.connectionId, operationId: 'management-moved-instance', expectedRevision: 1 } as EnterpriseCommand), /connection-instance-changed/)
    a.equal(host.requests.length, before)
  }, 'error')
  host.setInstance(originalInstance)
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const before = host.requests.length
    await a.rejects(host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand, 'other'), /connection-project-owner-required/)
    a.equal(host.requests.length, before)
  }, 'error')
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const before = host.requests.length
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'passed'); a.deepEqual(host.requests.slice(before), ['/user'])
  })
  host.setAllowed(false)
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'failed'); a.equal(checked.lastCheck?.code, 'github-access-denied')
  })
  host.setAllowed(true); host.setAccount(55)
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { await a.rejects(host.call({ action: 'connection.connect-once', token: 'private-test-token', connectionId: connection.connectionId, operationId: 'management-wrong-account', expectedRevision: 1 } as EnterpriseCommand), /connection-account-mismatch/) }, 'error')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const rejected = await host.call({ action: 'connection.operation.get', operationId: 'management-wrong-account' } as EnterpriseCommand) as { state: string; code: string }
    a.equal(rejected.state, 'rejected'); a.equal(rejected.code, 'connection-account-mismatch')
    const rows = await host.database.query<{ account_id: string; revision: number }>('SELECT account_id,revision FROM team_connections')
    a.deepEqual(rows.rows, [{ account_id: '44', revision: 1 }])
  })
  host.setAccount(44)
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const gate = host.pauseIdentity(), pending = host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand)
    await gate.ready
    try { await host.call({ action: 'connection.connect-once', token: 'private-test-token', connectionId: connection.connectionId, operationId: 'management-update', expectedRevision: 1 } as EnterpriseCommand) } finally { gate.release() }
    await a.rejects(pending, /connection-changed-during-request/)
  }, 'error')
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const result = await host.call({ action: 'connection.list' }) as { connections: EnterpriseConnection[] }
    a.equal(result.connections[0].revision, 2); a.equal(result.connections[0].lastCheck?.outcome, 'passed')
    a.equal(host.requests.some(path => path.includes('/user/repos')), false)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    await host.database.query('UPDATE team_connections SET last_check=NULL WHERE connection_id=$1', [connection.connectionId])
    const activeSlot = (await host.database.query<{ credential_id: string | null }>('SELECT credential_id FROM team_connections WHERE connection_id=$1', [connection.connectionId])).rows[0]!.credential_id ?? connection.connectionId
    host.scm.credentials.set(activeSlot, { connectionId: connection.connectionId, provider: 'github', instance: host.github.apiBase, ciphertext: 'broken:credential:payload', maintainedBy: 'author' })
    const before = host.requests.length
    const result = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 2 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(result.lastCheck?.outcome, 'failed'); a.equal(result.lastCheck?.code, 'github-credential-corrupt')
    a.equal(host.requests.length, before)
  })
})

flowTest('rejected once operations retain a private terminal receipt without masking different requests or uncertain commits', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close()); host.setAllowed(false)
  const command = { action: 'connection.connect-once', token: 'private-test-token', operationId: 'rejected-connect', expectedRevision: 0 } as EnterpriseCommand
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { await a.rejects(host.call(command), /github-access-denied/) }, 'error')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.operation.get', operationId: 'rejected-connect' } as EnterpriseCommand) as { state: string }
    a.equal(receipt.state, 'rejected'); a.equal(JSON.stringify(receipt).includes('private-test-token'), false)
    const rows = await host.database.query('SELECT request_digest,receipt FROM team_connection_operations')
    a.equal(JSON.stringify(rows.rows).includes('private-test-token'), false)
  })
  host.setAllowed(true)
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { const before = host.requests.length; await a.rejects(host.call(command), /github-access-denied/); a.equal(host.requests.length, before) }, 'error')
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { await a.rejects(host.call({ ...command, token: 'different-token' } as EnterpriseCommand), /connection-operation-conflict/) }, 'error')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => { await a.rejects(host.call({ action: 'connection.operation.get', operationId: 'rejected-connect' } as EnterpriseCommand, 'other'), /not-found/) }, 'error')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => { await a.rejects(host.call({ action: 'connection.operation.get', operationId: 'uncommitted' } as EnterpriseCommand), /not-found/) }, 'error')
  host.loseCommitReplyAfter(2)
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { await a.rejects(host.call({ ...command, operationId: 'unknown-commit' } as EnterpriseCommand), /simulated unknown commit/) }, 'error')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.operation.get', operationId: 'unknown-commit' } as EnterpriseCommand) as { state: string; connection: EnterpriseConnection }
    a.equal(receipt.state, 'committed'); a.equal(receipt.connection.revision, 1)
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const gate = host.pauseIdentity(), original = host.call({ ...command, operationId: 'inflight-bound', connectionId: (await host.call({ action: 'connection.list' }) as {connections:EnterpriseConnection[]}).connections[0].connectionId, expectedRevision: 1 } as EnterpriseCommand)
    await gate.ready
    try {
      const receipt = await host.call({ action: 'connection.operation.get', operationId: 'inflight-bound' } as EnterpriseCommand) as { state: string }
      a.equal(receipt.state, 'pending')
      const before = host.requests.length
      await host.check(flow, 'connection.connect-once', async (denied: Assertions) => { await denied.rejects(host.call({ ...command, operationId: 'inflight-bound', connectionId: (await host.call({ action: 'connection.list' }) as {connections:EnterpriseConnection[]}).connections[0].connectionId, expectedRevision: 1, token: 'different-token' } as EnterpriseCommand), /connection-operation-conflict/) }, 'error')
      a.equal(host.requests.length, before)
    } finally { gate.release() }
    const receipt = await original as { state: string; connection: EnterpriseConnection }
    a.equal(receipt.state, 'committed'); a.equal(receipt.connection.revision, 2)
  })
})
flowTest('requirement scan excludes pull requests while retaining pagination and current project connection authority', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close()); host.setSyncFixture()
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { connection = await host.connect(connection); a.equal(connection.revision, 1) })
  const command = { action: 'source.sync-list', projectId: 'project-a', connectionId: connection.connectionId, connectionRevision: 1, repositoryId: '123', page: 1 } as EnterpriseCommand
  await host.check(flow, 'source.sync-list', async (a: Assertions) => { const page = await host.call(command) as Page<SourceSummary>; a.deepEqual(page.items, []); a.equal(page.nextPage, 2) })
  await host.check(flow, 'source.sync-list', async (a: Assertions) => { const page = await host.call({ ...command, page: 2 } as EnterpriseCommand) as Page<SourceSummary>; a.equal(page.items.length, 1); a.equal(page.items[0].sourceRef.kind, 'issue'); a.equal(page.items[0].evidence.state, 'closed'); a.equal(page.nextPage, undefined) })
  await host.check(flow, 'source.sync-list', async (a: Assertions) => { await a.rejects(host.call({ ...command, repositoryId: '456' } as EnterpriseCommand), /project-repository-changed/) }, 'error')
  const observe = { action: 'source.sync-observe', projectId: 'project-a', connectionId: connection.connectionId, connectionRevision: 1, sourceRef: { provider: 'github', instance: host.github.apiBase, repositoryId: '123', kind: 'issue', number: 7 }, operationId: 'sync-item-one', shareScope: 'project-members' } as EnterpriseCommand
  await host.check(flow, 'source.sync-observe', async (a: Assertions) => { const fixed = checkedObservation(await host.call(observe)); a.equal(fixed.evidence.text, 'Saved evidence'); a.equal(fixed.sharing.scope, 'project-members'); a.throws(() => checkedCommand({ ...observe, contractVersion: 2, teamId: 'team-a', sourceRef: { provider: 'github', instance: host.github.apiBase, repositoryId: '123', kind: 'pull-request', number: 8 } }), /source identity/) })
  await host.check(flow, 'source.sync-observe', async (a: Assertions) => { await a.rejects(host.call({ ...observe, sourceRef: { provider: 'github', instance: host.github.apiBase, repositoryId: '456', kind: 'issue', number: 7 } } as EnterpriseCommand), /project-repository-changed/) }, 'error')
  await host.check(flow, 'source.sync-observe', async (a: Assertions) => {
    const gate = host.pauseCurrent(), pending = host.call({ ...observe, operationId: 'repository-changed' } as EnterpriseCommand)
    await gate.ready
    try { host.setRepository('other.example/org/repo') } finally { gate.release() }
    await a.rejects(pending, /project-repository-changed/)
  }, 'error')
  host.setRepository(`${new URL(host.github.apiBase).host}/org/repo`)
  await host.check(flow, 'source.sync-observe', async (a: Assertions) => {
    const gate = host.pauseConnectionLock(), pending = host.call({ ...observe, operationId: 'repository-changed-before-commit' })
    await gate.ready
    try { host.setRepository('other.example/org/repo') } finally { gate.release() }
    await a.rejects(pending, /project-repository-changed/)
    a.equal((await host.database.query('SELECT * FROM team_source_observations WHERE operation_id=$1', ['repository-changed-before-commit'])).rows.length, 0)
  }, 'error')
  host.setRepository(`${new URL(host.github.apiBase).host}/org/repo`)
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { const updated = await host.connect(connection); a.equal(updated.revision, 2) })
  await host.check(flow, 'source.sync-list', async (a: Assertions) => { await a.rejects(host.call(command), /connection-changed/) }, 'error')
  await host.check(flow, 'source.sync-observe', async (a: Assertions) => { await a.rejects(host.call(observe), /connection-changed/) }, 'error')
  host.setPublic()
  await host.check(flow, 'source.sync-list', async (a: Assertions) => { await a.rejects(host.call({ ...command, connectionRevision: 2 } as EnterpriseCommand), /project-member/) }, 'error')
})
flowTest('team enterprise authorization queries live repositories and freezes authorized evidence without overwriting adopted versions', { category: 'business', timeout: 120000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  await host.check(flow, 'connection.list', async (a: Assertions) => { a.deepEqual(await host.call({ action: 'connection.list' }, 'author', { github: false, codehub: false }), { contractVersion: 2, teamId: 'team-a', systems: [], connections: [], projects: [{ projectId: 'project-a', name: 'Project A', canManage: true }], canManage: true }) })
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { connection = await host.connect(connection); a.equal(connection.login, 'remote-user'); a.equal(JSON.stringify(connection).includes('private-test-token'), false); const stored = await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections'); a.equal(stored.rows[0].ciphertext, null); a.equal(host.scm.credentials.get(connection.connectionId)?.provider, 'github') })
  await host.check(flow, 'repository.resolve', async (a: Assertions) => {
    const result = await host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: connection.connectionId } as EnterpriseCommand) as { repositoryId: string; fullName: string }
    a.equal(result.repositoryId, '123'); a.equal(result.fullName, 'org/repo'); a.equal(host.requests.includes('/repos/org/repo'), true); a.equal(host.requests.some(path => path.startsWith('/user/repos?')), false)
  })
  host.setRepository('other.example/org/repo')
  await host.check(flow, 'repository.resolve', async (a: Assertions) => { const before = host.requests.length; await a.rejects(host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: connection.connectionId } as EnterpriseCommand), /不支持项目配置/); a.equal(host.requests.length, before) }, 'error')
  host.setRepository(`${new URL(host.github.apiBase).host}/org/repo`)
  await host.check(flow, 'repository.list', async (a: Assertions) => { const result = await host.call({ action: 'repository.list', projectId: 'project-a', connectionId: connection.connectionId, page: 1 } as EnterpriseCommand) as Page<unknown>; a.equal(result.items.length, 1); a.equal(result.nextPage, 2); a.equal(host.requests.some(path => path.startsWith('/user/repos?')), true) })
  await host.check(flow, 'repository.list', async (a: Assertions) => { await a.rejects(host.call({ action: 'repository.list', projectId: 'project-a', connectionId: connection.connectionId, page: 1 } as EnterpriseCommand, 'other'), /connection-project-owner-required/) }, 'error')
  await host.check(flow, 'source.list', async (a: Assertions) => { const result = await host.call({ action: 'source.list', projectId: 'project-a', connectionId: connection.connectionId, repositoryId: '123', page: 1 } as EnterpriseCommand) as Page<SourceSummary>; a.equal(result.items.length, 1); a.equal(Object.hasOwn(result.items[0].evidence, 'text'), false) })
  const sourceRef: SourceRef = { provider: 'github', instance: host.github.apiBase, repositoryId: '123', kind: 'issue', number: 7 }
  const observe = { action: 'source.observe', projectId: 'project-a', connectionId: connection.connectionId, sourceRef, operationId: 'adopt-one', shareScope: 'project-members' } as EnterpriseCommand
  let observation!: SourceObservation
  await host.check(flow, 'source.observe', async (a: Assertions) => { observation = checkedObservation(await host.call(observe)); a.equal(observation.evidence.text, 'Saved evidence'); a.equal(observation.sharing.authorizedBy, 'author'); a.equal(observation.digest, createHash('sha256').update(observationDigestPayload(observation)).digest('hex')) })
  host.change()
  await host.check(flow, 'source.observe', async (a: Assertions) => { a.deepEqual(await host.call(observe), observation) })
  await host.check(flow, 'source.current', async (a: Assertions) => { const current = checkedCurrentSource(await host.call({ action: 'source.current', projectId: 'project-a', connectionId: connection.connectionId, sourceRef } as EnterpriseCommand)); a.equal(current.evidence.text, 'Current body differs') })
  await host.check(flow, 'source.observe', async (a: Assertions) => { await a.rejects(host.call({ ...observe, sourceRef: { ...sourceRef, kind: 'pull-request' } } as EnterpriseCommand), /source-changed/) }, 'error')
  await host.check(flow, 'source.current', async (a: Assertions) => { const gate = host.pauseCurrent(); const pending = host.call({ action: 'source.current', projectId: 'project-a', connectionId: connection.connectionId, sourceRef } as EnterpriseCommand); await gate.ready; try { await host.connect(connection) } finally { gate.release() }; await a.rejects(pending, /connection-changed-during-request/) }, 'error')
  host.setAllowed(false)
  await host.check(flow, 'source.current', async (a: Assertions) => { await a.rejects(host.call({ action: 'source.current', projectId: 'project-a', connectionId: connection.connectionId, sourceRef } as EnterpriseCommand), /github-access-denied/) }, 'error')
  await host.check(flow, 'source.observation.get', async (a: Assertions) => { a.deepEqual(await host.call({ action: 'source.observation.get', projectId: 'project-a', observationId: observation.observationId } as EnterpriseCommand), observation) })
  await host.check(flow, 'source.observation.get', async (a: Assertions) => { await a.rejects(host.call({ action: 'source.observation.get', projectId: 'project-other', observationId: observation.observationId } as EnterpriseCommand), /not-found/) }, 'error')
  host.setPublic()
  await host.check(flow, 'repository.resolve', async (a: Assertions) => { const before = host.requests.length; await a.rejects(host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: connection.connectionId } as EnterpriseCommand), /project-member/); a.equal(host.requests.length, before) }, 'error')
  await host.check(flow, 'source.list', async (a: Assertions) => { const before = host.requests.length; await a.rejects(host.call({ action: 'source.list', projectId: 'project-a', connectionId: connection.connectionId, repositoryId: '123', page: 1 } as EnterpriseCommand), /project-member/); a.equal(host.requests.length, before) }, 'error')
})
caseTest('team authorization commands require the new scope and reject personal or forged envelopes', { category: 'unit', reason: 'Checks the public team protocol before any service, credential or database call.' }, () => {
  const valid = { contractVersion: 2, teamId: 'team-a', action: 'connection.connect-once', provider: 'github', name: 'Development', projectIds: ['project-a'], token: 'test-token', operationId: 'create', expectedRevision: 0 }
  checkpoint.deepEqual(checkedCommand(valid), valid)
  for (const invalid of [
    { ...valid, contractVersion: 1 }, { ...valid, teamId: undefined }, { ...valid, subject: 'another-user' },
    { ...valid, provider: 'Bad_Provider!' }, { ...valid, projectIds: [] }, { ...valid, projectIds: ['project-a', 'project-a'] },
    { ...valid, expectedRevision: 1 }, { ...valid, action: 'connection.connect' }, { ...valid, action: 'connection.disconnect' },
  ]) checkpoint.throws(() => checkedCommand(invalid), /invalid-input/)
})
flowTest('deployed systems remain visible without configurations and team grants never inherit personal credentials', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  await host.database.query('CREATE TABLE connections(connection_id text PRIMARY KEY,subject text,ciphertext text)')
  await host.database.query('INSERT INTO connections VALUES($1,$2,$3)', ['personal-only', 'author', 'PRIVATE_LEGACY_CREDENTIAL'])
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const list = await host.call({ action: 'connection.list' }, 'author', { codehub: false }) as import('@icode-teams/plugin-sdk/foundation/connection-vault').ConnectionList
    a.equal(list.systems.length, 1); a.equal(list.systems[0].name, 'GitHub'); a.deepEqual(list.connections, [])
    a.equal(JSON.stringify(list).includes('PRIVATE_LEGACY_CREDENTIAL'), false)
    a.equal(host.requests.length, 0)
  })
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const disabled = await host.call({ action: 'connection.list' }, 'author', { github: false, codehub: false }) as {systems:unknown[];connections:unknown[]}
    a.deepEqual(disabled.systems, []); a.deepEqual(disabled.connections, [])
    a.equal(host.requests.length, 0)
  })
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    host.setRole('author', 'member')
    connection = await host.connect()
    a.equal(connection.teamId, 'team-a'); a.deepEqual(connection.projectIds, ['project-a']); a.equal(connection.maintainedBy, 'author')
  })
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const list = await host.call({ action: 'connection.list', projectId: 'project-a' }, 'other') as { connections: EnterpriseConnection[] }
    a.equal(list.connections[0].connectionId, connection.connectionId); a.equal(list.connections[0].canManage, false)
  })
  const current = { action: 'source.current', projectId: 'project-a', connectionId: connection.connectionId, sourceRef: { provider: 'github', instance: host.github.apiBase, repositoryId: '123', kind: 'issue', number: 7 } }
  await host.check(flow, 'source.current', async (a: Assertions) => { const value = checkedCurrentSource(await host.call(current, 'other')); a.equal(value.evidence.text, 'Saved evidence') })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const before = host.requests.length
    await a.rejects(host.call({ action: 'connection.connect-once', token: 'private-test-token', operationId: 'member-cannot-create', expectedRevision: 0 }, 'other'), /connection-project-owner-required/)
    a.equal(host.requests.length, before)
  }, 'error')
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const otherTeam = await host.call({ action: 'connection.list', teamId: 'team-b' }) as { connections: EnterpriseConnection[] }
    a.deepEqual(otherTeam.connections, [])
  })
  await host.check(flow, 'source.current', async (a: Assertions) => { const before = host.requests.length; await a.rejects(host.call({ ...current, teamId: 'team-b', projectId: 'project-b' }), /connection-not-found/); a.equal(host.requests.length, before) }, 'error')
  await host.check(flow, 'source.current', async (a: Assertions) => { const before = host.requests.length; await a.rejects(host.call({ ...current, projectId: 'project-b' }), /project-member-contribution-required/); a.equal(host.requests.length, before) }, 'error')
  await host.check(flow, 'source.current', async (a: Assertions) => { await a.rejects(host.call({ ...current, projectId: 'project-other' }, 'other'), /connection-project-not-authorized/) }, 'error')
  host.setRole('other', null)
  await host.check(flow, 'connection.list', async (a: Assertions) => { await a.rejects(host.call({ action: 'connection.list' }, 'other'), /team-member-required/) }, 'error')
  host.setRole('author', 'owner')
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const second = await host.call({ action: 'connection.connect-once', name: 'Independent authorization', token: 'private-test-token', operationId: 'second-configuration', expectedRevision: 0 }) as { connection: EnterpriseConnection }
    a.notEqual(second.connection.connectionId, connection.connectionId); a.equal(second.connection.accountId, connection.accountId)
  })
})
flowTest('an authorization maintainer loses unrestricted repository access after project ownership transfers', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close()); host.setRole('author', 'member')
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { connection = await host.connect(); a.equal(connection.maintainedBy, 'author') })
  await host.check(flow, 'repository.list', async (a: Assertions) => {
    const gate = host.pauseRepositories(), pending = host.call({ action: 'repository.list', projectId: 'project-a', connectionId: connection.connectionId, page: 1 })
    await gate.ready
    try { host.setProjectOwner('other') } finally { gate.release() }
    await a.rejects(pending, /connection-project-owner-required/)
  }, 'error')
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const list = await host.call({ action: 'connection.list' }) as {connections:EnterpriseConnection[]}
    a.equal(list.connections[0].canManage, false); a.equal(list.connections[0].maintainedBy, 'author')
  })
})
flowTest('revoking team membership during token verification prevents a durable configuration commit', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const gate = host.pauseIdentity(), pending = host.call({ action: 'connection.connect-once', token: 'private-test-token', operationId: 'revoked-in-flight', expectedRevision: 0 })
    await gate.ready
    try { host.setRole('author', null) } finally { gate.release() }
    await a.rejects(pending, /team-member-required/)
    a.equal((await host.database.query('SELECT connection_id FROM team_connections')).rows.length, 0)
  }, 'error')
  host.setRole('author', 'owner')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.operation.get', operationId: 'revoked-in-flight' }) as { state:string; code:string }
    a.equal(receipt.state, 'rejected'); a.equal(receipt.code, 'team-member-required')
  })
})
flowTest('legacy ciphertext custody is adopted in place and historical request digests stay compatible across the scm-platform cutover', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const legacyId = randomUUID(), legacyCiphertext = host.scm.encrypt('github', 'private-test-token')
  await host.database.query('INSERT INTO team_connections(connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12)', [legacyId, 'team-a', 'github', 'Team authorization', JSON.stringify(['project-a']), 'author', new Date().toISOString(), host.github.apiBase, '44', 'remote-user', 1, legacyCiphertext])
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const result = await host.call({ action: 'connection.list' }) as { connections: EnterpriseConnection[] }
    a.equal(result.connections.length, 1)
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.ciphertext, legacyCiphertext, 'connection.list 保持纯只读，不触发存量密文迁移写库')
    a.equal(host.scm.credentials.size, 0)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const checked = await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'passed')
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.ciphertext, null)
    const adopted = host.scm.credentials.get(legacyId)
    a.equal(adopted?.ciphertext, legacyCiphertext)
    a.equal(adopted?.provider, 'github'); a.equal(adopted?.instance, host.github.apiBase)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const adopted = host.scm.actions.filter(action => action === 'scm.credential.adopt').length
    await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand)
    a.equal(host.scm.actions.filter(action => action === 'scm.credential.adopt').length, adopted)
  })
  const command = { action: 'connection.connect-once', provider: 'github', name: 'Team authorization', projectIds: ['project-a'], token: 'private-test-token', operationId: 'legacy-digest-replay', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand
  const digest = createHmac('sha256', host.github.tokenEncryptionKey).update(canonical({ ...command, contractVersion: 2, teamId: 'team-a' })).digest('hex')
  const receipt = { contractVersion: 2, teamId: 'team-a', operationId: 'legacy-digest-replay', state: 'committed' as const, connectionId: legacyId, disconnected: true }
  await host.database.query('INSERT INTO team_connection_operations(team_id,subject,operation_id,request_digest,receipt) VALUES($1,$2,$3,$4,$5::jsonb)', ['team-a', 'author', 'legacy-digest-replay', digest, JSON.stringify(receipt)])
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const before = host.requests.length
    a.deepEqual(await host.call(command), receipt)
    a.equal(host.requests.length, before)
    a.equal(host.scm.credentials.has(legacyId), true)
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { await a.rejects(host.call({ ...command, token: 'different-token' } as EnterpriseCommand), /connection-operation-conflict/) }, 'error')
})
flowTest('credential staleness is reported with provider codes while disconnect keeps adopted evidence readable', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const originalInstance = host.github.apiBase
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { connection = await host.connect(); a.equal(connection.revision, 1) })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    host.setAllowed(false)
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'failed'); a.equal(checked.lastCheck?.code, 'github-access-denied')
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    host.setAllowed(true); host.setLimited(true)
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.code, 'github-rate-limited')
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    host.setLimited(false); host.setAccount(55)
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.code, 'github-account-mismatch')
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    host.setAccount(44)
    const credential = host.scm.credentials.get(connection.connectionId)!
    host.scm.credentials.set(connection.connectionId, { ...credential, ciphertext: 'broken:credential:payload' })
    const before = host.requests.length
    const checked = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.code, 'github-credential-corrupt'); a.equal(host.requests.length, before)
    host.scm.credentials.set(connection.connectionId, credential)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    host.setInstance(`${originalInstance}/offline`)
    const before = host.requests.length
    await a.rejects(host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand), /connection-instance-changed/)
    a.equal(host.requests.length, before)
  }, 'error')
  host.setInstance(originalInstance)
  const sourceRef: SourceRef = { provider: 'github', instance: originalInstance, repositoryId: '123', kind: 'issue', number: 7 }
  let observation!: SourceObservation
  await host.check(flow, 'source.observe', async (a: Assertions) => { observation = checkedObservation(await host.call({ action: 'source.observe', projectId: 'project-a', connectionId: connection.connectionId, sourceRef, operationId: 'matrix-evidence', shareScope: 'project-members' } as EnterpriseCommand)); a.equal(observation.evidence.text, 'Saved evidence') })
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    const result = await host.call({ action: 'connection.disconnect-once', connectionId: connection.connectionId, operationId: 'matrix-disconnect', expectedRevision: 1 } as EnterpriseCommand) as { state: string }
    a.equal(result.state, 'committed')
    a.equal(host.scm.credentials.has(connection.connectionId), false)
    a.equal((await host.database.query('SELECT connection_id FROM team_connections WHERE connection_id=$1', [connection.connectionId])).rows.length, 0)
  })
  await host.check(flow, 'source.observation.get', async (a: Assertions) => { a.deepEqual(await host.call({ action: 'source.observation.get', projectId: 'project-a', observationId: observation.observationId } as EnterpriseCommand), observation) })
})
flowTest('codehub systems coexist per instance, connection.test gates managers, peer SSRF rejections pass through and updates cannot switch instances', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const failure = async (command: Record<string, unknown>, subject?: string): Promise<{ status: number; message: string }> => { try { await host.call(command as EnterpriseCommand, subject) } catch (error) { return { status: (error as { status?: number }).status ?? 0, message: error instanceof Error ? error.message : String(error) } } throw new Error('expected the command to fail') }
  const codehubConnections = async () => (await host.call({ action: 'connection.list', provider: 'codehub' } as EnterpriseCommand) as { connections: EnterpriseConnection[] }).connections
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const list = await host.call({ action: 'connection.list' }) as { systems: Array<{ provider: string; componentId: string; instance: string; userConfigurableInstance?: boolean; allowedHosts?: string[] }> }
    a.deepEqual(list.systems.map(system => [system.provider, system.instance, system.userConfigurableInstance === true]), [['github', host.github.apiBase, false], ['codehub', '', true]])
    a.deepEqual(list.systems[1].allowedHosts, ['*.codehub.example'])
    a.ok(list.systems.every(system => system.componentId === 'enterprise-connections-server'))
  })
  await host.check(flow, 'connection.test', async (a: Assertions) => {
    const tested = await host.call({ action: 'connection.test', provider: 'github', token: 'private-test-token' } as EnterpriseCommand) as { contractVersion: number; provider: string; instance: string; accountId: string; login: string; checkedAt: string }
    a.equal(tested.contractVersion, 2); a.equal(tested.instance, host.github.apiBase); a.equal(tested.accountId, '44'); a.equal(tested.login, 'remote-user')
    a.equal((await host.database.query('SELECT connection_id FROM team_connections')).rows.length, 0)
    a.equal((await host.database.query('SELECT operation_id FROM team_connection_operations')).rows.length, 0)
  })
  await host.check(flow, 'connection.test', async (a: Assertions) => {
    const first = await host.call({ action: 'connection.test', provider: 'codehub', instance: 'https://g.codehub.example', token: 'codehub-token-g' } as EnterpriseCommand) as { instance: string; accountId: string; login: string }
    a.equal(first.instance, 'https://g.codehub.example/api/v4'); a.equal(first.accountId, '1001'); a.equal(first.login, 'codehub-user')
  })
  await host.check(flow, 'connection.test', async (a: Assertions) => {
    const second = await host.call({ action: 'connection.test', provider: 'codehub', instance: 'https://open.codehub.example/api/v4/', token: 'codehub-token-open' } as EnterpriseCommand) as { instance: string; accountId: string }
    a.equal(second.instance, 'https://open.codehub.example/api/v4'); a.equal(second.accountId, '2002')
  })
  const rejectedTest = async (command: Record<string, unknown>, status: number, message: string, subject?: string) => {
    await host.check(flow, 'connection.test', async (a: Assertions) => {
      const before = host.requests.length
      const rejected = await failure(command, subject)
      a.equal(rejected.status, status); a.equal(rejected.message, message)
      a.equal(host.requests.length, before)
    }, 'error')
  }
  await rejectedTest({ action: 'connection.test', provider: 'codehub', instance: 'https://g.codehub.example', token: 'wrong' }, 403, 'codehub-access-denied')
  await rejectedTest({ action: 'connection.test', provider: 'codehub', instance: 'https://git.example.com', token: 'codehub-token-g' }, 403, 'connection-instance-not-allowed')
  await rejectedTest({ action: 'connection.test', provider: 'codehub', instance: 'https://127.0.0.1:8443', token: 'codehub-token-g' }, 400, 'connection-instance-invalid')
  await rejectedTest({ action: 'connection.test', provider: 'codehub', instance: 'http://g.codehub.example/api/v4', token: 'codehub-token-g' }, 400, 'connection-instance-invalid')
  await rejectedTest({ action: 'connection.test', provider: 'codehub', instance: 'https://g.codehub.example/gitlab', token: 'codehub-token-g' }, 400, 'connection-instance-invalid')
  await rejectedTest({ action: 'connection.test', provider: 'codehub', instance: 'https://user:pass@g.codehub.example/api/v4', token: 'codehub-token-g' }, 400, 'connection-instance-invalid')
  await rejectedTest({ action: 'connection.test', provider: 'github', token: 'private-test-token' }, 403, 'connection-project-owner-required', 'other')
  host.setRole('author', 'member')
  await host.check(flow, 'connection.test', async (a: Assertions) => { a.equal((await host.call({ action: 'connection.test', provider: 'github', token: 'private-test-token' } as EnterpriseCommand) as { accountId: string }).accountId, '44') })
  host.setRole('author', 'owner')
  let gConnection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const g = await host.call({ action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub G', projectIds: ['project-a'], token: 'codehub-token-g', expectedInstance: 'https://g.codehub.example', operationId: 'codehub-g-connect', expectedRevision: 0 } as EnterpriseCommand) as { connection: EnterpriseConnection }
    a.equal(g.connection.provider, 'codehub'); a.equal(g.connection.instance, 'https://g.codehub.example/api/v4'); a.equal(g.connection.accountId, '1001')
    gConnection = g.connection
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const open = await host.call({ action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub Open', projectIds: ['project-a'], token: 'codehub-token-open', expectedInstance: 'https://open.codehub.example', operationId: 'codehub-open-connect', expectedRevision: 0 } as EnterpriseCommand) as { connection: EnterpriseConnection }
    a.equal(open.connection.instance, 'https://open.codehub.example/api/v4'); a.equal(open.connection.accountId, '2002'); a.equal(open.connection.login, 'codehub-user')
    a.notEqual(gConnection.connectionId, open.connection.connectionId)
  })
  await host.check(flow, 'connection.list', async (a: Assertions) => { a.deepEqual((await codehubConnections()).map(connection => connection.instance), ['https://g.codehub.example/api/v4', 'https://open.codehub.example/api/v4']) })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const before = host.requests.length
    await a.rejects(host.call({ action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub G', projectIds: ['project-a'], token: 'codehub-token-g', expectedInstance: 'https://open.codehub.example', connectionId: gConnection.connectionId, operationId: 'codehub-switch-instance', expectedRevision: 1 } as EnterpriseCommand), /connection-instance-changed/)
    a.equal(host.requests.length, before)
  }, 'error')
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const updated = await host.call({ action: 'connection.connect-once', provider: 'codehub', name: 'CodeHub G', projectIds: ['project-a'], token: 'codehub-token-g', expectedInstance: 'https://g.codehub.example/api/v4', connectionId: gConnection.connectionId, operationId: 'codehub-g-update', expectedRevision: 1 } as EnterpriseCommand) as { connection: EnterpriseConnection }
    a.equal(updated.connection.revision, 2)
    const activeSlot = (await host.database.query<{ credential_id: string | null }>('SELECT credential_id FROM team_connections WHERE connection_id=$1', [gConnection.connectionId])).rows[0]!.credential_id ?? gConnection.connectionId
    a.equal(host.scm.credentials.get(activeSlot)?.instance, 'https://g.codehub.example/api/v4')
  })
  await host.check(flow, 'repository.resolve', async (a: Assertions) => {
    host.setRepository('g.codehub.example/Example-Org/Sample-Project/example-plugins')
    const resolved = await host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: gConnection.connectionId } as EnterpriseCommand) as { repositoryId: string; instance: string; fullName: string }
    a.equal(resolved.repositoryId, '5001000'); a.equal(resolved.fullName, 'Example-Org/Sample-Project/example-plugins'); a.equal(resolved.instance, 'https://g.codehub.example/api/v4')
  })
  await host.check(flow, 'repository.resolve', async (a: Assertions) => {
    host.setRepository('open.codehub.example/Example-Org/Sample-Project/example-plugins')
    const before = host.requests.length
    await a.rejects(host.call({ action: 'repository.resolve', projectId: 'project-a', connectionId: gConnection.connectionId } as EnterpriseCommand), /不支持项目配置/)
    a.equal(host.requests.length, before)
  }, 'error')
})
type EnterpriseHost = Awaited<ReturnType<typeof setup>>
const peerFailure = async (host: EnterpriseHost, command: Record<string, unknown>): Promise<{ status: number; message: string }> => {
  try { await host.call(command as EnterpriseCommand) } catch (error) { return { status: (error as { status?: number }).status ?? 0, message: error instanceof Error ? error.message : String(error) } }
  throw new Error('expected the command to fail')
}
flowTest('malformed peer current-source and source payloads are rejected explicitly instead of being forwarded to clients', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => { connection = await host.connect(); a.equal(connection.revision, 1) })
  const sourceRef: SourceRef = { provider: 'github', instance: host.github.apiBase, repositoryId: '123', kind: 'issue', number: 7 }
  const current = { action: 'source.current', projectId: 'project-a', connectionId: connection.connectionId, sourceRef } as EnterpriseCommand
  const list = { action: 'source.list', projectId: 'project-a', connectionId: connection.connectionId, repositoryId: '123', page: 1 } as EnterpriseCommand
  const asRow = (reply: unknown) => reply as Record<string, unknown>
  const distort = (action: string, hook: (reply: Record<string, unknown>) => unknown) =>
    host.distortPeerReplies((peerAction, reply) => peerAction === action ? hook(asRow(reply)) : reply)
  await host.check(flow, 'source.current', async (a: Assertions) => {
    distort('scm.source.get', reply => ({ ...reply, sourceRef: { ...asRow(reply.sourceRef), number: 999 } }))
    await a.rejects(host.call(current), /connection-current-source-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.current', async (a: Assertions) => {
    distort('scm.source.get', reply => ({ sourceRef: reply.sourceRef, externalVersion: reply.externalVersion, checkedAt: reply.checkedAt }))
    await a.rejects(host.call(current), /connection-current-source-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.current', async (a: Assertions) => {
    distort('scm.source.get', reply => ({ ...reply, evidence: { ...asRow(reply.evidence), state: 'merged' } }))
    await a.rejects(host.call(current), /connection-current-source-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.current', async (a: Assertions) => {
    distort('scm.source.get', reply => ({ ...reply, sourceRef: { ...asRow(reply.sourceRef), extra: 1 } }))
    await a.rejects(host.call(current), /connection-current-source-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.list', async (a: Assertions) => {
    distort('scm.sources.list', reply => ({ ...reply, items: (reply.items as Record<string, unknown>[]).map(item => ({ ...item, evidence: { ...asRow(item.evidence), state: 'merged' } })) }))
    await a.rejects(host.call(list), /connection-source-list-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.list', async (a: Assertions) => {
    distort('scm.sources.list', reply => ({ ...reply, items: (reply.items as Record<string, unknown>[]).map(item => ({ ...item, sourceRef: { ...asRow(item.sourceRef), repositoryId: '999' } })) }))
    await a.rejects(host.call(list), /connection-source-list-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.list', async (a: Assertions) => {
    distort('scm.sources.list', reply => ({ ...reply, nextPage: 0 }))
    await a.rejects(host.call(list), /connection-source-list-response-invalid/)
  }, 'error')
  await host.check(flow, 'source.list', async (a: Assertions) => {
    distort('scm.sources.list', () => ({ items: {} }))
    await a.rejects(host.call(list), /connection-source-list-response-invalid/)
  }, 'error')
  host.distortPeerReplies(undefined)
  await host.check(flow, 'source.current', async (a: Assertions) => { a.equal(checkedCurrentSource(await host.call(current)).evidence.text, 'Saved evidence') })
  await host.check(flow, 'source.list', async (a: Assertions) => { a.equal((await host.call(list) as Page<SourceSummary>).items.length, 1) })
})
flowTest('structurally corrupt legacy ciphertext fails reads closed, records credential-corrupt on check, and connect-once still overwrites custody without a stuck pending receipt', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const legacyId = randomUUID(), corruptCiphertext = 'legacy-corrupt'
  await host.database.query('INSERT INTO team_connections(connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12)', [legacyId, 'team-a', 'github', 'Team authorization', JSON.stringify(['project-a']), 'author', new Date().toISOString(), host.github.apiBase, '44', 'remote-user', 1, corruptCiphertext])
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const checked = await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'failed'); a.equal(checked.lastCheck?.code, 'github-credential-corrupt')
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.ciphertext, corruptCiphertext)
    a.equal((await host.database.query('SELECT operation_id FROM team_connection_operations')).rows.length, 0)
  })
  await host.check(flow, 'source.current', async (a: Assertions) => {
    const rejected = await peerFailure(host, { action: 'source.current', projectId: 'project-a', connectionId: legacyId, sourceRef: { ...sourceRefOf(host), number: 7 } })
    a.equal(rejected.status, 503); a.equal(rejected.message, 'github-credential-corrupt')
  }, 'error')
  let healthyId = ''
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const healthy = await host.call({ action: 'connection.connect-once', name: 'Healthy backup', token: 'private-test-token', operationId: 'healthy-sibling', expectedRevision: 0 } as EnterpriseCommand) as { connection: EnterpriseConnection }
    healthyId = healthy.connection.connectionId
    a.ok(healthyId)
  })
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    const listed = await host.call({ action: 'connection.list' }) as { connections: EnterpriseConnection[] }
    a.deepEqual(listed.connections.map(item => item.connectionId).sort(), [legacyId, healthyId].sort(), '坏存量行不阻断同团队连接列表读取')
  })
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    const removed = await host.call({ action: 'connection.disconnect-once', connectionId: healthyId, operationId: 'cleanup-healthy-sibling', expectedRevision: 1 } as EnterpriseCommand) as { disconnected: boolean }
    a.equal(removed.disconnected, true)
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const receipt = await host.call({ action: 'connection.connect-once', token: 'private-test-token', connectionId: legacyId, operationId: 'corrupt-legacy-update', expectedRevision: 1 } as EnterpriseCommand) as { state: string; connection: EnterpriseConnection }
    a.equal(receipt.state, 'committed'); a.equal(receipt.connection.revision, 2)
    const settled = await host.call({ action: 'connection.operation.get', operationId: 'corrupt-legacy-update' } as EnterpriseCommand) as { state: string }
    a.equal(settled.state, 'committed')
    const row = (await host.database.query<{ ciphertext: string | null; credential_id: string | null }>('SELECT ciphertext, credential_id FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.ciphertext, null)
    a.ok(row.credential_id && row.credential_id !== legacyId, '更新使用独立版本化凭据槽位')
    a.equal(host.scm.credentials.get(row.credential_id!)?.provider, 'github')
    a.equal(host.scm.credentials.size, 1, '旧槽位已随 outbox 清理，无孤儿密文')
    a.equal((await host.database.query<{ state: string }>('SELECT receipt->>\'state\' AS state FROM team_connection_operations')).rows.every(item => item.state === 'committed'), true)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const checked = await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 2 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'passed')
    const current = checkedCurrentSource(await host.call({ action: 'source.current', projectId: 'project-a', connectionId: legacyId, sourceRef: sourceRefOf(host) } as EnterpriseCommand))
    a.equal(current.evidence.text, 'Saved evidence')
  })
})
function sourceRefOf(host: EnterpriseHost): SourceRef { return { provider: 'github', instance: host.github.apiBase, repositoryId: '123', kind: 'issue', number: 7 } }
flowTest('a non-deterministic adopt failure keeps legacy state untouched and surfaces the peer error verbatim', { category: 'business', timeout: 30000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  const legacyId = randomUUID(), legacyCiphertext = host.scm.encrypt('github', 'private-test-token')
  await host.database.query('INSERT INTO team_connections(connection_id,team_id,provider,name,project_ids,maintained_by,updated_at,instance,account_id,login,revision,ciphertext) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12)', [legacyId, 'team-a', 'github', 'Team authorization', JSON.stringify(['project-a']), 'author', new Date().toISOString(), host.github.apiBase, '44', 'remote-user', 1, legacyCiphertext])
  await host.check(flow, 'connection.list', async (a: Assertions) => {
    host.failPeerAction('scm.credential.adopt', Object.assign(new Error('connection-system-unavailable'), { status: 503 }))
    const listed = await host.call({ action: 'connection.list' }) as { connections: EnterpriseConnection[] }
    a.equal(listed.connections.length, 1)
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.ciphertext, legacyCiphertext)
    a.equal(host.scm.credentials.size, 0)
    a.equal((await host.database.query('SELECT operation_id FROM team_connection_operations')).rows.length, 0)
  })
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const rejected = await peerFailure(host, { action: 'connection.check', connectionId: legacyId, expectedRevision: 1 })
    a.equal(rejected.status, 503); a.equal(rejected.message, 'connection-system-unavailable')
    const row = (await host.database.query<{ last_check: unknown; ciphertext: string | null }>('SELECT last_check, ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.last_check, null)
    a.equal(row.ciphertext, legacyCiphertext)
  }, 'error')
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    host.failPeerAction('scm.credential.adopt')
    const checked = await host.call({ action: 'connection.check', connectionId: legacyId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(checked.lastCheck?.outcome, 'passed')
    const row = (await host.database.query<{ ciphertext: string | null }>('SELECT ciphertext FROM team_connections WHERE connection_id=$1', [legacyId])).rows[0]
    a.equal(row.ciphertext, null)
    a.equal(host.scm.credentials.get(legacyId)?.ciphertext, legacyCiphertext)
  })
})

flowTest('disconnect replay, missing-row receipt, stale instance disconnect, and versioned credential outbox survive local commit and cleanup failures', { category: 'business', timeout: 60000 }, async (flow, t) => {
  const host = await setup(); t.after(() => host.close())
  let connection!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    connection = await host.connect(connection)
    a.equal(connection.revision, 1)
  })

  const originalSlot = (await host.database.query<{ credential_id: string | null }>('SELECT credential_id FROM team_connections WHERE connection_id=$1', [connection.connectionId])).rows[0]!.credential_id ?? connection.connectionId
  const originalCiphertext = host.scm.credentials.get(originalSlot)!.ciphertext
  const updateCmd = { action: 'connection.connect-once', connectionId: connection.connectionId, name: 'Updated name', token: 'private-test-token', operationId: 'update-commit-fail', expectedRevision: 1 } as EnterpriseCommand
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    host.failTransactionCommitAt(2)
    await a.rejects(host.call(updateCmd), /simulated commit failure/)
    a.equal(host.scm.credentials.get(originalSlot)?.ciphertext, originalCiphertext, '本地提交失败不得覆盖线上正在使用的旧 PAT 槽位')
  }, 'error')
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const stillAlive = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 1 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(stillAlive.lastCheck?.outcome, 'passed', '旧连接凭据在更新提交失败后依然完全可用')
  })
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const updated = await host.call(updateCmd) as { state: string; connection: EnterpriseConnection }
    a.equal(updated.state, 'committed'); a.equal(updated.connection.revision, 2)
    connection = updated.connection
    a.equal(host.scm.credentials.has(originalSlot), false, '重放提交成功后旧槽位已由 outbox 清理')
    a.equal(host.scm.credentials.size, 1, '最终仅保留新槽位，无孤儿密文')
  })

  const disconnectCmd = { action: 'connection.disconnect-once', connectionId: connection.connectionId, operationId: 'disconnect-commit-fail', expectedRevision: 2 } as EnterpriseCommand
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    host.failTransactionCommitAt(2)
    await a.rejects(host.call(disconnectCmd), /simulated commit failure/)
    a.equal(host.scm.credentials.size, 1, '本地提交失败时绝对不提前删除托管 PAT')
  }, 'error')
  await host.check(flow, 'connection.check', async (a: Assertions) => {
    const stillAlive = await host.call({ action: 'connection.check', connectionId: connection.connectionId, expectedRevision: 2 } as EnterpriseCommand) as EnterpriseConnection
    a.equal(stillAlive.lastCheck?.outcome, 'passed', '断开提交失败后连接与 PAT 依然完全可用')
  })
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    host.failPeerAction('scm.credential.delete', Object.assign(new Error('transient-peer-outage'), { status: 503 }))
    const disconnected = await host.call(disconnectCmd) as { state: string; disconnected: boolean }
    a.equal(disconnected.state, 'committed'); a.equal(disconnected.disconnected, true)
    const cleanups = (await host.database.query<{ attempts: number; last_error: string }>('SELECT attempts, last_error FROM team_credential_cleanups')).rows
    a.equal(cleanups.length, 1); a.equal(cleanups[0]!.attempts, 1); a.match(cleanups[0]!.last_error, /transient-peer-outage/)
    host.failPeerAction('scm.credential.delete')
  })

  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    const replayed = await host.call(disconnectCmd) as { state: string; disconnected: boolean }
    a.equal(replayed.state, 'committed'); a.equal(replayed.disconnected, true)
    a.equal(host.scm.credentials.size, 0, '恢复后 outbox 已排空，托管凭据彻底删除')
    a.equal((await host.database.query('SELECT credential_id FROM team_credential_cleanups')).rows.length, 0)
  })
  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    await a.rejects(host.call({ ...disconnectCmd, expectedRevision: 99 } as EnterpriseCommand), /connection-operation-conflict/)
  }, 'error')

  await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
    await a.rejects(host.call({ action: 'connection.disconnect-once', connectionId: connection.connectionId, operationId: 'disconnect-already-gone', expectedRevision: 2 } as EnterpriseCommand), /connection-not-found/)
  }, 'error')
  await host.check(flow, 'connection.operation.get', async (a: Assertions) => {
    const settled = await host.call({ action: 'connection.operation.get', operationId: 'disconnect-already-gone' } as EnterpriseCommand) as { state: string; code: string }
    a.equal(settled.state, 'rejected'); a.equal(settled.code, 'connection-not-found')
  })

  let stale!: EnterpriseConnection
  await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
    const created = await host.call({ action: 'connection.connect-once', token: 'private-test-token', operationId: 'stale-github-create', name: 'Stale GitHub', expectedRevision: 0 } as EnterpriseCommand) as { connection: EnterpriseConnection }
    stale = created.connection
    a.equal(stale.revision, 1)
  })
  const originalBase = host.github.apiBase
  host.setInstance(`${originalBase}/moved`)
  try {
    await host.check(flow, 'connection.connect-once', async (a: Assertions) => {
      await a.rejects(host.call({ action: 'connection.connect-once', connectionId: stale.connectionId, name: 'Stale GitHub', token: 'private-test-token', operationId: 'stale-github-update', expectedRevision: 1 } as EnterpriseCommand), /connection-instance-changed/)
    }, 'error')
    await host.check(flow, 'connection.disconnect-once', async (a: Assertions) => {
      const removed = await host.call({ action: 'connection.disconnect-once', connectionId: stale.connectionId, operationId: 'stale-github-disconnect', expectedRevision: 1 } as EnterpriseCommand) as { state: string; disconnected: boolean }
      a.equal(removed.state, 'committed'); a.equal(removed.disconnected, true)
      a.equal(host.scm.credentials.size, 0, '旧实例连接断开后托管密文同步清理')
    })
  } finally {
    host.setInstance(originalBase)
  }
})
caseTest('enterprise artifacts declare independent database, bounded peer actions, peer credential custody and UI regions', { category: 'unit', reason: 'Builds both production artifacts and checks declared contracts, independent of a user business transaction.', timeout: 120000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'enterprise-pack-'))
  try { const client = await packEnterpriseConnections(declaredVersions.components['enterprise-connections'], join(directory, 'client.json')); await packEnterpriseConnectionsService(declaredVersions.components['enterprise-connections-server'], join(directory, 'server.json')); const bytes = await readFile(join(directory, 'server.json')); const service = checkedServerRelease(describePlugin(bytes, { artifact: 'server.json', publisher: 'test' }), bytes, checkedPluginSchema); checkpoint.equal(client.manifest.uiApi, '9'); checkpoint.equal(service.github, undefined); checkpoint.equal(service.dependencies?.some(item => item.componentId === 'scm-platform-server' && (item.actions ?? []).includes('scm.credential.store') && (item.actions ?? []).includes('scm.credential.adopt') && (item.actions ?? []).includes('scm.credential.delete')), true); checkpoint.equal(service.database?.schema, 'enterprise_connections'); checkpoint.equal(service.peerActions?.includes('connection.connect'), false); checkpoint.equal(client.manifest.contributions?.some(c => c.target === 'project.source-picker'), true); checkpoint.equal(client.files['business.js'].includes('invoke-bound'), true) } finally { await rm(directory, { recursive: true, force: true }) }
})
