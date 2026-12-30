// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { setImmediate } from 'node:timers/promises'
import { createServer } from 'node:http'
import { Pool, type PoolClient } from 'pg'
import { testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { createAvatarCommands, createAvatarQueue } from '../../../foundation/account-access/src/service/avatar-commands.js'
import { PluginDatabaseGateway, defaultPluginDatabaseLimits } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { ServerBundleHost } from '../../../../framework/service/business-host/src/host/host.js'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import type { StorageProvider } from '../../../../framework/service/business-host/src/object-storage/contracts.js'
import type { BusinessSession } from '../../../foundation/account-access/src/contract.js'

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
caseTest('slow avatar storage leaves login responsive and the real account Worker usable after upstream failure', { category: 'unit', reason: 'Actual bundled account Worker and storage session use a controlled HTTP endpoint to verify writer isolation and subsequent recovery after explicit upstream failure.', timeout: 15000 }, async () => {
  await resetPluginStores()
  const root = await mkdtemp(join(tmpdir(), 'account-storage-timeout-'))
  const admin = new Pool({ connectionString: testPgOptions().url, max: 2 })
  const databases = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, testPgOptions().url)
  let stall = true, entered!: () => void, failDownload!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const server = createServer((request, response) => {
    if (request.method === 'GET' && stall) { failDownload = () => { response.writeHead(503); response.end() }; entered(); return }
    if (request.method === 'GET') { response.writeHead(200, { 'content-type': 'image/png' }); response.end(bytes) }
    else { request.resume(); request.on('end', () => { response.writeHead(200); response.end() }) }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const provider: StorageProvider = {
    ready: async () => {}, stat: async () => ({ found: false }), delete: async () => { throw new Error('account-access-server must never call objectStorage.delete') }, close() {},
    createUploadAccess: async input => ({ key: input.key, url, method: 'PUT', body: { kind: 'raw' }, headers: { 'content-type': input.contentType }, expiresAt: new Date(Date.now() + 30000).toISOString(), successStatuses: [200] }),
    createDownloadAccess: async input => ({ key: input.key, url, method: 'GET', headers: {}, expiresAt: new Date(Date.now() + 30000).toISOString(), successStatuses: [200] }),
  }
  const { context, records } = observedTestContext('account-avatar-timeout')
  const gateway = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { files: { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'plugins/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' } } }, bindings: { 'account-access-server': { store: 'files', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 2097152, maxAccessTtlSeconds: 60 } } }, undefined, () => provider)
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, undefined, undefined, undefined, undefined, databases, gateway)
  try {
    const artifact = await packAccountService('1.0.0', join(root, 'account.json'))
    const payload = Buffer.from(JSON.stringify(artifact))
    await host.apply(describePlugin(payload, { artifact: 'account.json', publisher: 'test' }), payload)
    const register = (username: string) => host.call('account-access-server', { action: 'register', username, password: 'password-1234' }) as Promise<BusinessSession>
    const session = await register('first-owner')
    const upload = () => host.callBusiness('account-access-server', 'account-access-server', { action: 'avatar-upload', bytesBase64: bytes.toString('base64'), contentType: 'image/png' }, session.accessToken)
    const failed = checkpoint.rejects(upload(), /avatar download failed/)
    await waiting
    let guard!: ReturnType<typeof setTimeout>
    const other = await Promise.race([register('second-owner'), new Promise<never>((_resolve, reject) => guard = setTimeout(() => reject(new Error('login blocked by avatar storage')), 1000))]).finally(() => clearTimeout(guard))
    checkpoint.ok(other.accessToken, 'account state writer remains available during remote I/O')
    failDownload()
    await failed
    checkpoint.equal(host.businessStatus().find(item => item.id === 'account-access-server')?.ready, true)
    stall = false
    checkpoint.equal((await upload() as { ok: boolean }).ok, true)
    checkpoint.ok((await register('third-owner')).accessToken)
    checkpoint.ok(records.some(record => record.kind === 'span' && record.name === 'accounts.avatar-set' && record.status === 'error'))
  } finally { await host.close(); await gateway.close(); await databases.close(); await admin.end(); await context.fiber.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})

caseTest('avatar quota counts persistent unique references and releases only a final replaced reference', { category: 'unit', reason: 'Pure business quota boundary covers shared content, exact capacity and restart-equivalent committed input without rewriting framework storage policy.' }, async () => {
  const { checkAvatarQuota } = await import('../../../foundation/account-access/src/service/avatar-storage.js')
  const avatar = (index: number) => ({ digest: index.toString(16).padStart(64, '0'), size: 2097152, contentType: 'image/png', updatedAt: '2026-10-19T00:00:00.000Z' })
  const users = Array.from({ length: 32 }, (_, index) => ({ id: String(index), avatar: avatar(index) }))
  checkpoint.throws(() => checkAvatarQuota([...users, { id: 'next', avatar: avatar(0) }], 'next', avatar(33)), (error: unknown) => (error as { status?: number }).status === 413)
  checkpoint.doesNotThrow(() => checkAvatarQuota(users, '0', avatar(33)), 'replacing the final old reference preserves the exact 64 MiB capacity')
  checkpoint.throws(() => checkAvatarQuota([...users, { id: 'sharer', avatar: avatar(0) }], '0', avatar(33)), (error: unknown) => (error as { status?: number }).status === 413)
  checkpoint.doesNotThrow(() => checkAvatarQuota([...users, { id: 'sharer', avatar: avatar(0) }], 'sharer', avatar(1)), 'sharing an existing object consumes no additional quota')
  checkpoint.throws(() => checkAvatarQuota(structuredClone([...users, { id: 'next', avatar: avatar(0) }]), 'next', avatar(33)), (error: unknown) => (error as { status?: number }).status === 413, 'reloading committed state cannot reset quota')
})

caseTest('avatar preflight and queued reads share one virtual deadline and accept a later retry', { category: 'unit', reason: 'Production avatar commands and queue use controlled semantic snapshots under virtual time. Real PostgreSQL cancellation and actual Worker/storage recovery are verified separately.', timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const budgets: number[] = []
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    budgets.push(milliseconds)
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('avatar deadline', 'TimeoutError')), milliseconds)
    return controller.signal
  })
  const signals: AbortSignal[] = []
  let read = 0, slow = true
  const commands = createAvatarCommands({
    storage: {} as import('../../../../framework/shared/plugin-contracts/object-storage.js').PluginObjectStorage,
    queue: createAvatarQueue(),
    snapshot: async signal => {
      signals.push(signal)
      read++
      if (slow) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 4000)
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
      })
      return { users: [{ id: 'owner' }] }
    },
    save: async () => { throw new Error('image read must not write') },
  })
  const pending = commands({ action: 'avatar-image' }, { subject: 'owner' })
  let settled = false
  void pending.then(() => { settled = true }, () => { settled = true })
  const failed = checkpoint.rejects(pending, /avatar deadline/)
  t.mock.timers.tick(4000)
  await setImmediate()
  checkpoint.equal(read, 2)
  checkpoint.equal(signals[0], signals[1], 'preflight and queued reads share the same signal')
  checkpoint.deepEqual(budgets, [6000], 'one total budget, never a fresh budget per phase')
  t.mock.timers.tick(1999)
  await Promise.resolve()
  checkpoint.equal(settled, false)
  t.mock.timers.tick(1)
  await failed
  slow = false
  checkpoint.equal(await commands({ action: 'avatar-image' }, { subject: 'owner' }), null)
})

caseTest('a queued avatar command expires without entering storage and leaves later commands usable', { category: 'unit', reason: 'Production avatar queue and commands use a virtual caller deadline while another operation owns the queue; timing out must not reset the budget or wedge the queue.', timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    checkpoint.equal(milliseconds, 6000)
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('avatar deadline', 'TimeoutError')), milliseconds)
    return controller.signal
  })
  const queue = createAvatarQueue()
  let release!: () => void, entered!: () => void, reads = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const ready = new Promise<void>(resolve => { entered = resolve })
  const blocker = queue(new AbortController().signal, async () => { entered(); await gate })
  await ready
  const commands = createAvatarCommands({
    queue, storage: {} as import('../../../../framework/shared/plugin-contracts/object-storage.js').PluginObjectStorage,
    snapshot: async () => { reads++; return { users: [{ id: 'owner' }] } },
    save: async () => { throw new Error('image read must not write') },
  })
  try {
    const pending = commands({ action: 'avatar-image' }, { subject: 'owner' })
    const rejected = checkpoint.rejects(pending, /time budget/)
    await setImmediate()
    checkpoint.equal(reads, 1, 'only preflight runs while another operation owns the queue')
    t.mock.timers.tick(6000)
    await rejected
    checkpoint.equal(reads, 1, 'a timed-out waiter never enters the next snapshot or storage phase')
    release(); await blocker
    checkpoint.equal(await commands({ action: 'avatar-image' }, { subject: 'owner' }), null)
  } finally { release(); await blocker }
})

caseTest('a blocked avatar database read fails explicitly and the same Worker recovers after release', { category: 'unit', reason: 'Real PostgreSQL lock and statement timeout verify the actual account Worker/database boundary and recovery; the total six-second budget matrix runs with virtual time.', timeout: 20000 }, async () => {
  await resetPluginStores()
  const root = await mkdtemp(join(tmpdir(), 'account-avatar-pg-budget-'))
  const admin = new Pool({ connectionString: testPgOptions().url, max: 5 })
  const databases = new PluginDatabaseGateway(admin, { ...defaultPluginDatabaseLimits, statementTimeoutMs: 300 }, testPgOptions().url)
  const storages = new PluginObjectStorageGateway({ schemaVersion: 1,
    stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'plugins/' } },
    bindings: { 'account-access-server': { store: 'local', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 2097152, maxAccessTtlSeconds: 60 } },
  })
  const { context } = observedTestContext('account-avatar-pg-budget')
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, undefined, undefined, undefined, undefined, databases, storages)
  let gate: PoolClient | undefined
  try {
    const packed = await packAccountService('3.0.0', join(root, 'account.json'))
    const payload = Buffer.from(JSON.stringify(packed))
    await host.apply(describePlugin(payload, { artifact: 'account.json', publisher: 'test' }), payload)
    const owner = await host.call('account-access-server', { action: 'register', username: 'budget-owner', password: 'password-1234' }) as BusinessSession
    const authorizer = Buffer.from(JSON.stringify({ componentId: 'budget-authorizer', featureId: 'budget-authorizer', version: '1.0.0', hostApi: 'server-v2',
      entry: 'server.js', contract: 'contract.js', pluginScope: { layer: 'platform', id: 'budget-authorizer' },
      files: { 'server.js': `export const version='1.0.0'; export default ctx=>ctx.provide('budget-authorizer',{version,health:()=>true,call:()=>null,authorize:()=>({subject:${JSON.stringify(owner.userId)}})})`, 'contract.js': 'export {}' },
    }))
    await host.apply(describePlugin(authorizer, { artifact: 'authorizer.json', publisher: 'test' }), authorizer)
    gate = await admin.connect()
    await gate.query('BEGIN')
    await gate.query('LOCK TABLE account_access.users IN ACCESS EXCLUSIVE MODE')
    const cancelled = checkpoint.rejects(host.callBusiness('budget-authorizer', 'account-access-server', { action: 'avatar-image' }, 'budget-test'), /statement timeout/)
    await cancelled
    await gate.query('ROLLBACK'); gate.release(); gate = undefined
    checkpoint.equal(await host.callBusiness('budget-authorizer', 'account-access-server', { action: 'avatar-image' }, 'budget-test'), null, 'the same Worker reads again after the locks and cancellation are gone')
  } finally {
    if (gate) { try { await gate.query('ROLLBACK') } finally { gate.release() } }
    await host.close(); await storages.close(); await databases.close(); await admin.end(); await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
