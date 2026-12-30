// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchResourceUiBrowser as launchTestBrowser, applicationFixtureHandler } from './application-ui-fixtures.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { caseTest, flowTest, type Assertions, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { checkedRestoreHistoryPage, packageObjectKey, publishObjectKey, type AcquisitionView, type PublicationManagementPage, type PublishedResource, type PublishManifest, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { accountAcquisitionStore, resourcePublicationStore } from '../../../domain/agent-resources/src/service/store.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { resourceAcquisition } from '../../../domain/agent-resources/src/client/acquisition.js'
import { assertLocatorInnerText } from '../../../../engineering/testing/browser.js'

for (const scenario of ['success','record-failed','record-reply-lost','history-changed','published-local','old-view','old-delete'] as const) caseTest(`history restore preserves actual account facts: ${scenario}`,{category:'unit',reason:'Real Service history and Client library writes verify conditional retirement, lost acknowledgements, changed history, and preservation of a still-published local association. No UI source routing or error-text parsing is involved.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'ra-history-restore-'))
  try {
    ;(globalThis as unknown as {BUNDLE_VERSION:string}).BUNDLE_VERSION='test'
    const {default:serverPlugin}=await import('../../../domain/agent-resources/src/service/index.js')
    const {default:clientPlugin}=await import('../../../domain/agent-resources/src/client/index.js')
    let server!: {call(input:unknown,principal:{subject:string},peer:()=>Promise<unknown>):Promise<any>},client!: {call(input:unknown,peer?:(id:string,input:any)=>Promise<unknown>):Promise<any>}
    const ctx=(provide:(value:any)=>void)=>({effect() {}, provide(_id:string,value:any){provide(value)},observe:{run(_name:string,_attrs:unknown,run:(op:{result(value:unknown):void})=>Promise<unknown>){return run({result(){}})}}}) as unknown as Context
    const serverDir=join(root,'server'),clientDir=join(root,'client'),subject=randomUUID(),bundle=skill('history-skill','original'),pub=publication(randomUUID(),'history-skill',[{bundle,version:'1'}]),{storage,objects}=makeStorage()
    pub.owner={kind:'personal',subject}
    const key=publishObjectKey(pub.versions[0]!.sha256,randomUUID().replaceAll('-',''));pub.versions[0]!.objectKey=key
    objects.set(key,{bytes:Buffer.from(JSON.stringify(bundle)),contentType:'application/json'})
    await serverPlugin(ctx(v=>{server=v}),{dataDir:serverDir,objectStorage:storage})
    await resourcePublicationStore(serverDir,storage).update(data=>{data.resources.push(pub)})
    await clientPlugin(ctx(v=>{client=v}),{dataDir:clientDir})
    const history=accountAcquisitionStore(serverDir)
    const record={kind:'published' as const,publicationId:pub.id,version:'1',name:pub.name,category:pub.category,acquiredAt:'2026-01-01'}
    await history.record(subject,record)
    const serverCall=(body:unknown)=>server.call(body,{subject},async()=>({revision:1,groups:[]}))
    const view=checkedRestoreHistoryPage(await serverCall({action:'acquisition.list',view:'restore'})),row=view.rows[0]!
    if(scenario==='published-local') {
      const library=localResourceLibrary(clientDir),saved=await library.obtain(pub,bundle,'1')
      await writeFile(join(clientDir,'acquired.json'),'[]')
      await library.recordPublished({publicationId:pub.id,version:'1',localId:saved.localId})
    }
    let conditionalDeletes=0
    const peer=async(id:string,body:any):Promise<any>=>{
      assert.equal(id,'account-access')
      if(body.action==='request-identity')return {contractVersion:1,subject,serviceBindingId:'sha256:'+'a'.repeat(64)}
      if(body.action==='content.transfer.download') {const path=join(root,`download-${randomUUID()}.json`);await writeFile(path,JSON.stringify(bundle));return {path,downloadId:path}}
      if(body.action==='content.release'){await rm(body.downloadId,{force:true});return {released:true}}
      assert.equal(body.action,'invoke-bound');assert.equal(body.expectedIdentity.subject,subject)
      const command=body.input
      if(scenario==='old-view'&&command.action==='acquisition.list'&&command.view==='restore')return []
      assert.notEqual(command.action,'acquisition.remove','restore must never fall back to unconditional removal')
      if(command.action==='acquisition.record'&&scenario==='record-failed')throw new Error('record service unavailable')
      if(command.action==='acquisition.remove-if-current') {
        conditionalDeletes++
        if(scenario==='old-delete')throw new Error('unsupported acquisition.remove-if-current')
        if(scenario==='history-changed')await history.record(subject,{...record,version:'newer-history'})
      }
      const result=await serverCall(command)
      if(command.action==='acquisition.record'&&scenario==='record-reply-lost')throw new TypeError('reply lost after commit')
      return result
    }
    const result=await client.call({action:'acquisition.restore',key:row.key,expectedAcquisitionRevision:row.acquisitionRevision},peer)
    if(scenario==='old-view'){assert.equal(result.state,'failed');assert.match(result.message,/恢复历史合同不支持/);assert.equal((await localResourceLibrary(clientDir).list()).catalog.resources.length,0);assert.equal(conditionalDeletes,0);assert.equal((await history.read()).length,1);return}
    assert.equal(result.state,'ok')
    const stored=await history.read(),local=await localResourceLibrary(clientDir).list()
    assert.equal(local.catalog.resources.length,scenario==='published-local'?2:1)
    assert.equal(await readFile(join((local.catalog.resources[0]!.payload as {directory:string}).directory,'SKILL.md'),'utf8'),bundle.definition.payload.kind==='skill'?bundle.definition.payload.content:'')
    if(scenario==='success'||scenario==='published-local'){assert.equal(stored.some(x=>x.kind==='published'),false);assert.equal(stored.some(x=>x.kind==='shared'),true);assert.equal(conditionalDeletes,1)}
    else if(scenario==='history-changed'){assert.equal(stored.find(x=>x.kind==='published')!.version,'newer-history');assert.match(result.warnings.join('；'),/已有新记录/)}
    else {assert.equal(stored.some(x=>x.kind==='published'),true);assert.equal(conditionalDeletes,scenario==='old-delete'?1:0)}
    if(scenario==='record-failed'||scenario==='record-reply-lost')assert.equal(result.accountHistory.state,'unconfirmed')
    if(scenario==='published-local') {
      assert.equal(result.accountHistory.kind,'shared')
      assert.equal(local.published.length,1)
      assert.notEqual(local.acquired[0]!.localId,local.published[0]!.localId)
      assert.equal(result.localId,local.acquired[0]!.localId)
      assert.equal(local.published[0]!.version,'1')
    }
    const before=await readFile(join(clientDir,'configuration-resources.json'))
    const stale=await client.call({action:'acquisition.restore',key:row.key,expectedAcquisitionRevision:'v1:'+'0'.repeat(64)},peer)
    assert.equal(stale.state,'failed');assert.deepEqual(await readFile(join(clientDir,'configuration-resources.json')),before)
  }finally{await rm(root,{recursive:true,force:true})}
})

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const skill = (name: string, body: string, dependencies: Array<{ resourceId: string; version: string }> = []): ResourcePackage => {
  const content = `---\nname: ${name}\n---\n# ${body}`
  const bytes = Buffer.from(content)
  return { definition: { category: 'skill', name, toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files: [{ path: 'SKILL.md', content: bytes.toString('base64'), sha256: digest(bytes) }], dependencies }
}
const publication = (id: string, name: string, releases: Array<{ bundle: ResourcePackage; version: string }>): PublishedResource => ({
  id, owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'public' }, name, category: 'skill', toolType: null, status: 'published',
  versions: releases.map(release => { const raw = JSON.stringify(release.bundle); return { version: release.version, sha256: digest(raw), bytes: Buffer.byteLength(raw), objectKey: packageObjectKey(digest(raw)), credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z' } }),
  createdAt: '2026-01-01T00:00:00.000Z',
})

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
const makeStorage = (): { storage: PluginObjectStorage; objects: Map<string, { bytes: Buffer; contentType: string }> } => {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>()
  const facility = randomUUID()
  mockFacilities.set(facility, objects)
  const storage: PluginObjectStorage = {
    limits: { permissions: ['upload', 'download', 'stat'], maxAccessTtlSeconds: 300, maxUploadBytes: 1024 * 1024 * 1024 },
    async createUploadAccess({ key }) { await ensureMockFacility(); return { key, url: `${mockFacilityBase}/${facility}/${key.split('/').map(encodeURIComponent).join('/')}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'PUT', body: { kind: 'raw' } } },
    async createDownloadAccess({ key }) { await ensureMockFacility(); return { key, url: `${mockFacilityBase}/${facility}/${key.split('/').map(encodeURIComponent).join('/')}`, headers: {}, expiresAt: new Date(Date.now() + 300000).toISOString(), successStatuses: [200], method: 'GET' } },
    async stat({ key }) { const object = objects.get(key); return object ? { found: true, sizeBytes: object.bytes.length, contentType: object.contentType, changeTag: digest(object.bytes) } : { found: false } },
    async delete() { throw new Error('objectStorage.delete must never be called by agent-resources-server') },
  }
  return { storage, objects }
}
const manifestOf = (bundle: ResourcePackage, nonce = randomUUID().replaceAll('-', '')): PublishManifest => {
  const serialized = JSON.stringify(bundle)
  const packageSha = digest(serialized)
  return { definition: bundle.definition, files: bundle.files.map(({ path, sha256, executable }) => ({ path, sha256, ...(executable ? { executable } : {}) })), dependencies: bundle.dependencies, objectKey: publishObjectKey(packageSha, nonce), packageSha256: packageSha, packageBytes: Buffer.byteLength(serialized) }
}
const publishToServer = async (call: (input: unknown) => Promise<unknown>, objects: Map<string, { bytes: Buffer; contentType: string }>, id: string, version: string, bundle: ResourcePackage) => {
  const requested = manifestOf(bundle)
  const ticket = await call({ action: 'version.publish.ticket', id, version, manifest: requested }) as { uploadMode?: string; uploadToken?: string; objectKey: string }
  const manifest = ticket.objectKey === requested.objectKey ? requested : { ...requested, objectKey: ticket.objectKey }
  let uploadToken: string | undefined
  if (ticket.uploadMode === 'direct') {
    uploadToken = ticket.uploadToken!
    objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle), 'utf8'), contentType: 'application/json' })
  } else if (ticket.uploadToken !== undefined) {
    uploadToken = ticket.uploadToken
  }
  return call({ action: 'version.publish', id, version, manifest, ...(uploadToken !== undefined ? { uploadToken } : {}) })
}

interface ServerService { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<any> }

async function acquisitionServer(root: string, storage: PluginObjectStorage) {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
  let service!: ServerService
  const ctx = { provide(_id: string, value: unknown) { service = value as ServerService }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
  agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
  const roles = new Map<string, string>()
  const groupId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const invoke = (subject: string, input: unknown) => service.call(input, { subject }, async (id: string) => {
    assert.equal(id, 'team-groups-server')
    const role = roles.get(subject)
    return { revision: 1, groups: role ? [{ id: groupId, name: 'Test', myRole: role, capabilities: [] }] : [] }
  })
  return { invoke, roles, groupId }
}

caseTest('resource detail reads one authorized publication and projects acquisition state without object access', {
  category: 'unit', reason: 'Real Service metadata and Client acquisition ports verify the single-ID read contract, withdrawn-version filtering, access refusal, and zero package/storage operations without running an obtain workflow.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-detail-read-'))
  try {
    const objectCalls: string[] = [], base = makeStorage()
    const storage = new Proxy(base.storage, { get(target, key) {
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? (...args: unknown[]) => { objectCalls.push(String(key)); return value.apply(target, args) } : value
    } })
    const { invoke, roles, groupId } = await acquisitionServer(root, storage)
    roles.set('user-mem', 'member')
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', otherId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
    const item: PublishedResource = { id, name: 'detail-skill', category: 'skill', toolType: null, owner: { kind: 'personal', subject: 'user-own' }, visibility: { kind: 'group', groupId }, status: 'published', createdAt: '2026-01-01T00:00:00.000Z', versions: [
      { version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z' },
      { version: '1.1.0', sha256: 'b'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-02T00:00:00.000Z', withdrawn: true },
    ] }
    const store = resourcePublicationStore(root, storage)
    await store.update(catalog => { catalog.resources.push(item, { ...item, id: otherId, name: 'unrelated-skill' }) })
    const calls: unknown[] = []
    const acquisition = resourceAcquisition({ local: localResourceLibrary(join(root, 'client')), remote: async command => { calls.push(command); return invoke('user-mem', command) },
      peer: async () => { throw new Error('Metadata must not call adapters') }, identity: async () => { throw new Error('Metadata must not start obtain') }, download: async () => { throw new Error('Metadata must not download a package') } })
    const detail = await acquisition.squareDetail(id)
    assert.deepEqual(calls, [{ action: 'resource.detail', id }])
    assert.deepEqual(detail.items.map(entry => entry.id), [id])
    assert.deepEqual(detail.items[0]!.versions.map(entry => entry.version), ['1.0.0'])
    assert.equal(detail.cards[id]!.defaultVersion, '1.0.0')
    assert.equal(detail.cards[id]!.versions['1.0.0']!.enabled, true)
    assert.equal(detail.cards[id]!.versions['1.1.0'], undefined)
    const managed = await invoke('user-own', { action: 'resource.detail', id }) as PublishedResource
    assert.equal(managed.versions.find(entry => entry.version === '1.1.0')!.withdrawn, true)
    assert.equal(JSON.stringify(detail).includes('unrelated-skill'), false)
    await assert.rejects(invoke('user-mem', { action: 'resource.detail', id: 'bad-id' }), { status: 400 })
    await assert.rejects(invoke('user-mem', { action: 'resource.detail', id, version: '1.0.0' }), { status: 400 })
    await assert.rejects(invoke('user-mem', { action: 'resource.detail', id: randomUUID() }), { status: 404 })
    await assert.rejects(invoke('user-mem', { action: 'resource.get', id, version: '1.1.0', contractVersion: 2 }), { status: 403 })
    await store.update(catalog => { catalog.resources.find(entry => entry.id === id)!.visibility = { kind: 'private' } })
    await assert.rejects(acquisition.squareDetail(id), { status: 403 })
    await store.update(catalog => { catalog.resources.find(entry => entry.id === id)!.visibility = { kind: 'group', groupId } })
    roles.delete('user-mem')
    await assert.rejects(acquisition.squareDetail(id), { status: 403 })
    await store.update(catalog => { catalog.resources.find(entry => entry.id === id)!.status = 'withdrawn' })
    await assert.rejects(invoke('user-own', { action: 'resource.detail', id }), { status: 403 })
    assert.deepEqual(objectCalls, [], '读取元数据及拒绝操作均不访问包和对象存储')
    assert.equal((await accountAcquisitionStore(root).read()).length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource detail rejects failed or mismatched reads without requesting the full catalog', {
  category: 'unit', reason: 'A malformed or failed single-resource response cannot fall back to a broad directory read, local inventory projection or package download.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-detail-refusal-'))
  try {
    const id = randomUUID(), requests: unknown[] = [], library = localResourceLibrary(root)
    let reads = 0
    for (const unavailable of [false, true]) {
      const acquisition = resourceAcquisition({ local: { ...library, readInventory: async () => { reads++; return library.readInventory() } },
        remote: async command => { requests.push(command); if (unavailable) throw new Error('detail service unavailable'); return { id: randomUUID(), versions: [] } },
        peer: async () => { throw new Error('Unexpected adapter call') }, identity: async () => { throw new Error('Unexpected obtain identity') }, download: async () => { throw new Error('Unexpected package read') } })
      await assert.rejects(acquisition.squareDetail(id), unavailable ? /detail service unavailable/ : /资源详情回复无效/)
    }
    assert.deepEqual(requests, [{ action: 'resource.detail', id }, { action: 'resource.detail', id }])
    assert.equal(reads, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('acquisition records upsert per account and list isolates subjects with live status', { category: 'unit', reason: 'Fake-ctx service harness verifies the account acquisition store: one record per account and resource key with refreshed version snapshot, subject isolation, and the market placeholder status that defers restorability to the client.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-store-'))
  try {
    const { storage, objects } = makeStorage()
    const { invoke } = await acquisitionServer(root, storage)
    const owner = 'user-a'
    const item = await invoke(owner, { action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'acq-skill', category: 'skill', toolType: null }) as PublishedResource
    await publishToServer(input => invoke(owner, input), objects, item.id, '1.0.0', skill('acq-skill', 'A v1'))
    await invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.0.0', name: 'acq-skill', category: 'skill' })
    await publishToServer(input => invoke(owner, input), objects, item.id, '1.1.0', skill('acq-skill', 'A v2'))
    await invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.1.0', name: 'acq-skill', category: 'skill' })
    const ownerList = await invoke(owner, { action: 'acquisition.list' }) as AcquisitionView[]
    assert.equal(ownerList.length, 1)
    assert.deepEqual({ ...ownerList[0], acquiredAt: 'x' }, { kind: 'shared', publicationId: item.id, version: '1.1.0', name: 'acq-skill', category: 'skill', acquiredAt: 'x', status: 'ok' })
    await invoke('user-b', { action: 'acquisition.record', kind: 'market', source: 'skill-market', remoteId: 'rm-1', skillId: 'sk-1', version: '1.0.0', name: 'market-skill', category: 'skill' })
    const memberList = await invoke('user-b', { action: 'acquisition.list' }) as AcquisitionView[]
    assert.equal(memberList.length, 1)
    assert.equal(memberList[0].status, 'market')
    const stored = JSON.parse(await readFile(join(root, 'account-acquisitions.json'), 'utf8')) as Array<{ subject: string; acquiredAt: string }>
    assert.deepEqual(stored.map(record => record.subject).sort(), ['user-a', 'user-b'])
    assert.ok(stored.every(record => typeof record.acquiredAt === 'string' && record.acquiredAt))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('acquisition.list annotates restorability mirroring resource.get rules', { category: 'unit', reason: 'Withdrawn resources and releases block acquisition for both readers and managers; lost membership blocks access and vanished publications report gone.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-status-'))
  try {
    const { storage, objects } = makeStorage()
    const { invoke, roles, groupId } = await acquisitionServer(root, storage)
    const owner = 'user-own', member = 'user-mem'
    roles.set(owner, 'owner'); roles.set(member, 'member')
    const item = await invoke(owner, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'acq-skill', category: 'skill', toolType: null }) as PublishedResource
    await publishToServer(input => invoke(owner, input), objects, item.id, '1.0.0', skill('acq-skill', 'A v1'))
    await publishToServer(input => invoke(owner, input), objects, item.id, '1.1.0', skill('acq-skill', 'A v2'))
    await invoke(member, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.0.0', name: 'acq-skill', category: 'skill' })
    await invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.0.0', name: 'acq-skill', category: 'skill' })
    const statusOf = async (subject: string) => ((await invoke(subject, { action: 'acquisition.list' }) as AcquisitionView[]).find(record => record.kind === 'shared')?.status)
    assert.equal(await statusOf(member), 'ok')
    assert.equal(await statusOf(owner), 'ok')
    await invoke(owner, { action: 'version.withdraw', id: item.id, version: '1.0.0' })
    assert.equal(await statusOf(member), 'version-withdrawn')
    assert.equal(await statusOf(owner), 'version-withdrawn')
    await invoke(owner, { action: 'version.relist', id: item.id, version: '1.0.0' })
    await invoke(owner, { action: 'resource.withdraw', id: item.id })
    assert.equal(await statusOf(member), 'resource-withdrawn')
    assert.equal(await statusOf(owner), 'resource-withdrawn')
    await invoke(owner, { action: 'resource.relist', id: item.id })
    roles.delete(member)
    assert.equal(await statusOf(member), 'no-access')
    await invoke(member, { action: 'acquisition.record', kind: 'shared', publicationId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', version: '1.0.0', name: 'ghost', category: 'skill' })
    const memberRecords = await invoke(member, { action: 'acquisition.list' }) as AcquisitionView[]
    assert.equal(memberRecords.find(record => record.name === 'ghost')?.status, 'gone')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('acquisition.record validates payload shape and the store rejects corruption', { category: 'unit', reason: 'Records are account-history facts written by the client after a successful obtain, so the server validates shape only — but malformed versions, names, categories, ids and market fields must be rejected, and a corrupted store file must fail explicitly instead of silently resetting history.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-shape-'))
  try {
    const { storage, objects } = makeStorage()
    const { invoke } = await acquisitionServer(root, storage)
    const owner = 'user-a'
    const item = await invoke(owner, { action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'acq-skill', category: 'skill', toolType: null }) as PublishedResource
    await publishToServer(input => invoke(owner, input), objects, item.id, '1.0.0', skill('acq-skill', 'A v1'))
    await assert.rejects(invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1 0', name: 'acq-skill', category: 'skill' }), /无效获取记录/)
    await assert.rejects(invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.0.0', name: '', category: 'skill' }), /无效获取记录/)
    await assert.rejects(invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.0.0', name: 'acq-skill', category: 'hook' }), /无效获取记录/)
    await assert.rejects(invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: 'not-a-uuid', version: '1.0.0', name: 'acq-skill', category: 'skill' }), /无效获取记录/)
    await assert.rejects(invoke(owner, { action: 'acquisition.record', kind: 'market', source: 'mcp-market', remoteId: '', version: '1.0.0', name: 'acq-skill', category: 'mcp' }), /无效获取记录/)
    await assert.rejects(invoke(owner, { action: 'acquisition.record', kind: 'market', source: 'nowhere', remoteId: 'rm-1', version: '1.0.0', name: 'acq-skill', category: 'mcp' }), /无效获取记录/)
    await invoke(owner, { action: 'acquisition.record', kind: 'shared', publicationId: item.id, version: '1.0.0', name: 'acq-skill', category: 'skill' })
    await writeFile(join(root, 'account-acquisitions.json'), '[{}]', 'utf8')
    await assert.rejects(invoke(owner, { action: 'acquisition.list' }), /账号获取记录损坏/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

interface PluginService { call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>): Promise<any> }

async function recordingClient(root: string, publications: PublishedResource[], bundles: Map<string, ResourcePackage>, options: { failRecord?: boolean; observe?: Context['observe'] } = {}) {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  let service!: PluginService
  const ctx = { observe: options.observe, effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
  await agentResources(ctx, { dataDir: join(root, 'agent-resources', 'data') })
  const byId = new Map(publications.map(item => [item.id, item]))
  const records: Array<Record<string, unknown>> = []
  const expectedIdentity = { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const callPlugin = async (pluginId: string, input: unknown) => {
    const command = input as { action: string; input?: { action: string; id?: string; version?: string }; reference?: { id: string; version: string }; downloadId?: string }
    if (pluginId === 'account-access' && command.action === 'request-identity') return expectedIdentity
    if (pluginId === 'account-access' && command.action === 'content.transfer.download') {
      const key = `${command.reference!.id}@${command.reference!.version}`
      const bundle = bundles.get(key)
      if (!bundle) throw new Error('无权获取该资源')
      const downloadId = randomUUID()
      const filePath = join(root, `download-${downloadId}.json`)
      const raw = Buffer.from(JSON.stringify(bundle), 'utf8')
      await writeFile(filePath, raw, { mode: 0o600 })
      return { downloadId, path: filePath, sizeBytes: raw.length, sha256: digest(raw) }
    }
    if (pluginId === 'account-access' && command.action === 'content.release') {
      await rm(join(root, `download-${command.downloadId}.json`), { force: true })
      return { released: true }
    }
    if (pluginId === 'account-access' && ['invoke', 'invoke-bound'].includes(command.action)) {
      const inner = command.input!
      if (inner.action === 'resource.get') {
        const key = `${inner.id}@${inner.version}`
        const bundle = bundles.get(key), resource = inner.id ? byId.get(inner.id) : undefined
        if (!bundle || !resource) throw new Error('无权获取该资源')
        return { resource }
      }
      if (inner.action === 'acquisition.record') {
        if (options.failRecord) throw new Error('记录服务暂不可用')
        records.push(inner as Record<string, unknown>)
        return {}
      }
      throw new Error(`unexpected server action: ${inner.action}`)
    }
    if (pluginId === 'account-access' && command.action === 'status') return { account: { userId: 'user-a' } }
    if (pluginId === 'skill-market' && command.action === 'package.fetch') return { bundle: bundles.get('market@1.0.0'), version: '1.0.0' }
    throw new Error(`unexpected plugin: ${pluginId}`)
  }
  return { service, callPlugin, records }
}

caseTest('successful obtain records only the root acquisition and record failure degrades to a warning', { category: 'unit', reason: 'A real client library with a stubbed server channel verifies D1 (only the root package is recorded, dependencies are not) and D4 (a failing record surfaces as an explicit warning while the local obtain stays committed).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-root-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', idB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const bundleA = skill('test-a', 'A v1', [{ resourceId: idB, version: '1.0.0' }])
    const bundleB = skill('test-b', 'B v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA, version: '1.0.0' }])
    const pubB = publication(idB, 'test-b', [{ bundle: bundleB, version: '1.0.0' }])
    const bundles = new Map([[`${idA}@1.0.0`, bundleA], [`${idB}@1.0.0`, bundleB]])
    const ok = await recordingClient(join(root, 'ok'), [pubA, pubB], bundles)
    const result = await ok.service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, ok.callPlugin) as { state: string }
    assert.equal(result.state, 'ok')
    assert.deepEqual(ok.records, [{ action: 'acquisition.record', kind: 'shared', publicationId: idA, version: '1.0.0', name: 'test-a', category: 'skill' }])
    const failing = await recordingClient(join(root, 'failing'), [pubA, pubB], new Map(bundles), { failRecord: true })
    const degraded = await failing.service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, failing.callPlugin) as { state: string; warnings?: string[] }
    assert.equal(degraded.state, 'ok')
    assert.match(degraded.warnings?.[0] ?? '', /账号获取记录登记结果未确认：记录服务暂不可用/)
    assert.equal((await configurationResourceStore(join(root, 'failing', 'agent-resources', 'data')).read()).resources.length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('successful subscribe records the market acquisition entry', {
  category: 'business', feature: { id: 'agent-resource-install', actor: 'user', trigger: 'interactive' },
}, async (flow, t) => {
  const carrier = observedTestContext('resource-subscription')
  t.after(() => carrier.context.fiber.dispose())
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-market-'))
  try {
    const bundle = skill('market-skill', 'M v1')
    const { service, callPlugin, records } = await recordingClient(root, [], new Map([['market@1.0.0', bundle]]), { observe: carrier.context.observe })
    const target = { name: 'agent.resource.install', componentId: 'agent-resources' }
    await observedOperation(flow, () => carrier.records, { ...target, terminal: 'ok', event: 'agent.resource.installed' }, async (check: Assertions) => {
      const result = await service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'rm-1', skillId: 'sk-1' }, callPlugin) as { state: string; localId: string }
      check.equal(result.state, 'ok')
      check.deepEqual(records, [{ action: 'acquisition.record', kind: 'market', source: 'skill-market', remoteId: 'rm-1', skillId: 'sk-1', version: '1.0.0', name: 'market-skill', category: 'skill' }])
      const data = join(root, 'agent-resources', 'data')
      check.equal((await configurationResourceStore(data).read()).resources.length, 1)
      const subscriptions = JSON.parse(await readFile(join(data, 'subscriptions.json'), 'utf8')) as Array<{ source: string; remoteId: string; skillId?: string; remoteVersion: string }>
      check.deepEqual(subscriptions.map(entry => [entry.source, entry.remoteId, entry.skillId, entry.remoteVersion]), [['skill-market', 'rm-1', 'sk-1', '1.0.0']])
    })
    await observedOperation(flow, () => carrier.records, { ...target, terminal: 'error' }, async (check: Assertions) => {
      await check.rejects(service.call({ action: 'resource.subscribe', kind: 'skill', remoteId: 'rm-1', skillId: 'sk-1', version: '2.0.0' }, callPlugin), /版本/)
      check.equal(records.length, 1)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('local.list flags cleanly missing skill content and same-version obtain reinstalls it', { category: 'unit', reason: 'A real local library in a temp dir verifies D5 boundaries: only a cleanly deleted skill directory counts as missing, and re-obtaining the same version must reinstall the content in place without duplicating resources or shifting the acquired version.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-missing-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const bundleA = skill('test-a', 'A v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA, version: '1.0.0' }])
    const { service, callPlugin } = await recordingClient(root, [pubA], new Map([[`${idA}@1.0.0`, bundleA]]))
    const data = join(root, 'agent-resources', 'data')
    await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin)
    type Inventory = { missing: string[]; catalog: { resources: Array<{ id: string; payload: { directory: string } }> } }
    let inventory = await service.call({ action: 'local.list' }) as Inventory
    assert.deepEqual(inventory.missing, [])
    const localId = (JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8')) as Array<{ localId: string }>)[0].localId
    const oldDirectory = inventory.catalog.resources.find(item => item.id === localId)!.payload.directory
    await rm(oldDirectory, { recursive: true })
    inventory = await service.call({ action: 'local.list' }) as Inventory
    assert.deepEqual(inventory.missing, [localId])
    const conflict: any = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin)
    assert.equal(conflict.state, 'conflict')
    const again: any = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0', conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, callPlugin)
    assert.equal(again.state, 'ok')
    const restored = (await service.call({ action: 'local.list' }) as Inventory).catalog.resources.find(item => item.id === localId)!
    assert.match(await readFile(join(restored.payload.directory, 'SKILL.md'), 'utf8'), /A v1/)
    await assert.rejects(readFile(oldDirectory + '.manifest.json'), { code: 'ENOENT' })
    const acquired = JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8')) as Array<{ publicationId: string; version: string }>
    assert.equal(acquired.find(entry => entry.publicationId === idA)!.version, '1.0.0')
    assert.equal((await configurationResourceStore(data).read()).resources.length, 1)
    inventory = await service.call({ action: 'local.list' }) as Inventory
    assert.deepEqual(inventory.missing, [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

const fixtureId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const goneId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
const localSkill = { id: 'local-1', revision: 'a'.repeat(64), category: 'skill', name: 'missing-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\gone', content: '---\nname: missing-skill\n---\n# x' } }
const okRecord = { kind: 'shared', publicationId: fixtureId, version: '1.0.0', name: 'fixture-skill', category: 'skill', acquiredAt: '2026-01-01T00:00:00.000Z', status: 'ok' }
const withdrawnRecord = { kind: 'shared', publicationId: goneId, version: '1.0.0', name: 'gone-skill', category: 'skill', acquiredAt: '2026-01-02T00:00:00.000Z', status: 'resource-withdrawn' }

async function compileLocalUi(handleSource: string, signedIn = true) {
  const { build } = await import('esbuild')
  return build({ stdin: { contents: `
import { mount } from './business/domain/agent-resources/src/client/ui/index.ts';
window.calls=[];
const localSkill=${JSON.stringify(localSkill)};
const okRecord=${JSON.stringify(okRecord)};
const withdrawnRecord=${JSON.stringify(withdrawnRecord)};
const handle=(body)=>{
${handleSource}
};
${applicationFixtureHandler}
if(!${signedIn})window.setResourceIdentity({revision:2,status:'ready',value:{identity:null,identityRevision:'signed-out'}});
const observation={observeBrowserOperation:(n,a,run)=>run({event(){},result(){}}),tracedJson:async(name,url,init)=>{const body=JSON.parse(init.body);window.calls.push({action:body.action,body});try{return {response:{ok:true,status:200},value:{result:await fixtureHandle(body)}}}catch(error){return {response:{ok:false,status:500},value:{error:error.message}}}}};
mount(document.getElementById('root'),{device:'local',preview:false,state:resourceState,contributionId:'agent-resource-local',signal:new AbortController().signal,setDirty(){},reportError(e){throw e},observation});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' } })
}
const localListWithMissing = `if(body.action==='local.list')return {catalog:{resources:[localSkill],applications:[],revision:'r'.repeat(64)},acquired:[{publicationId:okRecord.publicationId,version:'1.0.0',localId:'local-1',acquiredAt:'2026-01-01T00:00:00.000Z'}],derived:[],subscriptions:[],missing:['local-1']};
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='catalog.list')return [];`

caseTest('local page flags missing content and restores account history with per-item results', { category: 'unit', reason: 'A real browser drives the production local mount: the missing-content badge renders inline, the restore entry appears while nothing is acquired, non-restorable records stay visible with reasons, and confirming issues one obtain per selected record plus a per-item result modal.' }, async () => {
  const built = await compileLocalUi(`
if(body.action==='local.account')return {signedIn:true};
if(body.action==='local.list')return {catalog:{resources:[localSkill],applications:[],revision:'r'.repeat(64)},acquired:[],derived:[],subscriptions:[],missing:['local-1']};
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='catalog.list')return [];
if(body.action==='acquisition.list')return [okRecord,withdrawnRecord];
if(body.action==='acquisition.restore')return {state:'ok',acquired:[{id:okRecord.publicationId,version:'1.0.0'}]};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'missing-skill' }).waitFor()
    await page.getByText('内容缺失').waitFor()
    await page.getByRole('button', { name: '恢复历史获取' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('fixture-skill@1.0.0').waitFor()
    await assertLocatorInnerText(dialog, /gone-skill@1\.0\.0/)
    await assertLocatorInnerText(dialog, /资源已下架/)
    const boxes = dialog.getByRole('checkbox')
    assert.equal(await boxes.nth(0).isDisabled(), false)
    assert.equal(await boxes.nth(0).isChecked(), true)
    assert.equal(await boxes.nth(1).isDisabled(), true)
    await dialog.getByRole('button', { name: '恢复选中项' }).click()
    await page.getByText('恢复结果').waitFor()
    await assertLocatorInnerText(page.getByRole('dialog'), /✓ fixture-skill@1\.0\.0/)
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.equal(calls.some(call=>call.action==='resource.obtain'),false); const restored=calls.find(call=>call.action==='acquisition.restore')!.body; assert.equal(restored.key,`shared:${fixtureId}`); assert.match(restored.expectedAcquisitionRevision as string,/^v1:[a-f0-9]{64}$/)
    assert.equal(calls.filter(call => call.action === 'acquisition.list').length, 2)
  } finally { await browser.close() }
})

caseTest('brand-new account sees no restore entry when the server has no acquisition records', { category: 'unit', reason: 'A real browser drives the production local mount: an empty local library plus an empty server acquisition list must render no restore prompt at all, while still querying the server exactly once instead of assuming there is nothing to restore.' }, async () => {
  const built = await compileLocalUi(`
if(body.action==='local.account')return {signedIn:true};
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='acquisition.list')return [];
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByText('还没有资源', { exact: true }).waitFor()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'acquisition.list'))
    assert.equal(await page.getByRole('button', { name: '恢复历史获取' }).count(), 0)
    assert.equal(await page.getByRole('heading', { name: '恢复历史获取' }).count(), 0)
    assert.equal(await page.getByText('账号获取记录').count(), 0)
  } finally { await browser.close() }
})

caseTest('a restore batch stops after an unknown result and never submits the remaining selection', {category:'unit',reason:'The real browser receives an explicit unconfirmed domain result for the first selected row; it must retain that fact, mark the next row unexecuted, invalidate history and never replay a write.'},async()=>{
  const built=await compileLocalUi(`
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='acquisition.list')return [okRecord,{...okRecord,publicationId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',name:'second-history'}];
if(body.action==='acquisition.restore')return {contractVersion:1,guard:'acquisition-v1',state:'unconfirmed',warnings:[],copies:[],written:[],message:'write response was lost'};
throw new Error('unexpected '+body.action);`)
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage();await page.setContent('<main id="root"></main>');await page.addScriptTag({content:built.outputFiles![0].text})
    await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByRole('button',{name:'恢复历史获取'}).click();await page.getByRole('dialog').getByRole('button',{name:'恢复选中项'}).click()
    await page.getByRole('heading',{name:'恢复结果',exact:true}).waitFor()
    const text=await page.getByRole('dialog').innerText();assert.match(text,/write response was lost/);assert.match(text,/second-history@1\.0\.0：未执行/)
    const calls=await page.evaluate(()=>(window as any).calls)
    assert.equal(calls.filter((c:any)=>c.action==='acquisition.restore').length,1)
    assert.equal(calls.some((c:any)=>['resource.obtain','resource.subscribe','acquisition.remove'].includes(c.action)),false)
    assert.equal(calls.filter((c:any)=>c.action==='acquisition.list').length,2,'ending the batch invalidates the displayed history')
  }finally{await browser.close()}
})

caseTest('restore entry query failure is reported inline with a retry instead of hiding silently', { category: 'unit', reason: 'A real browser drives the production local mount: when the acquisition list query fails, the page must say so explicitly with the cause and a retry action, and must not pretend there is nothing to restore; the retry re-queries and shows the entry once records exist.' }, async () => {
  const built = await compileLocalUi(`
if(body.action==='local.account')return {signedIn:true};
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='acquisition.list'){if(!window.__retry)throw new Error('账号服务暂时不可用');return [okRecord]}
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByText('无法查询账号获取记录：账号服务暂时不可用').waitFor()
    assert.equal(await page.getByRole('button', { name: '恢复历史获取' }).count(), 0)
    await page.evaluate(() => { (window as unknown as { __retry: boolean }).__retry = true })
    await page.getByRole('button', { name: '重试' }).click()
    await page.getByRole('button', { name: '恢复历史获取' }).waitFor()
    assert.equal(await page.getByText('无法查询账号获取记录').count(), 0)
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls)
    assert.equal(calls.filter(call => call.action === 'acquisition.list').length, 2)
  } finally { await browser.close() }
})

caseTest('signed-out page hides the restore area and queries nothing account-scoped', { category: 'unit', reason: 'A page mounted while signed out must not query acquisition records nor render a failure card: being signed out is not an error, and the restore area only makes sense once an account exists.' }, async () => {
  const built = await compileLocalUi(`
if(body.action==='local.account')return {signedIn:false};
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='acquisition.list')throw new Error('不应在未登录时查询账号获取记录');
throw new Error('unexpected '+body.action);`, false)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByText('还没有资源', { exact: true }).waitFor()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'local.page'))
    assert.equal(await page.getByRole('button', { name: '恢复历史获取' }).count(), 0)
    assert.equal(await page.getByText('无法查询账号获取记录').count(), 0)
    assert.equal(await page.getByRole('heading', { name: '账号获取记录' }).count(), 0)
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls)
    assert.equal(calls.filter(call => call.action === 'acquisition.list').length, 0)
  } finally { await browser.close() }
})

caseTest('signing in while the page stays mounted re-queries local and account data', { category: 'unit', reason: 'Login may complete after the page mounted signed out. The account-state broadcast must trigger a fresh local.page plus acquisition.list, clearing the signed-out result so the restore entry reflects the signed-in account instead of the earlier empty state.' }, async () => {
  const built = await compileLocalUi(`
if(body.action==='local.account')return {signedIn:!!window.__signedIn};
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='acquisition.list')return [okRecord];
throw new Error('unexpected '+body.action);`, false)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByText('还没有资源', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '恢复历史获取' }).count(), 0)
    const before = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls.length)
    await page.evaluate(() => { (window as unknown as { __signedIn: boolean }).__signedIn = true; (window as any).setResourceIdentity({revision:3,status:'ready',value:{identity:{contractVersion:1,subject:'user-a',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'signed-in'}}) })
    await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await page.getByRole('tab', { name: '已添加' }).click()
    await page.getByRole('button', { name: '恢复历史获取' }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls)
    assert.ok(calls.slice(before).some(call => call.action === 'local.page'), '登录后必须重新查询本机资源')
    assert.ok(calls.slice(before).some(call => call.action === 'acquisition.list'), '登录后必须重新查询账号获取记录')
  } finally { await browser.close() }
})

caseTest('apply gate repairs missing content before continuing and cancel aborts everything', { category: 'unit', reason: 'A real browser drives the production local mount: applying a Skill whose content is missing must first offer repair and only then install directly, while cancelling repair must issue neither a confirmed replacement nor an install request.' }, async () => {
  const built = await compileLocalUi(`
if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:'r'.repeat(64),resourceRevision:localSkill.revision,eligibility:{allowed:true},relations:[],targets:[{owner:{adapterId:'user-shared-skills',instanceId:'user-shared-skills',environment:'local'},name:'shared',target:'user-shared-skills',requiresCredentials:[],requiresParameters:[],rows:[{rowId:'machine',label:'machine',action:'apply',relationState:'unapplied',applicationKeys:[],requiresCredentials:[],requiresParameters:[]}]}]};
${localListWithMissing.replace("missing:['local-1']", "missing:window.__repaired?[]:['local-1']")}
if(body.action==='resource.obtain'){if(!body.conflictResolution)return {state:'conflict',conflicts:[{id:okRecord.publicationId,name:localSkill.name,category:'skill',localId:localSkill.id,version:'1.0.0',nextVersion:'1.0.0',canCopy:false,problemKind:'missing',problem:'缺少主文件 SKILL.md'}]};window.__repaired=true;return {state:'ok',acquired:[{id:okRecord.publicationId,version:'1.0.0'}]};}
if(body.action==='local.apply')return {nativeId:'shared-skill',appliedRevision:localSkill.revision,target:'user-shared-skills'};
if(body.action==='local.applied-record')return {};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  const callsOf = (page: import('playwright').Page) => page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
  try {
    const confirm = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await confirm.setContent('<html><body><main id="root"></main></body></html>')
    await confirm.addScriptTag({ content: built.outputFiles![0].text })
    await confirm.getByRole('heading', { name: 'missing-skill' }).waitFor()
    await confirm.getByRole('button', { name: '应用到本机' }).click()
    const repair = confirm.getByRole('dialog')
    await repair.getByRole('heading', { name: '这份资源的文件不完整' }).waitFor()
    await assertLocatorInnerText(repair, /重新下载 v1\.0\.0 覆盖后继续/)
    await repair.getByRole('button', { name: '恢复原版' }).click()
    await confirm.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'local.apply'))
    assert.equal(await confirm.getByRole('dialog').getByText('应用到 Agent：missing-skill').count(), 0)
    const confirmCalls = await callsOf(confirm)
    const actions = confirmCalls.map(call => call.action)
    assert.ok(actions.indexOf('resource.obtain') >= 0 && actions.indexOf('resource.obtain') < actions.lastIndexOf('local.apply-targets'))
    assert.ok(actions.indexOf('resource.obtain') < actions.indexOf('local.apply'))

    const cancel = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await cancel.setContent('<html><body><main id="root"></main></body></html>')
    await cancel.addScriptTag({ content: built.outputFiles![0].text })
    await cancel.getByRole('heading', { name: 'missing-skill' }).waitFor()
    await cancel.getByRole('button', { name: '应用到本机' }).click()
    const cancelDialog = cancel.getByRole('dialog')
    await cancelDialog.getByRole('heading', { name: '这份资源的文件不完整' }).waitFor()
    await cancelDialog.getByRole('button', { name: '取消' }).click()
    await cancelDialog.getByRole('heading', { name: '这份资源的文件不完整' }).waitFor({ state: 'detached' })
    const cancelCalls = await callsOf(cancel)
    assert.equal(cancelCalls.filter(call => call.action === 'resource.obtain' && call.body.conflictResolution).length, 0)
    assert.equal(cancelCalls.filter(call => call.action === 'local.apply').length, 0)
  } finally { await browser.close() }
})

caseTest('publication views expose distinct subscriber counts from shared acquisitions', {
  category: 'unit',
  reason: 'Service publication list, page, and detail views project distinct shared acquisition subjects per publication without counting published-history or market records.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-subscriber-counts-'))
  try {
    const { storage, objects } = makeStorage()
    const { invoke } = await acquisitionServer(root, storage)
    const owner = 'user-owner', subA = 'user-sub-a', subB = 'user-sub-b'
    const first = await invoke(owner, { action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'sub-skill-a', category: 'skill', toolType: null }) as PublishedResource
    const second = await invoke(owner, { action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'sub-skill-b', category: 'skill', toolType: null }) as PublishedResource
    await publishToServer(input => invoke(owner, input), objects, first.id, '1.0.0', skill('sub-skill-a', 'A v1'))
    await publishToServer(input => invoke(owner, input), objects, first.id, '1.1.0', skill('sub-skill-a', 'A v2'))
    await publishToServer(input => invoke(owner, input), objects, second.id, '1.0.0', skill('sub-skill-b', 'B v1'))
    await invoke(owner, { action: 'acquisition.record', kind: 'published', publicationId: first.id, version: '1.0.0', name: 'sub-skill-a', category: 'skill' })
    await invoke(subA, { action: 'acquisition.record', kind: 'market', source: 'skill-market', remoteId: 'rm-1', skillId: 'sk-1', version: '1.0.0', name: 'market-only', category: 'skill' })
    const assertCounts = (items: PublishedResource[], firstCount: number) => {
      assert.equal(items.length, 2)
      assert.deepEqual(new Map(items.map(item => [item.id, item.subscriberCount])), new Map([[first.id, firstCount], [second.id, 0]]))
    }
    assertCounts(await invoke(subA, { action: 'catalog.list' }), 0)
    await invoke(subA, { action: 'acquisition.record', kind: 'shared', publicationId: first.id, version: '1.0.0', name: 'sub-skill-a', category: 'skill' })
    await invoke(subA, { action: 'acquisition.record', kind: 'shared', publicationId: first.id, version: '1.1.0', name: 'sub-skill-a', category: 'skill' })
    await invoke(subB, { action: 'acquisition.record', kind: 'shared', publicationId: first.id, version: '1.1.0', name: 'sub-skill-a', category: 'skill' })
    assert.deepEqual(await accountAcquisitionStore(root).subscriberCounts(), new Map([[first.id, 2]]))
    const query = { page: 1, pageSize: 10 }
    assertCounts(await invoke(subA, { action: 'catalog.list' }), 2)
    assertCounts((await invoke(subA, { action: 'catalog.page', query })).items, 2)
    const detail = () => invoke(subA, { action: 'resource.detail', id: first.id }) as Promise<PublishedResource>
    assert.equal((await detail()).subscriberCount, 2)
    assertCounts(await invoke(owner, { action: 'publication.list' }), 2)
    const management: PublicationManagementPage = await invoke(owner, { action: 'publication.list', view: 'management' })
    const pubPage: PublicationManagementPage = await invoke(owner, { action: 'publication.page', query })
    assertCounts(management.cards.map(card => card.publication), 2)
    assertCounts(pubPage.cards.map(card => card.publication), 2)
    const pubDetail: PublicationManagementPage = await invoke(owner, { action: 'publication.detail', id: first.id })
    assert.equal(pubDetail.cards[0]?.publication.subscriberCount, 2)
    await invoke(subB, { action: 'acquisition.remove', kind: 'shared', publicationId: first.id })
    assert.equal((await detail()).subscriberCount, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})
