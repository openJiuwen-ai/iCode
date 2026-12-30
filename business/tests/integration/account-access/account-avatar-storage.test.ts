// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { mkdtemp, rm, mkdir, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowTest, caseTest, checkpoint, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { Pool } from 'pg'
import { testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { telemetryReceiver } from '../../../../engineering/testing/telemetry-receiver.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { BusinessSession, UserAvatar } from '../../../../business/foundation/account-access/src/contract.js'

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
flowTest('account avatars use unified storage tickets with owner validation shared references and restart recovery', { category: 'business' }, async flow => {
  await resetPluginStores()
  const root = await mkdtemp(join(tmpdir(), 'teams-avatars-')), receiver = await telemetryReceiver()
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const options = { dataDir: root, token: 'management', callToken: 'calls', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: receiver.url }
  let app = await createBusinessHost(options)
  const call = <T>(path: string, input: unknown, accessToken?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) }; traceHeaders(headers)
    return requestJson<T>(app.url + path, { method: 'POST', headers, body: JSON.stringify(input) })
  }
  const command = <T>(session: BusinessSession, input: Record<string, unknown>) => call<T>('/business/account-access-server/call', { input }, session.accessToken)
  const upload = (session: BusinessSession, data: Buffer) => command<{ avatar: UserAvatar }>(session, { action: 'avatar-upload', bytesBase64: data.toString('base64'), contentType: 'image/png' })
  const observed = <T>(body: (assert: Assertions) => Promise<T>) => observedOperation(flow, () => receiver.records, { name: 'accounts.avatar-set', componentId: 'account-access-server', terminal: 'ok', parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'business.request', componentId: 'account-access-server' }, { name: 'service.business.call', componentId: 'account-access-server' }] }, body)
  try {
    await mkdir(join(root, 'bootstrap'))
    const artifact = await packAccountService('1.0.0', join(root, 'bootstrap', 'account.json'))
    const payload = Buffer.from(JSON.stringify({ ...artifact, sourceKind: 'teams', runtimePlatform: `${process.platform}-${process.arch}` }))
    const release = describePlugin(payload, { artifact: 'account.json', publisher: 'icode-teams-official' })
    const [owner, sharer] = await flow.precondition('install the real server-v3 account plugin and register two owners', async (assert: Assertions) => {
      assert.equal(artifact.hostApi, 'server-v3')
      assert.equal('blobs' in artifact, false)
      await call('/components/apply', { release, artifact: payload.toString('base64') }, 'management')
      const register = (username: string) => call<BusinessSession>('/business/account-access-server/call', { input: { action: 'register', username, password: 'secret-password-1' } })
      const users = await Promise.all([register('avatar-owner'), register('avatar-sharer')])
      assert.ok(users.every(user => user.accessToken))
      return users
    })
    await observed(async (assert: Assertions) => { const saved = await upload(owner!, bytes); assert.equal(saved.avatar.digest, digest(bytes)); assert.equal(saved.avatar.size, bytes.length) })
    await observed(async (assert: Assertions) => { const saved = await upload(sharer!, bytes); assert.equal(saved.avatar.digest, digest(bytes)); assert.equal((await readdir(join(root, 'objects'))).length, 1, 'identical avatar bytes share one object') })
    const replacement = Buffer.concat([bytes.subarray(0, 8), Buffer.alloc(16, 3)])
    await observed(async (assert: Assertions) => {
      const saved = await upload(owner!, replacement)
      assert.equal(saved.avatar.digest, digest(replacement))
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      const image = await command<{ bytesBase64: string }>(sharer!, { action: 'avatar-image' })
      assert.equal(image.bytesBase64, bytes.toString('base64'), 'replacing one owner preserves the other owner reference')
    })
    await observed(async (assert: Assertions) => {
      const saved = await upload(sharer!, replacement)
      assert.equal(saved.avatar.digest, digest(replacement))
      assert.equal((await readdir(join(root, 'objects'))).length, 2, 'replacing the final old reference updates PG without calling objectStorage.delete')
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(command(owner!, { action: 'avatar-upload', bytesBase64: bytes.toString('base64'), contentType: 'image/jpeg' }), /does not match/)
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(command(owner!, { action: 'avatar-release', digest: digest(replacement) }), /unsupported account command/)
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(command({ ...owner!, accessToken: 'X'.repeat(43) }, { action: 'avatar-upload', bytesBase64: bytes.toString('base64'), contentType: 'image/png' }), /invalid business session/)
      assert.equal((await readdir(join(root, 'objects'))).length, 2, 'invalid sessions write no objects')
    })
    await observed(async (assert: Assertions) => {
      const maximum = Buffer.concat([bytes.subarray(0, 8), Buffer.alloc(2097152 - 8, 7)])
      const saved = await upload(owner!, maximum)
      assert.equal(saved.avatar.size, 2097152, 'the generic authenticated route carries the full supported image size')
      assert.equal(saved.avatar.digest, digest(maximum))
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      const image = await command<{ digest: string }>(sharer!, { action: 'avatar-image', accessToken: owner!.accessToken })
      assert.equal(image.digest, digest(replacement), 'a forged body token cannot override the authenticated owner')
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(call('/components/account-access-server/avatar', { action: 'avatar-image', accessToken: owner!.accessToken }, 'management'), /not found/, 'the removed business-specific Host route is unavailable')
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(call('/components/account-access-server/call', { input: { action: 'avatar-image', accessToken: owner!.accessToken } }, 'calls'), /business identity is required/, 'the legacy trusted call cannot substitute a body token for a business principal')
    })
    await observedOperation(flow, () => receiver.records, { name: 'accounts.avatar-set', componentId: 'account-access-server', terminal: 'error', parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'business.request', componentId: 'account-access-server' }, { name: 'service.business.call', componentId: 'account-access-server' }] }, async (assert: Assertions) => {
      const before = (await admin.query('SELECT avatar FROM account_access.users WHERE id = $1', [owner!.userId])).rows[0].avatar
      const objects = (await readdir(join(root, 'objects'))).sort()
      await admin.query(`CREATE FUNCTION account_access.reject_avatar() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected avatar write failure'; END $$`)
      await admin.query('CREATE TRIGGER reject_avatar BEFORE UPDATE OF avatar ON account_access.users FOR EACH ROW EXECUTE FUNCTION account_access.reject_avatar()')
      try {
        const failedImage = Buffer.concat([bytes.subarray(0, 8), Buffer.alloc(24, 9)])
        await assert.rejects(upload(owner!, failedImage), /injected avatar write failure/)
        assert.deepEqual((await admin.query('SELECT avatar FROM account_access.users WHERE id = $1', [owner!.userId])).rows[0].avatar, before, 'failed PG commits retain the previous durable reference')
        assert.equal((await readdir(join(root, 'objects'))).length, objects.length + 1, 'failed commits retain unreferenced objects for bucket lifecycle without calling objectStorage.delete')
      } finally {
        await admin.query('DROP TRIGGER reject_avatar ON account_access.users')
        await admin.query('DROP FUNCTION account_access.reject_avatar()')
      }
    })
    await Promise.all([
      observed(async (assert: Assertions) => { assert.equal((await upload(owner!, bytes)).avatar.digest, digest(bytes)) }),
      observed(async (assert: Assertions) => { assert.equal((await upload(owner!, replacement)).avatar.digest, digest(replacement)) }),
    ])
    await app.close(); app = await createBusinessHost(options)
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      const image = await command<{ digest: string; bytesBase64: string }>(owner!, { action: 'avatar-image' })
      assert.equal(digest(Buffer.from(image.bytesBase64, 'base64')), image.digest, 'the committed reference resolves after a real host restart')
    })
    await observedOperation(flow, () => receiver.records, { name: 'service.http.request', componentId: 'teams-business-host', terminal: 'error' }, async (assert: Assertions) => {
      const headers = { authorization: 'Bearer management' }; traceHeaders(headers)
      await assert.rejects(requestJson(app.url + `/components/account-access-server/blobs/sha256/${digest(bytes)}`, { headers }), /not found/)
    })
  } finally { await app.close(); await receiver.close(); await admin.end(); await rm(root, { recursive: true, force: true }) }
})


caseTest('explicit OBS credential failures reject admission without creating local avatar objects', { category: 'unit', reason: 'Actual Host admission checks the packed consumer declaration against explicit deployment configuration; no cloud credentials or fallback backend.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'avatar-obs-admission-'))
  const app = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', pg: testPgOptions(), objectStorage: {
    schemaVersion: 1, stores: { files: { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'plugins/', credentials: { type: 'ak-sk-file', file: join(root, 'missing-key.json') } } },
    bindings: { 'account-access-server': { store: 'files', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 2097152, maxAccessTtlSeconds: 60 } },
  } })
  try {
    const artifact = await packAccountService('1.0.0', join(root, 'account.json'))
    const bytes = Buffer.from(JSON.stringify(artifact))
    const release = describePlugin(bytes, { artifact: 'account.json', publisher: 'test' })
    await checkpoint.rejects(requestJson(app.url + '/components/apply', { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) }), /OBS AK\/SK file could not be read/)
    await checkpoint.rejects(stat(join(root, 'objects')), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT')
    const health = await requestJson<{ ok: boolean }>(app.url + '/health')
    checkpoint.equal(health.ok, true, 'failed candidate admission leaves the Host available')
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('account login records the credential decision without exposing credentials', {
  category: 'business', feature: { id: 'account-login', actor: 'user', trigger: 'interactive' },
}, async flow => {
  await resetPluginStores()
  const root = await mkdtemp(join(tmpdir(), 'teams-login-'))
  const records: TelemetryRecord[] = []
  const options = { dataDir: root, token: 'management', callToken: 'calls', authorizerComponentId: 'account-access-server', pg: testPgOptions(), recordTelemetry: (record: TelemetryRecord) => { records.push(record) } }
  const app = await createBusinessHost(options)
  const call = <T>(path: string, input: unknown, accessToken?: string) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) }; traceHeaders(headers)
    return requestJson<T>(app.url + path, { method: 'POST', headers, body: JSON.stringify(input) })
  }
  try {
    await mkdir(join(root, 'bootstrap'))
    const artifact = await packAccountService('1.0.0', join(root, 'bootstrap', 'account.json'))
    const payload = Buffer.from(JSON.stringify({ ...artifact, sourceKind: 'teams', runtimePlatform: `${process.platform}-${process.arch}` }))
    const release = describePlugin(payload, { artifact: 'account.json', publisher: 'icode-teams-official' })
    const auth = (action: string, password: string) => call<BusinessSession>('/business/account-access-server/call',
      { input: { action, username: 'login-owner', password } })
    await flow.precondition('install account service and register a local account', async (check: Assertions) => {
      await call('/components/apply', { release, artifact: payload.toString('base64') }, 'management')
      check.ok((await auth('register', 'secret-password-1')).accessToken)
    })
    for (const terminal of ['ok', 'error'] as const) {
      await observedOperation(flow, () => records, {
        name: 'accounts.login', componentId: 'account-access-server', terminal,
        parentOperations: [{ name: 'service.http.request', componentId: 'teams-business-host' }, { name: 'business.request', componentId: 'account-access-server' }, { name: 'service.business.call', componentId: 'account-access-server' }],
      }, async (check: Assertions) => {
        const offset = records.length
        if (terminal === 'ok') check.ok((await auth('login', 'secret-password-1')).accessToken)
        else await check.rejects(auth('login', 'wrong-password-1'))
        const login = records.slice(offset)
        const span = login.find(record => record.kind === 'span' && record.name === 'accounts.login')
        check.ok(span)
        check.equal(span.status, terminal)
        check.ok(login.some(record => record.kind === 'event' && record.traceId === span.traceId && record.parentSpanId === span.spanId
          && record.name === (terminal === 'ok' ? 'operation.completed' : 'operation.failed')))
        check.doesNotMatch(JSON.stringify(records), /secret-password-1|wrong-password-1/)
      })
    }
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})
