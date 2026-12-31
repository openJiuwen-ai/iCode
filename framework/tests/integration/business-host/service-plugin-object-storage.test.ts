// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, createHmac } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { assertTraceSpan } from '../../../../engineering/testing/trace.js'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { PluginObjectStorageGateway } from '../../../service/business-host/src/object-storage/gateway.js'
import { checkedObjectStorageTransferOrigin, objectStorageConfigFromEnvironment, objectStorageTransferOriginFromEnvironment } from '../../../service/business-host/src/object-storage/config.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { checkedObjectStorageConfig } from '../../../shared/plugin-validation/object-storage-config.js'
import type { ObsStoreConfig } from '../../../shared/plugin-contracts/object-storage-deployment.js'
import { FsStorage } from '../../../service/business-host/src/object-storage/fs.js'
import { HuaweiObsStorage } from '../../../service/business-host/src/object-storage/huawei-obs.js'
import { FileStorageCredentials } from '../../../service/business-host/src/object-storage/file-credentials.js'
import { EcsStorageCredentials, readEcsCredential } from '../../../service/business-host/src/object-storage/ecs-credentials.js'
import type { StorageCredential, StorageCredentials, StorageProvider } from '../../../service/business-host/src/object-storage/contracts.js'
import { ObjectStorageError, type CreateDownloadAccess, type CreateUploadAccess, type DownloadAccess, type UploadAccess, type ObjectStorageDeclaration, type StoredObjectStat } from '../../../shared/plugin-contracts/object-storage.js'
import { checkedObjectKey, checkedObjectStorageDeclaration, checkObjectStorageHostDeclaration } from '../../../shared/plugin-validation/object-storage.js'
import { artifact, cleanup, config, declaration, FakeProvider, harness, verifyConditionalAccess } from './service-plugin-object-storage-fixture.js'

caseTest('storage credentials select one explicit source and reject mixed fields or unsafe file paths', { category: 'unit', reason: 'Deployment credential discriminator must reject ambiguity before Host admission.' }, () => {
  const valid = config()
  valid.stores.files.credentials = { type: 'ak-sk-file', file: '/private/obs.json' }
  checkpoint.deepEqual(checkedObjectStorageConfig(valid), valid)
  checkpoint.throws(() => checkedObjectStorageConfig({ ...valid, bindings: {
    'storage-a': { ...valid.bindings['storage-a'], uploadTargets: [{ store: 'files', alias: 'legacy' }] },
  } }), error => error instanceof ObjectStorageError && error.code === 'INVALID_ARGUMENT')
  for (const file of ['C:\\Users\\runner\\AppData\\Local\\Temp\\OBS-~1\\obs.json', 'D:/keys/obs.json',
    'C:\\Program Files\\keys\\obs.json', 'C:\\Users\\张三\\Desktop\\obs-keys.json', '/home/ops/OBS Keys/obs.json', 'C:/keys\\obs.json']) {
    const configured = { ...valid, stores: { files: { ...valid.stores.files, credentials: { type: 'ak-sk-file' as const, file } } } }
    checkpoint.deepEqual(checkedObjectStorageConfig(configured), configured)
  }
  for (const credentials of [
    { type: 'ak-sk-file' }, { type: 'ak-sk-file', file: 'relative.json' },
    { type: 'ak-sk-file', file: '/private/../obs.json' }, { type: 'ak-sk-file', file: '/private/obs.json', metadataApi: 'openstack' },
    { type: 'ak-sk-file', file: '/private/obs.json:rw' }, { type: 'ak-sk-file', file: '/private//obs.json' },
    { type: 'ak-sk-file', file: '/private/obs.json/' }, { type: 'ak-sk-file', file: 'C:keys\\obs.json' },
    { type: 'ecs-agency', metadataApi: 'openstack', file: '/private/obs.json' },
    { type: 'ak-sk-file', file: '/private/obs.json', accessKey: 'inline-key' }, { type: 'unknown' },
  ]) checkpoint.throws(() => checkedObjectStorageConfig({ ...valid, stores: { files: { ...valid.stores.files, credentials } } }))
})

caseTest('AK/SK files reject missing, public, linked, malformed and oversized secrets without retaining stale credentials', { category: 'unit', reason: 'Exercises bounded real filesystem reads, sanitization and source selection; no cloud or installed services.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-storage-key-')), file = join(root, 'obs.json')
  const credentials = new FileStorageCredentials(file), signal = AbortSignal.timeout(5000)
  const rejected = (error: unknown) => error instanceof ObjectStorageError && error.code === 'CREDENTIAL_UNAVAILABLE' && !error.message.includes('fixture-secret')
  try {
    await checkpoint.rejects(credentials.get(60, signal), rejected)
    await writeFile(file, JSON.stringify({ accessKey: 'fixture-access', secretKey: 'fixture-secret' }), { mode: 0o600 })
    checkpoint.deepEqual(await credentials.get(60, signal), { accessKey: 'fixture-access', secretKey: 'fixture-secret', expiresAt: Infinity })
    for (const body of ['{fixture-secret', '{}', 'null', '[]', JSON.stringify({ accessKey: 'a', secretKey: 'fixture-secret', securityToken: 'unexpected' }),
      JSON.stringify({ accessKey: 'a', secretKey: 'bad\nkey' }), JSON.stringify({ accessKey: 'a', secretKey: '' }), ' '.repeat(8193)]) {
      await writeFile(file, body)
      await checkpoint.rejects(credentials.get(60, signal), rejected)
    }
    await writeFile(file, JSON.stringify({ accessKey: 'new-access', secretKey: 'new-secret' }))
    if (process.platform !== 'win32') {
      await chmod(file, 0o644)
      await checkpoint.rejects(credentials.get(60, signal), rejected)
      await chmod(file, 0o600)
    }
    checkpoint.equal((await credentials.get(60, signal)).accessKey, 'new-access')
    if (process.platform !== 'win32') {
      await symlink(file, join(root, 'linked'))
      await checkpoint.rejects(new FileStorageCredentials(join(root, 'linked')).get(60, signal), rejected)
    }
    await mkdir(join(root, 'directory'))
    await checkpoint.rejects(new FileStorageCredentials(join(root, 'directory')).get(60, signal), rejected)
    const aborted = new AbortController(); aborted.abort(new Error('cancelled'))
    await checkpoint.rejects(credentials.get(60, aborted.signal), /cancelled/)
    await rm(file)
    const settings = config(['storage-a']); settings.stores.files.credentials = { type: 'ak-sk-file', file }
    const gateway = new PluginObjectStorageGateway(settings)
    try { await checkpoint.rejects(gateway.provision('storage-a', declaration), rejected) } finally { await gateway.close() }
    credentials.close()
    await checkpoint.rejects(credentials.get(60, signal), error => error instanceof ObjectStorageError && error.code === 'CLOSING')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('static AK/SK signs token-free OBS POST GET and HEAD through real storage Workers and audits file failures', { category: 'unit', reason: 'Exercises actual private file, OBS signatures, Worker admission/requests and failure audit without cloud access.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-storage-static-')), file = join(root, 'obs.json'), now = Date.now()
  await writeFile(file, JSON.stringify({ accessKey: 'fixture-access', secretKey: 'fixture-secret' }), { mode: 0o600 })
  const settings = config(['storage-a']); settings.stores.files.credentials = { type: 'ak-sk-file', file }
  const seen: string[] = []
  const http: typeof fetch = async (input, options) => {
    const url = new URL(String(input)), expiry = url.searchParams.get('Expires')
    checkpoint.equal(options?.method, 'HEAD')
    checkpoint.equal(url.searchParams.has('x-obs-security-token'), false)
    checkpoint.equal(url.searchParams.get('Signature'), createHmac('sha1', 'fixture-secret').update(`HEAD\n\n\n${expiry}\n/test-bucket${url.pathname}`).digest('base64'))
    seen.push(url.pathname)
    return new Response(null, { headers: { 'Content-Length': '3', ETag: '"fixture"' } })
  }
  const state = await harness(undefined, settings, store => {
    if (store.credentials.type !== 'ak-sk-file') throw new Error('Expected file source')
    return new HuaweiObsStorage(store, new FileStorageCredentials(store.credentials.file), http, () => now)
  })
  try {
    const plugin = artifact('storage-a')
    await state.host.apply(plugin.release, plugin.bytes)
    const ticket = await state.host.call('storage-a', { action: 'upload', value: { key: 'tenant/blob', sizeBytes: 3, contentType: 'text/plain', expiresInSeconds: 60 } }) as any
    const fields = ticket.body.fields, policy = JSON.parse(Buffer.from(fields.policy, 'base64').toString('utf8'))
    checkpoint.equal(fields.AccessKeyId, 'fixture-access')
    checkpoint.equal(fields['x-obs-security-token'], undefined)
    checkpoint.equal(fields.signature, createHmac('sha1', 'fixture-secret').update(fields.policy).digest('base64'))
    checkpoint.deepEqual(policy.conditions.at(-1), ['content-length-range', 3, 3])
    checkpoint.equal(policy.conditions.some((item: any) => item['x-obs-security-token'] !== undefined), false)
    const download = await state.host.call('storage-a', { action: 'download', value: { key: 'tenant/blob', expiresInSeconds: 60 } }) as any
    const url = new URL(download.url)
    checkpoint.equal(url.protocol, 'https:')
    checkpoint.equal(url.hostname, 'test-bucket.obs.cn-north-9.myhuaweicloud.com')
    checkpoint.equal(url.searchParams.has('x-obs-security-token'), false)
    checkpoint.equal(url.searchParams.get('AccessKeyId'), 'fixture-access')
    checkpoint.equal(url.searchParams.has('AWSAccessKeyId'), false)
    checkpoint.equal(url.searchParams.get('Signature'), createHmac('sha1', 'fixture-secret').update(`GET\n\n\n${url.searchParams.get('Expires')}\n/test-bucket${url.pathname}`).digest('base64'))
    checkpoint.equal((await state.host.call('storage-a', { key: 'tenant/blob' }) as any).found, true)
    checkpoint.ok(seen.includes('/test/plugins/storage-a/tenant/blob'))
    await rm(file)
    checkpoint.equal((await state.host.call('storage-a', { action: 'download', value: { key: 'tenant/blob', expiresInSeconds: 60 } }) as any).code, 'CREDENTIAL_UNAVAILABLE')
    checkpoint.ok(state.audit.some((item: any) => item.code === 'CREDENTIAL_UNAVAILABLE' && item.operation === 'download'))
    checkpoint.equal(JSON.stringify(state.audit).includes('fixture-secret'), false)
    checkpoint.equal(JSON.stringify(state.audit).includes('fixture-access'), false)
  } finally { await cleanup(state); await rm(root, { recursive: true, force: true }) }
})

caseTest('storage declarations reject unknown fields, invalid bounds and unsafe keys', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, () => {
  for (const bad of [{ ...declaration, permissions: ['upload', '*'] }, { ...declaration, permissions: ['stat', 'stat'] },
    { permissions: ['upload'], maxAccessTtlSeconds: 60 }, { ...declaration, maxAccessTtlSeconds: 3601 },
    { permissions: ['stat'], maxUploadBytes: 1, maxAccessTtlSeconds: 60 }, { ...declaration, bucket: 'other' },
    { ...declaration, requiredCapabilities: [] }, { ...declaration, requiredCapabilities: ['createOnlyUpload', 'createOnlyUpload'] },
    { ...declaration, requiredCapabilities: ['unsupported'] },
    { permissions: ['download', 'stat'], maxAccessTtlSeconds: 60, requiredCapabilities: ['createOnlyUpload'] },
    { permissions: ['upload', 'stat'], maxUploadBytes: 100, maxAccessTtlSeconds: 60, requiredCapabilities: ['matchChangeTagDownload'] }]) {
    checkpoint.throws(() => checkedObjectStorageDeclaration(bad), ObjectStorageError)
  }
  for (const key of ['', '../x', 'a/../b', '/a', 'a/', 'a//b', 'a\\b', 'a%2fb', 'a?b', 'a#b', '${filename}', 'a\nb', '\ud800']) checkpoint.throws(() => checkedObjectKey(key), ObjectStorageError)
  checkpoint.equal(checkedObjectKey('租户/内容 摘要.bin'), '租户/内容 摘要.bin')
  checkpoint.deepEqual(checkedObjectStorageDeclaration(declaration), declaration)
  checkpoint.deepEqual(checkedObjectStorageDeclaration({ ...declaration, requiredCapabilities: ['matchChangeTagDownload'] }), { ...declaration, requiredCapabilities: ['matchChangeTagDownload'] })
  checkpoint.throws(() => checkObjectStorageHostDeclaration({ hostApi: 'server-v2', objectStorage: declaration }), /server-v3/)
})

caseTest('storage configuration has explicit providers and rejects overlapping spaces and missing files', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const good = config()
  checkpoint.deepEqual(checkedObjectStorageConfig(good), good)
  for (const field of ['http://obs.cn-north-9.myhuaweicloud.com', 'https://attacker.example', 'https://obs.cn-north-9.myhuaweicloud.com/']) {
    const bad = config(); bad.stores.files.endpoint = field
    checkpoint.throws(() => checkedObjectStorageConfig(bad))
  }
  const badPathStyle = config(); (badPathStyle.stores.files as any).pathStyle = 'yes'
  checkpoint.throws(() => checkedObjectStorageConfig(badPathStyle))
  const publicPathStyle = config(); Object.assign(publicPathStyle.stores.files, { pathStyle: true })
  checkpoint.throws(() => checkedObjectStorageConfig(publicPathStyle), /Invalid OBS store/)
  const bad = config(); bad.stores.other = { ...bad.stores.files, basePrefix: 'test/plugins/storage-a/' }
  bad.bindings['storage-b'].store = 'other'
  bad.stores.files.basePrefix = 'test/plugins/'
  checkpoint.throws(() => checkedObjectStorageConfig(bad), /Overlapping/)
  checkpoint.equal(objectStorageConfigFromEnvironment({}), undefined)
  checkpoint.throws(() => objectStorageConfigFromEnvironment({ ICODE_OBJECT_STORAGE_CONFIG_FILE: '/no-such-storage-file-for-test.json' }), /ENOENT/)
  const dir = await mkdtemp(join(tmpdir(), 'teams-storage-config-'))
  try {
    await writeFile(join(dir, 'storage.json'), JSON.stringify(good))
    checkpoint.deepEqual(objectStorageConfigFromEnvironment({ ICODE_OBJECT_STORAGE_CONFIG_FILE: join(dir, 'storage.json') }), good)
    await writeFile(join(dir, 'storage.json'), '{broken')
    checkpoint.throws(() => objectStorageConfigFromEnvironment({ ICODE_OBJECT_STORAGE_CONFIG_FILE: join(dir, 'storage.json') }))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

caseTest('OBS configuration and direct construction reject untrusted authorities before accessing credentials', {
  category: 'unit', reason: 'The provider must enforce the same endpoint and bucket constraints as the deployment parser.',
}, () => {
  const store = config().stores.files
  let reads = 0
  const credentials: StorageCredentials = { async get() { reads++; throw new Error('unexpected credential read') }, close() {} }
  const invalid = (error: unknown) => error instanceof ObjectStorageError && error.code === 'INVALID_ARGUMENT'
  for (const changes of [
    { endpoint: 'http://obs.cn-north-9.myhuaweicloud.com' },
    { endpoint: 'https://attacker.example' },
    { endpoint: 'https://attacker.example', pathStyle: true },
    { endpoint: store.endpoint + '.invalid' },
    { endpoint: store.endpoint + ':443' },
    { endpoint: store.endpoint + '/' },
    { endpoint: store.endpoint + '?target=x' },
    { endpoint: store.endpoint + '#fragment' },
    { endpoint: store.endpoint + '@attacker.example' },
    { bucket: 'other.example/' },
    { bucket: 'bucket@other.example' },
    { bucket: 'bucket/path' },
    { pathStyle: true },
    { pathStyle: 'false' },
  ]) {
    const bad = Object.assign({}, store, changes)
    checkpoint.throws(() => checkedObjectStorageConfig({ schemaVersion: 1, stores: { files: bad }, bindings: {} }), invalid)
    checkpoint.throws(() => new HuaweiObsStorage(bad, credentials), invalid)
  }
  checkpoint.equal(reads, 0)
})

caseTest('public OBS pins its virtual host, bucket and signing mode at construction', {
  category: 'unit', reason: 'Mutating the deployment object must not change the signed destination of an existing provider.',
}, async () => {
  const settings = config()
  const store = { ...settings.stores.files, pathStyle: false } satisfies ObsStoreConfig
  checkpoint.deepEqual(checkedObjectStorageConfig({ ...settings, stores: { files: store } }), settings)
  const credentials: StorageCredentials = { async get() { return { accessKey: 'fixture-access', secretKey: 'fixture-secret', expiresAt: Infinity } }, close() {} }
  const provider = new HuaweiObsStorage(store, credentials)
  try {
    Object.assign(store, { endpoint: 'https://attacker.example', bucket: 'other-bucket', pathStyle: true })
    const upload = await provider.createUploadAccess({ key: 'file', sizeBytes: 3, contentType: 'text/plain', expiresInSeconds: 60 }, AbortSignal.timeout(1000))
    checkpoint.equal(upload.method, 'POST')
    checkpoint.equal(upload.url, 'https://test-bucket.obs.cn-north-9.myhuaweicloud.com/')
    const download = await provider.createDownloadAccess({ key: 'file', expiresInSeconds: 60 }, AbortSignal.timeout(1000))
    const url = new URL(download.url)
    checkpoint.equal(url.origin + url.pathname, 'https://test-bucket.obs.cn-north-9.myhuaweicloud.com/file')
    checkpoint.equal(url.searchParams.get('AccessKeyId'), 'fixture-access')
    checkpoint.equal(url.searchParams.get('Signature'), createHmac('sha1', 'fixture-secret').update(`GET\n\n\n${url.searchParams.get('Expires')}\n/test-bucket/file`).digest('base64'))
  } finally { provider.close() }
})

caseTest('real storage Workers receive isolated spaces, effective limits and safe audit fields', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const settings = config(); settings.bindings['storage-a'].maxUploadBytes = 20
  settings.bindings['storage-a'].maxAccessTtlSeconds = 60
  const state = await harness(undefined, settings)
  try {
    for (const id of ['storage-a', 'storage-b']) { const candidate = artifact(id); await state.host.apply(candidate.release, candidate.bytes) }
    checkpoint.deepEqual(await state.host.call('storage-a', { action: 'limits' }), { capabilities: { createOnlyUpload: false, matchChangeTagDownload: false }, permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20, maxAccessTtlSeconds: 60 })
    const ticket = await state.host.call('storage-a', { action: 'upload', value: { key: 'tenant/blob', sizeBytes: 5, contentType: 'text/plain', expiresInSeconds: 60 } }) as { key: string }
    checkpoint.equal(ticket.key, 'tenant/blob')
    await state.host.call('storage-b', { key: 'tenant/blob' })
    checkpoint.deepEqual(state.provider.keys, ['test/plugins/storage-a/tenant/blob', 'test/plugins/storage-b/tenant/blob'])
    checkpoint.equal((await state.host.call('storage-a', { action: 'upload', value: { key: 'x', sizeBytes: 21, contentType: 'text/plain', expiresInSeconds: 60 } }) as any).code, 'LIMIT_EXCEEDED')
    checkpoint.equal((await state.host.call('storage-a', { action: 'download', value: { key: 'x', expiresInSeconds: 61 } }) as any).code, 'LIMIT_EXCEEDED')
    checkpoint.equal((await state.host.call('storage-a', { key: '../storage-b/x' }) as any).code, 'INVALID_ARGUMENT')
    checkpoint.doesNotMatch(JSON.stringify(state.audit), /tenant\/blob|secret|https:/)
    checkpoint.equal(state.host.components().length, 2)
  } finally { await cleanup(state) }
})

caseTest('storage injection works during startup and preserves server-v3 principal and snapshots', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const state = await harness()
  try {
    const authority = artifact('storage-authority', null, '1.0.0', 'server-v3', '', true)
    await state.host.apply(authority.release, authority.bytes)
    const candidate = artifact('storage-a', declaration, '1.0.0', 'server-v3', "await storage.stat({key:'startup'});")
    await state.host.apply(candidate.release, candidate.bytes)
    checkpoint.deepEqual(state.provider.keys, ['test/plugins/storage-a/startup'])
    checkpoint.deepEqual(await state.host.callBusiness('storage-authority', 'storage-a', { action: 'identity' }, 'credential'), { subject: 'verified-user', storage: true })
    checkpoint.deepEqual(await state.host.managementSnapshot('storage-a'), { storage: true })
    checkpoint.equal(releaseHost('server-v3'), 'service')
  } finally { await cleanup(state) }
})

caseTest('storage declarations require v3 and deployment grants; failed candidates preserve the active Worker', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const state = await harness()
  try {
    const good = artifact('storage-a'); await state.host.apply(good.release, good.bytes)
    await checkpoint.rejects(state.host.apply(artifact('storage-a', declaration, '2.0.0', 'server-v2').release, artifact('storage-a', declaration, '2.0.0', 'server-v2').bytes))
    await checkpoint.rejects(state.host.apply(artifact('storage-a', { ...declaration, permissions: ['delete'] }, '2.0.0').release, artifact('storage-a', { ...declaration, permissions: ['delete'] }, '2.0.0').bytes))
    const unbound = artifact('unbound', declaration)
    await checkpoint.rejects(
      state.host.apply(unbound.release, unbound.bytes),
      /Plugin object storage is not fully granted for unbound: missing storage binding \(requires permissions: \[upload, download, stat\]\)/,
    )
    const missingDelete = artifact('storage-a', { ...declaration, permissions: ['upload', 'download', 'stat', 'delete'] }, '2.0.0')
    await checkpoint.rejects(
      state.host.apply(missingDelete.release, missingDelete.bytes),
      /Plugin object storage is not fully granted for storage-a: missing permissions \[delete\] \(granted: \[upload, download, stat\]\)/,
    )
    checkpoint.equal(state.host.components().find(item => item.id === 'storage-a')?.version, '1.0.0')
    checkpoint.equal((await state.host.call('storage-a', { key: 'still-ready' }) as any).found, true)
    const plain = artifact('plain', null)
    await state.host.apply(plain.release, plain.bytes)
    checkpoint.deepEqual(await state.host.call('plain', { action: 'identity' }), { subject: undefined, storage: false })
    checkpoint.equal((await state.host.call('plain', { action: 'raw' }) as any).error.code, 'NOT_GRANTED')
  } finally { await cleanup(state) }
})

caseTest('read-only storage grants cannot be expanded and provider failures are sanitized', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const settings = config()
  settings.bindings['storage-b'] = { store: 'files', permissions: ['stat'], maxAccessTtlSeconds: 300 }
  const state = await harness(undefined, settings)
  try {
    const tooBroad = artifact('storage-b')
    await checkpoint.rejects(
      state.host.apply(tooBroad.release, tooBroad.bytes),
      /Plugin object storage is not fully granted for storage-b: missing permissions \[upload, download\] \(granted: \[stat\]\)/,
    )
    const readOnly = artifact('storage-b', { permissions: ['stat'], maxAccessTtlSeconds: 300 }, '1.0.1')
    await state.host.apply(readOnly.release, readOnly.bytes)
    checkpoint.equal((await state.host.call('storage-b', { action: 'upload', value: { key: 'x', sizeBytes: 1, contentType: 'text/plain', expiresInSeconds: 1 } }) as any).code, 'NOT_GRANTED')
    const session = await state.gateway.provision('storage-a', declaration)
    const spoofed = await session.handle(1, 'storage.stat', [{ key: 'x', componentId: 'storage-b' }])
    checkpoint.equal((spoofed as any).error.code, 'INVALID_ARGUMENT')
    checkpoint.equal((await session.handle(3, 'storage.list', []) as any).error.code, 'NOT_GRANTED')
    checkpoint.equal((await session.handle(4, 'storage.stat', undefined as unknown as unknown[]) as any).error.code, 'INVALID_ARGUMENT')
    state.provider.failure = new Error('https://secret.example/?Signature=secret-value')
    const failed = await session.handle(2, 'storage.stat', [{ key: 'x' }])
    checkpoint.equal((failed as any).error.code, 'INTERNAL')
    checkpoint.equal(typeof (failed as any).error.diagnosticId, 'string')
    checkpoint.doesNotMatch(JSON.stringify([failed, state.audit]), /secret-value|secret\.example/)
    session.close()
  } finally { await cleanup(state) }
})

caseTest('Worker cancellation and restart preserve storage bindings without deleting objects', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  let state = await harness()
  const root = state.directory
  try {
    const candidate = artifact('storage-a'); await state.host.apply(candidate.release, candidate.bytes)
    checkpoint.equal((await state.host.call('storage-a', { key: 'before', preAbort: true }) as any).code, 'CANCELLED')
    checkpoint.equal(state.provider.keys.length, 0)
    state.provider.delay = 1000
    checkpoint.equal((await state.host.call('storage-a', { key: 'slow', abortAfter: 10 }) as any).code, 'CANCELLED')
    state.provider.delay = 0
    await cleanup(state, true)
    state = await harness(root)
    await state.host.restore()
    checkpoint.equal((await state.host.call('storage-a', { key: 'after' }) as any).found, true)
    checkpoint.deepEqual(state.provider.keys, ['test/plugins/storage-a/after'])
  } finally { await cleanup(state) }
})

caseTest('storage session admission bounds concurrency and deadlines and closes independent sessions', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const provider = new FakeProvider(); provider.delay = 1000
  const gateway = new PluginObjectStorageGateway(config(), () => {}, () => provider, { maxInFlight: 1, timeoutMs: 30 })
  try {
    const a = await gateway.provision('storage-a', declaration), b = await gateway.provision('storage-b', declaration)
    const pending = a.handle(1, 'storage.stat', [{ key: 'a' }])
    checkpoint.equal((await a.handle(2, 'storage.stat', [{ key: 'b' }]) as any).error.code, 'LIMIT_EXCEEDED')
    checkpoint.equal((await pending as any).error.code, 'TIMEOUT')
    const draining = a.handle(3, 'storage.stat', [{ key: 'c' }])
    await a.drain(5)
    checkpoint.equal((await draining as any).error.code, 'CLOSING')
    checkpoint.equal((await a.handle(4, 'storage.stat', [{ key: 'd' }]) as any).error.code, 'CLOSING')
    provider.delay = 0
    checkpoint.equal((await b.handle(1, 'storage.stat', [{ key: 'b' }])).ok, true)
  } finally { await gateway.close() }
})

caseTest('ECS refresh is shared, expiry bounded and refresh failure never reuses the old credential', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  let now = 1000000, loads = 0, fail = false
  const credentials = new EcsStorageCredentials(async () => {
    loads++; await new Promise(resolve => setTimeout(resolve, 10))
    if (fail) throw new Error('secret material must not escape')
    return { accessKey: 'AK', secretKey: 'SK', securityToken: 'TOKEN', expiresAt: now + 3600000 }
  }, () => now)
  try {
    const preAborted = new AbortController(); preAborted.abort()
    await checkpoint.rejects(credentials.get(300, preAborted.signal))
    checkpoint.equal(loads, 0)
    const cancelled = new AbortController()
    const waiters = Array.from({ length: 5 }, (_, index) => credentials.get(300, index === 0 ? cancelled.signal : AbortSignal.timeout(1000)))
    cancelled.abort()
    const outcomes = await Promise.allSettled(waiters)
    checkpoint.equal(outcomes[0].status, 'rejected')
    checkpoint.equal(outcomes.slice(1).every(result => result.status === 'fulfilled'), true)
    checkpoint.equal(loads, 1)
    now += 3100000; fail = true
    await checkpoint.rejects(credentials.get(60, AbortSignal.timeout(1000)), error => error instanceof ObjectStorageError && error.code === 'CREDENTIAL_UNAVAILABLE' && !error.message.includes('secret'))
    fail = false
    await credentials.get(300, AbortSignal.timeout(1000)); checkpoint.equal(loads, 3)
    await checkpoint.rejects(credentials.get(3600, AbortSignal.timeout(1000)), /cannot cover/)
  } finally { credentials.close() }
  await checkpoint.rejects(credentials.get(1, AbortSignal.timeout(1000)), /closing/)
})

caseTest('OBS policy binds exact bytes, key, type and private ACL; HEAD separates bucket loss from object absence', { category: 'unit', reason: 'Framework storage contract and real Worker protocol; no business workflow or cloud access.' }, async () => {
  const now = Date.parse('2026-10-14T10:00:00Z')
  const value: StorageCredential = { accessKey: 'AK', secretKey: 'SK', securityToken: 'TOKEN/+=', expiresAt: now + 3600000 }
  const credentials: StorageCredentials = { get: async () => value, close() {} }
  const requests: Array<{ url: string; method?: string }> = []
  let status = 200, bucketStatus = 200
  const http: typeof fetch = async (url, options) => {
    requests.push({ url: String(url), method: options?.method })
    const bucket = new URL(String(url)).pathname === '/'
    return new Response(null, { status: bucket ? bucketStatus : status, headers: { 'Content-Length': '3', ETag: '"multipart-2"', 'Content-Type': 'text/plain' } })
  }
  const provider = new HuaweiObsStorage(config().stores.files, credentials, http, () => now)
  const signal = AbortSignal.timeout(1000)
  const ticket = await provider.createUploadAccess({ key: 'test/租户/a b', sizeBytes: 3, contentType: 'text/plain', expiresInSeconds: 60 }, signal)
  checkpoint.equal(ticket.method, 'POST')
  if (ticket.body.kind !== 'multipart-form') throw new Error('expected form')
  const fields = ticket.body.fields
  checkpoint.equal(fields.signature, createHmac('sha1', value.secretKey).update(fields.policy).digest('base64'))
  const policy = JSON.parse(Buffer.from(fields.policy, 'base64').toString())
  checkpoint.deepEqual(policy.conditions.at(-1), ['content-length-range', 3, 3])
  checkpoint.ok(policy.conditions.some((condition: any) => condition.key === 'test/租户/a b'))
  checkpoint.ok(policy.conditions.some((condition: any) => condition['x-obs-acl'] === 'private'))
  const download = await provider.createDownloadAccess({ key: 'test/租户/a b', expiresInSeconds: 60 }, signal)
  const url = new URL(download.url)
  const canonical = `/test-bucket/test/%E7%A7%9F%E6%88%B7/a%20b?x-obs-security-token=TOKEN/+=`
  checkpoint.equal(url.searchParams.get('Signature'), createHmac('sha1', 'SK').update(`GET\n\n\n${now / 1000 + 60}\n${canonical}`).digest('base64'))
  checkpoint.deepEqual(await provider.stat('key', signal), { found: true, sizeBytes: 3, changeTag: '"multipart-2"', contentType: 'text/plain' })
  status = 404
  checkpoint.deepEqual(await provider.stat('missing', signal), { found: false })
  bucketStatus = 404
  await checkpoint.rejects(provider.stat('missing', signal), error => error instanceof ObjectStorageError && error.code === 'STORAGE_UNAVAILABLE')
  status = 403
  await checkpoint.rejects(provider.stat('denied', signal), error => error instanceof ObjectStorageError && error.code === 'STORAGE_ACCESS_DENIED')
  status = 429
  await checkpoint.rejects(provider.stat('throttled', signal), error => error instanceof ObjectStorageError && error.code === 'STORAGE_THROTTLED')
  checkpoint.equal(requests.every(request => request.method === 'HEAD'), true)
  provider.close()
})

async function metadataHarness() {
  let mode: 'v2' | 'v1' | 'token-rejected' | 'token-invalid' | 'token-oversized' | 'credential-rejected' | 'credential-invalid' = 'v2'
  const requests: Array<{ method?: string; path?: string; headers: Record<string, string | string[] | undefined> }> = []
  const destinations: Array<{ hostname?: string | null; port?: number | string | null; agent: unknown }> = []
  const credential = { access: 'fixture-access', secret: 'fixture-secret', securitytoken: 'fixture-security-token', expires_at: new Date(Date.now() + 3600000).toISOString() }
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, headers: { ...req.headers } })
    if (req.method === 'PUT' && req.url === '/meta-data/latest/api/token') {
      if (mode === 'token-rejected' || req.headers['x-metadata-token-ttl-seconds'] !== '600' || req.headers['x-forwarded-for']) { res.writeHead(403).end(); return }
      res.end(mode === 'token-invalid' ? 'invalid\r\ntoken' : mode === 'token-oversized' ? 'x'.repeat(131073) : 'fixture-metadata-token')
      return
    }
    if (req.method === 'GET' && req.url === '/openstack/latest/securitykey') {
      if (mode === 'credential-rejected' || mode !== 'v1' && req.headers['x-metadata-token'] !== 'fixture-metadata-token') { res.writeHead(401).end(); return }
      res.end(JSON.stringify({ credential: mode === 'credential-invalid' ? {} : credential }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Metadata fixture did not bind TCP')
  const send: NonNullable<Parameters<typeof readEcsCredential>[2]> = (options, listener) => {
    destinations.push({ hostname: options.hostname, port: options.port, agent: options.agent })
    return httpRequest({ ...options, hostname: '127.0.0.1', port: address.port }, listener)
  }
  return { requests, destinations, credential, send, mode(value: typeof mode) { mode = value; requests.length = 0; destinations.length = 0 },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}

caseTest('ECS metadata V2 performs the official token HTTP exchange and V1 remains an explicit selection', { category: 'unit', reason: 'Exercises real Node HTTP parsing and request headers against an isolated metadata server; no ECS or cloud credentials.' }, async () => {
  const fixture = await metadataHarness()
  try {
    const value = await readEcsCredential('imds-v2', AbortSignal.timeout(2000), fixture.send)
    checkpoint.deepEqual(value, { accessKey: fixture.credential.access, secretKey: fixture.credential.secret, securityToken: fixture.credential.securitytoken, expiresAt: Date.parse(fixture.credential.expires_at) })
    checkpoint.deepEqual(fixture.requests.map(({ method, path }) => [method, path]), [['PUT', '/meta-data/latest/api/token'], ['GET', '/openstack/latest/securitykey']])
    checkpoint.equal(fixture.requests[0].headers['x-metadata-token-ttl-seconds'], '600')
    checkpoint.equal(fixture.requests[1].headers['x-metadata-token'], 'fixture-metadata-token')
    checkpoint.equal(fixture.requests.every(({ headers }) => headers['x-securitykey-token'] === undefined && headers['x-securitykey-token-ttl-seconds'] === undefined && headers['x-forwarded-for'] === undefined), true)
    checkpoint.deepEqual(fixture.destinations, Array.from({ length: 2 }, () => ({ hostname: '169.254.169.254', port: 80, agent: false })))
    fixture.mode('v1')
    await readEcsCredential('openstack', AbortSignal.timeout(2000), fixture.send)
    checkpoint.deepEqual(fixture.requests.map(({ method, path }) => [method, path]), [['GET', '/openstack/latest/securitykey']])
    checkpoint.equal(fixture.requests[0].headers['x-metadata-token'], undefined)
  } finally { await fixture.close() }
})

caseTest('ECS metadata V2 rejects token and credential failures without retries or unauthenticated fallback', { category: 'unit', reason: 'Exercises the real metadata HTTP failure boundary, response bound and credential error sanitization rather than a stub credential loader.' }, async () => {
  const fixture = await metadataHarness()
  try {
    for (const mode of ['token-rejected', 'token-invalid', 'token-oversized', 'credential-rejected', 'credential-invalid'] as const) {
      fixture.mode(mode)
      const credentials = new EcsStorageCredentials(signal => readEcsCredential('imds-v2', signal, fixture.send))
      try {
        await checkpoint.rejects(credentials.get(60, AbortSignal.timeout(2000)), error => error instanceof ObjectStorageError && error.code === 'CREDENTIAL_UNAVAILABLE')
        checkpoint.equal(fixture.requests.length, mode.startsWith('token-') ? 1 : 2)
        checkpoint.equal(fixture.requests.filter(request => request.method === 'GET').every(request => request.headers['x-metadata-token'] === 'fixture-metadata-token'), true)
      } finally { credentials.close() }
    }
  } finally { await fixture.close() }
})

caseTest('V2-only metadata admits and restores real storage Workers after an explicit credential failure', { category: 'unit', reason: 'Regression for the reported plugin load failure: real metadata HTTP and Worker lifecycle with an isolated OBS HEAD response, not a cloud deployment.' }, async () => {
  const fixture = await metadataHarness(), settings = config(['storage-a'])
  settings.stores.files.credentials = { type: 'ecs-agency', metadataApi: 'imds-v2' }
  const head: typeof fetch = async (_url, options) => {
    if (options?.method !== 'HEAD') throw new Error('Unexpected OBS operation in metadata admission test')
    return new Response(null, { status: 200, headers: { 'Content-Length': '3', ETag: '"test-object"' } })
  }
  const factory = (store: ObsStoreConfig) => {
    const credentials = store.credentials
    if (credentials.type !== 'ecs-agency') throw new Error('Expected agency in V2 fixture')
    return new HuaweiObsStorage(store, new EcsStorageCredentials(signal => readEcsCredential(credentials.metadataApi, signal, fixture.send)), head)
  }
  let state = await harness(undefined, settings, factory)
  try {
    const candidate = artifact('storage-a', declaration, '1.0.0', 'server-v3', "await storage.stat({key:'startup'});")
    fixture.mode('token-rejected')
    await checkpoint.rejects(state.host.apply(candidate.release, candidate.bytes), error => error instanceof ObjectStorageError && error.code === 'CREDENTIAL_UNAVAILABLE')
    checkpoint.equal(state.host.components().length, 0)
    checkpoint.equal(fixture.requests.length, 1)
    fixture.mode('v2')
    await state.host.apply(candidate.release, candidate.bytes)
    checkpoint.equal((await state.host.call('storage-a', { key: 'before-restart' }) as any).found, true)
    checkpoint.equal(fixture.requests.length, 2)
    const root = state.directory
    await cleanup(state, true)
    fixture.mode('v2')
    state = await harness(root, settings, factory)
    await state.host.restore()
    checkpoint.equal((await state.host.call('storage-a', { key: 'after-restart' }) as any).found, true)
    checkpoint.equal(fixture.requests.length, 2)
  } finally { try { await cleanup(state) } finally { await fixture.close() } }
})

caseTest('storage audit records every admission and execution outcome once with the returned diagnostic identity', { category: 'trace-contract', reason: 'Protects failure observability at the actual session boundary, including rejected requests and providers completing after a timeout.' }, async () => {
  const provider = new FakeProvider(), records: Array<Record<string, string | number | boolean>> = []
  const gateway = new PluginObjectStorageGateway(config(), attributes => records.push(attributes), () => provider, { maxInFlight: 1, timeoutMs: 50 })
  const grant: ObjectStorageDeclaration = { permissions: ['stat'], maxAccessTtlSeconds: 300 }
  try {
    const target = await gateway.provision('storage-a', grant)
    const rejected = [
      [1, 'storage.createUploadAccess', [{ key: 'hidden-object', sizeBytes: 1, contentType: 'text/plain', expiresInSeconds: 1 }], 'NOT_GRANTED'],
      [2, 'storage.stat', [{ key: '../private-object' }], 'INVALID_ARGUMENT'],
      [3, 'storage.stat', undefined, 'INVALID_ARGUMENT'],
      [4, 'storage.unknown?Signature=private-value', [], 'NOT_GRANTED'],
      [0, 'storage.stat', [{ key: 'hidden-object' }], 'INVALID_ARGUMENT'],
      [5, 'storage.cancel', [0], 'INVALID_ARGUMENT'],
    ] as const
    for (const [id, method, args, code] of rejected) {
      const before = records.length
      const result = await target.handle(id, method, args as unknown as unknown[])
      checkpoint.equal(result.ok, false)
      if (result.ok) throw new Error('Expected a rejected storage result')
      checkpoint.equal(result.error.code, code)
      checkpoint.equal(records.length, before + 1)
      checkpoint.equal(records.at(-1)?.code, code)
      checkpoint.equal(records.at(-1)?.outcome, 'error')
    }
    let finish: (() => void) | undefined
    provider.stat = async () => { await new Promise<void>(resolve => { finish = resolve }); return { found: false } }
    const pending = target.handle(6, 'storage.stat', [{ key: 'slow-object' }])
    const duplicate = await target.handle(6, 'storage.stat', [{ key: 'duplicate-object' }])
    checkpoint.equal((duplicate as any).error.code, 'INVALID_ARGUMENT')
    checkpoint.equal((await target.handle(7, 'storage.stat', [{ key: 'limited-object' }]) as any).error.code, 'LIMIT_EXCEEDED')
    checkpoint.equal((await pending as any).error.code, 'TIMEOUT')
    const ended = records.length
    finish!()
    await new Promise<void>(resolve => setImmediate(resolve))
    checkpoint.equal(records.length, ended)
    checkpoint.equal(records.filter(record => record.requestId === 6 && record.code === 'TIMEOUT').length, 1)
    provider.stat = async () => { throw new Error('https://private.example/?Signature=private-value') }
    const failed = await target.handle(8, 'storage.stat', [{ key: 'private-object' }])
    if (failed.ok) throw new Error('Expected internal failure')
    checkpoint.equal(failed.error.code, 'INTERNAL')
    checkpoint.equal(typeof failed.error.diagnosticId, 'string')
    checkpoint.equal(records.at(-1)?.diagnosticId, failed.error.diagnosticId)
    provider.stat = async () => { throw new ObjectStorageError('STORAGE_THROTTLED', 'Storage rate limited') }
    checkpoint.equal((await target.handle(12, 'storage.stat', [{ key: 'throttled-object' }]) as any).error.code, 'STORAGE_THROTTLED')
    checkpoint.equal(records.at(-1)?.code, 'STORAGE_THROTTLED')
    provider.stat = FakeProvider.prototype.stat.bind(provider); provider.delay = 1000
    const cancelled = target.handle(9, 'storage.stat', [{ key: 'cancelled-object' }])
    await target.handle(10, 'storage.cancel', [9])
    checkpoint.equal((await cancelled as any).error.code, 'CANCELLED')
    provider.delay = 0
    checkpoint.equal((await target.handle(13, 'storage.stat', [{ key: 'successful-object' }])).ok, true)
    checkpoint.equal(records.at(-1)?.outcome, 'ok')
    target.close()
    checkpoint.equal((await target.handle(11, 'storage.stat', [{ key: 'closed-object' }]) as any).error.code, 'CLOSING')
    checkpoint.equal(records.every(record => record.componentId === 'storage-a' && record.store === 'files' && typeof record.sessionId === 'string'), true)
    checkpoint.doesNotMatch(JSON.stringify(records), /hidden-object|private-object|private-value|private\.example|Signature|duplicate-object|limited-object|cancelled-object|closed-object|throttled-object|successful-object/)
    checkpoint.equal(records.find(record => record.requestId === 4)?.operation, 'unknown')
  } finally { await gateway.close() }
})

caseTest('Worker storage errors retain their diagnostic identity in the host Trace audit', { category: 'trace-contract', reason: 'Uses the production ObserveService and real Worker transport to correlate a sanitized failure with its host call and audit event.' }, async () => {
  const state = await harness()
  let diagnosticId: string | undefined
  try {
    const candidate = artifact('storage-a'); await state.host.apply(candidate.release, candidate.bytes)
    state.provider.failure = new Error('private-provider-detail')
    const failed = await state.host.call('storage-a', { key: 'private-key' }) as { code: string; diagnosticId?: string }
    checkpoint.equal(failed.code, 'INTERNAL')
    diagnosticId = failed.diagnosticId
    checkpoint.equal(typeof diagnosticId, 'string')
  } finally { await cleanup(state) }
  const audit = state.records.filter(record => record.name === 'service.object-storage.request' && record.attributes?.diagnosticId === diagnosticId)
  checkpoint.equal(audit.length, 1)
  checkpoint.equal(audit[0].attributes?.outcome, 'error')
  checkpoint.equal(audit[0].attributes?.code, 'INTERNAL')
  const call = assertTraceSpan(state.records, { name: 'service.plugin.call', componentId: 'storage-a', status: 'ok' })
  checkpoint.equal(audit[0].traceId, call.traceId)
  checkpoint.doesNotMatch(JSON.stringify(state.records), /private-provider-detail|private-key/)
})

caseTest('OBS deletion signs the exact method and token scope and distinguishes bucket loss from absence', { category: 'unit', reason: 'Independent signature calculation and explicit HTTP responses protect the unified delete permission without cloud credentials.' }, async () => {
  const credential: StorageCredential = { accessKey: 'fixture-access', secretKey: 'fixture-secret', securityToken: 'fixture-token', expiresAt: Infinity }
  const credentials: StorageCredentials = { get: async () => credential, close() {} }
  let deleted = false, missingBucket = false
  const http: typeof fetch = async (input, options) => {
    const url = new URL(String(input)), method = options?.method, expiry = url.searchParams.get('Expires')
    checkpoint.equal(url.searchParams.get('Signature'), createHmac('sha1', credential.secretKey).update(`${method}\n\n\n${expiry}\n/test-bucket${url.pathname}?x-obs-security-token=fixture-token`).digest('base64'))
    if (method === 'DELETE') { deleted = true; return new Response(null, { status: 404 }) }
    checkpoint.equal(method, 'HEAD')
    checkpoint.equal(url.pathname, '/')
    return new Response(null, { status: missingBucket ? 404 : 200 })
  }
  const provider = new HuaweiObsStorage(config().stores.files, credentials, http)
  try {
    await provider.delete('test/plugins/storage-a/object', AbortSignal.timeout(1000))
    checkpoint.equal(deleted, true)
    missingBucket = true
    await checkpoint.rejects(provider.delete('test/plugins/storage-a/object', AbortSignal.timeout(1000)), (error: unknown) => error instanceof ObjectStorageError && error.code === 'STORAGE_UNAVAILABLE')
  } finally { provider.close() }
})

caseTest('conditional access survives real Workers and filesystem HTTP publication and fixed reads', { category: 'unit', reason: 'Framework facility exercises actual Worker RPC, gateway, signed HTTP, concurrent atomic creation and pinned bytes without business services.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'storage-conditions-'))
  const state = await harness(root, { schemaVersion: 1, stores: { files: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'test/' } },
    bindings: { 'storage-a': { store: 'files', ...declaration } } })
  const server = createServer((incoming, response) => {
    void state.gateway.transfer(incoming, response, new URL(incoming.url!, 'http://localhost')).catch(error => { if (!response.destroyed) { response.writeHead(error.status ?? 500); response.end() } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  state.gateway.setTransferOrigin(() => `http://127.0.0.1:${(server.address() as { port: number }).port}`)
  try {
    const plugin = artifact('storage-a'); await state.host.apply(plugin.release, plugin.bytes)
    const limits = await state.host.call('storage-a', { action: 'limits' }) as { capabilities: unknown }
    checkpoint.deepEqual(limits.capabilities, { createOnlyUpload: true, matchChangeTagDownload: true })
    const upload = (condition?: unknown) => state.host.call('storage-a', { action: 'upload', value: { key: 'artifact', sizeBytes: 5, contentType: 'text/plain', expiresInSeconds: 30, ...(condition ? { condition } : {}) } })
    const ticket = await upload({ kind: 'create-only' }) as UploadAccess
    checkpoint.deepEqual(ticket.condition, { kind: 'create-only' })
    const put = async (access: UploadAccess, body: string) => {
      const response = await fetch(access.url, { method: 'PUT', headers: access.headers, body }); await response.body?.cancel(); return response.status
    }
    const parallel = await Promise.all([put(ticket, 'first'), put(ticket, 'other')])
    checkpoint.deepEqual([...parallel].sort(), [200, 409], 'one atomic creator wins even with the same ticket')
    const winner = parallel[0] === 200 ? 'first' : 'other'
    checkpoint.equal(await put(ticket, 'third'), 409, 'replayed unexpired ticket cannot replace bytes')
    const stat = await state.host.call('storage-a', { key: 'artifact' }) as Extract<StoredObjectStat, { found: true }>
    checkpoint.equal(stat.found, true)
    const condition = { kind: 'match-change-tag', changeTag: stat.changeTag }
    const pinned = await state.host.call('storage-a', { action: 'download', value: { key: 'artifact', expiresInSeconds: 30, condition } }) as DownloadAccess
    checkpoint.deepEqual(pinned.condition, condition)
    checkpoint.equal(await (await fetch(pinned.url)).text(), winner)
    const tampered = new URL(pinned.url)
    const [payload, signature] = tampered.searchParams.get('access')!.split('.')
    const decoded = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')); delete decoded.condition
    tampered.searchParams.set('access', Buffer.from(JSON.stringify(decoded)).toString('base64url') + '.' + signature)
    checkpoint.equal((await fetch(tampered)).status, 403, 'removing the condition invalidates its signature')
    const overwrite = await upload() as UploadAccess
    checkpoint.equal(overwrite.condition, undefined)
    const [read, written] = await Promise.all([fetch(pinned.url), put(overwrite, 'later')])
    checkpoint.equal(written, 200)
    if (read.status === 200) checkpoint.equal(await read.text(), winner, 'a concurrent read sends the exact buffer it checked')
    else { checkpoint.equal(read.status, 412); await read.body?.cancel() }
    checkpoint.equal((await fetch(pinned.url)).status, 412, 'change between completion/stat and transfer cannot serve replacement bytes')
    checkpoint.equal(await put(overwrite, 'again'), 200, 'legacy unconditional ticket keeps its overwrite behavior')
    checkpoint.equal(await put(ticket, 'third'), 409)
    const current = await state.host.call('storage-a', { action: 'download', value: { key: 'artifact', expiresInSeconds: 30 } }) as DownloadAccess
    checkpoint.equal(await (await fetch(current.url)).text(), 'again')
    for (const bad of [{ kind: 'unknown' }, { kind: 'create-only', extra: true }, { kind: 'create-only', changeTag: 'bad' }]) {
      checkpoint.equal((await upload(bad) as { code: string }).code, 'INVALID_ARGUMENT')
    }
    for (const bad of [{ kind: 'match-change-tag', changeTag: '' }, { kind: 'match-change-tag', changeTag: 'a'.repeat(1025) }, { kind: 'match-change-tag', changeTag: 'x', extra: true }]) {
      checkpoint.equal((await state.host.call('storage-a', { action: 'download', value: { key: 'artifact', expiresInSeconds: 30, condition: bad } }) as { code: string }).code, 'INVALID_ARGUMENT')
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await cleanup(state) }
})

caseTest('conditional providers fail closed across Workers when unsupported or when the response loses or changes conditions', { category: 'unit', reason: 'Deliberately nonconforming provider fixtures verify gateway rejection and UNSUPPORTED propagation; no cloud compatibility claim.' }, async () => {
  const unsupported = await harness()
  try {
    const plugin = artifact('storage-a'); await unsupported.host.apply(plugin.release, plugin.bytes)
    const rejected = await unsupported.host.call('storage-a', { action: 'upload', value: { key: 'x', sizeBytes: 1, contentType: 'text/plain', expiresInSeconds: 30, condition: { kind: 'create-only' } } }) as { code: string; name: string }
    checkpoint.equal(rejected.code, 'UNSUPPORTED'); checkpoint.equal(rejected.name, 'ObjectStorageError')
    checkpoint.deepEqual(unsupported.provider.keys, [])
  } finally { await cleanup(unsupported) }
  class ConditionalProvider extends FakeProvider {
    readonly capabilities = { createOnlyUpload: true, matchChangeTagDownload: true }
    mode: 'preserve' | 'drop' | 'extra' | 'change' = 'preserve'
    async createUploadAccess(input: CreateUploadAccess): Promise<UploadAccess> {
      const access = await super.createUploadAccess(input)
      const condition = this.mode === 'extra' ? { kind: 'create-only' as const } : input.condition
      if (this.mode === 'extra' && condition) Reflect.set(condition, 'extra', true)
      return { ...access, ...(this.mode === 'drop' ? {} : { condition }) }
    }
    async createDownloadAccess(input: CreateDownloadAccess): Promise<DownloadAccess> {
      const access = await super.createDownloadAccess(input)
      return { ...access, ...(this.mode === 'drop' ? {} : { condition: this.mode === 'change' ? { kind: 'match-change-tag' as const, changeTag: 'replacement' } : input.condition }) }
    }
  }
  const provider = new ConditionalProvider(), state = await harness(undefined, undefined, () => provider)
  try {
    const plugin = artifact('storage-a'); await state.host.apply(plugin.release, plugin.bytes)
    const upload = (condition: unknown) => state.host.call('storage-a', { action: 'upload', value: { key: 'x', sizeBytes: 1, contentType: 'text/plain', expiresInSeconds: 30, ...(condition ? { condition } : {}) } })
    const download = () => state.host.call('storage-a', { action: 'download', value: { key: 'x', expiresInSeconds: 30, condition: { kind: 'match-change-tag', changeTag: 'original' } } })
    checkpoint.deepEqual((await upload({ kind: 'create-only' }) as UploadAccess).condition, { kind: 'create-only' })
    checkpoint.equal((await download() as DownloadAccess).condition?.changeTag, 'original')
    provider.mode = 'drop'
    checkpoint.equal((await upload({ kind: 'create-only' }) as { code: string }).code, 'INTERNAL')
    checkpoint.equal((await download() as { code: string }).code, 'INTERNAL')
    provider.mode = 'change'; checkpoint.equal((await download() as { code: string }).code, 'INTERNAL')
    provider.mode = 'extra'
    checkpoint.equal((await upload({ kind: 'create-only' }) as { code: string }).code, 'INTERNAL')
    checkpoint.equal((await upload(undefined) as { code: string }).code, 'INTERNAL', 'unconditional calls cannot silently gain conditions')
  } finally { await cleanup(state) }
  const malformed: StorageProvider = new FakeProvider()
  Reflect.set(malformed, 'capabilities', { createOnlyUpload: true })
  const malformedGateway = new PluginObjectStorageGateway(config(), undefined, () => malformed)
  try {
    await checkpoint.rejects(malformedGateway.provision('storage-a', declaration), error => error instanceof ObjectStorageError && error.code === 'INVALID_ARGUMENT')
  } finally { await malformedGateway.close() }
  const credentials: StorageCredentials = { get: async () => { throw new Error('conditions must reject before acquiring credentials') }, close() {} }
  const obs = new HuaweiObsStorage(config().stores.files, credentials)
  try {
    await checkpoint.rejects(obs.createUploadAccess({ key: 'x', sizeBytes: 1, contentType: 'text/plain', expiresInSeconds: 30, condition: { kind: 'create-only' } }, AbortSignal.timeout(1000)), error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED')
    await checkpoint.rejects(obs.createDownloadAccess({ key: 'x', expiresInSeconds: 30, condition: { kind: 'match-change-tag', changeTag: 'x' } }, AbortSignal.timeout(1000)), error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED')
  } finally { obs.close() }
})

caseTest('explicit S3 V4 independently verifies conditional downloads and create-only uploads without inferring native OBS V2 capabilities', { category: 'unit', reason: 'Provider protocol contract checks independent capability proofs, presigned header binding and explicit read-only deployment verification; this does not claim a live OBS endpoint.' }, async () => {
  const { selected, credentials, http, objects, downloadOnly, faults } = await verifyConditionalAccess(config().stores.files, 'https://test-bucket.obs.cn-north-9.myhuaweicloud.com/private/object')
  const nativeConfig: ObsStoreConfig = { ...config().stores.files, conditionalAccess: { protocol: 'obs-post-s3-v4', region: 'cn-north-9', probePrefix: selected.conditionalAccess.probePrefix } }
  checkpoint.deepEqual((checkedObjectStorageConfig({ schemaVersion: 1, stores: { native: nativeConfig }, bindings: {} }).stores.native as ObsStoreConfig).conditionalAccess, nativeConfig.conditionalAccess)
  const native = new HuaweiObsStorage(nativeConfig, credentials, http)
  await native.ready(AbortSignal.timeout(5000))
  checkpoint.deepEqual(native.capabilities, { createOnlyUpload: true, matchChangeTagDownload: true })
  checkpoint.equal(objects.size, 0)
  const ticket = await native.createUploadAccess({ key: 'private/object', sizeBytes: 3, contentType: 'text/plain', expiresInSeconds: 30, condition: { kind: 'create-only' } }, AbortSignal.timeout(1000))
  checkpoint.equal(ticket.method, 'POST'); checkpoint.deepEqual(ticket.condition, { kind: 'create-only' })
  checkpoint.equal(ticket.body.kind, 'multipart-form')
  if (ticket.body.kind !== 'multipart-form') throw new Error('Expected POST policy')
  const fields = ticket.body.fields
  const submit = async (bytes: string, changes: Record<string, string | undefined> = {}) => {
    const body = new FormData()
    for (const [name, value] of Object.entries({ ...fields, ...changes })) if (value !== undefined) body.append(name, value)
    body.append('file', new Blob([bytes]), 'test')
    return (await http(ticket.url, { method: 'POST', body })).status
  }
  for (const changes of [{ key: 'private/other' }, { 'Content-Type': 'application/json' }, { 'x-obs-forbid-overwrite': undefined }, { 'x-obs-forbid-overwrite': 'false' }, { 'x-obs-security-token': 'other' }, { policy: fields.policy + 'x' }]) checkpoint.equal(await submit('abc', changes), 403)
  checkpoint.equal(await submit('ab'), 400); checkpoint.equal(await submit('abcd'), 400)
  checkpoint.equal(await submit('abc'), 201); checkpoint.equal(await submit('xyz'), 409)
  checkpoint.equal(objects.get('private/object')!.toString(), 'abc'); objects.delete('private/object')
  native.close(); faults.ignoreCreateOnly = true
  const nativeIgnored = new HuaweiObsStorage(nativeConfig, credentials, http)
  await nativeIgnored.ready(AbortSignal.timeout(5000))
  checkpoint.deepEqual(nativeIgnored.capabilities, { createOnlyUpload: false, matchChangeTagDownload: true })
  await checkpoint.rejects(nativeIgnored.createUploadAccess({ key: 'x', sizeBytes: 3, contentType: 'text/plain', expiresInSeconds: 30, condition: { kind: 'create-only' } }, AbortSignal.timeout(1000)), error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED')
  checkpoint.equal(objects.size, 0); nativeIgnored.close()
  const invalid = { ...nativeConfig, conditionalAccess: { ...downloadOnly.conditionalAccess, protocol: 'obs-post-s3-v4' } }
  checkpoint.throws(() => checkedObjectStorageConfig({ schemaVersion: 1, stores: { invalid }, bindings: {} }), /Native OBS POST requires/)
  const ordinary = new HuaweiObsStorage(config().stores.files, credentials)
  checkpoint.deepEqual(ordinary.capabilities, { createOnlyUpload: false, matchChangeTagDownload: false }); ordinary.close()
})

caseTest('storage gateway fails fast during provision when provider capabilities cannot satisfy requiredCapabilities', {
  category: 'unit',
  reason: 'Verifies Host admission rejects plugins whose declared requiredCapabilities are not proved by provider.ready(), preserves active Workers on failed upgrades, and keeps deployment bindings free of requiredCapabilities.',
}, async () => {
  const withBindingCapability = config(['storage-a'])
  ;(withBindingCapability.bindings['storage-a'] as Record<string, unknown>).requiredCapabilities = ['matchChangeTagDownload']
  checkpoint.throws(() => checkedObjectStorageConfig(withBindingCapability), error => error instanceof ObjectStorageError && error.code === 'INVALID_ARGUMENT')

  class CapableProvider extends FakeProvider {
    constructor(readonly capabilities: { createOnlyUpload: boolean; matchChangeTagDownload: boolean }) { super() }
  }
  const bothRequired: ObjectStorageDeclaration = { ...declaration, requiredCapabilities: ['createOnlyUpload', 'matchChangeTagDownload'] }
  const downloadRequired: ObjectStorageDeclaration = { ...declaration, requiredCapabilities: ['matchChangeTagDownload'] }

  const noneState = await harness(undefined, config(['storage-a', 'storage-b']), () => new CapableProvider({ createOnlyUpload: false, matchChangeTagDownload: false }))
  try {
    const baseline = artifact('storage-a', declaration, '1.0.0')
    await noneState.host.apply(baseline.release, baseline.bytes)
    const upgrade = artifact('storage-a', bothRequired, '2.0.0')
    await checkpoint.rejects(
      noneState.host.apply(upgrade.release, upgrade.bytes),
      error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED'
        && /store "files"/.test(error.message) && /storage-a/.test(error.message)
        && /createOnlyUpload/.test(error.message) && /matchChangeTagDownload/.test(error.message),
    )
    checkpoint.equal(noneState.host.components().find(item => item.id === 'storage-a')?.version, '1.0.0')
    const blocked = artifact('storage-b', downloadRequired, '1.0.0')
    await checkpoint.rejects(
      noneState.host.apply(blocked.release, blocked.bytes),
      error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED' && /matchChangeTagDownload/.test(error.message),
    )
    checkpoint.equal(noneState.host.components().find(item => item.id === 'storage-b'), undefined)
  } finally { await cleanup(noneState) }

  const downloadOnlyState = await harness(undefined, config(['storage-a', 'storage-b']), () => new CapableProvider({ createOnlyUpload: false, matchChangeTagDownload: true }))
  try {
    const matchOnly = artifact('storage-a', downloadRequired, '1.0.0')
    await downloadOnlyState.host.apply(matchOnly.release, matchOnly.bytes)
    checkpoint.deepEqual((await downloadOnlyState.host.call('storage-a', { action: 'limits' }) as { capabilities: unknown }).capabilities, { createOnlyUpload: false, matchChangeTagDownload: true })
    const createOnly = artifact('storage-b', bothRequired, '1.0.0')
    await checkpoint.rejects(
      downloadOnlyState.host.apply(createOnly.release, createOnly.bytes),
      error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED'
        && /createOnlyUpload/.test(error.message) && !/matchChangeTagDownload/.test(error.message),
    )
  } finally { await cleanup(downloadOnlyState) }

  const fullState = await harness(undefined, config(['storage-a', 'storage-b']), () => new CapableProvider({ createOnlyUpload: true, matchChangeTagDownload: true }))
  try {
    const full = artifact('storage-a', bothRequired, '1.0.0')
    await fullState.host.apply(full.release, full.bytes)
    checkpoint.deepEqual((await fullState.host.call('storage-a', { action: 'limits' }) as { capabilities: unknown }).capabilities, { createOnlyUpload: true, matchChangeTagDownload: true })
  } finally { await cleanup(fullState) }
})

caseTest('FsStorage transfer origin uses explicit validated ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN and fails fast on invalid origins', {
  category: 'unit',
  reason: 'Verifies explicit cross-host FsStorage transfer origin validation, env parsing, Business Host startup fail-fast, and ticket origin issuance without external cloud endpoints.',
}, async () => {
  checkpoint.equal(checkedObjectStorageTransferOrigin(undefined), undefined)
  checkpoint.equal(checkedObjectStorageTransferOrigin(''), undefined)
  checkpoint.equal(objectStorageTransferOriginFromEnvironment({}), undefined)
  checkpoint.equal(objectStorageTransferOriginFromEnvironment({ ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN: '' }), undefined)
  checkpoint.equal(checkedObjectStorageTransferOrigin('http://192.0.2.5:46840'), 'http://192.0.2.5:46840')
  checkpoint.equal(checkedObjectStorageTransferOrigin('http://192.0.2.5:46840/'), 'http://192.0.2.5:46840')
  checkpoint.equal(objectStorageTransferOriginFromEnvironment({ ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN: 'https://storage.internal.example:8443/' }), 'https://storage.internal.example:8443')
  checkpoint.equal(checkedObjectStorageTransferOrigin('http://[::1]:46840/'), 'http://[::1]:46840')

  for (const bad of [
    null,
    false,
    123,
    '   ',
    'not-a-url',
    'ftp://storage.internal.example',
    'http://storage.internal.example/storage/transfer',
    'http://storage.internal.example//',
    'http://storage.internal.example/?token=1',
    'http://storage.internal.example?',
    'http://storage.internal.example#frag',
    'http://storage.internal.example#',
    'http://user:pass@storage.internal.example',
    'http://@storage.internal.example',
    'http://storage.internal.example:46840 ',
  ]) {
    checkpoint.throws(
      () => checkedObjectStorageTransferOrigin(bad),
      error => error instanceof ObjectStorageError && error.code === 'INVALID_ARGUMENT',
      `Invalid transfer origin must fail fast: ${String(bad)}`,
    )
  }

  await checkpoint.rejects(
    createBusinessHost({
      dataDir: tmpdir(),
      token: 'management',
      callToken: 'calls',
      objectStorageTransferOrigin: 'https://bad.example/with-path',
    } as unknown as Parameters<typeof createBusinessHost>[0]),
    error => error instanceof ObjectStorageError && error.code === 'INVALID_ARGUMENT',
  )

  const root = await mkdtemp(join(tmpdir(), 'teams-storage-transfer-origin-'))
  const explicitOrigin = 'https://hw-gw-2.example.invalid:46840'
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    host = await createBusinessHost({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(root, 'explicit'),
      token: 'management-token',
      callToken: 'business-call-token',
      pg: testPgOptions(),
      objectStorageTransferOrigin: `${explicitOrigin}/`,
    })
    const plugin = artifact('storage-a')
    const applyRes = await fetch(`${host.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management-token', 'content-type': 'application/json' },
      body: JSON.stringify({ release: plugin.release, artifact: plugin.bytes.toString('base64') }),
    })
    checkpoint.equal(applyRes.status, 200)
    await applyRes.body?.cancel()

    const callPlugin = async (input: unknown) => {
      const res = await fetch(`${host!.url}/components/storage-a/call`, {
        method: 'POST',
        headers: { authorization: 'Bearer business-call-token', 'content-type': 'application/json' },
        body: JSON.stringify({ input }),
      })
      checkpoint.equal(res.status, 200)
      return await res.json()
    }

    const uploadTicket = await callPlugin({
      action: 'upload',
      value: { key: 'remote/blob', sizeBytes: 5, contentType: 'text/plain', expiresInSeconds: 60 },
    }) as UploadAccess
    checkpoint.equal(new URL(uploadTicket.url).origin, explicitOrigin, 'Upload ticket must use explicit transfer origin')
    checkpoint.equal(new URL(uploadTicket.url).pathname, '/storage/transfer')

    const routedUploadUrl = new URL(new URL(uploadTicket.url).pathname + new URL(uploadTicket.url).search, host.url)
    const putRes = await fetch(routedUploadUrl, { method: uploadTicket.method, headers: uploadTicket.headers, body: 'hello' })
    checkpoint.equal(putRes.status, 200)
    await putRes.body?.cancel()

    const downloadTicket = await callPlugin({
      action: 'download',
      value: { key: 'remote/blob', expiresInSeconds: 60 },
    }) as DownloadAccess
    checkpoint.equal(new URL(downloadTicket.url).origin, explicitOrigin, 'Download ticket must use explicit transfer origin')
    checkpoint.equal(new URL(downloadTicket.url).pathname, '/storage/transfer')

    const routedDownloadUrl = new URL(new URL(downloadTicket.url).pathname + new URL(downloadTicket.url).search, host.url)
    const getRes = await fetch(routedDownloadUrl)
    checkpoint.equal(getRes.status, 200)
    checkpoint.equal(await getRes.text(), 'hello')

    await host.close()
    host = undefined

    host = await createBusinessHost({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(root, 'default'),
      token: 'management-token',
      callToken: 'business-call-token',
      pg: testPgOptions(),
      objectStorageTransferOrigin: '',
    })
    const applyDefault = await fetch(`${host.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management-token', 'content-type': 'application/json' },
      body: JSON.stringify({ release: plugin.release, artifact: plugin.bytes.toString('base64') }),
    })
    checkpoint.equal(applyDefault.status, 200)
    await applyDefault.body?.cancel()
    const defaultTicketRes = await fetch(`${host.url}/components/storage-a/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer business-call-token', 'content-type': 'application/json' },
      body: JSON.stringify({ input: { action: 'upload', value: { key: 'local/blob', sizeBytes: 5, contentType: 'text/plain', expiresInSeconds: 60 } } }),
    })
    checkpoint.equal(defaultTicketRes.status, 200)
    const defaultTicket = await defaultTicketRes.json() as UploadAccess
    checkpoint.equal(new URL(defaultTicket.url).origin, host.url, 'Empty transfer origin preserves default loopback listener origin')
  } finally {
    await host?.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('FsStorage and HuaweiObsStorage bind and enforce contentMd5Base64 across PUT, and native POST', { category: 'unit', reason: 'Verifies provider-level Content-MD5 signing and enforcement in FsStorage and HuaweiObsStorage without external cloud calls.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-storage-md5-'))
  const payload = Buffer.from('content-md5-verification-payload')
  const md5 = createHash('md5').update(payload).digest('base64')
  const wrongMd5 = createHash('md5').update(Buffer.from('different-verification-payload!!')).digest('base64')
  const fsStore = new FsStorage({ provider: 'fs', root, basePrefix: 'p/' }, () => fsOrigin)
  let fsOrigin = ''
  const fsServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', fsOrigin)
    fsStore.transfer(req, res, url).catch(err => {
      if (!res.headersSent) res.writeHead(Number((err as { status?: number }).status) || 500).end(String(err))
    })
  })
  await new Promise<void>(resolve => fsServer.listen(0, '127.0.0.1', resolve))
  fsOrigin = `http://127.0.0.1:${(fsServer.address() as { port: number }).port}`
  try {
    await fsStore.ready(AbortSignal.timeout(5_000))
    await checkpoint.rejects(
      fsStore.createUploadAccess({ key: 'bad/md5', sizeBytes: payload.length, contentType: 'application/octet-stream', expiresInSeconds: 60, contentMd5Base64: 'not-base64' }, AbortSignal.timeout(5_000)),
      (err: unknown) => err instanceof ObjectStorageError && err.code === 'INVALID_ARGUMENT',
    )
    const fsTicket = await fsStore.createUploadAccess({ key: 'good/md5', sizeBytes: payload.length, contentType: 'application/octet-stream', expiresInSeconds: 60, contentMd5Base64: md5 }, AbortSignal.timeout(5_000))
    checkpoint.equal(fsTicket.headers['content-md5'], md5)
    const badHeader = await fetch(fsTicket.url, { method: 'PUT', headers: { ...fsTicket.headers, 'content-md5': wrongMd5 }, body: payload })
    checkpoint.equal(badHeader.status, 400); await badHeader.body?.cancel()
    const badBody = await fetch(fsTicket.url, { method: 'PUT', headers: fsTicket.headers, body: Buffer.from('tampered-md5-verification-payloa') })
    checkpoint.equal(badBody.status, 400); await badBody.body?.cancel()
    const goodPut = await fetch(fsTicket.url, { method: 'PUT', headers: fsTicket.headers, body: payload })
    checkpoint.equal(goodPut.status, 200); await goodPut.body?.cancel()

    const creds: StorageCredentials = { async get() { return { accessKey: 'AKTEST', secretKey: 'SKTEST', expiresAt: Date.now() + 600_000 } }, close() {} }
    const obsVhost = new HuaweiObsStorage({
      provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bkt', basePrefix: 'p/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' },
    }, creds)
    await checkpoint.rejects(
      obsVhost.createUploadAccess({ key: 'p/bad', sizeBytes: payload.length, contentType: 'application/octet-stream', expiresInSeconds: 60, contentMd5Base64: 'invalid' }, AbortSignal.timeout(5_000)),
      (err: unknown) => err instanceof ObjectStorageError && err.code === 'INVALID_ARGUMENT',
    )
    const postTicket = await obsVhost.createUploadAccess({ key: 'p/post', sizeBytes: payload.length, contentType: 'application/octet-stream', expiresInSeconds: 60, contentMd5Base64: md5 }, AbortSignal.timeout(5_000))
    checkpoint.equal(postTicket.method, 'POST')
    checkpoint.equal(postTicket.body.kind, 'multipart-form')
    if (postTicket.body.kind !== 'multipart-form') throw new Error('expected multipart-form')
    checkpoint.equal(postTicket.body.fields['Content-MD5'], md5)
    const decodedPolicy = JSON.parse(Buffer.from(postTicket.body.fields.policy!, 'base64').toString('utf8')) as { conditions: unknown[] }
    checkpoint.ok(decodedPolicy.conditions.some(c => typeof c === 'object' && c !== null && (c as Record<string, unknown>)['Content-MD5'] === md5))

    obsVhost.close()
  } finally {
    await fsStore.drain()
    await new Promise<void>(resolve => fsServer.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
