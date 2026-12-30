// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { prepareSelectedSkill } from './skill-publish-fixture.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { clientPackageMaximumBytes, packageObjectKey, publishObjectKey, type PublishedResource, type PublishManifest, type ResourcePackage, type UploadTicketTransport } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedUploadTicketTransport, putUploadTicket } from '../../../domain/agent-resources/src/client/upload-transport.js'
import { resourcePublicationStore } from '../../../domain/agent-resources/src/service/store.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { resourceAcquisition } from '../../../domain/agent-resources/src/client/acquisition.js'
import { mcpRemovalPlans } from '../../../domain/agent-resources/src/client/mcp-removal.js'
import { checkedPackage, verifyPackageDigest } from '../../../domain/agent-resources/src/shared/validation.js'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { createPluginContext } from '../../../../framework/shared/plugin-contracts/plugin-context.js'
import { parseMcpImport } from '../../../domain/agent-resources/src/client/mcp-import-parser.js'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const mockFacilities = new Map<string, Map<string, { bytes: Buffer; contentType: string }>>()
const mockFacilityServer = createServer((req, res) => {
  const [, facility, ...parts] = (req.url ?? '').split('/')
  const key = parts.map(decodeURIComponent).join('/')
  const objects = mockFacilities.get(facility ?? '')
  if (!objects) { res.writeHead(404); res.end(); return }
  if (req.method === 'PUT') {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => { objects.set(key, { bytes: Buffer.concat(chunks), contentType: 'application/json' }); res.writeHead(200); res.end() })
  } else {
    const object = objects.get(key)
    if (object) { res.writeHead(200, { 'content-type': object.contentType }); res.end(object.bytes) }
    else { res.writeHead(404); res.end() }
  }
})
let mockFacilityBase = ''
const ensureMockFacility = async () => {
  if (!mockFacilityServer.listening) await new Promise<void>(resolve => mockFacilityServer.listen(0, '127.0.0.1', resolve))
  mockFacilityServer.unref()
  const address = mockFacilityServer.address()
  if (!address || typeof address === 'string') throw new Error('Object facility test server failed to start')
  mockFacilityBase = `http://127.0.0.1:${address.port}`
}
const skill = (): ResourcePackage => {
  const primary = Buffer.from('---\nname: test-skill\n---\n# Skill'), attachment = Buffer.from('fixture')
  return { definition: { category: 'skill', name: 'test-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: primary.toString('utf8') } }, files: [
    { path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) },
    { path: 'references/help.txt', content: attachment.toString('base64'), sha256: digest(attachment) },
  ], dependencies: [] }
}
caseTest('按发布文件识别新版 Skill 路径，并在获取、启动、下载及版本对照时核对读取能力', {
  category: 'unit', reason: '隔离服务完成发布和对象校验，旧路径可按原协议读取，新路径不会被缺少能力的客户端取得。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-skill-path-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const options = await invoke({ action: 'publication.publish-options' }) as { skillPathVersion: number }
    assert.equal(options.skillPathVersion, 2)
    const { id } = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    for (const path of ['.git/index', '资料/.teams-resource.json', '资料/../帮助.md', '目录/CON', 'SKILL.md/子项.txt']) {
      const invalid = skill()
      invalid.files[1].path = path
      assert.throws(() => checkedPackage(invalid), /路径/)
      await assert.rejects(invoke({ action: 'version.publish.ticket', id, version: '1.0.0', manifest: manifestOf(invalid) }), /路径/)
    }
    for (const extended of [false, true]) {
      const version = extended ? '2.0.0' : '1.0.0'
      const bundle = skill()
      if (extended) {
        bundle.files[1].path = '参考 资料/使用 说明.md'
        bundle.files.push({ ...bundle.files[1], path: '.gitignore' })
      }
      const manifest = manifestOf(bundle)
      const ticket = await invoke({ action: 'version.publish.ticket', id, version, manifest }) as { uploadToken: string; ticket: UploadTicketTransport }
      await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(JSON.stringify(bundle)))
      const published = await invoke({ action: 'version.publish', id, version, manifest, uploadToken: ticket.uploadToken }) as PublishedResource
      assert.equal(published.versions.at(-1)!.skillPathVersion, extended ? 2 : undefined)
      for (const action of ['resource.get', 'resource.launch-get']) {
        const request = { action, id, version, contractVersion: 2 }
        if (extended) await assert.rejects(invoke(request), /升级资源客户端/)
        else await invoke(request)
        await invoke({ ...request, skillPathVersion: 2 })
        await assert.rejects(invoke({ ...request, skillPathVersion: 3 }), /无效 Skill 路径版本/)
        await assert.rejects(invoke({ ...request, other: 2 }), /字段/)
      }
      for (const purpose of [undefined, 'get', 'launch', 'publish-compare']) {
        const reference = { id, version, ...(purpose ? { purpose } : {}) }
        const resolve = (fields: object) => invoke({ action: 'resource.content.resolve', reference: { ...reference, ...fields } })
        if (extended) await assert.rejects(resolve({}), /升级资源客户端/)
        else await resolve({})
        await assert.rejects(resolve({ skillPathVersion: '2' }), /无效 Skill 路径版本/)
        await assert.rejects(resolve({ other: 2 }), /无效内容引用/)
        const descriptor = await resolve({ skillPathVersion: 2 }) as { key: string }
        assert.deepEqual(checkedPackage(JSON.parse(objects.get(descriptor.key)!.bytes.toString('utf8'))), bundle)
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

const skillVariant = (heading: string): ResourcePackage => {
  const primary = Buffer.from(`---\nname: test-skill\n---\n${heading}`), attachment = Buffer.from(`attachment-${heading}`)
  return { definition: { category: 'skill', name: 'test-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: primary.toString('utf8') } }, files: [
    { path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) },
    { path: 'references/help.txt', content: attachment.toString('base64'), sha256: digest(attachment) },
  ], dependencies: [] }
}
const manifestOf = (bundle: ResourcePackage, nonce = randomUUID().replaceAll('-', '')): PublishManifest => {
  const serialized = JSON.stringify(bundle)
  const packageSha = digest(serialized)
  return { definition: bundle.definition, files: bundle.files.map(({ path, sha256, executable }) => ({ path, sha256, ...(executable ? { executable } : {}) })), dependencies: bundle.dependencies, objectKey: publishObjectKey(packageSha, nonce), packageSha256: packageSha, packageBytes: Buffer.byteLength(serialized) }
}

const makeStorage = (): { storage: PluginObjectStorage; objects: Map<string, { bytes: Buffer; contentType: string }> } => {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>()
  const facility = randomUUID()
  mockFacilities.set(facility, objects)
  const storage: PluginObjectStorage = {
    limits: { permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
    async createUploadAccess({ key }) { return { key, url: `${mockFacilityBase}/${facility}/${key.split('/').map(encodeURIComponent).join('/')}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } } },
    async createDownloadAccess({ key }) { return { key, url: `${mockFacilityBase}/${facility}/${key.split('/').map(encodeURIComponent).join('/')}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'GET' } },
    async stat({ key }) { const object = objects.get(key); return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: digest(object.bytes) } : { found: false } },
    async delete() { throw new Error('objectStorage.delete must never be called by agent-resources-server') },
  }
  return { storage, objects }
}

const startServer = async (root: string, storage: PluginObjectStorage, subject: string) => {
  await ensureMockFacility()
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
  let settleMigration: () => void = () => {}
  const migrated = new Promise<void>(resolve => { settleMigration = resolve })
  const baseLogger = { info: () => settleMigration(), warn: () => {}, error: () => settleMigration() }
  const logger = Object.assign((_id?: string) => baseLogger, baseLogger)
  const runtime = createPluginContext({
    observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } as unknown as ObserveService,
    logger,
  })
  await agentResourcesServer(runtime.ctx as unknown as Context, { dataDir: root, objectStorage: storage })
  const service = runtime.getService('agent-resources-server') as { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
  if (process.env.ICODE_AGENT_RESOURCES_MIGRATE_LEGACY_PACKAGES !== '1') settleMigration()
  const invoke = (input: unknown, asSubject?: string) => service.call(input, { subject: asSubject ?? subject }, async () => ({ groups: [] }))
  return { invoke, migrated, dispose: () => runtime.dispose() }
}

const exists = async (path: string): Promise<boolean> => { try { await lstat(path); return true } catch { return false } }

const makeFetchableStorage = async (): Promise<{ storage: PluginObjectStorage; objects: Map<string, { bytes: Buffer; contentType: string }>; close: () => Promise<void> }> => {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>()
  const server = createServer((req, res) => {
    const key = (req.url ?? '/').slice(1)
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => { objects.set(key, { bytes: Buffer.concat(chunks), contentType: 'application/json' }); res.writeHead(200); res.end() })
    } else {
      const object = objects.get(key)
      if (object) { res.writeHead(200, { 'content-type': object.contentType }); res.end(object.bytes) }
      else { res.writeHead(404); res.end() }
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('对象存储测试服务未就绪')
  const base = `http://127.0.0.1:${address.port}`
  const storage: PluginObjectStorage = {
    limits: { permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
    async createUploadAccess({ key }) { return { key, url: `${base}/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } } },
    async createDownloadAccess({ key }) { return { key, url: `${base}/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'GET' } },
    async stat({ key }) { const object = objects.get(key); return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: digest(object.bytes) } : { found: false } },
    async delete() { throw new Error('objectStorage.delete must never be called by agent-resources-server') },
  }
  const close = () => new Promise<void>(resolve => server.close(() => resolve()))
  return { storage, objects, close }
}

const makeFetchableCreateOnlyStorage = async (): Promise<{ storage: PluginObjectStorage; objects: Map<string, { bytes: Buffer; contentType: string }>; close: () => Promise<void> }> => {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>()
  const server = createServer((req, res) => {
    const key = (req.url ?? '/').slice(1)
    if (req.method === 'PUT') {
      if (objects.has(key)) { res.writeHead(409); res.end(); return }
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => { objects.set(key, { bytes: Buffer.concat(chunks), contentType: 'application/json' }); res.writeHead(200); res.end() })
    } else {
      const object = objects.get(key)
      if (object) { res.writeHead(200, { 'content-type': object.contentType }); res.end(object.bytes) }
      else { res.writeHead(404); res.end() }
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('对象存储测试服务未就绪')
  const base = `http://127.0.0.1:${address.port}`
  const storage: PluginObjectStorage = {
    limits: { permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
    async createUploadAccess({ key }) { return { key, url: `${base}/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } } },
    async createDownloadAccess({ key }) { return { key, url: `${base}/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'GET' } },
    async stat({ key }) { const object = objects.get(key); return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: digest(object.bytes) } : { found: false } },
    async delete() { throw new Error('objectStorage.delete must never be called by agent-resources-server') },
  }
  const close = () => new Promise<void>(resolve => server.close(() => resolve()))
  return { storage, objects, close }
}

caseTest('object storage publish verifies uploaded bytes and commits the unique object key directly without copy or delete', { category: 'unit', reason: 'Isolated server with an in-memory object facility (upload/download/stat only; delete throws) verifies the ticket→content-upload→streaming verification→publish→get round trip without copying or deleting objects.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-publish-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill()
    const manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadMode: string; objectKey: string; uploadToken: string; ticket: UploadTicketTransport }
    assert.equal(ticket.uploadMode, 'direct')
    assert.equal(ticket.objectKey, manifest.objectKey)
    assert.equal(typeof ticket.ticket.url, 'string', 'the direct ticket carries the object-storage upload URL')
    assert.equal(ticket.ticket.method, 'PUT')
    assert.deepEqual(ticket.ticket.successStatuses, [200])
    assert.equal(ticket.ticket.body.kind, 'raw')
    await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(JSON.stringify(bundle), 'utf8'))
    const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }) as PublishedResource
    assert.equal(published.versions[0].objectKey, manifest.objectKey)
    assert.equal(objects.has(ticket.objectKey), true, 'the verified unique object is committed directly without delete')
    assert.equal(objects.has(packageObjectKey(manifest.packageSha256)), false, 'no secondary copy to deterministic key is performed')
    assert.equal(published.versions[0].sha256, manifest.packageSha256)
    assert.equal(published.versions[0].bytes, manifest.packageBytes)
    await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: created.id, version: '1.0.0', objectKey: ticket.objectKey, uploadToken: ticket.uploadToken } }), /无效资源标识/, 'post-publish overwrite via upload.resolve is rejected')
    const response = await invoke({ action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
    assert.equal('download' in response, false, 'resource.get must not expose bare storage download URLs')
    assert.equal(response.resource.versions[0].objectKey, manifest.objectKey)
    const resolved = await invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0' } }) as { kind: string; key: string; condition: string; sizeBytes: number; sha256: string; contentType: string }
    assert.deepEqual(resolved, { kind: 'object', key: manifest.objectKey, condition: 'none', sizeBytes: manifest.packageBytes, sha256: manifest.packageSha256, contentType: 'application/json' })
    const fetched = checkedPackage(JSON.parse(objects.get(resolved.key)!.bytes.toString('utf8')))
    assert.deepEqual(fetched, bundle)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('verifyUploadedPackage rejects an object that grows after ticket stat without buffering the excess bytes', { category: 'unit', reason: 'OBS path-style uploads do not bind PUT size: a race can replace the uploaded object after stat. The verification stream must stop at manifest.packageBytes and never commit the oversized body.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-verify-bound-'))
  try {
    const { storage, objects } = makeStorage()
    await ensureMockFacility()
    const bundle = skill(), manifest = manifestOf(bundle)
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle)), contentType: 'application/json' })
    const originalDownload = storage.createDownloadAccess.bind(storage)
    storage.createDownloadAccess = async input => {
      objects.set(manifest.objectKey, { bytes: Buffer.alloc(manifest.packageBytes + 4 * 1024 * 1024), contentType: 'application/json' })
      return originalDownload(input)
    }
    const store = resourcePublicationStore(root, storage)
    await assert.rejects(store.verifyUploadedPackage(manifest.objectKey, manifest), /超过声明尺寸/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('verifyUploadedPackage rejects non-canonical file content and a Skill body that differs from its definition', { category: 'unit', reason: 'The stream verifier replaces checkedPackage(JSON.parse(...)); it must retain canonical base64 checks and the Skill primary-file/definition consistency invariant.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-verify-content-'))
  try {
    const { storage, objects } = makeStorage()
    await ensureMockFacility()
    const store = resourcePublicationStore(root, storage)
    const mismatched = skill()
    if (mismatched.definition.payload.kind !== 'skill') throw new Error('expected Skill fixture')
    mismatched.definition.payload.content += '\n# Different body'
    const mismatchManifest = manifestOf(mismatched)
    objects.set(mismatchManifest.objectKey, { bytes: Buffer.from(JSON.stringify(mismatched)), contentType: 'application/json' })
    await assert.rejects(store.verifyUploadedPackage(mismatchManifest.objectKey, mismatchManifest), /Skill 主文件与资源定义不一致/)

    const nonCanonical = skill()
    nonCanonical.files[1]!.content = nonCanonical.files[1]!.content.replace(/ZQ==$/, 'ZR==')
    const nonCanonicalManifest = manifestOf(nonCanonical)
    objects.set(nonCanonicalManifest.objectKey, { bytes: Buffer.from(JSON.stringify(nonCanonical)), contentType: 'application/json' })
    await assert.rejects(store.verifyUploadedPackage(nonCanonicalManifest.objectKey, nonCanonicalManifest), /base64 编码非规范形式/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a publish orphan polluted by another account is not registered into any catalog entry and abort revokes the token without delete', { category: 'unit', reason: 'Cross-account object storage: a poisoned orphan key must stay out of every catalog. Abort revokes only the upload token without requiring online delete permission; a fresh unique key then publishes cleanly.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-abort-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill()
    const manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    const polluted = Buffer.from('polluted-by-cross-account')
    objects.set(manifest.objectKey, { bytes: polluted, contentType: 'application/json' })
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }), /对象尺寸不符/)
    await assert.rejects(invoke({ action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }), /资源已下架或未上架/)
    const unchanged = (await invoke({ action: 'publication.list' }) as PublishedResource[]).find(resource => resource.id === created.id)!
    assert.equal(unchanged.status, 'draft')
    assert.deepEqual(unchanged.versions, [], 'a rejected upload must not register any version')
    assert.equal(objects.get(manifest.objectKey)!.bytes, polluted)
    const aborted = await invoke({ action: 'version.publish.abort', id: created.id, version: '1.0.0', objectKey: manifest.objectKey, uploadToken: ticket.uploadToken }) as { aborted: boolean }
    assert.equal(aborted.aborted, true)
    assert.equal((await storage.stat({ key: manifest.objectKey })).found, true, 'abort revokes token without calling objectStorage.delete')
    await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: created.id, version: '1.0.0', objectKey: manifest.objectKey, uploadToken: ticket.uploadToken } }), /无效资源标识/, 'the relay upload channel is gone with the direct data plane')
    const freshManifest = manifestOf(bundle)
    const retry = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest: freshManifest }) as { uploadToken: string }
    objects.set(freshManifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest: freshManifest, uploadToken: retry.uploadToken }) as PublishedResource
    assert.equal(published.versions[0].sha256, freshManifest.packageSha256)
    assert.equal(published.versions[0].objectKey, freshManifest.objectKey)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('version.publish rejects when the uploaded object size does not match the manifest', { category: 'unit', reason: 'Server-side stat verifies byte count; a size mismatch is an explicit failure, not a silent catalog write.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-mismatch-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const manifest = manifestOf(skill())
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from('wrong size', 'utf8'), contentType: 'application/json' })
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }), /对象尺寸不符/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('version.publish rejects an equal-length polluted orphan before it enters the catalog', { category: 'unit', reason: 'fs reports the object digest as stat.changeTag and rejects equal-length pollution early; OBS uses an opaque ETag, so the server streaming seal performs the authoritative digest and package-content checks before catalog registration.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-equal-length-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill()
    const manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.alloc(manifest.packageBytes, 7), contentType: 'application/json' })
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }), /对象内容与发布摘要不符/)
    await assert.rejects(invoke({ action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }), /资源已下架或未上架/)
    const unchanged = (await invoke({ action: 'publication.list' }) as PublishedResource[]).find(resource => resource.id === created.id)!
    assert.equal(unchanged.status, 'draft')
    assert.deepEqual(unchanged.versions, [], 'a rejected upload must not register any version')
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }) as PublishedResource
    assert.equal(published.versions[0].sha256, manifest.packageSha256)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('version.publish rejects when the object was never uploaded to the facility', { category: 'unit', reason: 'Publish without a prior upload is an explicit failure; the server does not write a catalog entry for a missing object.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-not-uploaded-'))
  try {
    const { storage } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const manifest = manifestOf(skill())
    await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest })
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest }), /对象未上传/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.get lazily migrates a legacy version with an intact disk package at request time', { category: 'unit', reason: 'A version record without objectKey whose disk package is intact is migrated on demand (stat hit → backfill only) so upgraded deployments do not need the startup env switch for intact legacy data.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-lazy-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID(), id = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const bytes = Buffer.byteLength(serialized)
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    await mkdir(join(root, 'packages', id), { recursive: true })
    await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
    objects.set(packageObjectKey(sha), { bytes: Buffer.from(serialized, 'utf8'), contentType: 'application/json' })
    const { invoke } = await startServer(root, storage, subject)
    const response = await invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
    assert.equal(response.resource.versions[0].objectKey, packageObjectKey(sha))
    const migrated = await resourcePublicationStore(root, storage).read()
    assert.equal(migrated.resources.find(item => item.id === id)!.versions[0].objectKey, packageObjectKey(sha))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.get rejects a polluted orphan object during lazy migration and keeps the disk package', { category: 'unit', reason: 'A pre-existing object whose changeTag differs from the catalog digest must not be trusted: lazy migration fails explicitly, does not backfill objectKey, and does not delete the only intact disk copy.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-polluted-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID(), id = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const bytes = Buffer.byteLength(serialized)
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    await mkdir(join(root, 'packages', id), { recursive: true })
    await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
    objects.set(packageObjectKey(sha), { bytes: Buffer.from('polluted-by-cross-account'), contentType: 'application/json' })
    const { invoke } = await startServer(root, storage, subject)
    await assert.rejects(invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }), /尺寸不符/)
    const migrated = await resourcePublicationStore(root, storage).read()
    assert.equal(migrated.resources.find(item => item.id === id)!.versions[0].objectKey, undefined, 'objectKey is not backfilled for a polluted object')
    assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), true, 'the only intact disk copy is kept')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.get rejects an equal-length polluted object during lazy migration and keeps the disk package', { category: 'unit', reason: 'fs reports the real sha256 as changeTag, so equal-length pollution (same byte count, different content) is detectable: migration rejects, does not backfill objectKey, and keeps the only intact disk copy.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-eqlen-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID(), id = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const bytes = Buffer.byteLength(serialized)
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    await mkdir(join(root, 'packages', id), { recursive: true })
    await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
    objects.set(packageObjectKey(sha), { bytes: Buffer.alloc(serialized.length, 0x20), contentType: 'application/json' })
    const { invoke } = await startServer(root, storage, subject)
    await assert.rejects(invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }), /等长污染/)
    const migrated = await resourcePublicationStore(root, storage).read()
    assert.equal(migrated.resources.find(item => item.id === id)!.versions[0].objectKey, undefined, 'objectKey is not backfilled for an equal-length polluted object')
    assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), true, 'the only intact disk copy is kept')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('lazy migration keeps the disk copy when the existing object changeTag is an opaque OBS ETag (not a content digest)', { category: 'unit', reason: 'OBS reports an opaque quoted-MD5 ETag as changeTag, not a content digest; migration accepts by size (§16③ residual) and backfills objectKey, but must not delete the only verifiable good disk copy.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-etag-disk-'))
  try {
    const objects = new Map<string, { bytes: Buffer; contentType: string }>()
    const storage: PluginObjectStorage = {
      limits: { permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
      async createUploadAccess({ key }) { return { key, url: `https://object-facility.invalid/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } } },
      async createDownloadAccess({ key }) { return { key, url: `https://object-facility.invalid/${key}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'GET' } },
      async stat({ key }) { const object = objects.get(key); return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: `"${createHash('md5').update(object.bytes).digest('hex')}"` } : { found: false } },
      async delete() { throw new Error('objectStorage.delete must never be called by agent-resources-server') },
    }
    const subject = randomUUID(), id = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const bytes = Buffer.byteLength(serialized)
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    await mkdir(join(root, 'packages', id), { recursive: true })
    await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
    objects.set(packageObjectKey(sha), { bytes: Buffer.from(serialized, 'utf8'), contentType: 'application/json' })
    const { invoke } = await startServer(root, storage, subject)
    const response = await invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
    assert.equal(response.resource.versions[0].objectKey, packageObjectKey(sha))
    const migrated = await resourcePublicationStore(root, storage).read()
    assert.equal(migrated.resources.find(item => item.id === id)!.versions[0].objectKey, packageObjectKey(sha), 'objectKey is backfilled by size trust')
    assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), true, 'the disk copy is kept because the ETag cannot prove content')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('upload tokens are per-account and lazily expire: a flood by one account cannot block all publishing', { category: 'unit', reason: 'The upload-token table is scoped per account with lazy expiry (>1h) and rollback on ticket-issuance failure, so a single account flooding tickets cannot exhaust a global cap and block every account.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-token-quota-'))
  try {
    const { storage } = makeStorage()
    const flooder = randomUUID(), publisher = randomUUID()
    const { invoke } = await startServer(root, storage, flooder)
    const owned = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: flooder }, visibility: { kind: 'private' }, name: 'flood-skill', category: 'skill', toolType: null }) as { id: string }
    for (let index = 0; index < 32; index += 1) {
      const manifest = { ...manifestOf(skill()), packageSha256: digest(`flood-${index}`), objectKey: publishObjectKey(digest(`flood-${index}`), randomUUID().replaceAll('-', '')) }
      await invoke({ action: 'version.publish.ticket', id: owned.id, version: `0.0.${index}`, manifest })
    }
    const manifest33 = { ...manifestOf(skill()), packageSha256: digest('flood-32'), objectKey: publishObjectKey(digest('flood-32'), randomUUID().replaceAll('-', '')) }
    await assert.rejects(invoke({ action: 'version.publish.ticket', id: owned.id, version: '0.0.32', manifest: manifest33 }), /配额/)
    const other = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: publisher }, visibility: { kind: 'private' }, name: 'other-skill', category: 'skill', toolType: null }, publisher) as { id: string }
    const otherManifest = manifestOf(skill())
    const otherTicket = await invoke({ action: 'version.publish.ticket', id: other.id, version: '1.0.0', manifest: otherManifest }, publisher) as { uploadToken: string }
    assert.ok(otherTicket.uploadToken)
    const catalog = await resourcePublicationStore(root, storage).read()
    for (const entry of Object.values(catalog.uploadTokens ?? {})) entry.issuedAt = new Date(Date.now() - 7200_000).toISOString()
    await resourcePublicationStore(root, storage).update(data => { Object.assign(data.uploadTokens ??= {}, catalog.uploadTokens) })
    const retry = await invoke({ action: 'version.publish.ticket', id: owned.id, version: '0.0.33', manifest: manifest33 })
    assert.ok((retry as { uploadToken?: string }).uploadToken)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.get rejects a legacy version whose disk package is absent (pre-object-storage binary)', { category: 'unit', reason: 'A version without objectKey and without an intact disk package cannot be served; the server fails explicitly instead of silently falling back to inline storage.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-missing-'))
  try {
    const { storage } = makeStorage()
    const subject = randomUUID(), id = randomUUID()
    const store = resourcePublicationStore(root, storage)
    const legacy: PublishedResource = { id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest('legacy'), bytes: 42, credentialRefs: [], createdAt: new Date().toISOString() }] }
    await store.update(data => { data.resources.push(legacy) })
    const { invoke } = await startServer(root, storage, subject)
    await assert.rejects(invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }), /资源版本早于对象存储发布机制/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('lazy migration accepts an existing object whose changeTag is an OBS-style ETag (size match only)', { category: 'unit', reason: 'OBS returns the HEAD ETag (quoted MD5) as changeTag, not a sha256; migration must accept a size-matching existing object regardless of the changeTag value (fs and OBS alike) so intact legacy versions migrate instead of failing forever.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-etag-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID(), id = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const bytes = Buffer.byteLength(serialized)
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    await mkdir(join(root, 'packages', id), { recursive: true })
    await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
    objects.set(packageObjectKey(sha), { bytes: Buffer.from(serialized, 'utf8'), contentType: 'application/json' })
    const { invoke } = await startServer(root, storage, subject)
    const response = await invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
    assert.equal(response.resource.versions[0].objectKey, packageObjectKey(sha))
    const migrated = await resourcePublicationStore(root, storage).read()
    assert.equal(migrated.resources.find(item => item.id === id)!.versions[0].objectKey, packageObjectKey(sha))
    assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), false, 'the disk copy is cleaned up after a successful migration')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('legacy disk packages migrate to content-addressed object keys via detached background migration and stay idempotent on rerun', { category: 'unit', reason: 'A fetchable HTTP-backed facility verifies the detached background migration (after ctx.provide, no longer blocking startup) uploads each legacy package via signed access, sets objectKey, deletes the disk artifact, writes a marker, and skips entirely on the second startup.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-migrate-'))
  try {
    const { storage, objects, close } = await makeFetchableStorage()
    try {
      const subject = randomUUID(), id = randomUUID()
      const bundle = skill()
      const serialized = JSON.stringify(bundle)
      const sha = digest(serialized)
      const bytes = Buffer.byteLength(serialized)
      const store = resourcePublicationStore(root, storage)
      await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
      await mkdir(join(root, 'packages', id), { recursive: true })
      await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
      process.env.ICODE_AGENT_RESOURCES_MIGRATE_LEGACY_PACKAGES = '1'
      const { invoke, migrated } = await startServer(root, storage, subject)
      await migrated
      const catalog = await resourcePublicationStore(root, storage).read()
      const migratedVersion = catalog.resources.find(item => item.id === id)!.versions.find(item => item.version === '1.0.0')!
      assert.equal(migratedVersion.objectKey, packageObjectKey(sha))
      assert.equal(objects.get(packageObjectKey(sha))?.bytes.length, bytes)
      assert.deepEqual(objects.get(packageObjectKey(sha))!.bytes, Buffer.from(serialized, 'utf8'))
      const response = await invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
      assert.equal(response.resource.versions[0].objectKey, packageObjectKey(sha))
      assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), false)
      assert.equal(await exists(join(root, 'migrations', 'legacy-object-key.done')), true)
      const { invoke: invoke2, migrated: migrated2 } = await startServer(root, storage, subject)
      await migrated2
      const remigrated = await resourcePublicationStore(root, storage).read()
      assert.equal(remigrated.resources.find(item => item.id === id)!.versions.find(item => item.version === '1.0.0')!.objectKey, packageObjectKey(sha))
      assert.equal(objects.has(packageObjectKey(sha)), true)
      assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), false)
    } finally {
      delete process.env.ICODE_AGENT_RESOURCES_MIGRATE_LEGACY_PACKAGES
      await close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('legacy migration fails explicitly without backfilling a wrong key when a disk artifact checksum does not match', { category: 'unit', reason: 'The detached background migration fails explicitly (logged) when a disk artifact checksum does not match the catalog version; it does not backfill a wrong objectKey, does not delete the disk package, and does not refuse startup.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-migrate-corrupt-'))
  try {
    const { storage, close } = await makeFetchableStorage()
    try {
      const subject = randomUUID(), id = randomUUID()
      const bundle = skill()
      const serialized = JSON.stringify(bundle)
      const sha = digest(serialized)
      const bytes = Buffer.byteLength(serialized)
      const store = resourcePublicationStore(root, storage)
      await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
      await mkdir(join(root, 'packages', id), { recursive: true })
      await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized + 'tampered')
      process.env.ICODE_AGENT_RESOURCES_MIGRATE_LEGACY_PACKAGES = '1'
      const { migrated } = await startServer(root, storage, subject)
      await migrated
      assert.equal((await resourcePublicationStore(root, storage).read()).resources.find(item => item.id === id)!.versions[0]!.objectKey, undefined, 'a wrong objectKey is not backfilled')
      assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), true, 'the disk package is not deleted')
    } finally {
      delete process.env.ICODE_AGENT_RESOURCES_MIGRATE_LEGACY_PACKAGES
      await close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('publish manifests must derive the object key from the package digest', { category: 'unit', reason: 'Authorization covers the catalog entry, not a client-supplied key: a shape-valid key that does not match packageObjectKey(packageSha256) is rejected at both ticket and commit time.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-key-derivation-'))
  try {
    const { storage } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const forged = { ...manifestOf(skill()), objectKey: packageObjectKey(digest('other-content')) }
    await assert.rejects(invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest: forged }), /对象键/)
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest: forged }), /对象键/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a mid-publish failure leaves a reusable orphan: re-ticket reuses it instead of 409-ing on create-only backends', { category: 'unit', reason: 'create-only backends would 409 on re-upload of an existing orphan, permanently blocking the content; re-ticketing reuses a content-verified orphan (changeTag === packageSha256) so the publish completes without re-upload.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-orphan-reuse-'))
  try {
    const { storage, close } = await makeFetchableCreateOnlyStorage()
    try {
      const subject = randomUUID()
      const { invoke } = await startServer(root, storage, subject)
      const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
      const bundle = skill()
      const manifest = manifestOf(bundle)
      const serialized = JSON.stringify(bundle)
      const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadMode: string; uploadToken: string; objectKey: string; ticket: UploadTicketTransport }
      assert.equal(ticket.uploadMode, 'direct')
      await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(serialized, 'utf8'))
      const reticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadMode?: string; uploadToken: string }
      assert.ok(!('uploadMode' in reticket), 'no upload is requested for a content-verified orphan')
      assert.ok(reticket.uploadToken, 'a reuse upload token is issued')
      const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: reticket.uploadToken }) as PublishedResource
      assert.equal(published.versions[0].objectKey, manifest.objectKey)
    } finally {
      await close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('获取侧整包摘要复核 detects a post-publish object overwrite (OBS overwrite-window residual narrowed to explicit failure)', { category: 'unit', reason: 'OBS cannot close the overwrite window (§16②, 非本期), but the获取侧 whole-bundle sha256 复核 turns a poisoned download into an explicit failure instead of silent corruption.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-digest-overwrite-'))
  try {
    const { storage, objects, close } = await makeFetchableStorage()
    try {
      const subject = randomUUID()
      const { invoke } = await startServer(root, storage, subject)
      const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
      const bundle = skill()
      const manifest = manifestOf(bundle)
      const serialized = JSON.stringify(bundle)
      const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadMode: string; uploadToken: string; objectKey: string; ticket: UploadTicketTransport }
      assert.equal(ticket.uploadMode, 'direct')
      await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(serialized, 'utf8'))
      await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken })
      const poisonedRaw = Buffer.from(JSON.stringify({ ...bundle, definition: { ...bundle.definition, name: 'poisoned' } }), 'utf8')
      objects.set(manifest.objectKey, { bytes: poisonedRaw, contentType: 'application/json' })
      assert.notEqual(manifest.packageSha256, digest(poisonedRaw), 'the poisoned content has a different digest')
      await assert.rejects(invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0' } }), /尺寸|摘要/)
      assert.throws(() => verifyPackageDigest(poisonedRaw, manifest.packageSha256), /整包摘要/)
    } finally {
      await close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('two pre-claim tickets for the same content target different keys, so neither can overwrite the published object', { category: 'unit', reason: 'Before a content key is claimed, two accounts can both request a ticket for the same content; if both tickets targeted the deterministic content key, the second account could overwrite the first publish after it committed (OBS presigned PUT has no create-only). New publishes use a content key with an unguessable nonce, and claimed content is reused by sha, so a pre-claim ticket can never address a published object.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-preclaim-'))
  try {
    const { storage, objects } = makeStorage()
    const owner = randomUUID(), attacker = randomUUID()
    const { invoke } = await startServer(root, storage, owner)
    const owned = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const hostile = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: attacker }, visibility: { kind: 'private' }, name: 'test-skill', category: 'skill', toolType: null }, attacker) as { id: string }
    const bundle = skill()
    const ownerManifest = manifestOf(bundle), attackerManifest = manifestOf(bundle)
    const ownerTicket = await invoke({ action: 'version.publish.ticket', id: owned.id, version: '1.0.0', manifest: ownerManifest }) as { uploadMode: string; objectKey: string; uploadToken: string }
    const attackerTicket = await invoke({ action: 'version.publish.ticket', id: hostile.id, version: '1.0.0', manifest: attackerManifest }, attacker) as { uploadMode: string; objectKey: string; uploadToken: string }
    assert.notEqual(ownerTicket.objectKey, attackerTicket.objectKey, 'pre-claim tickets must not share the deterministic content key')
    assert.equal(ownerTicket.objectKey, ownerManifest.objectKey)
    assert.equal(attackerTicket.objectKey, attackerManifest.objectKey)
    objects.set(ownerManifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    await invoke({ action: 'version.publish', id: owned.id, version: '1.0.0', manifest: ownerManifest, uploadToken: ownerTicket.uploadToken })
    objects.set(attackerTicket.objectKey, { bytes: Buffer.alloc(ownerManifest.packageBytes, 7), contentType: 'application/json' })
    assert.deepEqual(objects.get(ownerManifest.objectKey)!.bytes, Buffer.from(JSON.stringify(bundle), 'utf8'), 'the published object keeps the owner bytes')
    assert.deepEqual(await invoke({ action: 'version.publish.ticket', id: hostile.id, version: '2.0.0', manifest: attackerManifest }, attacker), { existingObject: true, objectKey: ownerManifest.objectKey })
    const published = await invoke({ action: 'resource.content.resolve', reference: { id: owned.id, version: '1.0.0' } }) as { key: string }
    assert.equal(published.key, ownerManifest.objectKey)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('referenced objects are write-protected: no upload ticket is issued and abort refuses deletion, across accounts', { category: 'unit', reason: 'A content-addressed key referenced by any catalog version must be neither overwritable nor deletable: same-content republishing commits without re-upload, and another account cannot obtain an upload ticket or delete the object.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-referenced-'))
  try {
    const { storage, objects } = makeStorage()
    const owner = randomUUID(), attacker = randomUUID()
    const { invoke } = await startServer(root, storage, owner)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'private' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill(), manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken })

    const reuse = await invoke({ action: 'version.publish.ticket', id: created.id, version: '2.0.0', manifest })
    assert.deepEqual(reuse, { existingObject: true, objectKey: manifest.objectKey })
    const republished = await invoke({ action: 'version.publish', id: created.id, version: '2.0.0', manifest }) as PublishedResource
    assert.deepEqual(republished.versions.map(release => release.version), ['1.0.0', '2.0.0'])

    const hostile = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: attacker }, visibility: { kind: 'private' }, name: 'hostile-skill', category: 'skill', toolType: null }, attacker) as { id: string }
    assert.deepEqual(await invoke({ action: 'version.publish.ticket', id: hostile.id, version: '9.9.9', manifest }, attacker), { existingObject: true, objectKey: manifest.objectKey })
    await assert.rejects(invoke({ action: 'version.publish.abort', id: hostile.id, version: '9.9.9', objectKey: manifest.objectKey }, attacker), /无效放弃发布请求/)
    const attackerBundle = skill()
    attackerBundle.files = attackerBundle.files.map(file => file.path === 'references/help.txt' ? { ...file, content: Buffer.from('hostile-attachment').toString('base64'), sha256: digest(Buffer.from('hostile-attachment')) } : file)
    const attackerTicket = await invoke({ action: 'version.publish.ticket', id: hostile.id, version: '0.0.1', manifest: manifestOf(attackerBundle) }, attacker) as { uploadToken: string }
    await assert.rejects(invoke({ action: 'version.publish.abort', id: hostile.id, version: '9.9.9', objectKey: manifest.objectKey, uploadToken: attackerTicket.uploadToken }, attacker), /发布上传令牌无效/)
    assert.equal((await storage.stat({ key: manifest.objectKey })).found, true)
    await assert.rejects(invoke({ action: 'version.publish', id: hostile.id, version: '9.9.9', manifest }, attacker), /访问权/)
    const victim = await invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0' } }) as { key: string }
    assert.equal(objects.get(victim.key)!.bytes.length, manifest.packageBytes)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('abort cannot affect a committed or in-flight unique object across accounts and post-publish ticket reuse is rejected', { category: 'unit', reason: 'Without online object deletion, abort only revokes a matching unconsumed upload token; another account cannot revoke or overwrite a published or in-flight unique object, and once published the consumed token no longer authorizes any upload (the relay upload.resolve command is gone with the direct data plane).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-abort-isolation-'))
  try {
    const { storage, objects } = makeStorage()
    const owner = randomUUID(), attacker = randomUUID()
    const { invoke } = await startServer(root, storage, owner)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill(), manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    const hostile = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: attacker }, visibility: { kind: 'private' }, name: 'hostile-skill', category: 'skill', toolType: null }, attacker) as { id: string }
    const attackerBundle = skill()
    attackerBundle.files = attackerBundle.files.map(file => file.path === 'references/help.txt' ? { ...file, content: Buffer.from('hostile-attachment').toString('base64'), sha256: digest(Buffer.from('hostile-attachment')) } : file)
    const attackerTicket = await invoke({ action: 'version.publish.ticket', id: hostile.id, version: '0.0.1', manifest: manifestOf(attackerBundle) }, attacker) as { uploadToken: string }
    await assert.rejects(invoke({ action: 'version.publish.abort', id: hostile.id, version: '0.0.1', objectKey: manifest.objectKey }, attacker), /无效放弃发布请求/)
    await assert.rejects(invoke({ action: 'version.publish.abort', id: hostile.id, version: '0.0.1', objectKey: manifest.objectKey, uploadToken: attackerTicket.uploadToken }, attacker), /发布上传令牌无效/)
    await assert.rejects(invoke({ action: 'version.publish.abort', id: hostile.id, version: '0.0.1', objectKey: manifest.objectKey, uploadToken: randomUUID() }, attacker), /发布上传令牌无效/)
    assert.equal(objects.has(manifest.objectKey), true, 'the in-flight object survives every cross-account abort attempt')
    const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }) as PublishedResource
    assert.equal(published.versions[0].objectKey, manifest.objectKey)
    await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: created.id, version: '2.0.0', objectKey: manifest.objectKey, uploadToken: ticket.uploadToken } }), /无效资源标识/, 'the relay upload channel is gone with the direct data plane')
    await assert.rejects(invoke({ action: 'version.publish.abort', id: created.id, version: '1.0.0', objectKey: manifest.objectKey, uploadToken: ticket.uploadToken }), /发布上传令牌无效/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('the server refuses manifests above the client-materializable bound even when storage allows more', { category: 'unit', reason: 'Publishing above clientPackageMaximumBytes would register a version no bundled client can fetch (whole-package base64/JSON strings hit V8 MAX_STRING_LENGTH well below the OBS ceiling); the bound is enforced before ticketing so no bytes are uploaded at all (review P1: 1 GiB storage ceiling vs client materialization).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-client-bound-'))
  try {
    const { storage } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'private' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const manifest = { ...manifestOf(skill()), packageBytes: clientPackageMaximumBytes + 1 }
    await assert.rejects(invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }), /客户端可获取上限/)
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest }), /客户端可获取上限/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an unmigrated legacy version claims its sha256-derived key: a cross-account caller cannot obtain an upload ticket to squat it', { category: 'unit', reason: 'A version without objectKey whose disk package is intact is not yet migrated, but its sha256-derived key is the de-facto claim (releaseClaimsObjectKey); otherwise any logged-in user could read the public sha256 via catalog.list and grab an upload ticket to write polluting bytes to that key, breaking the victim resource.get (P1#1).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-squat-'))
  try {
    const { storage } = makeStorage()
    const owner = randomUUID(), attacker = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const bytes = Buffer.byteLength(serialized)
    const id = randomUUID()
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'legacy-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    await mkdir(join(root, 'packages', id), { recursive: true })
    await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
    const { invoke } = await startServer(root, storage, owner)
    const catalog = await invoke({ action: 'catalog.list' }, attacker) as Array<{ id: string; versions: Array<{ sha256: string }> }>
    assert.equal(catalog.find(item => item.id === id)!.versions[0].sha256, sha)
    const hostile = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: attacker }, visibility: { kind: 'private' }, name: 'hostile-skill', category: 'skill', toolType: null }, attacker) as { id: string }
    const manifest = manifestOf(bundle)
    assert.deepEqual(await invoke({ action: 'version.publish.ticket', id: hostile.id, version: '9.9.9', manifest }, attacker), { existingObject: true, objectKey: packageObjectKey(sha) })
    await assert.rejects(invoke({ action: 'version.publish', id: hostile.id, version: '9.9.9', manifest }, attacker), /对象未上传/)
    assert.equal(await exists(join(root, 'packages', id, '1.0.0.json')), true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a claimant who can only read the original cannot obtain an overwrite ticket (recover escalation removed)', { category: 'unit', reason: 'A read-only user can become a claimant by publishing a version of identical content on the referencing branch (needs only canRead), but must still not obtain an upload ticket for the shared content-addressed key: any claimant-based overwrite authorization would let read permission escalate to write (Claim 1). The ticket returns existingObject and the published object stays intact.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-claimant-nooverwrite-'))
  try {
    const { storage, objects } = makeStorage()
    const owner = randomUUID(), reader = randomUUID()
    const { invoke } = await startServer(root, storage, owner)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill()
    const manifest = manifestOf(bundle)
    const serialized = JSON.stringify(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from(serialized, 'utf8'), contentType: 'application/json' })
    await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken })
    const readerResource = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: reader }, visibility: { kind: 'private' }, name: 'test-skill', category: 'skill', toolType: null }, reader) as { id: string }
    await invoke({ action: 'version.publish', id: readerResource.id, version: '9.9.9', manifest }, reader)
    assert.deepEqual(await invoke({ action: 'version.publish.ticket', id: readerResource.id, version: '9.9.10', manifest }, reader), { existingObject: true, objectKey: manifest.objectKey })
    verifyPackageDigest(objects.get(manifest.objectKey)!.bytes, manifest.packageSha256)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an owner republishing identical content as an unmigrated legacy version repairs the missing object directly without copy or delete', { category: 'unit', reason: 'A legacy version (objectKey undefined, disk package intact, object absent) claims its derived key (releaseClaimsObjectKey). Republishing byte-identical content issues a repair upload token plus a create-only direct ticket bound to preferred.key; the repair ticket is issued only while the object is still missing, a replay is rejected at the storage layer, and version.publish verifies the uploaded object and claims the token with zero copy and zero delete.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-republish-'))
  try {
    const facility = await makeFetchableCreateOnlyStorage()
    const { objects, close } = facility
    const storage: PluginObjectStorage = { ...facility.storage, limits: { ...facility.storage.limits, capabilities: { createOnlyUpload: true, matchChangeTagDownload: true } } }
    try {
      const owner = randomUUID()
      const bundle = skill()
      const serialized = JSON.stringify(bundle)
      const sha = digest(serialized)
      const bytes = Buffer.byteLength(serialized)
      const id = randomUUID()
      const store = resourcePublicationStore(root, storage)
      await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
      await mkdir(join(root, 'packages', id), { recursive: true })
      await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
      assert.equal((await storage.stat({ key: packageObjectKey(sha) })).found, false)
      const { invoke } = await startServer(root, storage, owner)
      const manifest = manifestOf(bundle)
      const ticket = await invoke({ action: 'version.publish.ticket', id, version: '2.0.0', manifest }) as { uploadMode: string; uploadToken: string; objectKey: string; ticket: UploadTicketTransport }
      assert.equal(ticket.uploadMode, 'direct')
      assert.equal(ticket.objectKey, packageObjectKey(sha), 'repair targets the claimed key directly with zero copy/delete')
      assert.equal(typeof ticket.uploadToken, 'string')
      await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(serialized, 'utf8'))
      await assert.rejects(putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from('replayed-pollution', 'utf8')), /直传/, 'a replayed repair ticket PUT is rejected by the create-only storage layer')
      verifyPackageDigest(objects.get(packageObjectKey(sha))!.bytes, sha)
      await assert.rejects(invoke({ action: 'version.publish', id, version: '2.0.0', manifest: { ...manifest, objectKey: ticket.objectKey } }), /缺少修复上传令牌/)
      const published = await invoke({ action: 'version.publish', id, version: '2.0.0', manifest: { ...manifest, objectKey: ticket.objectKey }, uploadToken: ticket.uploadToken }) as PublishedResource
      assert.deepEqual(published.versions.map(release => release.version), ['1.0.0', '2.0.0'])
      assert.equal(published.versions[1].objectKey, packageObjectKey(sha))
      assert.equal(objects.size, 1, 'no extra staging object was created or left behind')
      const legacy = await invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
      assert.equal(legacy.resource.versions[0].objectKey, packageObjectKey(sha))
      verifyPackageDigest(objects.get(packageObjectKey(sha))!.bytes, sha)
    } finally {
      await close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a repair ticket is refused on backends without create-only capability instead of opening an unconditional overwrite window on the claimed key', { category: 'unit', reason: 'The repair ticket targets a shared claimed key referenced by existing publications. On a backend that did not negotiate createOnlyUpload the ticket would be unconditional, so any replay could overwrite published bytes irreversibly (the append-only store has no delete, and once the object exists ticketing walks the existingObject branch and never reissues a repair). Issuing is therefore refused explicitly — no silent unconditional fallback.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-legacy-repair-refused-'))
  try {
    const { storage, objects, close } = await makeFetchableStorage()
    try {
      const owner = randomUUID()
      const bundle = skill()
      const serialized = JSON.stringify(bundle)
      const sha = digest(serialized)
      const bytes = Buffer.byteLength(serialized)
      const id = randomUUID()
      const store = resourcePublicationStore(root, storage)
      await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes, credentialRefs: [], createdAt: new Date().toISOString() }] }) })
      await mkdir(join(root, 'packages', id), { recursive: true })
      await writeFile(join(root, 'packages', id, '1.0.0.json'), serialized)
      assert.equal((await storage.stat({ key: packageObjectKey(sha) })).found, false)
      const { invoke } = await startServer(root, storage, owner)
      const manifest = manifestOf(bundle)
      await assert.rejects(invoke({ action: 'version.publish.ticket', id, version: '2.0.0', manifest }), /create-only|修复票据/, 'a repair ticket on a capability-less backend is refused explicitly')
      assert.equal(objects.size, 0, 'no bytes were written and no overwrite window was opened')
      const bundle2 = skill()
      bundle2.definition.description = 'unique content on a capability-less backend'
      const serialized2 = JSON.stringify(bundle2)
      const manifest2 = manifestOf(bundle2)
      const ticket = await invoke({ action: 'version.publish.ticket', id, version: '2.0.0', manifest: manifest2 }) as { uploadMode: string; uploadToken: string; objectKey: string; ticket: UploadTicketTransport }
      assert.equal(ticket.uploadMode, 'direct')
      await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(serialized2, 'utf8'))
      const published = await invoke({ action: 'version.publish', id, version: '2.0.0', manifest: { ...manifest2, objectKey: ticket.objectKey }, uploadToken: ticket.uploadToken }) as PublishedResource
      assert.deepEqual(published.versions.map(release => release.version), ['1.0.0', '2.0.0'])
    } finally {
      await close()
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a version whose stored bytes exceed a later-lowered maxUploadBytes is not treated as catalog corruption', { category: 'unit', reason: 'The persisted bytes field is historical write fact; a deployment session that lowers maxUploadBytes (or switches to a smaller backend) must not let read() reject the whole catalog, while new publishes above the current limit stay gated at checkedPublishManifest.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-bytes-invariant-'))
  try {
    const loweredLimit = 8 * 1024 * 1024
    const oversizedBytes = loweredLimit + 1
    const { storage, objects } = makeStorage()
    const subject = randomUUID(), id = randomUUID()
    const bundle = skill()
    const serialized = JSON.stringify(bundle)
    const sha = digest(serialized)
    const store = resourcePublicationStore(root, storage)
    await store.update(data => { data.resources.push({ id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'oversized-skill', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: sha, bytes: oversizedBytes, objectKey: packageObjectKey(sha), credentialRefs: [], createdAt: new Date().toISOString() }] }) })
    objects.set(packageObjectKey(sha), { bytes: Buffer.from(serialized, 'utf8'), contentType: 'application/json' })
    const loweredStorage: PluginObjectStorage = { ...storage, limits: { ...storage.limits, maxUploadBytes: loweredLimit } }
    const { invoke } = await startServer(root, loweredStorage, subject)
    const listed = await invoke({ action: 'catalog.list' }) as { id: string }[]
    assert.equal(listed.some(item => item.id === id), true, 'a version whose bytes exceed the current limit is not catalog corruption')
    const got = await invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }) as { resource: PublishedResource }
    assert.equal(got.resource.versions[0].objectKey, packageObjectKey(sha))
    const oversizedManifest = { ...manifestOf(skill()), packageBytes: oversizedBytes }
    await assert.rejects(invoke({ action: 'version.publish.ticket', id, version: '2.0.0', manifest: oversizedManifest }), /超过存储上限/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('client publish orchestration aborts its direct upload attempt when the commit fails', { category: 'unit', reason: 'Drives the real client plugin against the real service over the direct data plane (the client PUTs the ticketed object-storage URL itself): a commit failure after a successful direct upload must issue version.publish.abort with the ticket token, so the service consumes the token while object cleanup stays with the storage lifecycle; a successful publish issues no abort. An uncertain commit must never be reported as definitely unpublished.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-client-abort-'))
  const { storage, objects, close } = await makeFetchableStorage()
  const subject = randomUUID()
  try {
    const { invoke } = await startServer(join(root, 'service'), storage, subject)
    const variant = (name: string, marker: string): ResourcePackage => {
      const primary = Buffer.from(`---\nname: ${name}\n---\n# Skill`), attachment = Buffer.from(marker)
      return { definition: { category: 'skill', name, toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: primary.toString('utf8') } }, files: [
        { path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) },
        { path: 'references/help.txt', content: attachment.toString('base64'), sha256: digest(attachment) },
      ], dependencies: [] }
    }
    const publication = (bundle: ResourcePackage, id: string): PublishedResource => {
      const serialized = JSON.stringify(bundle)
      return { id, owner: { kind: 'personal', subject }, visibility: { kind: 'private' }, name: bundle.definition.name, category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(serialized), bytes: Buffer.byteLength(serialized), credentialRefs: [], createdAt: new Date().toISOString() }] }
    }
    const firstBundle = variant('flow-skill-a', 'first'), secondBundle = variant('flow-skill-c', 'second')
    const local = localResourceLibrary(join(root, 'client'))
    await local.initialize()
    const acquiredFirst = await local.obtain(publication(firstBundle, randomUUID()), firstBundle, '1.0.0')
    const first = { localId: (await local.copy(acquiredFirst.localId, 'flow-skill-a')).resource.id }
    const acquiredSecond = await local.obtain(publication(secondBundle, randomUUID()), secondBundle, '1.0.0')
    const second = { localId: (await local.copy(acquiredSecond.localId, 'flow-skill-c')).resource.id }
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let client!: { call(input: unknown, call?: (pluginId: string, input: any) => Promise<any>): Promise<any> }
    const clientCtx = { effect() {}, provide(_id: string, value: unknown) { client = value as typeof client }, logger: (_id: string) => ({ info() {}, warn() {}, error() {} }) } as unknown as Context
    await agentResources(clientCtx, { dataDir: join(root, 'client') })
    const serverCommands: Array<Record<string, unknown>> = []
    let ticket: { objectKey: string; uploadToken: string } | undefined
    let failCommit = false
    const expectedIdentity = { contractVersion: 1 as const, subject, serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const callPlugin = async (pluginId: string, input: any) => {
      if (pluginId !== 'account-access') throw new Error(`unexpected plugin call: ${pluginId}`)
      if (input.action === 'status') return { account: { subject } }
      if (input.action === 'request-identity') return expectedIdentity
      if (input.action !== 'invoke-bound' || input.componentId !== 'agent-resources-server') throw new Error(`unexpected account-access command: ${input.action}`)
      if (failCommit && input.input.action === 'version.publish') throw new Error('模拟提交失败：网络中断')
      assert.deepEqual(input.expectedIdentity, expectedIdentity)
      serverCommands.push(input.input)
      const result = await invoke(input.input)
      if (input.input.action === 'version.publish.ticket' && result && typeof result === 'object' && 'uploadMode' in result) ticket = result as unknown as { objectKey: string; uploadToken: string }
      return result
    }
    const createdA = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'flow-skill-a', category: 'skill', toolType: null }) as { id: string }
    const preparedFirst = await prepareSelectedSkill(command => client.call(command, callPlugin), { localId: first.localId, target: { kind: 'existing', id: createdA.id }, identity: expectedIdentity })
    const reviewedSource = (await local.capture()).catalog.resources.find(item => item.id === first.localId)!
    assert.equal(preparedFirst.packageSha256, digest(JSON.stringify(await preparePackage(reviewedSource, join(root, 'client')))), 'the reviewed digest binds the exact serialized package')
    const publishedA = await client.call({ action: 'version.publish', target: { kind: 'existing', id: createdA.id }, identity: expectedIdentity, version: '1.0.0', localId: first.localId, selection: preparedFirst.selection, reviewedPackageSha256: preparedFirst.packageSha256, sourceFingerprint: preparedFirst.sourceFingerprint, createCopy: preparedFirst.needsCopy }, callPlugin) as { state: string; publication: { versions: Array<{ sha256: string; objectKey?: string }> } }
    assert.equal(serverCommands.some(item => item.action === 'version.publish.abort'), false, 'a successful publish must not abort')
    assert.equal(publishedA.publication.versions[0]!.sha256, preparedFirst.packageSha256, 'the published version is exactly the reviewed package')
    assert.ok(publishedA.publication.versions[0]!.objectKey, 'the publish result carries the authoritative object key')
    assert.equal(objects.has(publishedA.publication.versions[0]!.objectKey!), true, 'the sealed object of the successful publish is registered')
    const createdC = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'flow-skill-c', category: 'skill', toolType: null }) as { id: string }
    const preparedSecond = await prepareSelectedSkill(command => client.call(command, callPlugin), { localId: second.localId, target: { kind: 'existing', id: createdC.id }, identity: expectedIdentity })
    failCommit = true
    const uncertain = await client.call({ action: 'version.publish', target: { kind: 'existing', id: createdC.id }, identity: expectedIdentity, version: '2.0.0', localId: second.localId, selection: preparedSecond.selection, reviewedPackageSha256: preparedSecond.packageSha256, sourceFingerprint: preparedSecond.sourceFingerprint, createCopy: preparedSecond.needsCopy }, callPlugin)
    assert.equal(uncertain.state, 'unconfirmed')
    assert.match(uncertain.message, /模拟提交失败/)
    assert.equal((await local.published()).some(item => item.localId === second.localId), false)
    failCommit = false
    assert.ok(ticket, 'the failed attempt held an upload ticket')
    assert.equal(objects.has(ticket!.objectKey), true, 'abort revokes the upload token without calling objectStorage.delete')
    const aborts = serverCommands.filter(item => item.action === 'version.publish.abort')
    assert.equal(aborts.length, 1)
    assert.deepEqual(aborts[0], { action: 'version.publish.abort', id: createdC.id, version: '2.0.0', objectKey: ticket!.objectKey, uploadToken: ticket!.uploadToken })
    await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: createdC.id, version: '2.0.0', objectKey: ticket!.objectKey, uploadToken: ticket!.uploadToken } }), /无效资源标识/, 'the relay upload channel is gone with the direct data plane')
    await assert.rejects(invoke({ action: 'version.publish.abort', id: createdC.id, version: '2.0.0', objectKey: ticket!.objectKey, uploadToken: ticket!.uploadToken }), /令牌无效/, 'the abort consumed the upload token')
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('client publish refuses when local content changes between review and publish', { category: 'unit', reason: 'review→publish consistency (review P1 TOCTOU): managed skill directories are user-editable, so the attachment shown in the review popup can change before the user confirms. The digest bound at publish.prepare must gate the re-packaged publish — a mismatch fails explicitly before any ticket or staging upload, a missing digest cannot bypass the review binding, and only a fresh prepare (re-review) publishes the new bytes. 所见即所发：发布前必须核对完整文件（agent-resource-sharing.md）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-client-review-bind-'))
  const { storage, objects, close } = await makeFetchableStorage()
  const subject = randomUUID()
  try {
    const { invoke } = await startServer(join(root, 'service'), storage, subject)
    const primary = Buffer.from('---\nname: flow-skill-a\n---\n# Skill'), attachment = Buffer.from('first')
    const firstBundle: ResourcePackage = { definition: { category: 'skill', name: 'flow-skill-a', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: primary.toString('utf8') } }, files: [
      { path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) },
      { path: 'references/help.txt', content: attachment.toString('base64'), sha256: digest(attachment) },
    ], dependencies: [] }
    const serialized = JSON.stringify(firstBundle)
    const publication: PublishedResource = { id: randomUUID(), owner: { kind: 'personal', subject }, visibility: { kind: 'private' }, name: 'flow-skill-a', category: 'skill', toolType: null, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(serialized), bytes: Buffer.byteLength(serialized), credentialRefs: [], createdAt: new Date().toISOString() }] }
    const local = localResourceLibrary(join(root, 'client'))
    await local.initialize()
    const acquiredFirst = await local.obtain(publication, firstBundle, '1.0.0')
    const first = { localId: (await local.copy(acquiredFirst.localId, 'flow-skill-a')).resource.id }
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    let client!: { call(input: unknown, call?: (pluginId: string, input: any) => Promise<any>): Promise<any> }
    const clientCtx = { effect() {}, provide(_id: string, value: unknown) { client = value as typeof client }, logger: (_id: string) => ({ info() {}, warn() {}, error() {} }) } as unknown as Context
    await agentResources(clientCtx, { dataDir: join(root, 'client') })
    const serverCommands: Array<Record<string, unknown>> = []
    const expectedIdentity = { contractVersion: 1 as const, subject, serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const callPlugin = async (pluginId: string, input: any) => {
      if (pluginId !== 'account-access') throw new Error(`unexpected plugin call: ${pluginId}`)
      if (input.action === 'status') return { account: { subject } }
      if (input.action === 'request-identity') return expectedIdentity
      if (input.action !== 'invoke-bound' || input.componentId !== 'agent-resources-server') throw new Error(`unexpected account-access command: ${input.action}`)
      assert.deepEqual(input.expectedIdentity, expectedIdentity)
      serverCommands.push(input.input)
      return invoke(input.input)
    }
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'flow-skill-a', category: 'skill', toolType: null }) as { id: string }
    const prepared = await prepareSelectedSkill(command => client.call(command, callPlugin), { localId: first.localId, target: { kind: 'existing', id: created.id }, identity: expectedIdentity })
    const entry = (await local.list()).catalog.resources.find(item => item.id === first.localId)
    if (!entry || entry.payload.kind !== 'skill') throw new Error('seeded skill resource missing from the local library')
    await writeFile(join(entry.payload.directory, 'references', 'help.txt'), 'swapped-after-review')
    await assert.rejects(client.call({ action: 'version.publish', target: { kind: 'existing', id: created.id }, identity: expectedIdentity, version: '1.0.0', localId: first.localId, selection: prepared.selection, reviewedPackageSha256: prepared.packageSha256, sourceFingerprint: prepared.sourceFingerprint, createCopy: prepared.needsCopy }, callPlugin), /变化/)
    assert.equal(serverCommands.some(item => item.action !== 'publication.publish-options'), false, 'the digest mismatch is rejected before any ticket or upload')
    assert.equal(objects.size, 0, 'no staging object was written')
    await assert.rejects(client.call({ action: 'version.publish', target: { kind: 'existing', id: created.id }, identity: expectedIdentity, version: '1.0.0', localId: first.localId }, callPlugin), /已核对包摘要/)
    const rePrepared = await prepareSelectedSkill(command => client.call(command, callPlugin), { localId: first.localId, target: { kind: 'existing', id: created.id }, identity: expectedIdentity })
    assert.notEqual(rePrepared.packageSha256, prepared.packageSha256)
    const published = await client.call({ action: 'version.publish', target: { kind: 'existing', id: created.id }, identity: expectedIdentity, version: '1.0.0', localId: first.localId, selection: rePrepared.selection, reviewedPackageSha256: rePrepared.packageSha256, sourceFingerprint: rePrepared.sourceFingerprint, createCopy: rePrepared.needsCopy }, callPlugin) as { state: string; publication: { versions: Array<{ sha256: string }> } }
    assert.equal(published.publication.versions[0]!.sha256, rePrepared.packageSha256, 'only the re-reviewed bytes are published')
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('duplicate versions and withdrawn resources are rejected before ticketing and sealing', { category: 'unit', reason: 'Duplicate version numbers are the most common publish input error; rejecting them at ticket time (before the client uploads anything) and at commit time (before the seal) prevents the post-seal registration failure that strands service-written final-key objects no interface can delete (review P1: sealed-but-unregistered orphans).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-dup-precheck-'))
  const { storage, objects } = makeStorage()
  const subject = randomUUID()
  try {
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const bundle = skill(), manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken })
    const other = skillVariant('# second content')
    const otherManifest = manifestOf(other)
    await assert.rejects(invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest: otherManifest }), /不可覆盖/)
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest: otherManifest }), /不可覆盖/)
    assert.equal(objects.has(otherManifest.objectKey), false, 'no object was written for the refused duplicate version')
    await invoke({ action: 'resource.withdraw', id: created.id })
    await assert.rejects(invoke({ action: 'version.publish.ticket', id: created.id, version: '2.0.0', manifest: otherManifest }), /资源不可发布/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a registration failure after verification consumes the upload token without calling objectStorage.delete', { category: 'unit', reason: 'For non-skill categories the definition/item name mismatch is checked inside store.publish after verifyUploadedPackage and claimUploadToken: registration must fail without entering the catalog, the token stays consumed, and zero objectStorage.delete calls are issued (orphans are left to bucket lifecycle policy).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-register-fail-'))
  const { storage, objects, close } = await makeFetchableStorage()
  const subject = randomUUID()
  try {
    const { invoke } = await startServer(join(root, 'service'), storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-mcp', category: 'mcp', toolType: null }) as { id: string }
    const bundle: ResourcePackage = { definition: { category: 'mcp', name: 'renamed-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }, files: [], dependencies: [] }
    const manifest = manifestOf(bundle)
    const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string }
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }), /资源包与发布项不一致/)
    assert.equal(objects.has(manifest.objectKey), true, 'unreferenced orphan is left to bucket lifecycle policy without online delete')
    await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: created.id, version: '1.0.0', objectKey: manifest.objectKey, uploadToken: ticket.uploadToken } }), /无效资源标识/, 'token was consumed before catalog commit and the relay upload channel is gone')
    const created2 = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'renamed-mcp', category: 'mcp', toolType: null }) as { id: string }
    const manifest2 = manifestOf(bundle)
    const ticket2 = await invoke({ action: 'version.publish.ticket', id: created2.id, version: '1.0.0', manifest: manifest2 }) as { uploadToken: string }
    objects.set(manifest2.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
    const published = await invoke({ action: 'version.publish', id: created2.id, version: '1.0.0', manifest: manifest2, uploadToken: ticket2.uploadToken }) as PublishedResource
    assert.equal(published.versions[0]!.objectKey, manifest2.objectKey)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('agent-resources-server starts without delete permission, requires upload/download/stat, and rejects corrupted OBS uploads before catalog commit', { category: 'unit', reason: 'Verifies minimal objectStorage permissions [upload, download, stat] (no delete method needed) and confirms an OBS-style opaque ETag backend still rejects equal-length tampered content during verifyUploadedPackage before committing to catalog.json.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-obs-zero-delete-'))
  try {
    const { storage, objects, close } = await makeFetchableStorage()
    try {
      const subject = randomUUID()
      for (const missing of ['upload', 'download', 'stat'] as const) {
        const incomplete: PluginObjectStorage = { ...storage, limits: { ...storage.limits, permissions: (['upload', 'download', 'stat'] as const).filter(p => p !== missing) } }
        await assert.rejects(startServer(join(root, `missing-${missing}`), incomplete, subject), new RegExp(`缺少 ${missing}`))
      }
      const obsStorage = {
        limits: { permissions: ['upload', 'download', 'stat'] as const, maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
        createUploadAccess: storage.createUploadAccess,
        createDownloadAccess: storage.createDownloadAccess,
        async stat({ key }: { key: string }) {
          const object = objects.get(key)
          return object ? { found: true as const, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: `"${createHash('md5').update(object.bytes).digest('hex')}"` } : { found: false as const }
        },
      } as unknown as PluginObjectStorage
      const { invoke } = await startServer(join(root, 'obs-zero-delete'), obsStorage, subject)
      const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
      const bundle = skill(), manifest = manifestOf(bundle)
      const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string; objectKey: string }
      objects.set(ticket.objectKey, { bytes: Buffer.alloc(manifest.packageBytes, 0x41), contentType: 'application/json' })
      await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }), /整包摘要不符/)
      await assert.rejects(invoke({ action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }), /资源已下架或未上架/)
      const unchanged = (await invoke({ action: 'publication.list' }) as PublishedResource[]).find(resource => resource.id === created.id)!
      assert.equal(unchanged.status, 'draft')
      assert.deepEqual(unchanged.versions, [], 'a rejected upload must not register any version')
      objects.set(ticket.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
      const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }) as PublishedResource
      assert.equal(published.versions[0]!.objectKey, ticket.objectKey)
    } finally { await close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.content.resolve selects conditional vs unconditional mode from storage capabilities and enforces strict authorization', { category: 'unit', reason: 'Verifies both fs-style conditional backends and OBS-style unconditional backends produce exact download descriptors while enforcing withdrawn/launch read rules; the publish path is a direct ticket whose transport shape is the storage backend projection (the relay upload.resolve channel is gone with the direct data plane).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-content-stream-resolve-'))
  try {
    for (const capable of [true, false]) {
      const dir = join(root, capable ? 'conditional' : 'unconditional')
      const { storage, objects } = makeStorage()
      const configured: PluginObjectStorage = {
        ...storage,
        limits: { ...storage.limits, capabilities: { createOnlyUpload: capable, matchChangeTagDownload: capable } },
      }
      const owner = randomUUID(), reader = randomUUID(), outsider = randomUUID()
      const { invoke } = await startServer(dir, configured, owner)
      const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
      const bundle = skill()
      const manifest = manifestOf(bundle)
      const ticket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadMode: string; uploadToken: string; objectKey: string; ticket: UploadTicketTransport }
      assert.equal(ticket.uploadMode, 'direct')
      assert.equal(ticket.ticket.key, ticket.objectKey)
      assert.equal(ticket.ticket.method, 'PUT')
      await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(JSON.stringify(bundle), 'utf8'))
      await invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken })
      await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: created.id, version: '1.0.0', objectKey: ticket.objectKey, uploadToken: ticket.uploadToken } }), /无效资源标识/)
      await assert.rejects(invoke({ action: 'resource.content.upload.resolve', reference: { id: created.id, version: '2.0.0', objectKey: ticket.objectKey, uploadToken: ticket.uploadToken } }), /无效资源标识/)
      const resolved = await invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0' } }, reader) as { kind: string; key: string; changeTag?: string; condition?: string; sizeBytes: number; sha256: string; contentType: string }
      if (capable) {
        assert.deepEqual(resolved, { kind: 'object', key: manifest.objectKey, changeTag: manifest.packageSha256, sizeBytes: manifest.packageBytes, sha256: manifest.packageSha256, contentType: 'application/json' })
      } else {
        assert.deepEqual(resolved, { kind: 'object', key: manifest.objectKey, condition: 'none', sizeBytes: manifest.packageBytes, sha256: manifest.packageSha256, contentType: 'application/json' })
      }
      await invoke({ action: 'version.publish.ticket', id: created.id, version: '2.0.0', manifest })
      await invoke({ action: 'version.publish', id: created.id, version: '2.0.0', manifest })
      await invoke({ action: 'version.withdraw', id: created.id, version: '1.0.0' })
      await assert.rejects(invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0' } }, reader), /资源版本已下架/)
      const launchResolved = await invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0', purpose: 'launch' } }, reader) as { key: string }
      assert.equal(launchResolved.key, manifest.objectKey)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP program publication seals canonical file bytes and a recipient obtains the verified executable content', { category: 'unit', reason: 'The real service ticket, streaming verifier and publication/get commands consume bytes produced by the managed MCP content store; metadata-only validation cannot catch JSON wire ordering regressions.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-object-roundtrip-'))
  const { storage, objects } = makeStorage(), subject = randomUUID()
  const service = await startServer(join(root, 'server'), storage, subject)
  try {
    const owner = join(root, 'author'), catalog = configurationResourceStore(owner), content = mcpContentStore(owner, acquireFileLock)
    const files = [{ path: 'server.js', content: Buffer.from('process.stdin.resume()').toString('base64'), sha256: digest('process.stdin.resume()') }, { path: 'node_modules/@example/.metadata', content: Buffer.from('dependency').toString('base64'), sha256: digest('dependency'), executable: true }]
    const parsed = parseMcpImport(files, 'mcp.zip', { type: 'bundle', name: 'program-demo', runtime: 'node', entry: 'server.js' })
    const distribution = parsed.bundle.definition.payload.kind === 'mcp' ? parsed.bundle.definition.payload.distribution : undefined
    if (distribution?.type !== 'bundle') throw new Error('Expected bundled MCP')
    const saved = await catalog.save(parsed.bundle.definition, null, undefined, undefined, { mcpFiles: parsed.bundle.files })
    const author = saved.resources[0]!
    await catalog.prepareMcpInstallation(author)
    const [installed] = await catalog.listMcpInstallations()
    assert.ok(installed)
    assert.notEqual(installed.directory, content.originalDirectory(author))
    await writeFile(join(installed.directory, 'server.js'), 'version 9')
    await writeFile(join(installed.directory, 'run.db'), 'private')
    const bundle = await preparePackage(saved.resources[0]!, owner), manifest = manifestOf(bundle)
    assert.deepEqual(bundle.files, [...parsed.bundle.files].sort((a, b) => a.path.localeCompare(b.path)))
    assert.equal('mcpProgram' in bundle.definition, false)
    const created = await service.invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: bundle.definition.name, category: 'mcp', toolType: null }) as PublishedResource
    const ticket = await service.invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest }) as { uploadToken: string; ticket: UploadTicketTransport }
    await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(JSON.stringify(bundle)))
    const published = await service.invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest, uploadToken: ticket.uploadToken }) as PublishedResource
    assert.equal(published.versions[0]!.sha256, manifest.packageSha256)
    await assert.rejects(service.invoke({ action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }), /升级资源客户端/)
    const fetched = await service.invoke({ action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2, mcpDistributionVersion: 1 }) as { resource: PublishedResource }
    const resolved = await service.invoke({ action: 'resource.content.resolve', reference: { id: created.id, version: '1.0.0' } }) as { key: string }
    const downloaded = objects.get(resolved.key)!.bytes
    verifyPackageDigest(downloaded, manifest.packageSha256)
    const receiver = join(root, 'receiver'), library = localResourceLibrary(receiver)
    const obtained = await library.obtain(fetched.resource, checkedPackage(JSON.parse(downloaded.toString('utf8'))), '1.0.0')
    assert.equal(obtained.catalog.resources[0]!.name, bundle.definition.name)
    const originals = mcpContentStore(receiver, acquireFileLock), received = obtained.catalog.resources[0]!
    assert.deepEqual(await originals.readOriginal(received), bundle.files)
    assert.deepEqual(await configurationResourceStore(receiver).listMcpInstallations(), [])
    const copy = await library.copy(received.id, received.name)
    assert.notEqual(originals.originalDirectory(received), originals.originalDirectory(copy.resource))
    assert.deepEqual(await originals.readOriginal(copy.resource), bundle.files)
    await writeFile(join(originals.originalDirectory(received), 'server.js'), 'corrupt')
    await assert.rejects(preparePackage(received, receiver))
    await assert.rejects(library.copy(received.id, 'bad-copy'))
    assert.deepEqual((await preparePackage(copy.resource, receiver)).files, bundle.files)
    assert.equal(await readFile(join(installed.directory, 'server.js'), 'utf8'), 'version 9')
    const receiverPage = await library.list()
    assert.deepEqual(receiverPage.mcpInstallations, [])
    assert.deepEqual(receiverPage.pendingMcpApplications, [])

    const authors = localResourceLibrary(owner)
    await authors.recordPublished({ localId: author.id, publicationId: created.id, version: '1.0.0' })
    if (parsed.bundle.definition.payload.kind !== 'mcp') throw new Error('Expected MCP payload')
    const edited = await catalog.save({ ...parsed.bundle.definition, payload: { ...parsed.bundle.definition.payload, args: ['--local'] } }, (await catalog.read()).revision, author.id, undefined, { mcpFiles: parsed.bundle.files })
    const before = edited.resources[0]!
    await writeFile(join(content.originalDirectory(before), 'server.js'), 'corrupt')
    const state = await authors.checkContent(author.id)
    assert.ok(state.problem)
    assert.ok(state.recovery)
    const identity = { contractVersion: 1 as const, subject, serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const acquisition = resourceAcquisition({
      local: authors, identity: async () => identity,
      remote: async request => { assert.equal(request.action, 'resource.get'); return service.invoke(request) },
      peer: async () => ({ mcpDistributionContractVersion: 3 }),
      download: async () => checkedPackage(JSON.parse(downloaded.toString('utf8'))),
    })
    const repaired = await acquisition.obtain({ action: 'resource.obtain', id: created.id, version: '1.0.0', restoreTarget: state.recovery.target })
    assert.ok(!Array.isArray(repaired) && repaired.state === 'ok' && repaired.accountHistory.state === 'unchanged')
    const after = (await catalog.read()).resources[0]!
    assert.deepEqual(after.payload, before.payload)
    assert.equal(after.revision, before.revision)
    assert.equal(after.mcpProgram!.installationId, installed.id)
    assert.deepEqual(await content.readOriginal(after), bundle.files)
    assert.equal(await readFile(join(installed.directory, 'server.js'), 'utf8'), 'version 9')
    const newer = parseMcpImport([{ path: 'server.js', content: Buffer.from('v2').toString('base64'), sha256: digest('v2') }], 'mcp.zip', { type: 'bundle', name: 'program-demo', runtime: 'node', entry: 'server.js' })
    await catalog.save(newer.bundle.definition, (await catalog.read()).revision, author.id, undefined, { mcpFiles: newer.bundle.files })
    const newState = await authors.checkContent(author.id)
    assert.ok(newState.recovery)
    await assert.rejects(acquisition.obtain({ action: 'resource.obtain', id: created.id, version: '1.0.0', restoreTarget: newState.recovery.target }), /文件清单不同/)

    const removals = mcpRemovalPlans(owner), initial = await authors.removalPlan(author.id)
    const key = 'published:' + created.id, revision = 'v1:' + 'e'.repeat(64)
    const plan = await removals.preview(initial, identity, async () => ({
      contractVersion: 1, guard: 'acquisition-revision-v1', rows: [{ key, acquisitionRevision: revision,
        record: { kind: 'published', publicationId: created.id, name: after.name, category: 'mcp', version: '1.0.0', acquiredAt: new Date().toISOString(), status: 'ok' },
        restore: { enabled: true, reason: '可以恢复' } }],
    }))
    assert.equal(plan.account?.revision, revision)
    assert.throws(() => removals.verify(initial, initial.revision, undefined, identity), /预览/)
    assert.throws(() => removals.verify(initial, initial.revision, { plan, deleteIds: [] }, { ...identity, subject: randomUUID() }), /预览/)
    assert.throws(() => removals.verify(initial, initial.revision, { plan, deleteIds: [randomUUID()] }, identity), /不属于/)
    const approved = removals.verify(initial, initial.revision, { plan, deleteIds: [] }, identity)!
    assert.deepEqual(approved.targets, [])
    await assert.rejects(removals.cleanAccount(approved.account!, async request => {
      assert.deepEqual(request, { action: 'acquisition.remove-if-current', key, expectedAcquisitionRevision: revision })
      return { key, state: 'changed' }
    }), /已保留新记录/)
    await authors.remove(author.id, { revision: initial.revision, resourceRevision: initial.resourceRevision })
    assert.deepEqual(await removals.cleanupRemoved(approved.targets), [])
    assert.equal(await readFile(join(installed.directory, 'run.db'), 'utf8'), 'private')
    const cleanup = await removals.cleanupPlan(installed.id, identity)
    await assert.rejects(removals.cleanup(installed.id, plan.key, identity), /预览/)
    await removals.cleanup(installed.id, cleanup.key, identity)
    assert.deepEqual(await catalog.listMcpInstallations(), [])
  } finally { await service.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('issueDirectUploadTicket forwards optional contentMd5Base64 without altering default ticket calls', { category: 'unit', reason: 'Verifies resourcePublicationStore.issueDirectUploadTicket passes contentMd5Base64 to objectStorage.createUploadAccess only when supplied and leaves existing ticket shapes intact.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-ticket-md5-'))
  try {
    const received: Array<{ key: string; contentMd5Base64?: string }> = []
    const { storage } = makeStorage()
    const baseCreate = storage.createUploadAccess.bind(storage)
    const instrumented: PluginObjectStorage = {
      ...storage,
      async createUploadAccess(input) {
        received.push({ key: input.key, ...('contentMd5Base64' in input ? { contentMd5Base64: input.contentMd5Base64 } : {}) })
        const access = await baseCreate(input)
        return input.contentMd5Base64 ? { ...access, headers: { ...access.headers, 'content-md5': input.contentMd5Base64 } } : access
      },
    }
    const store = resourcePublicationStore(root, instrumented)
    const payload = Buffer.from(JSON.stringify(skill()), 'utf8')
    const key = publishObjectKey(digest(payload), randomUUID().replaceAll('-', ''))
    const md5 = createHash('md5').update(payload).digest('base64')
    const withoutMd5 = await store.issueDirectUploadTicket(key, payload.length)
    assert.equal('contentMd5Base64' in received[0]!, false)
    assert.equal(withoutMd5.headers['content-md5'], undefined)
    const withMd5 = await store.issueDirectUploadTicket(key, payload.length, { contentMd5Base64: md5 })
    assert.equal(received[1]?.contentMd5Base64, md5)
    assert.equal(withMd5.headers['content-md5'], md5)

    const service = await startServer(root, instrumented, 'owner')
    try {
      const pkg = skill()
      const created = await service.invoke({ action: 'resource.create', owner: { kind: 'personal', subject: 'owner' }, visibility: { kind: 'private' }, name: pkg.definition.name, category: 'skill', toolType: null }) as { id: string }
      const serialized = JSON.stringify(pkg)
      const pkgBytes = Buffer.from(serialized, 'utf8')
      const pkgMd5 = createHash('md5').update(pkgBytes).digest('base64')
      const manifest = manifestOf(pkg)
      await assert.rejects(
        service.invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest, contentMd5Base64: 'bad-md5' }),
        (err: unknown) => (err as { status?: number }).status === 400,
      )
      const countBefore = received.length
      const ticketRes = await service.invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest, contentMd5Base64: pkgMd5 }) as { ticket?: { headers?: Record<string, string> } }
      assert.equal(received.length, countBefore + 1)
      assert.equal(received.at(-1)?.contentMd5Base64, pkgMd5)
      assert.equal(ticketRes.ticket?.headers?.['content-md5'], pkgMd5)
    } finally { await service.dispose() }
  } finally { await rm(root, { recursive: true, force: true }) }

})

caseTest('secret scanner rejects plaintext credentials in manifest and streamed package files without echoing the secret', {
  category: 'unit',
  reason: 'Prevents R20 credential leakage in shared Skill definitions and auxiliary bundle files while permitting ${credential:...} placeholders.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-secret-scan-'))
  try {
    const { storage, objects } = makeStorage()
    const subject = randomUUID()
    const { invoke } = await startServer(root, storage, subject)
    const created = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }

    const awsSecret = ['AKIA', 'IOSFODNN7EXAMPLE'].join('')
    const badSkill = skill()
    const poisonedMd = Buffer.from(`---\nname: test-skill\n---\n# Skill\nkey=${awsSecret}\n`, 'utf8')
    if (badSkill.definition.payload.kind === 'skill') badSkill.definition.payload.content = poisonedMd.toString('utf8')
    badSkill.files = badSkill.files.map(file => file.path === 'SKILL.md' ? { ...file, content: poisonedMd.toString('base64'), sha256: digest(poisonedMd) } : file)
    await assert.rejects(
      invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.0', manifest: manifestOf(badSkill) }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        return /疑似敏感凭据/.test(message) && !message.includes(awsSecret)
      },
    )

    const ghSecret = ['ghp_', '1234567890abcdefghijklmnopqrstuvwxyz'].join('')
    const auxBad = skill()
    const auxBytes = Buffer.from(`token=${ghSecret}\n`, 'utf8')
    auxBad.files = auxBad.files.map(file => file.path === 'references/help.txt' ? { ...file, content: auxBytes.toString('base64'), sha256: digest(auxBytes) } : file)
    const auxManifest = manifestOf(auxBad)
    const auxTicket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.1', manifest: auxManifest }) as { uploadToken: string }
    objects.set(auxManifest.objectKey, { bytes: Buffer.from(JSON.stringify(auxBad), 'utf8'), contentType: 'application/json' })
    await assert.rejects(
      invoke({ action: 'version.publish', id: created.id, version: '1.0.1', manifest: auxManifest, uploadToken: auxTicket.uploadToken }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        return /疑似敏感凭据/.test(message) && !message.includes(ghSecret)
      },
    )

    const safeBundle = skill()
    const safeMd = Buffer.from('---\nname: test-skill\n---\n# Skill\nUse ${credential:MY_API_KEY}\n', 'utf8')
    if (safeBundle.definition.payload.kind === 'skill') safeBundle.definition.payload.content = safeMd.toString('utf8')
    safeBundle.files = safeBundle.files.map(file => file.path === 'SKILL.md' ? { ...file, content: safeMd.toString('base64'), sha256: digest(safeMd) } : file)
    const safeManifest = manifestOf(safeBundle)
    const safeTicket = await invoke({ action: 'version.publish.ticket', id: created.id, version: '1.0.2', manifest: safeManifest }) as { uploadToken: string }
    objects.set(safeManifest.objectKey, { bytes: Buffer.from(JSON.stringify(safeBundle), 'utf8'), contentType: 'application/json' })
    const published = await invoke({ action: 'version.publish', id: created.id, version: '1.0.2', manifest: safeManifest, uploadToken: safeTicket.uploadToken }) as PublishedResource
    assert.equal(published.versions.at(-1)?.version, '1.0.2')
  } finally { await rm(root, { recursive: true, force: true }) }
})
