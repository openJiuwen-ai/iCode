// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withPerformanceMeasurement } from '../../../../engineering/testing/platform-performance/metrics.js'
import { Readable } from 'node:stream'
import { PluginObjectStorageGateway } from '../../../service/business-host/src/object-storage/gateway.js'
import type { StorageProvider } from '../../../service/business-host/src/object-storage/contracts.js'
import { ObjectStorageError } from '../../../shared/plugin-contracts/object-storage.js'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { ContentRequests, streamStoredContent, uploadStoredContent } from '../../../shared/http/content-stream.js'
import { saveContentResponse } from '../../../shared/http/content-file.js'
import { checkContentStreamHostDeclaration, checkedContentResolution, checkedContentUploadResolution } from '../../../shared/plugin-validation/content-stream.js'
import { ContentStreamError, contentDigestHeader, contentUploadReferenceHeader, type ContentUploadObjectDescriptor, type ContentObjectDescriptor } from '../../../shared/plugin-contracts/content-stream.js'
import { clientRequestIdentityHeader } from '../../../shared/plugin-contracts/calls.js'
import type { FeatureBundleManifest } from '../../../shared/plugin-contracts/declarations.js'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const identity = { contractVersion: 1, subject: 'real-subject', serviceBindingId: 'sha256:' + 'e'.repeat(64) }
async function address(server: Server) { if (!server.listening) await once(server, 'listening'); const value = server.address(); if (!value || typeof value === 'string') throw new Error('missing listener'); return `http://127.0.0.1:${value.port}` }
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
async function until(check: () => boolean) { for (let n = 0; n < 300; n++) { if (check()) return; await delay(10) } throw new Error('condition did not settle') }

caseTest('content declarations and owner descriptors are closed and require the explicit server generation', { category: 'unit', reason: 'Validates the generic public capability and rejects caller-selected namespace and HTTP proxy fields.' }, () => {
  checkpoint.throws(() => checkContentStreamHostDeclaration({ hostApi: 'server-v3', contentStream: { resolveAction: 'content.resolve' } }))
  checkContentStreamHostDeclaration({ hostApi: 'server-v4', contentStream: { resolveAction: 'content.resolve' } })
  checkContentStreamHostDeclaration({ hostApi: 'server-v5', contentStream: { resolveAction: 'content.resolve' } })
  const descriptor = { kind: 'object', key: 'fixed/object', changeTag: 'tag', sizeBytes: 3, sha256: digest(Buffer.from('abc')), contentType: 'text/plain' }
  for (const value of [{ ...descriptor, owner: 'another-plugin' }, { ...descriptor, url: 'https://private.invalid/?credential=secret' }, { ...descriptor, key: '../another/object' }, { ...descriptor, sizeBytes: -1 }, { ...descriptor, changeTag: '' }]) checkpoint.throws(() => checkedContentResolution(value))
  checkpoint.deepEqual(checkedContentResolution(descriptor), descriptor)
  checkpoint.deepEqual(checkedContentResolution({ ...descriptor, fileName: '依据 (原文)🙂.bin' }), { ...descriptor, fileName: '依据 (原文)🙂.bin' })
  checkpoint.deepEqual(checkedContentResolution({ kind: 'object', key: 'fixed/object', sizeBytes: 3, sha256: descriptor.sha256, contentType: 'text/plain', condition: 'none' }),
    { kind: 'object', key: 'fixed/object', sizeBytes: 3, sha256: descriptor.sha256, contentType: 'text/plain', condition: 'none' })
  checkpoint.throws(() => checkedContentResolution({ ...descriptor, condition: 'none' }))
  checkpoint.throws(() => checkedContentResolution({ ...descriptor, condition: 'other' }))
  const uploadDescriptor = { kind: 'upload', key: 'fixed/object', sizeBytes: 3, sha256: descriptor.sha256, contentType: 'application/octet-stream' }
  checkpoint.deepEqual(checkedContentUploadResolution(uploadDescriptor), uploadDescriptor)
  checkpoint.deepEqual(checkedContentUploadResolution({ ...uploadDescriptor, condition: 'none' }), { ...uploadDescriptor, condition: 'none' })
  checkpoint.throws(() => checkedContentUploadResolution({ ...uploadDescriptor, condition: 'other' }))
  for (const fileName of ['', '  ', '.', '..', '../secret', 'path\\secret', 'bad\r\nname', 'bad\u0000name', '\ud800', 'x'.repeat(256)]) checkpoint.throws(() => checkedContentResolution({ ...descriptor, fileName }))
})

caseTest('real Service Workers Core and Gateway authorize every content read and never expose storage access', { category: 'harness', reason: 'Synthetic business providers exercise actual host identity, dependency dispatch, filesystem storage and end-to-end HTTP streaming without a domain model.', timeout: 60_000 }, withPerformanceMeasurement('P07-authenticated-host-streams', async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-content-host-'))
  const records: TelemetryRecord[] = []
  const app = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'calls', authorizerComponentId: 'content-authority', pg: testPgOptions(), recordTelemetry: record => records.push(record) })
  const previous = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'local-content'
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  const body = Buffer.alloc(20 * 1024 * 1024, 0xa7)
  const post = (path: string, value: unknown, token = 'session-secret') => fetch(app.url + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(value) })
  const management = async (id: string, input: unknown) => { const response = await post(`/components/${id}/call`, { input }, 'calls'); checkpoint.equal(response.status, 200, await response.clone().text()); return response.json() }
  const apply = async (componentId: string, fields: Record<string, unknown>, source: string) => {
    const artifact = Buffer.from(JSON.stringify({ componentId, featureId: componentId, version: '1.0.0', hostApi: 'server-v4', entry: 'server.js', contract: 'contract.js', ...fields, files: { 'contract.js': 'export {}', 'server.js': `export const version='1.0.0'; export default function apply(ctx,config){${source}}` } }))
    const response = await post('/components/apply', { release: describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' }), artifact: artifact.toString('base64') }, 'management')
    checkpoint.equal(response.status, 200, await response.text())
  }
  try {
    await apply('content-authority', {}, `ctx.provide('content-authority',{version,health:()=>true,call:()=>true,authorize(r){if(r.credential!=='session-secret')throw Object.assign(new Error('private policy URL credential secret'),{status:401});return {subject:'real-subject'}}})`)
    await apply('content-owner', { pluginScope: { layer: 'business', id: 'storage' }, peerActions: ['content.resolve','content.upload'], contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload' }, objectStorage: { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 20 * 1024 * 1024, maxAccessTtlSeconds: 120 } }, `
      let descriptor;
      ctx.provide('content-owner',{version,health:()=>true,async call(input,principal,peer,caller){
        if(input.action==='limits') return config.objectStorage.limits;
        if(input.action==='upload')return config.objectStorage.createUploadAccess({key:'fixed/object',sizeBytes:input.sizeBytes,contentType:'application/octet-stream',expiresInSeconds:60});
        if(input.action==='fix'){const stat=await config.objectStorage.stat({key:'fixed/object'});descriptor={kind:'object',key:'fixed/object',changeTag:stat.changeTag,sizeBytes:stat.sizeBytes,sha256:input.sha256,contentType:'application/octet-stream',fileName:'content.bin'};return true}
        if(input.action==='content.upload') { if(principal?.subject!=='real-subject'||caller?.componentId!=='content-entry'||!['upload','upload-browser','upload-slow'].includes(input.reference.id)) throw Object.assign(new Error('private policy URL credential secret'),{status:403}); return {kind:'upload',key:'relay/'+input.reference.id,sizeBytes:input.reference.sizeBytes,sha256:input.reference.sha256,contentType:'application/octet-stream',...(input.reference.unsafe?{url:'https://private.invalid/?credential=secret'}:{})}; }
        if(input.action==='stat-upload') return config.objectStorage.stat({key:'relay/upload'});
        if(input.action!=='content.resolve'||principal?.subject!=='real-subject'||caller?.componentId!=='content-entry'||input.reference.id!=='permitted')throw Object.assign(new Error('private policy URL credential secret'),{status:403});
        return input.reference.unsafe?{...descriptor,url:'https://private.invalid/?credential=secret'}:descriptor;
      }})`)
    await apply('content-entry', { pluginScope: { layer: 'business', id: 'entry' }, dependencies: [{ componentId: 'content-owner', range: '>=1.0.0 <2.0.0-0', actions: ['content.resolve','content.upload'] }], contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload' }, objectStorage: { permissions: ['download'], maxAccessTtlSeconds: 120 } }, `
      let revoked=false;
      ctx.provide('content-entry',{version,health:()=>true,async call(input,principal){
        if(input.action==='revoke'){revoked=true;return true}if(input.action==='restore'){revoked=false;return true}
        if(!principal||revoked)throw Object.assign(new Error('private policy URL credential secret'),{status:403});
        if(input.reference.crossNamespace)return {kind:'object',key:'fixed/object',changeTag:'tag',sizeBytes:1,sha256:'0'.repeat(64),contentType:'text/plain'};
        return {kind:'delegate',componentId:'content-owner',reference:input.reference};
      }})`)
    const limits = await management('content-owner', { action: 'limits' }) as { maxUploadBytes: number }; checkpoint.equal(limits.maxUploadBytes, 20 * 1024 * 1024)
    const tooLarge = await post('/components/content-owner/call', { input: { action: 'upload', sizeBytes: 20 * 1024 * 1024 + 1 } }, 'calls'); checkpoint.ok(tooLarge.status >= 400); await tooLarge.body?.cancel()
    const access = await management('content-owner', { action: 'upload', sizeBytes: body.length }) as { url: string; method: string; headers: Record<string, string> }
    const uploaded = await fetch(access.url, { method: access.method, headers: access.headers, body }); checkpoint.equal(uploaded.status, 200); await uploaded.body?.cancel()
    await management('content-owner', { action: 'fix', sha256: digest(body) })
    const before = records.filter(row => row.name === 'service.object-storage.request' && row.attributes?.operation === 'content-download').length
    for (const [id, reference, token, status] of [
      ['content-entry', { id: 'permitted' }, 'forged', 401],
      ['content-owner', { id: 'permitted' }, 'session-secret', 403],
      ['content-entry', { id: 'forbidden' }, 'session-secret', 403],
      ['content-entry', { id: 'permitted', unsafe: true }, 'session-secret', 400],
    ] as const) {
      const response = await post(`/business/${id}/content`, { reference }, token)
      checkpoint.equal(response.status, status)
      const text = await response.text(); checkpoint.equal(/URL|credential|secret|policy|private.invalid/.test(text), false)
    }
    checkpoint.equal(records.filter(row => row.name === 'service.object-storage.request' && row.attributes?.operation === 'content-download').length, before, 'authorization and malformed descriptors cannot request an object ticket')
    const arbitrary = await post('/business/content-entry/content', { url: access.url, key: 'fixed/object', reference: { id: 'permitted' } }); checkpoint.equal(arbitrary.status, 400); await arbitrary.body?.cancel()
    const cross = await post('/business/content-entry/content', { reference: { crossNamespace: true } }); checkpoint.equal(cross.status, 404); await cross.body?.cancel()
    const accountDir = join(root, 'account'); await mkdir(accountDir)
    const manifest: FeatureBundleManifest = {
      id: 'account-access',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      pluginScope: { layer: 'platform', id: 'account' },
      hostOnlyActions: ['market-credential', 'content-credential', 'content-upload-plan', 'content-download-plan'],
      remoteDelegatedActions: ['content-upload-plan', 'content-download-plan'],
      hostIdentity: {
        contractVersion: 1,
        statusAction: 'status',
        contentCredentialAction: 'content-credential',
        marketCredentialAction: 'market-credential',
        boundInvokeAction: { from: 'invoke', to: 'invoke-bound' },
        identityMutationActions: ['register', 'login', 'oauth-complete', 'refresh', 'logout', 'claim-device'],
        identityMutationCliPrefix: 'account-cli.',
      },
      remoteDelegation: {
        contractVersion: 1,
        channel: 'account',
        delegatedHostOperation: 'remote-content-plan',
        excludeFromStandaloneMigration: true,
      },
      business: 'business.js',
      contract: 'contract.js',
    }
    await writeFile(join(accountDir, 'manifest.json'), JSON.stringify(manifest)); await writeFile(join(accountDir, 'contract.js'), 'export {}')
    await writeFile(join(accountDir, 'business.js'), `export const version='1.0.0';export default ctx=>ctx.provide('account-access',{version,health:()=>true,call(input,peer,caller,context){if(input.action==='status')return {account:{userId:'real-subject'}};if(input.action!=='content-credential'||caller||context?.hostOperation!=='content-credential'||context.expectedIdentity?.subject!=='real-subject')throw new Error('denied');return ${JSON.stringify({ businessUrl: app.url, accessToken: 'session-secret', identity })}}})`)
    core = await startCore({ port: 0, credential: 'local-content', dataDir: join(root, 'core'), initialBundles: [{ manifest, artifactPath: accountDir }], recordTelemetry: record => records.push(record) })
    gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, { recordTelemetry: record => records.push(record) })
    const base = await address(gateway)
    const coreOrigin = `http://127.0.0.1:${core.port}`
    for (const planPath of ['/api/business/content-entry/content-upload-plan', '/api/business/content-entry/content-download-plan']) {
      const gwPlan = await fetch(base + planPath, { method: 'POST', headers: { 'content-type': 'application/json', [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: JSON.stringify({ reference: { id: 'permitted' } }) })
      checkpoint.equal(gwPlan.status, 404)
      await gwPlan.body?.cancel()
      const corePlan: Response = await fetch(coreOrigin + planPath, { method: 'POST', headers: { authorization: 'Bearer local-content', 'content-type': 'application/json', [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: JSON.stringify({ reference: { id: 'permitted' } }) })
      checkpoint.equal(corePlan.status, 404)
      await corePlan.body?.cancel()
    }
    const badMd5Plan = await post('/business/content-entry/content-upload-plan', { reference: { id: 'upload', sizeBytes: 4, sha256: digest(Buffer.from('test')) }, contentMd5Base64: 'not-valid-md5' })
    checkpoint.equal(badMd5Plan.status, 400)
    checkpoint.equal((await badMd5Plan.json() as { code?: string }).code, 'invalid-reference')
    const download = () => fetch(base + '/api/business/content-entry/content', { method: 'POST', headers: { 'content-type': 'application/json', [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: JSON.stringify({ reference: { id: 'permitted' } }) })
    const forbiddenCredential = await fetch(base + '/api/bundles/account-access/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'content-credential', hostOperation: 'content-credential' }) })
    checkpoint.equal(forbiddenCredential.status, 403); await forbiddenCredential.body?.cancel()
    const malformedIdentity = await fetch(base + '/api/business/content-entry/content', { method: 'POST', headers: { [clientRequestIdentityHeader]: '{bad' }, body: '{"reference":{"id":"permitted"}}' })
    checkpoint.equal(malformedIdentity.status, 400); await malformedIdentity.body?.cancel()
    const originDenied = await fetch(base + '/api/business/content-entry/content', { method: 'POST', headers: { origin: 'https://foreign.invalid', [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: '{"reference":{"id":"permitted"}}' })
    checkpoint.equal(originDenied.status, 403); await originDenied.body?.cancel()
    const uploadReference = { id: 'upload', sizeBytes: body.length, sha256: digest(body) }
    const upload = (reference = uploadReference, bytes = body) => fetch(base + '/api/business/content-entry/content-upload', { method: 'POST', headers: { [contentUploadReferenceHeader]: Buffer.from(JSON.stringify(reference)).toString('base64url'), [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: bytes })
    const uploadTickets = () => records.filter(row => row.name === 'service.object-storage.request' && row.attributes?.operation === 'content-upload').length
    const uploadsBefore = uploadTickets()
    const deniedUpload = await upload({ ...uploadReference, id: 'forbidden' }); checkpoint.equal(deniedUpload.status, 403); checkpoint.equal(/URL|policy|credential|secret/.test(await deniedUpload.text()), false)
    const unsafeUpload = await upload({ ...uploadReference, unsafe: true } as typeof uploadReference); checkpoint.equal(unsafeUpload.status, 400); await unsafeUpload.body?.cancel()
    checkpoint.equal(uploadTickets(), uploadsBefore, 'denied or arbitrary-URL descriptors obtain no upload ticket')
    const uploadedRelay = await upload(); checkpoint.equal(uploadedRelay.status, 200, await uploadedRelay.clone().text()); checkpoint.deepEqual(await uploadedRelay.json(), { uploaded: true, sizeBytes: body.length, sha256: digest(body) })
    const storedUpload = await management('content-owner', { action: 'stat-upload' }) as { found: boolean; sizeBytes: number }; checkpoint.equal(storedUpload.found, true); checkpoint.equal(storedUpload.sizeBytes, body.length)
    const slowReference = { ...uploadReference, id: 'upload-slow' }
    const slowBody = Readable.from((async function* () { for (let offset = 0; offset < body.length; offset += 1024 * 1024) { await delay(280); yield body.subarray(offset, offset + 1024 * 1024) } })())
    const slowUploadPromise = fetch(base + '/api/business/content-entry/content-upload', { method: 'POST', headers: { 'content-length': String(body.length), [contentUploadReferenceHeader]: Buffer.from(JSON.stringify(slowReference)).toString('base64url'), [clientRequestIdentityHeader]: JSON.stringify(identity) }, body: slowBody as unknown as BodyInit, duplex: 'half' } as RequestInit & { duplex: 'half' })
    await Promise.all([
      slowUploadPromise.then(async slowUpload => {
        checkpoint.equal(slowUpload.status, 200, 'the valid 20 MiB body may take more than five seconds within its signed deadline'); await slowUpload.body?.cancel()
      }),
      ...Array.from({ length: 3 }, (_, index) => (async () => {
        const response = await download(); checkpoint.equal(response.status, 200)
        const saved = await saveContentResponse(response, join(root, `parallel-download-${index}.bin`), AbortSignal.timeout(10_000), body.length)
        checkpoint.equal(saved.sha256, digest(body))
      })()),
    ])
    const repeatedUpload = await upload(); checkpoint.equal(repeatedUpload.status, 409); await repeatedUpload.body?.cancel()
    const browser = await launchTestBrowser()
    try {
      const page = await browser.newPage(); await page.goto(base + '/health')
      const actual = await page.evaluate(async identity => {
        const bytes = new Uint8Array(20 * 1024 * 1024).fill(0x48)
        const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('')
        const reference = btoa(JSON.stringify({ id: 'upload-browser', sizeBytes: bytes.byteLength, sha256 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const response = await fetch('/api/business/content-entry/content-upload', { method: 'POST', headers: { 'x-icode-content-reference': reference, 'x-icode-expected-identity': JSON.stringify(identity) }, body: bytes })
        return { status: response.status, receipt: await response.json(), expected: sha256 }
      }, identity)
      checkpoint.equal(actual.status, 200); checkpoint.deepEqual(actual.receipt, { uploaded: true, sizeBytes: 20 * 1024 * 1024, sha256: actual.expected })
    } finally { await browser.close() }
    let acceptedEncoding: string | undefined
    app.server.once('request', request => { acceptedEncoding = request.headers['accept-encoding'] })
    const received = await download(); checkpoint.equal(received.status, 200)
    checkpoint.equal(acceptedEncoding, 'identity')
    checkpoint.equal(received.headers.get(contentDigestHeader), digest(body)); checkpoint.equal(received.headers.get('content-length'), String(body.length)); checkpoint.equal(received.headers.get('content-disposition'), "attachment; filename*=UTF-8''content.bin")
    checkpoint.equal(received.headers.get('cache-control'), 'private, no-store'); checkpoint.equal(received.headers.has('authorization'), false)
    const saved = await saveContentResponse(received, join(root, 'download.bin'), AbortSignal.timeout(10_000), body.length)
    checkpoint.equal(saved.sha256, digest(body)); checkpoint.deepEqual(await readFile(saved.path), body)
    await management('content-entry', { action: 'revoke' })
    const revokedUpload = await upload(); checkpoint.equal(revokedUpload.status, 403); await revokedUpload.body?.cancel()
    const revoked = await download(); checkpoint.equal(revoked.status, 403); checkpoint.equal((await revoked.json() as { code: string }).code, 'permission-denied')
    const replacement = await management('content-owner', { action: 'upload', sizeBytes: body.length }) as typeof access
    await (await fetch(replacement.url, { method: replacement.method, headers: replacement.headers, body: Buffer.alloc(body.length, 1) })).body?.cancel()
    await management('content-entry', { action: 'restore' })
    const changed = await download(); checkpoint.equal(changed.status, 409); checkpoint.equal((await changed.json() as { code: string }).code, 'content-changed')
    const direct = await post('/business/content-owner/content', { reference: { id: 'permitted', key: 'fixed/object' } }); checkpoint.equal(direct.status, 403); await direct.body?.cancel()
    await until(() => records.some(row => row.name === 'service.content.completed'))
    checkpoint.ok(records.some(row => row.name === 'core.content.request'))
    checkpoint.ok(records.some(row => row.name === 'gateway.content.request'))
    checkpoint.ok(records.some(row => row.name === 'core.content.upload'))
    checkpoint.ok(records.some(row => row.name === 'service.content.uploaded'))
  } finally {
    if (gateway) { await close(gateway); await gateway.closeTrace() }
    await core?.close(); await app.close(); await rm(root, { recursive: true, force: true })
    if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous
  }
}))

caseTest('large slow content consumers exert backpressure and cancellation closes the upstream resource', { category: 'harness', reason: 'Real sockets and a 256 MiB producer bound transport buffering independently of business object limits.', timeout: 30_000 }, withPerformanceMeasurement('P07-slow-download', async () => {
  const chunk = Buffer.alloc(64 * 1024, 0x61), total = 256 * 1024 * 1024
  const hash = createHash('sha256'); for (let offset = 0; offset < total; offset += chunk.length) hash.update(chunk)
  const descriptor: ContentObjectDescriptor = { kind: 'object', key: 'large', changeTag: 'fixed', sizeBytes: total, sha256: hash.digest('hex'), contentType: 'application/octet-stream' }
  let produced = 0, upstreamClosed = false
  const storage = createServer(async (_request, response) => {
    response.once('close', () => { upstreamClosed = true })
    response.writeHead(200, { 'content-length': total })
    for (let offset = 0; offset < total && !response.destroyed; offset += chunk.length) {
      produced += chunk.length
      if (!response.write(chunk)) await new Promise<void>(resolve => { const done = () => { response.off('drain', done); response.off('close', done); resolve() }; response.once('drain', done); response.once('close', done) })
    }
    if (!response.destroyed) response.end()
  }).listen(0, '127.0.0.1')
  const storageUrl = await address(storage)
  const requests = new ContentRequests()
  const host = createServer((request, response) => { void requests.run(request, response, (_reference, signal) => streamStoredContent(descriptor, { key: 'large', url: storageUrl + '/?private-credential=secret', method: 'GET', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200], condition: { kind: 'match-change-tag', changeTag: 'fixed' } }, response, signal)) }).listen(0, '127.0.0.1')
  const url = await address(host)
  const before = process.memoryUsage().arrayBuffers
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => { const req = httpRequest(url, { method: 'POST', headers: { 'content-type': 'application/json' } }, resolve); req.on('error', reject); req.end('{"reference":{"id":"large"}}') })
    response.pause()
    await delay(250)
    checkpoint.ok(produced < 32 * 1024 * 1024, `producer ran ahead ${produced} bytes`)
    checkpoint.ok(process.memoryUsage().arrayBuffers - before < 48 * 1024 * 1024, 'resident transport buffers must not scale with 256 MiB body')
    checkpoint.equal(upstreamClosed, false)
    response.destroy()
    await until(() => upstreamClosed)
  } finally { requests.close(); await close(host); await close(storage) }
}))

caseTest('content persistence rejects changed bodies and never leaves an adopted file on failure', { category: 'unit', reason: 'Checks digest verification and atomic file ownership at the streaming consumer boundary.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-content-file-'))
  try {
    const response = new Response('bad', { headers: { 'content-length': '3', [contentDigestHeader]: digest(Buffer.from('abc')) } })
    await checkpoint.rejects(saveContentResponse(response, join(root, 'body'), new AbortController().signal), /content-changed/)
    checkpoint.deepEqual(await readdir(root), [])
    await writeFile(join(root, 'existing'), 'keep')
    await checkpoint.rejects(saveContentResponse(new Response('abc', { headers: { 'content-length': '3', [contentDigestHeader]: digest(Buffer.from('abc')) } }), join(root, 'existing'), new AbortController().signal))
    checkpoint.equal(await readFile(join(root, 'existing'), 'utf8'), 'keep')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('host storage leases hold capacity through consumption and release on abort or provider close', { category: 'harness', reason: 'Exercises the actual namespace gateway and its separate host lease identities with controlled provider reads.', timeout: 10_000 }, async () => {
  let signing = 0, consumed = 0, closed = false, supported = true
  const declaration = { permissions: ['download', 'stat'] as ('download' | 'stat')[], maxAccessTtlSeconds: 60 }
  const provider: StorageProvider = {
    get capabilities() { return { createOnlyUpload: false, matchChangeTagDownload: supported } },
    async ready() {}, async stat() { return { found: false } }, async createUploadAccess() { throw new Error('unused') },
    async createDownloadAccess(input) {
      checkpoint.equal(input.key, 'test/plugins/content-owner/fixed')
      signing++
      return { key: input.key, url: 'https://private.invalid/?policy=secret', method: 'GET', headers: {}, successStatuses: [200], expiresAt: new Date().toISOString(), condition: input.condition }
    }, close() { closed = true },
  }
  const gateway = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { store: { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'test/plugins/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' } } }, bindings: { 'content-owner': { store: 'store', ...declaration } } }, undefined, () => provider, { maxInFlight: 1, timeoutMs: 1000 })
  try {
    const target = await gateway.provision('content-owner', declaration)
    const controller = new AbortController()
    const consume = async (_access: unknown, signal: AbortSignal) => { consumed++; await new Promise<void>((_resolve, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason), { once: true }) }) }
    const input = { key: 'fixed', expiresInSeconds: 60, condition: { kind: 'match-change-tag' as const, changeTag: 'tag' } }
    const first = target.withContentDownload!(input, controller.signal, consume)
    const rejected = checkpoint.rejects(first, /cancelled/)
    await until(() => consumed === 1)
    await checkpoint.rejects(target.withContentDownload!(input, controller.signal, consume), error => error instanceof ObjectStorageError && error.code === 'LIMIT_EXCEEDED')
    checkpoint.equal(signing, 1)
    controller.abort(new Error('cancelled'))
    await rejected
    checkpoint.equal((await target.handle(1, 'storage.stat', [{ key: 'fixed' }])).ok, true)
    const inFlight = target.withContentDownload!(input, new AbortController().signal, consume)
    const closedRequest = checkpoint.rejects(inFlight, /closing/)
    await until(() => consumed === 2)
    target.close(); await closedRequest
    await checkpoint.rejects(target.withContentDownload!(input, new AbortController().signal, consume), error => error instanceof ObjectStorageError && error.code === 'CLOSING')
    supported = false
    const unsupported = await gateway.provision('content-owner', declaration)
    await checkpoint.rejects(unsupported.withContentDownload!(input, new AbortController().signal, consume), error => error instanceof ObjectStorageError && error.code === 'UNSUPPORTED')
    checkpoint.equal(signing, 2)
  } finally { await gateway.close() }
  checkpoint.equal(closed, true)
})

caseTest('content request timeout covers upstream waiting and releases its admission slot', { category: 'harness', reason: 'A real HTTP entry proves total deadline, explicit status, bounded admission and reuse after failure.', timeout: 10_000 }, async () => {
  const requests = new ContentRequests({ maxInFlight: 1, timeoutMs: 100 })
  let entered = 0, cancelled = 0
  const host = createServer((request, response) => { void requests.run(request, response, async (reference, signal) => {
    entered++
    if (reference.fast) { response.writeHead(200); response.end('ready'); return }
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => { cancelled++; reject(signal.reason) }, { once: true }))
  }) }).listen(0, '127.0.0.1')
  const url = await address(host)
  const post = (reference: unknown) => fetch(url, { method: 'POST', body: JSON.stringify({ reference }) })
  try {
    const pending = post({ wait: true })
    await until(() => entered === 1)
    const busy = await post({ fast: true }); checkpoint.equal(busy.status, 429); await busy.body?.cancel()
    const timed = await pending; checkpoint.equal(timed.status, 504); checkpoint.equal((await timed.json() as { code: string }).code, 'timeout')
    checkpoint.equal(cancelled, 1)
    const next = await post({ fast: true }); checkpoint.equal(next.status, 200); checkpoint.equal(await next.text(), 'ready')
    checkpoint.equal(entered, 2)
  } finally { requests.close(); await close(host) }
})

caseTest('same-length corrupt provider content cannot complete a successful HTTP body', { category: 'harness', reason: 'Verifies the final verified tail prevents Content-Length success before the host digest check.', timeout: 10_000 }, async () => {
  const bytes = Buffer.alloc(256 * 1024, 1)
  const storage = createServer((_request, response) => { response.writeHead(200, { 'content-length': bytes.length }); response.end(bytes) }).listen(0, '127.0.0.1')
  const storageUrl = await address(storage)
  const requests = new ContentRequests()
  const descriptor: ContentObjectDescriptor = { kind: 'object', key: 'body', changeTag: 'fixed', sizeBytes: bytes.length, sha256: digest(Buffer.alloc(bytes.length, 2)), contentType: 'application/octet-stream' }
  const host = createServer((request, response) => { void requests.run(request, response, (_reference, signal) => streamStoredContent(descriptor, { key: 'body', method: 'GET', url: storageUrl, headers: {}, successStatuses: [200], expiresAt: new Date().toISOString(), condition: { kind: 'match-change-tag', changeTag: 'fixed' } }, response, signal)) }).listen(0, '127.0.0.1')
  try {
    const url = await address(host)
    await checkpoint.rejects((async () => { const response = await fetch(url, { method: 'POST', body: '{"reference":{"id":"fixed"}}' }); await response.arrayBuffer() })())
  } finally { requests.close(); await close(host); await close(storage) }
})

caseTest('host upload bridge supports bounded multipart policies and rejects changed bytes without reporting success', { category: 'harness', reason: 'Real HTTP provider exercises multipart framing and streaming digest verification without exposing upload policy to the client.', timeout: 30000 }, async () => {
  const content = Buffer.alloc(2 * 1024 * 1024, 0x51)
  let captured = Buffer.alloc(0), completed = 0
  const storage = createServer(async (request, response) => { const parts: Buffer[] = []; try { for await (const part of request) parts.push(part); captured = Buffer.concat(parts); completed++; response.writeHead(204); response.end() } catch { response.destroy() } }).listen(0, '127.0.0.1')
  const storageUrl = await address(storage), admission = new ContentRequests()
  const descriptor: ContentUploadObjectDescriptor = { kind: 'upload', key: 'fixed', sizeBytes: content.length, sha256: digest(content), contentType: 'application/octet-stream' }
  const host = createServer((request, response) => { void admission.run(request, response, async (_reference, signal) => {
    await uploadStoredContent(descriptor, { key: 'fixed', url: storageUrl, method: 'POST', headers: {}, expiresAt: new Date(Date.now() + 60000).toISOString(), successStatuses: [204], condition: { kind: 'create-only' }, body: { kind: 'multipart-form', fields: { key: 'private/object', policy: 'private-policy-signature' }, fileField: 'file' } }, request, signal)
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"uploaded":true}')
  }, true) }).listen(0, '127.0.0.1')
  const base = await address(host)
  try {
    const send = (body: Buffer) => fetch(base, { method: 'POST', headers: { [contentUploadReferenceHeader]: Buffer.from('{"id":"fixed"}').toString('base64url') }, body: new Uint8Array(body) })
    const valid = await send(content); checkpoint.equal(valid.status, 200); checkpoint.equal(await valid.text(), '{"uploaded":true}')
    checkpoint.equal(captured.includes(content), true); checkpoint.equal(captured.includes(Buffer.from('name="policy"\r\n\r\nprivate-policy-signature')), true); checkpoint.equal(captured.includes(Buffer.from('name="file"; filename="content.bin"')), true)
    const previous = completed
    const invalid = await send(Buffer.alloc(content.length, 0x52)); checkpoint.equal(invalid.status, 409); checkpoint.equal(/policy|signature|private/.test(await invalid.text()), false)
    checkpoint.equal(completed, previous, 'digest mismatch must withhold the body tail and multipart terminator')
  } finally { admission.close(); await close(host); await close(storage) }
})

caseTest('slow raw uploads apply backpressure and client cancellation closes the provider connection', { category: 'harness', reason: 'A 256 MiB upload and a paused provider prove the relay does not accumulate full bodies and releases both sockets on cancellation.', timeout: 30000 }, withPerformanceMeasurement('P07-slow-upload', async () => {
  const chunk = Buffer.alloc(64 * 1024, 0x37), total = 256 * 1024 * 1024
  const digest = createHash('sha256'); for (let offset = 0; offset < total; offset += chunk.length) digest.update(chunk)
  let providerClosed = false, providerConnected = false, produced = 0; let resumeProvider = () => {}
  const storage = createServer((request, response) => { providerConnected = true; request.pause(); resumeProvider = () => request.resume(); response.once('close', () => { providerClosed = true }) }).listen(0, '127.0.0.1')
  const storageUrl = await address(storage), admission = new ContentRequests()
  const descriptor: ContentUploadObjectDescriptor = { kind: 'upload', key: 'fixed', sizeBytes: total, sha256: digest.digest('hex'), contentType: 'application/octet-stream' }
  const host = createServer((request, response) => { void admission.run(request, response, async (_reference, signal) => {
    await uploadStoredContent(descriptor, { key: 'fixed', url: storageUrl, method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, expiresAt: new Date(Date.now() + 60000).toISOString(), successStatuses: [200], condition: { kind: 'create-only' }, body: { kind: 'raw' } }, request, signal)
    response.writeHead(200); response.end()
  }, true) }).listen(0, '127.0.0.1')
  const base = await address(host), before = process.memoryUsage().arrayBuffers
  const client = httpRequest(base, { method: 'POST', headers: { 'content-length': total, [contentUploadReferenceHeader]: Buffer.from('{"id":"fixed"}').toString('base64url') } })
  client.on('error', () => {})
  const writer = (async () => { while (produced < total && !client.destroyed) { produced += chunk.length; if (!client.write(chunk)) await new Promise<void>(resolve => { const done = () => { client.off('drain', done); client.off('close', done); resolve() }; client.once('drain', done); client.once('close', done) }) } if (!client.destroyed) client.end() })()
  try {
    await until(() => providerConnected); await delay(200)
    checkpoint.ok(produced < 32 * 1024 * 1024, `upload producer ran ahead ${produced} bytes`)
    checkpoint.ok(process.memoryUsage().arrayBuffers - before < 48 * 1024 * 1024)
    client.destroy(); await writer; resumeProvider(); await until(() => providerClosed)
  } finally { client.destroy(); admission.close(); await close(host); await close(storage) }
}))

caseTest('explicit unconditional content descriptors stream through ordinary storage without weakening default conditional checks', { category: 'harness', reason: 'Proves condition: "none" relays uploads and downloads on providers without conditional capability while omitted condition still fails closed.' }, async () => {
  const objects = new Map<string, Buffer>()
  const storage = createServer(async (request, response) => {
    const key = decodeURIComponent(new URL(request.url!, 'http://127.0.0.1').pathname.slice(1))
    if (request.method === 'PUT') {
      const parts: Buffer[] = []
      for await (const chunk of request) parts.push(Buffer.from(chunk))
      objects.set(key, Buffer.concat(parts))
      response.writeHead(200); response.end()
      return
    }
    if (request.method === 'GET') {
      const bytes = objects.get(key)
      if (!bytes) { response.writeHead(404); response.end(); return }
      response.writeHead(200, { 'content-length': String(bytes.length) }); response.end(bytes)
      return
    }
    response.writeHead(405); response.end()
  }).listen(0, '127.0.0.1')
  const storageUrl = await address(storage)
  const provider: StorageProvider = {
    capabilities: { createOnlyUpload: false, matchChangeTagDownload: false },
    async ready() {},
    async stat(key) { const bytes = objects.get(key); return bytes ? { found: true, sizeBytes: bytes.length, changeTag: 'v1' } : { found: false } },
    async createUploadAccess(input) {
      if (input.condition) throw new ObjectStorageError('UNSUPPORTED', 'conditional upload unsupported')
      return { key: input.key, url: `${storageUrl}/${encodeURIComponent(input.key)}`, method: 'PUT', body: { kind: 'raw' }, headers: { 'content-type': input.contentType }, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200] }
    },
    async createDownloadAccess(input) {
      if (input.condition) throw new ObjectStorageError('UNSUPPORTED', 'conditional download unsupported')
      return { key: input.key, url: `${storageUrl}/${encodeURIComponent(input.key)}`, method: 'GET', headers: {}, expiresAt: new Date(Date.now() + 60_000).toISOString(), successStatuses: [200] }
    },
    close() {},
  }
  const gateway = new PluginObjectStorageGateway({
    schemaVersion: 1,
    stores: { files: { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'test/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' } } },
    bindings: { 'plain-owner': { store: 'files', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1024 * 1024, maxAccessTtlSeconds: 120 } },
  }, undefined, () => provider)
  const root = await mkdtemp(join(tmpdir(), 'teams-content-unconditional-'))
  const observed = observedTestContext('content-unconditional')
  const host = new ServerBundleHost(observed.context, createServerInstallationServices(join(root, 'service')), createPluginIsolationObservation, undefined, 5000, 30_000, 5000, undefined, gateway)
  const apply = async (componentId: string, fields: Record<string, unknown>, source: string) => {
    const artifact = Buffer.from(JSON.stringify({ componentId, featureId: componentId, version: '1.0.0', hostApi: 'server-v4', entry: 'server.js', contract: 'contract.js', ...fields, files: { 'contract.js': 'export {}', 'server.js': `export const version='1.0.0'; export default function apply(ctx){${source}}` } }))
    await host.apply(describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' }), artifact)
  }
  const requests = new ContentRequests()
  const server = createServer((request, response) => {
    const isUpload = request.url === '/upload'
    void requests.run(request, response, async (reference, signal) => {
      if (isUpload) {
        await host.contentUpload('auth', 'plain-owner', reference, 'secret', signal, (descriptor, access, cancel) => uploadStoredContent(descriptor, access, request, cancel))
        response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ uploaded: true }))
      } else {
        await host.content('auth', 'plain-owner', reference, 'secret', signal, (descriptor, access, cancel) => streamStoredContent(descriptor, access, response, cancel))
      }
    }, isUpload)
  }).listen(0, '127.0.0.1')
  const baseUrl = await address(server)
  try {
    await apply('auth', {}, `ctx.provide('auth',{version,health:()=>true,call:()=>true,authorize:()=>({subject:'u1'})})`)
    await apply('plain-owner', {
      pluginScope: { layer: 'business', id: 'plain' },
      contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload' },
      objectStorage: { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1024 * 1024, maxAccessTtlSeconds: 120 },
    }, `ctx.provide('plain-owner',{version,health:()=>true,call(input){
      if(input.action==='content.upload') return {kind:'upload',key:'obj/'+input.reference.id,sizeBytes:input.reference.sizeBytes,sha256:input.reference.sha256,contentType:'application/octet-stream',...(input.reference.unconditional?{condition:'none'}:{})};
      if(input.action==='content.resolve') return {kind:'object',key:'obj/'+input.reference.id,sizeBytes:input.reference.sizeBytes,sha256:input.reference.sha256,contentType:'application/octet-stream',...(input.reference.unconditional?{condition:'none'}:{changeTag:'v1'})};
      throw new Error('unexpected');
    }})`)
    const payload = Buffer.from('hello-unconditional-relay')
    const hash = digest(payload)
    const upload = (unconditional: boolean) => fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: { [contentUploadReferenceHeader]: Buffer.from(JSON.stringify({ id: 'a', sizeBytes: payload.length, sha256: hash, unconditional })).toString('base64url') },
      body: payload,
    })
    const defaultUpload = await upload(false)
    checkpoint.equal(defaultUpload.status, 422)
    await defaultUpload.body?.cancel()
    const okUpload = await upload(true)
    checkpoint.equal(okUpload.status, 200, await okUpload.clone().text())
    const defaultDownload = await fetch(`${baseUrl}/download`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: { id: 'a', sizeBytes: payload.length, sha256: hash, unconditional: false } }) })
    checkpoint.equal(defaultDownload.status, 422)
    await defaultDownload.body?.cancel()
    const okDownload = await fetch(`${baseUrl}/download`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: { id: 'a', sizeBytes: payload.length, sha256: hash, unconditional: true } }) })
    checkpoint.equal(okDownload.status, 200)
    checkpoint.deepEqual(Buffer.from(await okDownload.arrayBuffer()), payload)
  } finally {
    requests.close(); await close(server); await host.close(); await gateway.close(); await observed.context.fiber.dispose(); await close(storage); await rm(root, { recursive: true, force: true })
  }
})

caseTest('unified ContentTransfer plans honor deployment direct/proxy mode, batch requests, Content-MD5 and integrity declarations', { category: 'harness', reason: 'Verifies ServerBundleHost.contentUploadPlan and contentDownloadPlan with explicit transferMode, Content-MD5 enforcement and zero silent mode fallback.' }, async () => {
  checkContentStreamHostDeclaration({ hostApi: 'server-v4', contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload', integrity: 'transport-md5' } })
  checkContentStreamHostDeclaration({ hostApi: 'server-v4', contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload', integrity: 'manifest-only' } })
  checkContentStreamHostDeclaration({ hostApi: 'server-v4', contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload', integrity: 'deep-verify' } })
  checkpoint.throws(() => checkContentStreamHostDeclaration({ hostApi: 'server-v4', contentStream: { resolveAction: 'content.resolve', integrity: 'invalid' as never } }))

  const root = await mkdtemp(join(tmpdir(), 'teams-content-transfer-plan-'))
  const objects = new Map<string, { bytes: Buffer; contentType: string; etag: string }>()
  let md5Rejections = 0
  const obsServer = createServer(async (request, response) => {
    const key = decodeURIComponent((request.url ?? '/').slice(1))
    if (request.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks)
      const declaredMd5 = request.headers['content-md5']
      const actualMd5 = createHash('md5').update(body).digest('base64')
      if (declaredMd5 && declaredMd5 !== actualMd5) {
        md5Rejections++
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ code: 'BadDigest' }))
        return
      }
      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      objects.set(key, { bytes: body, contentType: String(request.headers['content-type'] ?? 'application/octet-stream'), etag })
      response.writeHead(200, { etag })
      response.end()
      return
    }
    if (request.method === 'GET') {
      const item = objects.get(key)
      if (!item) { response.writeHead(404).end(); return }
      if (request.headers['if-match'] && request.headers['if-match'] !== item.etag) { response.writeHead(412).end(); return }
      response.writeHead(200, { 'content-type': item.contentType, 'content-length': String(item.bytes.length), etag: item.etag })
      response.end(item.bytes)
      return
    }
    response.writeHead(405).end()
  }).listen(0, '127.0.0.1')
  const obsOrigin = await address(obsServer)
  const provider: StorageProvider = {
    capabilities: { createOnlyUpload: false, matchChangeTagDownload: true },
    async ready() {},
    async stat(key) {
      const item = objects.get(key)
      return item ? { found: true, sizeBytes: item.bytes.length, changeTag: item.etag, contentType: item.contentType } : { found: false }
    },
    async createUploadAccess(input) {
      return {
        key: input.key,
        url: `${obsOrigin}/${encodeURIComponent(input.key)}`,
        method: 'PUT',
        headers: { 'content-type': input.contentType, ...(input.contentMd5Base64 ? { 'content-md5': input.contentMd5Base64 } : {}) },
        expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000).toISOString(),
        successStatuses: [200],
        body: { kind: 'raw' },
      }
    },
    async createDownloadAccess(input) {
      const headers: Record<string, string> = input.condition ? { 'if-match': input.condition.changeTag } : {}
      return {
        key: input.key,
        url: `${obsOrigin}/${encodeURIComponent(input.key)}`,
        method: 'GET',
        headers,
        ...(input.condition ? { condition: input.condition } : {}),
        expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000).toISOString(),
        successStatuses: [200],
      }
    },
    close() {},
  }
  const gateway = new PluginObjectStorageGateway({
    schemaVersion: 1,
    stores: {
      'direct-obs': { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'teams/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' }, transferMode: 'direct' },
      'proxy-obs': { provider: 'huawei-obs', endpoint: 'https://obs.cn-north-9.myhuaweicloud.com', bucket: 'test-bucket', basePrefix: 'proxy/', credentials: { type: 'ecs-agency', metadataApi: 'openstack' }, transferMode: 'proxy' },
    },
    bindings: {
      'direct-owner': { store: 'direct-obs', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1024 * 1024, maxAccessTtlSeconds: 120 },
      'proxy-owner': { store: 'proxy-obs', permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1024 * 1024, maxAccessTtlSeconds: 120 },
    },
  }, () => {}, () => provider)
  const observed = observedTestContext('content-transfer-plan-host')
  const host = new ServerBundleHost(observed.context, createServerInstallationServices(join(root, 'service')), createPluginIsolationObservation, undefined, undefined, undefined, undefined, undefined, gateway)
  const apply = async (componentId: string, fields: Record<string, unknown>, source: string) => {
    const artifact = Buffer.from(JSON.stringify({ componentId, featureId: componentId, version: '1.0.0', hostApi: 'server-v4', entry: 'server.js', contract: 'contract.js', ...fields, files: { 'contract.js': 'export {}', 'server.js': `export const version='1.0.0'; export default function apply(ctx,config){${source}}` } }))
    await host.apply(describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' }), artifact)
  }
  try {
    await apply('auth', {}, `ctx.provide('auth',{version,health:()=>true,call:()=>true,authorize:()=>({subject:'u1'})})`)
    const ownerSource = `ctx.provide(config.componentId ?? 'owner',{version,health:()=>true,async call(input){
      if(input.action==='content.upload') return {kind:'upload',key:'obj/'+input.reference.id,sizeBytes:input.reference.sizeBytes,sha256:input.reference.sha256,contentType:'application/octet-stream',condition:'none'};
      if(input.action==='content.resolve'){ const st=await config.objectStorage.stat({key:'obj/'+input.reference.id}); return {kind:'object',key:'obj/'+input.reference.id,changeTag:st.changeTag,sizeBytes:st.sizeBytes,sha256:input.reference.sha256,contentType:'application/octet-stream'}; }
      throw new Error('unexpected');
    }})`
    await apply('direct-owner', { pluginScope: { layer: 'business', id: 'direct' }, contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload', integrity: 'transport-md5' }, objectStorage: { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1024 * 1024, maxAccessTtlSeconds: 120 } }, ownerSource.replace("config.componentId ?? 'owner'", "'direct-owner'"))
    await apply('proxy-owner', { pluginScope: { layer: 'business', id: 'proxy' }, contentStream: { resolveAction: 'content.resolve', uploadAction: 'content.upload', integrity: 'transport-md5' }, objectStorage: { permissions: ['upload', 'download', 'stat'], maxUploadBytes: 1024 * 1024, maxAccessTtlSeconds: 120 } }, ownerSource.replace("config.componentId ?? 'owner'", "'proxy-owner'"))

    const chunkA = Buffer.from('direct-chunk-alpha-bytes')
    const chunkB = Buffer.from('direct-chunk-beta-bytes')
    const md5A = createHash('md5').update(chunkA).digest('base64')
    const md5B = createHash('md5').update(chunkB).digest('base64')
    await checkpoint.rejects(
      host.contentUploadPlan('auth', 'direct-owner', [{ reference: { id: 'missing-md5', sizeBytes: chunkA.length, sha256: digest(chunkA) } }], 'secret', AbortSignal.timeout(10_000)),
      (err: unknown) => err instanceof ContentStreamError && err.status === 400 && err.code === 'invalid-reference',
    )
    const upPlans = await host.contentUploadPlan('auth', 'direct-owner', [
      { reference: { id: 'a', sizeBytes: chunkA.length, sha256: digest(chunkA) }, contentMd5Base64: md5A },
      { reference: { id: 'b', sizeBytes: chunkB.length, sha256: digest(chunkB) }, contentMd5Base64: md5B },
    ], 'secret', AbortSignal.timeout(10_000))
    checkpoint.equal(upPlans.length, 2)
    checkpoint.equal(upPlans[0]!.mode, 'direct')
    checkpoint.equal(upPlans[1]!.mode, 'direct')
    if (upPlans[0]!.mode !== 'direct' || upPlans[1]!.mode !== 'direct') throw new Error('expected direct plans')
    const badPut = await fetch(upPlans[0]!.ticket.url, { method: 'PUT', headers: upPlans[0]!.ticket.headers, body: Buffer.from('corrupted-chunk-alpha-00') })
    checkpoint.equal(badPut.status, 400)
    checkpoint.equal(md5Rejections, 1)
    checkpoint.equal((await fetch(upPlans[0]!.ticket.url, { method: 'PUT', headers: upPlans[0]!.ticket.headers, body: chunkA })).status, 200)
    checkpoint.equal((await fetch(upPlans[1]!.ticket.url, { method: 'PUT', headers: upPlans[1]!.ticket.headers, body: chunkB })).status, 200)

    const dlPlans = await host.contentDownloadPlan('auth', 'direct-owner', [
      { reference: { id: 'a', sha256: digest(chunkA) } },
      { reference: { id: 'b', sha256: digest(chunkB) } },
    ], 'secret', AbortSignal.timeout(10_000))
    checkpoint.equal(dlPlans.length, 2)
    checkpoint.equal(dlPlans[0]!.mode, 'direct')
    if (dlPlans[0]!.mode !== 'direct') throw new Error('expected direct download plan')
    const directResp = await fetch(dlPlans[0]!.ticket.url, { method: 'GET', headers: dlPlans[0]!.ticket.headers })
    const saved = await saveContentResponse(directResp, join(root, 'saved-a.bin'), AbortSignal.timeout(5_000), chunkA.length, { sizeBytes: chunkA.length, sha256: digest(chunkA) })
    checkpoint.equal(saved.sha256, digest(chunkA))
    checkpoint.deepEqual(await readFile(saved.path), chunkA)

    const proxyPlans = await host.contentUploadPlan('auth', 'proxy-owner', [
      { reference: { id: 'p', sizeBytes: chunkA.length, sha256: digest(chunkA) }, contentMd5Base64: md5A },
    ], 'secret', AbortSignal.timeout(10_000))
    checkpoint.equal(proxyPlans[0]!.mode, 'proxy')
    checkpoint.equal('ticket' in proxyPlans[0]!, false)
  } finally {
    await host.close(); await gateway.close(); await observed.context.fiber.dispose(); await close(obsServer); await rm(root, { recursive: true, force: true })
  }
})

caseTest('ServerLogForwarder retries transient 503 failures with backoff and drops non-retryable 400 batches immediately', {
  category: 'unit',
  reason: 'Verifies Business Host log forwarding survives temporary Control restarts without silent batch loss while avoiding retry storms on permanent 4xx errors.',
}, async () => {
  const { createServerLogForwarder } = await import('../../../service/business-host/src/runtime/server-log-forwarder.js')
  let attempts = 0
  let mode: 'flaky' | 'bad-request' = 'flaky'
  const received: Array<{ message: string; operationId?: string }> = []
  const control = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    attempts++
    if (mode === 'bad-request') {
      response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"bad"}')
      return
    }
    if (attempts <= 2) {
      response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"restarting"}')
      return
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { entries: Array<{ message: string; operationId?: string }> }
    received.push(...parsed.entries)
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"accepted":1}')
  }).listen(0, '127.0.0.1')
  const url = await address(control)
  const forwarder = createServerLogForwarder({
    url, token: 'test-token', flushIntervalMs: 20, retryBaseDelayMs: 25, maxRetryDelayMs: 60, maxAttempts: 3,
  })
  try {
    forwarder.enqueue({
      at: '2026-10-01T00:00:00.000Z', level: 'error', process: 'service', componentId: 'teams-business-host',
      pid: 1, message: 'during-restart', operationId: 'op-retry-1',
    })
    await until(() => forwarder.state().sent === 1)
    checkpoint.equal(received.length, 1)
    checkpoint.equal(received[0]?.message, 'during-restart')
    checkpoint.equal(received[0]?.operationId, 'op-retry-1')
    checkpoint.ok(forwarder.state().retried >= 2)
    checkpoint.equal(forwarder.state().dropped, 0)

    mode = 'bad-request'
    const attemptsBefore400 = attempts
    forwarder.enqueue({
      at: '2026-10-01T00:00:01.000Z', level: 'info', process: 'service', componentId: 'teams-business-host',
      pid: 1, message: 'permanent-400',
    })
    await forwarder.flush()
    checkpoint.equal(attempts, attemptsBefore400 + 1, 'HTTP 400 must not be retried')
    checkpoint.equal(forwarder.state().dropped, 1)
    checkpoint.equal(forwarder.state().queued, 0)
  } finally {
    await forwarder.close()
    await close(control)
  }
})
