// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer, request } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { FsStorage } from '../../../service/business-host/src/object-storage/fs.js'
import { PluginObjectStorageGateway } from '../../../service/business-host/src/object-storage/gateway.js'
import { checkedObjectStorageConfig } from '../../../shared/plugin-validation/object-storage-config.js'
import { checkObjectStorageHostDeclaration } from '../../../shared/plugin-validation/object-storage.js'
import { ObjectStorageError, type DownloadAccess, type ObjectStorageResult, type UploadAccess } from '../../../shared/plugin-contracts/object-storage.js'

const grant = { permissions: ['upload', 'download', 'stat', 'delete'] as const, maxUploadBytes: 100, maxAccessTtlSeconds: 60 }
const mutableGrant = () => ({ ...grant, permissions: [...grant.permissions] })
function unwrap<T>(result: ObjectStorageResult): T { if (!result.ok) throw new ObjectStorageError(result.error.code, result.error.message); return result.value as T }
caseTest('filesystem storage tickets enforce identity exact bytes metadata and atomic object layout', { category: 'unit', reason: 'Real gateway and HTTP transfer exercise permissions, tampering, old sidecar collisions and interrupted uploads without business services.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'fs-storage-'))
  const settings = { schemaVersion: 1 as const, stores: { local: { provider: 'fs' as const, root, basePrefix: 'plugins/' } }, bindings: { 'storage-a': { store: 'local', ...mutableGrant() }, 'storage-b': { store: 'local', ...mutableGrant() } } }
  checkpoint.deepEqual(checkedObjectStorageConfig(settings), settings)
  checkpoint.throws(() => checkObjectStorageHostDeclaration({ hostApi: 'server-v2', objectStorage: mutableGrant() }), /server-v3/)
  checkpoint.throws(() => checkedObjectStorageConfig({ ...settings, stores: { local: { ...settings.stores.local, root: root + '/../escape' } } }))
  const gateway = new PluginObjectStorageGateway(settings)
  const server = createServer((incoming, response) => {
    void gateway.transfer(incoming, response, new URL(incoming.url!, 'http://localhost')).catch(error => { if (!response.destroyed) { response.writeHead(error.status ?? 500); response.end() } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  gateway.setTransferOrigin(() => origin)
  const session = await gateway.provision('storage-a', mutableGrant()), peer = await gateway.provision('storage-b', mutableGrant())
  let sequence = 0
  const invoke = async <T>(method: string, input: unknown) => unwrap<T>(await session.handle(++sequence, method, [input]))
  const put = async (key: string, content: string) => {
    const access = await invoke<UploadAccess>('storage.createUploadAccess', { key, sizeBytes: Buffer.byteLength(content), contentType: 'text/plain', expiresInSeconds: 30 })
    const result = await fetch(access.url, { method: access.method, headers: access.headers, body: content })
    checkpoint.equal(result.status, 200); await result.body?.cancel()
    return access
  }
  const get = (key: string) => invoke<DownloadAccess>('storage.createDownloadAccess', { key, expiresInSeconds: 30 })
  try {
    const largeGateway = new PluginObjectStorageGateway({ ...settings, bindings: { 'storage-c': { store: 'local', permissions: ['upload'], maxUploadBytes: 1024 ** 3, maxAccessTtlSeconds: 60 } } })
    try {
      const large = await largeGateway.provision('storage-c', { permissions: ['upload'], maxUploadBytes: 1024 ** 3, maxAccessTtlSeconds: 60 })
      checkpoint.equal(large.limits.maxUploadBytes, 20 * 1024 * 1024, 'effective grant reflects the real local transfer capacity')
      const over = await large.handle(1, 'storage.createUploadAccess', [{ key: 'too-large', sizeBytes: 20 * 1024 * 1024 + 1, contentType: 'text/plain', expiresInSeconds: 30 }])
      checkpoint.equal(over.ok, false)
      if (!over.ok) checkpoint.equal(over.error.code, 'LIMIT_EXCEEDED')
    } finally { await largeGateway.close() }
    await put('data/a.content-type', 'first')
    const ticket = await put('data/a', 'second')
    for (const [key, expected] of [['data/a.content-type', 'first'], ['data/a', 'second']]) {
      const access = await get(key!)
      const served = await fetch(access.url)
      checkpoint.equal(await served.text(), expected)
      checkpoint.equal(served.headers.get('content-type'), 'text/plain')
    }
    const access = await get('data/a')
    const changed = new URL(access.url); changed.searchParams.set('access', changed.searchParams.get('access')! + 'tampered')
    checkpoint.equal((await fetch(changed)).status, 403)
    checkpoint.equal((await fetch(access.url, { method: 'PUT', body: 'bad' })).status, 403)
    checkpoint.equal((await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: 'short' })).status, 400)
    checkpoint.deepEqual(unwrap(await peer.handle(1, 'storage.stat', [{ key: 'data/a' }])), { found: false }, 'other plugin namespace cannot see stored bytes')
    const readOnly = await gateway.provision('storage-a', { permissions: ['stat'], maxAccessTtlSeconds: 60 })
    const denied = await readOnly.handle(2, 'storage.delete', [{ key: 'data/a' }])
    checkpoint.equal(denied.ok, false)
    if (!denied.ok) checkpoint.equal(denied.error.code, 'NOT_GRANTED')
    readOnly.close()
    const stalled = await invoke<UploadAccess>('storage.createUploadAccess', { key: 'stalled', sizeBytes: 20, contentType: 'text/plain', expiresInSeconds: 30 })
    const client = request(stalled.url, { method: 'PUT', headers: { ...stalled.headers, 'content-length': '20' }, agent: false })
    client.on('error', () => {})
    await new Promise<void>(resolve => client.write('first', () => resolve()))
    checkpoint.equal((await invoke<{ found: boolean }>('storage.stat', { key: 'data/a' })).found, true, 'an incomplete body holds no plugin queue')
    const disconnected = new Promise<void>(resolve => client.once('close', resolve))
    client.destroy()
    await disconnected
    await put('after-disconnect', 'healthy')
    checkpoint.equal((await readdir(root)).some(file => file.startsWith('.upload-')), false)
    await invoke('storage.delete', { key: 'data/a' })
    await invoke('storage.delete', { key: 'data/a' })
    checkpoint.deepEqual(await invoke('storage.stat', { key: 'data/a' }), { found: false })
    checkpoint.equal((await fetch(access.url)).status, 404)
    await session.drain(100)
    const closed = await session.handle(++sequence, 'storage.stat', [{ key: 'data/a' }])
    checkpoint.equal(closed.ok, false)
  } finally { await gateway.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})
caseTest('stalled local uploads expire without committing and expired tickets cannot be reused', { category: 'unit', reason: 'A real short-lived ticket aborts an incomplete HTTP upload at expiry, commits no object, and cannot authorize a retry; fresh tickets remain usable.', timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'fs-storage-deadline-'))
  let origin = ''
  const provider = new FsStorage({ provider: 'fs', root, basePrefix: 'plugins/' }, () => origin)
  let transferFailure: { status?: number } | undefined
  const server = createServer((incoming, response) => {
    void provider.transfer(incoming, response, new URL(incoming.url!, 'http://localhost')).catch(error => { transferFailure = error; if (!response.destroyed) { response.writeHead(error.status ?? 500); response.end() } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  await provider.ready(AbortSignal.timeout(1000))
  try {
    const access = await provider.createUploadAccess({ key: 'plugins/a/stalled', sizeBytes: 20, contentType: 'text/plain', expiresInSeconds: 2 }, AbortSignal.timeout(1000))
    const client = request(access.url, { method: 'PUT', headers: { ...access.headers, 'content-length': '20' }, agent: false })
    client.on('error', () => {})
    const closed = new Promise<void>(resolve => client.once('close', resolve))
    await new Promise<void>((resolve, reject) => client.write('partial', error => error ? reject(error) : resolve()))
    await closed
    checkpoint.equal(transferFailure?.status, 408, 'the accepted in-flight reader expires, rather than rejecting an already expired ticket')
    checkpoint.ok(Date.now() >= Date.parse(access.expiresAt), 'the original ticket deadline ended the stalled upload')
    checkpoint.deepEqual(await provider.stat('plugins/a/stalled', AbortSignal.timeout(1000)), { found: false })
    checkpoint.deepEqual(await readdir(root), [], 'expiry leaves neither a published object nor temporary upload state')
    const reused = await fetch(access.url, { method: access.method, headers: access.headers, body: 'x'.repeat(20) })
    checkpoint.equal(reused.status, 403, 'the same expired upload capability cannot be reused with a complete body')
    await reused.body?.cancel()
    checkpoint.deepEqual(await provider.stat('plugins/a/stalled', AbortSignal.timeout(1000)), { found: false })
    const next = await provider.createUploadAccess({ key: 'plugins/a/next', sizeBytes: 2, contentType: 'text/plain', expiresInSeconds: 60 }, AbortSignal.timeout(1000))
    checkpoint.equal((await fetch(next.url, { method: 'PUT', headers: next.headers, body: 'ok' })).status, 200)
    checkpoint.equal((await provider.stat('plugins/a/next', AbortSignal.timeout(1000))).found, true)
  } finally { provider.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
})

caseTest('explicit invalid storage configuration is rejected before infrastructure and never selects local defaults', { category: 'unit', reason: 'Actual startup boundary distinguishes absent configuration from malformed programmatic inputs without acquiring a database or filesystem backend.' }, async () => {
  const { createBusinessHost } = await import('../../../service/business-host/src/runtime/server.js')
  for (const objectStorage of [null, false, '']) {
    await checkpoint.rejects(createBusinessHost({ dataDir: tmpdir(), token: 'management', callToken: 'calls', objectStorage } as unknown as import('../../../service/business-host/src/runtime/server.js').BusinessHostOptions), /Invalid object storage fields/)
  }
  await checkpoint.rejects(createBusinessHost({ dataDir: tmpdir(), token: 'management', callToken: 'calls' } as import('../../../service/business-host/src/runtime/server.js').BusinessHostOptions), /PostgreSQL configuration is required/)
})

caseTest('filesystem aliases reject overlapping plugin spaces before issuing any capability and preserve existing objects', { category: 'unit', reason: 'Real directory aliases, gateway admission and signed HTTP transfers reproduce the cross-plugin read/delete boundary and retain valid independent stores.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fs-storage-alias-'))
  const root = join(directory, 'objects'), alias = join(directory, 'linked'), separate = join(directory, 'separate')
  await mkdir(root)
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const settings = (otherRoot: string) => ({ schemaVersion: 1 as const, stores: {
    first: { provider: 'fs' as const, root: otherRoot, basePrefix: 'plugins/' },
    second: { provider: 'fs' as const, root, basePrefix: 'plugins/a/' },
  }, bindings: { a: { store: 'first', ...mutableGrant() }, b: { store: 'second', ...mutableGrant() } } })
  for (const otherRoot of [root, root + '/', directory + '//objects']) checkpoint.throws(() => checkedObjectStorageConfig(settings(otherRoot)), /Overlapping/)
  const windows = settings('C:\\Objects\\')
  windows.stores.second.root = 'c:/objects'
  checkpoint.throws(() => checkedObjectStorageConfig(windows), /Overlapping/)
  const original = settings(separate)
  let gateway = new PluginObjectStorageGateway(original)
  const server = createServer((request, response) => {
    void gateway.transfer(request, response, new URL(request.url!, 'http://localhost')).catch(error => { response.writeHead(error.status ?? 500); response.end() })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  gateway.setTransferOrigin(() => origin)
  try {
    const owner = await gateway.provision('b', mutableGrant())
    const access = unwrap<UploadAccess>(await owner.handle(1, 'storage.createUploadAccess', [{ key: 'secret', sizeBytes: 7, contentType: 'text/plain', expiresInSeconds: 30 }]))
    const uploaded = await fetch(access.url, { method: access.method, headers: access.headers, body: 'private' })
    checkpoint.equal(uploaded.status, 200); await uploaded.body?.cancel()
    const file = join(root, (await readdir(root))[0]!), before = await readFile(file)
    await gateway.close()
    for (const first of ['a', 'b']) {
      gateway = new PluginObjectStorageGateway(settings(alias))
      gateway.setTransferOrigin(() => origin)
      await checkpoint.rejects(gateway.provision(first, mutableGrant()), /Overlapping/)
      checkpoint.deepEqual(await readFile(file), before)
      await gateway.close()
    }
    gateway = new PluginObjectStorageGateway(original)
    gateway.setTransferOrigin(() => origin)
    const peer = await gateway.provision('a', mutableGrant()), restored = await gateway.provision('b', mutableGrant())
    checkpoint.deepEqual(unwrap(await peer.handle(1, 'storage.stat', [{ key: 'b/secret' }])), { found: false })
    unwrap(await peer.handle(2, 'storage.delete', [{ key: 'b/secret' }]))
    checkpoint.equal(unwrap<{ found: boolean }>(await restored.handle(1, 'storage.stat', [{ key: 'secret' }])).found, true)
    const read = unwrap<DownloadAccess>(await restored.handle(2, 'storage.createDownloadAccess', [{ key: 'secret', expiresInSeconds: 30 }]))
    checkpoint.equal(await (await fetch(read.url)).text(), 'private')
  } finally { await gateway.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }) }
})
