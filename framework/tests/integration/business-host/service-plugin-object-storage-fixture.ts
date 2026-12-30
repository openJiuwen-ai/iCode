// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { PluginObjectStorageGateway } from '../../../service/business-host/src/object-storage/gateway.js'
import { checkedObjectStorageConfig } from '../../../shared/plugin-validation/object-storage-config.js'
import type { ObjectStorageConfig, ObsStoreConfig } from '../../../shared/plugin-contracts/object-storage-deployment.js'
import { HuaweiObsStorage } from '../../../service/business-host/src/object-storage/huawei-obs.js'
import type { StorageCredentials, StorageProvider } from '../../../service/business-host/src/object-storage/contracts.js'
import { ObjectStorageError, type CreateDownloadAccess, type CreateUploadAccess, type DownloadAccess, type UploadAccess, type ObjectStorageDeclaration, type StoredObjectStat } from '../../../shared/plugin-contracts/object-storage.js'

export const declaration: ObjectStorageDeclaration = { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 100, maxAccessTtlSeconds: 300 }

export function config(ids = ['storage-a', 'storage-b']): ObjectStorageConfig & { stores: Record<string, ObsStoreConfig> } {
  return { schemaVersion: 1, stores: { files: { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com',
    bucket: 'test-bucket', basePrefix: 'test/plugins/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' } } },
    bindings: Object.fromEntries(ids.map(id => [id, { store: 'files', ...declaration }])) }
}
export class FakeProvider implements StorageProvider {
  keys: string[] = []
  delay = 0
  failure?: Error
  async ready() {}
  async createUploadAccess(input: CreateUploadAccess): Promise<UploadAccess> {
    this.keys.push(input.key)
    return { key: input.key, url: 'https://storage.example/upload?secret=not-for-logs', method: 'PUT' as const,
      body: { kind: 'raw' as const }, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200] }
  }
  async createDownloadAccess(input: CreateDownloadAccess): Promise<DownloadAccess> {
    this.keys.push(input.key)
    return { key: input.key, url: 'https://storage.example/download?secret=not-for-logs', method: 'GET' as const,
      headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200] }
  }
  async stat(key: string, signal: AbortSignal): Promise<StoredObjectStat> {
    if (this.failure) throw this.failure
    this.keys.push(key)
    if (this.delay) await new Promise<void>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, this.delay)
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
    })
    return { found: true, sizeBytes: 3, changeTag: 'opaque-tag' }
  }
  close() {}
}
export function artifact(id: string, declared: unknown = declaration, version = '1.0.0', hostApi = 'server-v3', init = '', authorizer = false) {
  const code = `export const version=${JSON.stringify(version)};
    export default async (ctx, config) => {
      const storage=config.objectStorage;
      ${init}
      ctx.provide(${JSON.stringify(id)}, {version, health:()=>true,
        ${authorizer ? "authorize:()=>({subject:'verified-user'})," : ''}
        managementSnapshot:()=>({storage:!!storage}),
        call:async (input, principal) => {
          if (input.action==='identity') return {subject:principal?.subject, storage:!!storage};
          if (input.action==='raw') {
            const {parentPort}=await import('node:worker_threads');
            return new Promise((resolve,reject)=>{
              const timer=setTimeout(()=>reject(new Error('raw host response missing')),1000);
              const receive=message=>{if(message.type==='host-response'&&message.id===9000000){clearTimeout(timer);parentPort.off('message',receive);resolve(message.value)}};
              parentPort.on('message',receive);
              parentPort.postMessage({type:'host-request',id:9000000,requestId:0,method:'storage.stat',args:[{key:'forged'}]});
            });
          }
          if (input.action==='limits') return storage?.limits;
          const controller=new AbortController();
          if(input.preAbort) controller.abort();
          const timer=input.abortAfter?setTimeout(()=>controller.abort(),input.abortAfter):undefined;
          try {
            if(input.action==='upload') return await storage.createUploadAccess(input.value,{signal:controller.signal});
            if(input.action==='download') return await storage.createDownloadAccess(input.value,{signal:controller.signal});
            return await storage.stat({key:input.key},{signal:controller.signal});
          }catch(error){return {code:error.code,name:error.name,message:error.message,...(error.diagnosticId?{diagnosticId:error.diagnosticId}:{})}}
          finally{if(timer)clearTimeout(timer)}
        }
      })
    }`
  const value = { componentId: id, featureId: id, version, hostApi,
    ...(declared === null ? {} : { objectStorage: declared }), entry: 'server.js', contract: 'contract.js',
    files: { 'server.js': code, 'contract.js': 'export {}' } }
  const bytes = Buffer.from(JSON.stringify(value))
  const release: ReleaseManifest = { componentId: id, version, type: 'feature', hostApi, artifact: 'artifact.json', sha256: sha256(bytes), signature: '', publisher: 'test' }
  return { bytes, release }
}
export async function harness(root?: string, settings?: ObjectStorageConfig, factory?: (store: ObsStoreConfig) => StorageProvider) {
  const directory = root ?? await mkdtemp(join(tmpdir(), 'teams-storage-worker-'))
  const { context, records } = observedTestContext('storage-protocol')
  const provider = new FakeProvider()
  const audit: unknown[] = []
  const gateway = new PluginObjectStorageGateway(settings ?? config(), record => { audit.push(record); context.observe.event('service.object-storage.request', record) }, factory ?? (() => provider))
  const host = new ServerBundleHost(context, createServerInstallationServices(directory), createPluginIsolationObservation,
    undefined, 5000, 30000, 5000, undefined, gateway)
  return { directory, context, records, provider, gateway, host, audit }
}
export async function cleanup(state: Awaited<ReturnType<typeof harness>>, keepRoot = false) {
  try { await state.host.close() } finally {
    await state.gateway.close(); await state.context.fiber.dispose()
    if (!keepRoot) await rm(state.directory, { recursive: true, force: true })
  }
}

export async function verifyConditionalAccess(store: ObsStoreConfig, expectedObject: string) {
  const selected = { ...store, conditionalAccess: { protocol: 's3-v4', region: 'us-east-1', probePrefix: 'test/plugins/conditional-probe/' } } satisfies ObsStoreConfig
  const credentials: StorageCredentials = { get: async () => ({ accessKey: 'fixture-access', secretKey: 'fixture-secret', securityToken: 'fixture-token', expiresAt: Infinity }), close() {} }
  const objects = new Map<string, Buffer>(); const faults = { ignoreCreateOnly: false, missingProbe: false, ignoreMatch: false }
  const requests: string[] = []
  const encodeV4 = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET', key = decodeURIComponent(url.pathname.replace(/^\/test-bucket\//, '').replace(/^\//, '')), headers = new Headers(init?.headers)
    requests.push(method)
    if (method === 'HEAD') return new Response(null, { status: !key || key === '/test-bucket/' || !faults.missingProbe && objects.has(key) ? 200 : 404, headers: { 'content-length': String(objects.get(key)?.length ?? 0), etag: '"' + createHash('md5').update(objects.get(key) ?? '').digest('hex') + '"' } })
    if (method === 'DELETE') { checkpoint.ok(key.startsWith(selected.conditionalAccess!.probePrefix)); objects.delete(key); return new Response(null, { status: 204 }) }
    if (method === 'POST') {
      const form = init!.body as FormData, policy = String(form.get('policy'))
      if (createHmac('sha1', 'fixture-secret').update(policy).digest('base64') !== form.get('signature')) return new Response(null, { status: 403 })
      const parsed = JSON.parse(Buffer.from(policy, 'base64').toString()) as { expiration: string; conditions: Array<Record<string, string> | [string, number, number]> }
      const file = form.get('file') as Blob
      for (const condition of parsed.conditions) {
        if (Array.isArray(condition)) {
          if (file.size < condition[1] || file.size > condition[2]) return new Response(null, { status: 400 })
        } else for (const [name, value] of Object.entries(condition)) {
          if (name === 'bucket' ? value !== 'test-bucket' : form.get(name) !== value) return new Response(null, { status: 403 })
        }
      }
      const target = String(form.get('key'))
      if (!faults.ignoreCreateOnly && objects.has(target) && form.get('x-obs-forbid-overwrite') === 'true') return new Response(null, { status: 409 })
      objects.set(target, Buffer.from(await file.arrayBuffer()))
      return new Response(null, { status: 201 })
    }
    const signed = url.searchParams.get('X-Amz-SignedHeaders')!.split(';')
    if (signed.some(name => name !== 'host' && !headers.has(name))) return new Response(null, { status: 403 })
    const canonicalHeaders = signed.map(name => name + ':' + (name === 'host' ? url.host : headers.get(name)!.trim().replace(/\s+/g, ' ')) + '\n').join('')
    const query = [...url.searchParams].filter(([name]) => name !== 'X-Amz-Signature').map(([name, value]) => [encodeV4(name), encodeV4(value)]).sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0).map(([name, value]) => name + '=' + value).join('&')
    const scope = url.searchParams.get('X-Amz-Credential')!.split('/').slice(1), date = url.searchParams.get('X-Amz-Date')!
    let signing: Buffer = Buffer.from('AWS4fixture-secret'); for (const part of scope) signing = createHmac('sha256', signing).update(part).digest()
    const request = [method, url.pathname, query, canonicalHeaders, signed.join(';'), 'UNSIGNED-PAYLOAD'].join('\n')
    const expected = createHmac('sha256', signing).update(['AWS4-HMAC-SHA256', date, scope.join('/'), createHash('sha256').update(request).digest('hex')].join('\n')).digest('hex')
    if (expected !== url.searchParams.get('X-Amz-Signature')) return new Response(null, { status: 403 })
    if (method === 'PUT') { if (!faults.ignoreCreateOnly && headers.get('if-none-match') === '*' && objects.has(key)) return new Response(null, { status: 412 }); objects.set(key, Buffer.from(init!.body as Uint8Array)); return new Response(null, { status: 200 }) }
    const bytes = objects.get(key); if (!bytes) return new Response(null, { status: 404 })
    if (!faults.ignoreMatch && headers.get('if-match') !== '"' + createHash('md5').update(bytes).digest('hex') + '"') return new Response(null, { status: 412 })
    return new Response(bytes as Uint8Array<ArrayBuffer>)
  }
  const provider = new HuaweiObsStorage(selected, credentials, http, () => Date.UTC(2026, 10, 7, 4, 0, 0))
  try {
    checkpoint.deepEqual(provider.capabilities, { createOnlyUpload: false, matchChangeTagDownload: false })
    await provider.ready(AbortSignal.timeout(5000))
    checkpoint.equal(objects.size, 0, 'Probe removes only the object it created')
    checkpoint.deepEqual(provider.capabilities, { createOnlyUpload: true, matchChangeTagDownload: true })
    const upload = await provider.createUploadAccess({ key: 'private/object', sizeBytes: 3, contentType: 'application/octet-stream', expiresInSeconds: 120, condition: { kind: 'create-only' } }, AbortSignal.timeout(1000))
    const u = new URL(upload.url)
    checkpoint.equal(u.origin + u.pathname, expectedObject)
    checkpoint.equal(u.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
    checkpoint.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;if-none-match')
    checkpoint.equal(upload.headers['if-none-match'], '*'); checkpoint.equal(upload.headers['content-length'], '3')
    checkpoint.equal(u.searchParams.get('X-Amz-Security-Token'), 'fixture-token')
    checkpoint.equal(u.searchParams.get('X-Amz-Credential'), 'fixture-access/20261107/us-east-1/s3/aws4_request')
    const first = await provider.createDownloadAccess({ key: 'private/object', expiresInSeconds: 120, condition: { kind: 'match-change-tag', changeTag: '"original"' } }, AbortSignal.timeout(1000))
    const second = await provider.createDownloadAccess({ key: 'private/object', expiresInSeconds: 120, condition: { kind: 'match-change-tag', changeTag: '"replacement"' } }, AbortSignal.timeout(1000))
    checkpoint.equal(new URL(first.url).searchParams.get('X-Amz-SignedHeaders'), 'host;if-match')
    checkpoint.equal(first.headers['if-match'], '"original"'); checkpoint.notEqual(first.url, second.url)
    checkpoint.deepEqual(first.condition, { kind: 'match-change-tag', changeTag: '"original"' })
    const checked = checkedObjectStorageConfig({ schemaVersion: 1, stores: { explicit: selected }, bindings: {} })
    checkpoint.deepEqual((checked.stores.explicit as ObsStoreConfig).conditionalAccess, selected.conditionalAccess)
    checkpoint.throws(() => checkedObjectStorageConfig({ schemaVersion: 1, stores: { bad: { ...config().stores.files, conditionalAccess: { ...selected.conditionalAccess, probePrefix: 'unowned/' } } }, bindings: {} }), /owned probe prefix/)
    faults.ignoreCreateOnly = true
    const ignored = new HuaweiObsStorage(selected, credentials, http, () => Date.UTC(2026, 10, 7, 4, 0, 0))
    await ignored.ready(AbortSignal.timeout(5000))
    checkpoint.deepEqual(ignored.capabilities, { createOnlyUpload: false, matchChangeTagDownload: true }); checkpoint.equal(objects.size, 0)
    await checkpoint.rejects(ignored.createUploadAccess({ key: 'private/object', sizeBytes: 3, contentType: 'application/octet-stream', expiresInSeconds: 30, condition: { kind: 'create-only' } }, AbortSignal.timeout(1000)), error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED')
    checkpoint.equal((await ignored.createDownloadAccess({ key: 'private/object', expiresInSeconds: 30, condition: { kind: 'match-change-tag', changeTag: '"verified"' } }, AbortSignal.timeout(1000))).headers['if-match'], '"verified"'); ignored.close()
    faults.ignoreCreateOnly = false; faults.missingProbe = true
    const missing = new HuaweiObsStorage(selected, credentials, http)
    await missing.ready(AbortSignal.timeout(1000))
    checkpoint.deepEqual(missing.capabilities, { createOnlyUpload: false, matchChangeTagDownload: false }); checkpoint.equal(objects.size, 0); missing.close()
    faults.missingProbe = false; faults.ignoreMatch = true
    const unpinned = new HuaweiObsStorage(selected, credentials, http)
    await unpinned.ready(AbortSignal.timeout(1000))
    checkpoint.deepEqual(unpinned.capabilities, { createOnlyUpload: true, matchChangeTagDownload: false }); checkpoint.equal(objects.size, 0); unpinned.close()
    faults.ignoreMatch = false
    const retainedKey = selected.conditionalAccess.probePrefix + 'read-only', retained = Buffer.from('known read-only probe')
    objects.set(retainedKey, retained)
    const downloadOnly: ObsStoreConfig = { ...selected, conditionalAccess: { protocol: 's3-v4', region: 'us-east-1', downloadProbe: { key: retainedKey, sizeBytes: retained.length, sha256: createHash('sha256').update(retained).digest('hex') } } }
    const before = requests.length, readOnly = new HuaweiObsStorage(downloadOnly, credentials, http)
    await readOnly.ready(AbortSignal.timeout(1000))
    checkpoint.deepEqual(readOnly.capabilities, { createOnlyUpload: false, matchChangeTagDownload: true })
    checkpoint.ok(requests.slice(before).every(method => method === 'HEAD' || method === 'GET'))
    checkpoint.deepEqual(objects.get(retainedKey), retained); checkpoint.equal(objects.size, 1); readOnly.close()
    const checkedReadOnly = checkedObjectStorageConfig({ schemaVersion: 1, stores: { 'read-only': downloadOnly }, bindings: {} })
    checkpoint.deepEqual((checkedReadOnly.stores['read-only'] as ObsStoreConfig).conditionalAccess, downloadOnly.conditionalAccess)
    const badDigest = new HuaweiObsStorage({ ...selected, conditionalAccess: { protocol: 's3-v4', region: 'us-east-1', downloadProbe: { key: retainedKey, sizeBytes: retained.length, sha256: '0'.repeat(64) } } }, credentials, http)
    await badDigest.ready(AbortSignal.timeout(1000)); checkpoint.deepEqual(badDigest.capabilities, { createOnlyUpload: false, matchChangeTagDownload: false }); checkpoint.deepEqual(objects.get(retainedKey), retained); badDigest.close()
    for (const downloadProbe of [{ key: 'unowned/file', sizeBytes: 1, sha256: 'a'.repeat(64) }, { key: retainedKey, sizeBytes: 65537, sha256: 'a'.repeat(64) }, { key: retainedKey, sizeBytes: 1, sha256: 'bad' }]) checkpoint.throws(() => checkedObjectStorageConfig({ schemaVersion: 1, stores: { bad: { ...selected, conditionalAccess: { protocol: 's3-v4', region: 'us-east-1', downloadProbe } } }, bindings: {} }), /owned bounded object/)
    checkpoint.throws(() => checkedObjectStorageConfig({ schemaVersion: 1, stores: { bad: { ...selected, conditionalAccess: { ...selected.conditionalAccess, downloadProbe: { key: retainedKey, sizeBytes: 1, sha256: 'a'.repeat(64) } } } }, bindings: {} }), /owned bounded object/)
    objects.delete(retainedKey)
    return { selected, credentials, http, objects, downloadOnly, faults }
  } finally { provider.close() }
}
