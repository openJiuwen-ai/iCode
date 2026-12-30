// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { configureGroupAdministrators, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import { packAgentResourcesService } from '../../../domain/agent-resources/pack.js'
import { publishObjectKey, type PublishManifest, type ResourcePackage, type ResourceUploadTicket, type UploadTicketTransport } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedUploadTicketTransport, putUploadTicket } from '../../../domain/agent-resources/src/client/upload-transport.js'

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const manifestOf = (bundle: ResourcePackage, nonce = randomUUID().replaceAll('-', '')): PublishManifest => {
  const serialized = JSON.stringify(bundle)
  const packageSha = digest(serialized)
  return { definition: bundle.definition, files: bundle.files.map(({ path, sha256, executable }) => ({ path, sha256, ...(executable ? { executable } : {}) })), dependencies: bundle.dependencies, objectKey: publishObjectKey(packageSha, nonce), packageSha256: packageSha, packageBytes: Buffer.byteLength(serialized) }
}

caseTest('real Service identity and roster enforce Agent resource publication, update checks and withdrawal', { category: 'unit', reason: 'Isolated Service host and temporary database verify authorization protocol and immutable storage contracts.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resources-service-host-'))
  const database = `agent_resources_${randomUUID().replaceAll('-', '')}`
  const pg = testPgOptions()
  const admin = new Pool({ connectionString: pg.url, max: 1 })
  await admin.query(`CREATE DATABASE "${database}"`)
  await admin.end()
  const url = new URL(pg.url); url.pathname = `/${database}`
  const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const app = await createBusinessHost({
    dataDir: root,
    token: 'management',
    callToken: 'service',
    publicKey: keys.publicKey,
    authorizerComponentId: 'account-access-server',
    pg: { url: url.href, maxConnections: 2 },
    objectStorage: {
      schemaVersion: 1,
      stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'plugins/' } },
      bindings: {
        'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat', 'delete'], maxUploadBytes: 2 * 1024 * 1024, maxAccessTtlSeconds: 60 },
        'agent-resources-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 268435456, maxAccessTtlSeconds: 300 },
      },
    },
  })
  try {
    const install = async (componentId: string, pack: (version: string, file: string) => Promise<unknown>) => {
      const artifact = join(root, `${componentId}.json`)
      const version = componentId === 'account-access-server' ? '3.1.4' : componentId === 'team-groups-server' ? '2.0.4' : '1.0.0'; await pack(version, artifact)
      const bytes = await readFile(artifact)
      const release = { componentId, version, dependencies: JSON.parse(bytes.toString('utf8')).dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
      const response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer management' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      assert.equal(response.status, 200, await response.text())
    }
    await install('account-access-server', packAccountService)
    await install('team-groups-server', packTeamGroupsService)
    await install('agent-resources-server', packAgentResourcesService)
    const call = async (component: string, input: unknown, token?: string, timeoutMs?: number) => {
      const response = await fetch(`${app.url}/business/${component}/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(timeoutMs === undefined ? {} : { 'x-icode-business-call-timeout-ms': String(timeoutMs) }) }, body: JSON.stringify({ input }) })
      return { status: response.status, body: await response.json() as Record<string, any> }
    }
    const publishToServer = async (id: string, version: string, bundle: ResourcePackage, token: string) => {
      const requested = manifestOf(bundle)
      const ticket = await call('agent-resources-server', { action: 'version.publish.ticket', id, version, manifest: requested }, token)
      assert.equal(ticket.status, 200, JSON.stringify(ticket.body))
      const body = ticket.body as ResourceUploadTicket
      const manifest = body.objectKey === requested.objectKey ? requested : { ...requested, objectKey: body.objectKey }
      let uploadToken: string | undefined
      let directTicket: UploadTicketTransport | undefined
      if ('uploadMode' in body && body.uploadMode === 'direct') {
        uploadToken = body.uploadToken
        directTicket = body.ticket
        await putUploadTicket(checkedUploadTicketTransport(body.ticket), Buffer.from(JSON.stringify(bundle), 'utf8'))
      }
      const published = await call('agent-resources-server', { action: 'version.publish', id, version, manifest, ...(uploadToken !== undefined ? { uploadToken } : {}) }, token, 600_000)
      if (directTicket) {
        await assert.rejects(putUploadTicket(checkedUploadTicketTransport(directTicket), Buffer.from(JSON.stringify(bundle), 'utf8')), /HTTP 40[39]/, 'post-publish direct-ticket replay must be rejected by the storage condition')
      }
      return published
    }
    const register = async (name: string) => {
      const answer = await call('account-access-server', { action: 'register', username: name, password: `${name}-password` })
      assert.equal(answer.status, 200)
      return answer.body as { userId: string; accessToken: string }
    }
    const owner = await register('resources-owner'), member = await register('resources-member'), outsider = await register('resources-outsider')
    await configureGroupAdministrators(app.url, 'management', [owner.userId])
    const group = await call('team-groups-server', { action: 'create', name: 'Resources' }, owner.accessToken)
    assert.equal(group.status, 200)
    assert.equal((await call('team-groups-server', { action: 'add-member', groupId: group.body.id, userId: member.userId }, owner.accessToken)).status, 200)
    const created = await call('agent-resources-server', { action: 'resource.create', owner: { kind: 'group', groupId: group.body.id }, visibility: { kind: 'group', groupId: group.body.id }, name: 'fixture-mcp', category: 'mcp', toolType: null }, owner.accessToken)
    assert.equal(created.status, 200, JSON.stringify(created.body))
    const rejectedBudget = await call('agent-resources-server', { action: 'catalog.list' }, owner.accessToken, 600_000)
    assert.equal(rejectedBudget.status, 400, 'the long timeout is scoped to version.publish')
    const bundle: ResourcePackage = { definition: { category: 'mcp', name: 'fixture-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: '${credential:API_TOKEN}' } } }, files: [], dependencies: [] }
    assert.equal((await call('agent-resources-server', { action: 'version.publish', id: created.body.id, version: '1.0.0', manifest: manifestOf(bundle) }, member.accessToken)).status, 403)
    assert.equal((await publishToServer(created.body.id, '1.0.0', bundle, owner.accessToken)).status, 200)
    assert.equal((await call('agent-resources-server', { action: 'catalog.list' }, outsider.accessToken)).body.length, 0)
    const got = await call('agent-resources-server', { action: 'resource.get', id: created.body.id, version: '1.0.0', contractVersion: 2 }, member.accessToken)
    assert.equal(got.status, 200)
    assert.equal('download' in got.body, false, 'resource.get must not expose bare storage download URLs')
    const streamed = await fetch(`${app.url}/business/agent-resources-server/content`, { method: 'POST', headers: { authorization: `Bearer ${member.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: { id: created.body.id, version: '1.0.0' } }) })
    assert.equal(streamed.status, 200)
    assert.deepEqual(await streamed.json(), bundle)
    const updated = { ...bundle, definition: { ...bundle.definition, description: 'Updated MCP' } }
    assert.equal((await publishToServer(created.body.id, '1.0.1', updated, owner.accessToken)).status, 200)
    const source = { publicationId: created.body.id, recordedVersion: '1.0.0' }
    const checkUpdate = (token: string) => call('agent-resources-server', { action: 'catalog.check-update', ...source }, token)
    const serialized = JSON.stringify(updated)
    assert.deepEqual(await checkUpdate(member.accessToken), {
      status: 200,
      body: {
        state: 'ready', ...source, category: 'mcp', toolType: null, recordedVersionVisible: true,
        candidate: { version: '1.0.1', sha256: digest(serialized), bytes: Buffer.byteLength(serialized), publishedBy: owner.userId },
      },
    }, '团队成员可以从已获取的版本检查到新发布的版本')
    const unavailable = { status: 200, body: { state: 'unavailable', ...source } }
    assert.deepEqual(await checkUpdate(outsider.accessToken), unavailable, '非成员不能通过检查更新得知候选版本或发布者')
    assert.equal((await call('team-groups-server', { action: 'remove-member', groupId: group.body.id, userId: member.userId }, owner.accessToken)).status, 200)
    assert.deepEqual(await checkUpdate(member.accessToken), unavailable, '成员移出团队后，原登录凭据应立即失去检查更新的权限')
    assert.equal((await call('agent-resources-server', { action: 'resource.get', id: created.body.id, version: '1.0.0', contractVersion: 2 }, member.accessToken)).status, 403)
    const deniedStream = await fetch(`${app.url}/business/agent-resources-server/content`, { method: 'POST', headers: { authorization: `Bearer ${member.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ reference: { id: created.body.id, version: '1.0.0' } }) })
    assert.equal(deniedStream.status, 403)
    await deniedStream.body?.cancel()
    assert.equal((await call('agent-resources-server', { action: 'resource.withdraw', id: created.body.id }, owner.accessToken)).status, 200)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
    const cleanup = new Pool({ connectionString: pg.url, max: 1 })
    try { await cleanup.query(`DROP DATABASE "${database}" WITH (FORCE)`) } finally { await cleanup.end() }
  }
})
