// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchResourceUiBrowser as launchTestBrowser, applicationFixtureHandler, captureResourceUi, publicationUiReadFixture, resourceUiStateFixture } from './application-ui-fixtures.js'
import { catalogResourcePage } from '../../../domain/agent-resources/src/shared/pagination.js'
import { assertLocatorValue, selectAntdOption, assertLocatorAttribute, assertLocatorCount, assertLocatorDisabled, assertLocatorEnabled, assertLocatorHidden, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Locator } from 'playwright'
import { publishObjectKey, type PublishedResource, type PublishManifest, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ProgramBusyError } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { legacyLibraryFixture } from './legacy-library-fixture.js'
import { ownerCliContributions } from '../../../domain/agent-resources/src/client/cli.js'

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

caseTest('发布审阅按展开读取片段、分页文件并在失败或身份变化时保护确认', { category: 'unit', reason: '真实浏览器使用生产审阅组件，确认不预取正文、最多一个读取在途、每页最多100个文件、分段请求准确、错误不可被确认绕过及账号切换关闭弹窗。' }, async () => {
  const { build } = await import('esbuild')
  const files = Array.from({ length: 105 }, (_, index) => ({ path: `file-${index}.js`, sha256: 'a'.repeat(64), bytes: index === 0 ? 70_000 : 20 }))
  const content = { state: 'content', source: { id: 'fixture', name: 'fixture', category: 'mcp', toolType: null, revision: 'a'.repeat(64) }, identity: { contractVersion: 1, subject: 'fixture', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, review: { definition: { category: 'mcp', name: 'fixture', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'node' } }, dependencies: [], files }, packageSha256: 'b'.repeat(64), needsCopy: false, comparison: { state: 'no-version' } }
  const built = await build({ stdin: { contents: `
import {showPublishWizard} from './business/domain/agent-resources/src/client/ui/publish-wizard.tsx';
const content=${JSON.stringify(content)};window.controller=new AbortController();window.reads=[];window.waiters=[];window.hold=true;window.activeReads=0;window.maxReads=0;
const owner={kind:'personal',subject:content.identity.subject}, visibility={kind:'private'};
const plan={state:'options',source:content.source,identity:content.identity,owners:[{owner,label:'个人发布',visibilities:[visibility]}],targets:[],groups:[],newNeedsCopy:false};
showPublishWizard({trigger:document.querySelector('button'),signal:window.controller.signal,plan,canViewPublications:false,
prepare:async target=>({...content,target,sourceFingerprint:'c'.repeat(64)}),
submit:async()=>{throw new Error('unexpected publish')},failure:error=>({message:error.message,unconfirmed:false}),
readFile:async(_content,side,file,offset)=>{window.reads.push({side,path:file.path,offset});window.activeReads++;window.maxReads=Math.max(window.maxReads,window.activeReads);try{if(window.hold)await new Promise(resolve=>window.waiters.push(resolve));if(window.failNext){window.failNext=false;throw new Error('preview read denied')}return {state:'file',identity:content.identity,packageSha256:content.packageSha256,side,path:file.path,sha256:file.sha256,offset,totalBytes:file.bytes,content:btoa('A'.repeat(Math.min(32768,file.bytes-offset)))}}finally{window.activeReads--}}}).then(value=>window.answer=value);
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent' })
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main><button>打开发布</button></main>'); await page.addStyleTag({ content: uiCss }); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('dialog').getByRole('button', { name: '下一步', exact: true }).click()
    await page.locator('details').first().waitFor()
    assert.equal(await page.locator('details').count(), 100)
    assert.equal(await page.evaluate(() => (window as any).reads.length), 0)
    const approve = page.getByRole('button', { name: '发布', exact: true })
    await page.locator('summary').nth(0).click(); await page.waitForFunction(() => (window as any).reads.length === 1)
    await page.locator('summary').nth(1).click()
    assert.equal(await approve.isDisabled(), true)
    assert.equal(await page.evaluate(() => (window as any).reads.length), 1)
    await page.evaluate(() => (window as any).waiters.shift()()); await page.waitForFunction(() => (window as any).reads.length === 2)
    assert.equal(await page.evaluate(() => (window as any).maxReads), 1)
    await page.evaluate(() => (window as any).waiters.shift()()); await approve.waitFor({ state: 'visible' })
    await page.waitForFunction(() => (window as any).activeReads === 0)
    assert.equal(await approve.isEnabled(), true)
    await page.locator('details').nth(0).getByRole('button', { name: '下一段', exact: true }).click(); await page.waitForFunction(() => (window as any).reads.length === 3)
    assert.equal(await page.evaluate(() => (window as any).reads[2].offset), 32765)
    await page.evaluate(() => (window as any).waiters.shift()()); await page.waitForFunction(() => (window as any).activeReads === 0)
    await page.getByRole('button', { name: '下一页文件', exact: true }).click()
    assert.equal(await page.locator('details').count(), 5)
    assert.equal(await page.evaluate(() => (window as any).reads.length), 3)
    await page.evaluate(() => { (window as any).hold = false; (window as any).failNext = true })
    await page.locator('summary').nth(0).click(); await page.getByText('preview read denied', { exact: true }).waitFor()
    assert.equal(await approve.isDisabled(), true)
    await page.getByRole('button', { name: '重新读取', exact: true }).click(); await page.waitForFunction(() => (window as any).reads.length === 5 && (window as any).activeReads === 0)
    assert.equal(await approve.isEnabled(), true)
    await page.evaluate(() => (window as any).controller.abort()); await page.getByRole('dialog').waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => (window as any).answer), null)
  } finally { await browser.close() }
})
const skill = (name: string, body: string, dependencies: Array<{ resourceId: string; version: string }> = []): ResourcePackage => {
  const content = `---\nname: ${name}\n---\n# ${body}`
  const bytes = Buffer.from(content)
  return { definition: { category: 'skill', name, toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files: [{ path: 'SKILL.md', content: bytes.toString('base64'), sha256: digest(bytes) }], dependencies }
}
const publication = (id: string, name: string, releases: Array<{ bundle: ResourcePackage; version: string }>): PublishedResource => ({
  id, owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'public' }, name, category: 'skill', toolType: null, status: 'published',
  versions: releases.map(release => { const raw = JSON.stringify(release.bundle); return { version: release.version, sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z' } }),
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

async function acquisitionServer(root: string) {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
  let service!: ServerService
  const ctx = { provide(_id: string, value: unknown) { service = value as ServerService }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
  const { storage, objects } = makeStorage()
  agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
  const invoke = (subject: string, input: unknown) => service.call(input, { subject }, async () => ({ revision: 1, groups: [] }))
  return { invoke, objects }
}

caseTest('acquisition.remove deletes only the caller record and is idempotent', { category: 'unit', reason: 'Fake-ctx service harness verifies the account acquisition removal: subject isolation, the delete terminal state (removing a missing record succeeds for dependency packages and failed reports), and shape rejection.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-acq-remove-'))
  try {
    const { invoke } = await acquisitionServer(root)
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    await invoke('user-a', { action: 'acquisition.record', kind: 'shared', publicationId: id, version: '1.0.0', name: 'test-a', category: 'skill' })
    await invoke('user-a', { action: 'acquisition.record', kind: 'market', source: 'skill-market', remoteId: 'rm-1', skillId: 'sk-1', version: '1.0.0', name: 'market-skill', category: 'skill' })
    await invoke('user-b', { action: 'acquisition.record', kind: 'shared', publicationId: id, version: '1.0.0', name: 'test-a', category: 'skill' })
    await invoke('user-a', { action: 'acquisition.remove', kind: 'shared', publicationId: id })
    assert.deepEqual(((await invoke('user-a', { action: 'acquisition.list' })) as Array<{ kind: string }>).map(item => item.kind), ['market'])
    assert.equal(((await invoke('user-b', { action: 'acquisition.list' })) as unknown[]).length, 1)
    await invoke('user-a', { action: 'acquisition.remove', kind: 'shared', publicationId: id })
    await invoke('user-a', { action: 'acquisition.remove', kind: 'market', source: 'skill-market', remoteId: 'rm-1' })
    assert.equal(((await invoke('user-a', { action: 'acquisition.list' })) as unknown[]).length, 0)
    await assert.rejects(invoke('user-a', { action: 'acquisition.remove', kind: 'shared', publicationId: 'not-a-uuid' }), /无效获取记录/)
    await assert.rejects(invoke('user-a', { action: 'acquisition.remove', kind: 'market', source: 'nowhere', remoteId: 'rm-1' }), /无效获取记录/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('version.publish stamps the publishing principal on the release and a tampered publishedBy breaks the catalog read', { category: 'unit', reason: 'Fake-ctx service harness verifies P1 publisher attribution: the publishing principal subject lands on the version row and survives listing, while a catalog file with a non-string publishedBy fails the integrity read instead of being silently served.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-published-by-'))
  try {
    const { invoke, objects } = await acquisitionServer(root)
    const created = await invoke('user-a', { action: 'resource.create', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' }, name: 'stamp-skill', category: 'skill', toolType: null }) as { id: string }
    await publishToServer(input => invoke('user-a', input), objects, created.id, '1.0.0', skill('stamp-skill', 'v1'))
    const listed = await invoke('user-a', { action: 'publication.list' }) as Array<{ id: string; versions: Array<{ version: string; publishedBy?: string }> }>
    assert.equal(listed[0].versions[0].publishedBy, 'user-a')

    const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8')) as { resources: Array<{ versions: Array<{ publishedBy?: unknown }> }> }
    catalog.resources[0].versions[0].publishedBy = 42
    await writeFile(join(root, 'catalog.json'), JSON.stringify(catalog))
    await assert.rejects(invoke('user-a', { action: 'publication.list' }), /资源目录损坏/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

interface PluginService { call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>): Promise<any> }

async function recordingClient(root: string, publications: PublishedResource[], bundles: Map<string, ResourcePackage>) {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  let service!: PluginService
  const ctx = { effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
  await agentResources(ctx, { dataDir: join(root, 'agent-resources', 'data') })
  return { service, callPlugin: downloadPeer(root, publications, bundles) }
}

function downloadPeer(root: string, publications: PublishedResource[], bundles: Map<string, ResourcePackage>) {
  const byId = new Map(publications.map(item => [item.id, item]))
  const expectedIdentity = { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const callPlugin = async (pluginId: string, input: unknown) => {
    const command = input as { action: string; input?: { action: string; id?: string; version?: string }; reference?: { id: string; version: string }; downloadId?: string }
    if (pluginId === 'account-access' && command.action === 'status') return { account: { userId: expectedIdentity.subject } }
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
      if (inner.action === 'acquisition.record') return {}
      throw new Error(`unexpected server action: ${inner.action}`)
    }
    throw new Error(`unexpected plugin: ${pluginId}`)
  }
  return callPlugin
}

caseTest('applied records upsert per target, surface in local.list and are pruned on removal', { category: 'unit', reason: 'A real local library in a temp dir verifies the applied-version registry: upsert by localId+target+nativeId, list exposure, explicit corruption failure, and pruning when the resource is removed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-applied-registry-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const bundleA = skill('test-a', 'A v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA, version: '1.0.0' }])
    const { service, callPlugin } = await recordingClient(root, [pubA], new Map([[`${idA}@1.0.0`, bundleA]]))
    const data = join(root, 'agent-resources', 'data')
    await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin)
    const localId = (JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8')) as Array<{ localId: string }>)[0].localId
    const store = configurationResourceStore(data), current = await store.read(), resource = current.resources.find(item => item.id === localId)!
    let bound = current
    for (const target of ['t-1', 't-2']) bound = await store.bind({ resourceId: localId, target, category: 'skill', nativeId: 'build/skill/test-a', appliedRevision: resource.revision }, bound.revision!)
    const record = (target: string, version: string) => service.call({ action: 'local.applied-record', localId, target, nativeId: `build/skill/test-a`, version, appliedRevision: bound.revision! }, callPlugin)
    await record('t-1', '1.0.0')
    await record('t-1', '1.1.0')
    await record('t-2', '1.1.0')
    const inventory = await service.call({ action: 'local.list' }) as { applied: Array<{ target: string; version: string }> }
    assert.deepEqual(inventory.applied.map(item => [item.target, item.version]), [['t-1', '1.1.0'], ['t-2', '1.1.0']])
    await assert.rejects(service.call({ action: 'local.applied-record', localId, target: '', nativeId: 'x', version: '1.0.0', appliedRevision: 'r' }, callPlugin), /无效应用版本登记/)
    await writeFile(join(data, 'applied.json'), '[{}]', 'utf8')
    await assert.rejects(service.call({ action: 'local.list' }), /应用版本记录损坏/)
    await writeFile(join(data, 'applied.json'), JSON.stringify([{ localId, target: 't-1', nativeId: 'build/skill/test-a', version: '1.1.0', appliedRevision: 'r2' }]), 'utf8')
    for (const target of ['t-1', 't-2']) await store.unbind(target, 'skill', 'build/skill/test-a', localId, (await store.read()).revision!)
    await service.call({ action: 'local.remove', accountCleanup: { mode: 'skip', reason: '此用例只移除本机内容' }, localId }, callPlugin)
    const after = await service.call({ action: 'local.list' }) as { applied: unknown[] }
    assert.deepEqual(after.applied, [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('applied records accept long URI-encoded nativeIds within the shared bound and reject invalid ones', { category: 'unit', reason: 'Long legal MCP names (up to 160 chars) URI-encode into nativeIds far beyond the old 512 read cap, which previously corrupted the whole local list on read; the writer and the reader now share one bound (2048), so a 549-char nativeId records and lists cleanly while a malformed record is still rejected before write.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-applied-bounds-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const bundleA = skill('test-a', 'A v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA, version: '1.0.0' }])
    const { service, callPlugin } = await recordingClient(root, [pubA], new Map([[`${idA}@1.0.0`, bundleA]]))
    const data = join(root, 'agent-resources', 'data')
    await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin)
    const localId = (JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8')) as Array<{ localId: string }>)[0].localId
    const longNativeId = `Code/mcp/${encodeURIComponent('资'.repeat(60))}`
    assert.ok(longNativeId.length > 512 && longNativeId.length <= 2048, `fixture must exceed the old cap (got ${longNativeId.length})`)
    const store = configurationResourceStore(data), current = await store.read(), resource = current.resources.find(item => item.id === localId)!
    const bound = await store.bind({ resourceId: localId, target: JSON.stringify(['chrys', 'ins-1']), category: 'skill', nativeId: longNativeId, appliedRevision: resource.revision }, current.revision!)
    await service.call({ action: 'local.applied-record', localId, target: JSON.stringify(['chrys', 'ins-1']), nativeId: longNativeId, version: '1.0.0', appliedRevision: bound.revision! }, callPlugin)
    const inventory = await service.call({ action: 'local.list' }) as { applied: Array<{ nativeId: string }> }
    assert.equal(inventory.applied[0].nativeId, longNativeId, 'long nativeId round-trips through the registry')
    await assert.rejects(service.call({ action: 'local.applied-record', localId, target: 't-1', nativeId: 'x'.repeat(2049), version: '1.0.0', appliedRevision: 'r' }, callPlugin), /无效应用版本/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('removing cards cleans their own content without deleting other cards from the same publication', { category: 'unit', reason: 'Maintenance and acquisition may share a publication but own different content directories. Removing either card cleans only its own directory and manifest.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-shared-package-'))
  try {
    const idP = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const bundleP = skill('test-a', 'A v1')
    const pubP = publication(idP, 'test-a', [{ bundle: bundleP, version: '1.0.0' }])
    const { service, callPlugin } = await recordingClient(root, [pubP], new Map([[`${idP}@1.0.0`, bundleP]]))
    const data = join(root, 'agent-resources', 'data')
    await service.call({ action: 'resource.obtain', id: idP, version: '1.0.0' }, callPlugin)
    const acquired = JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8')) as Array<{ localId: string }>
    const localIdB = acquired[0].localId
    const catalog = configurationResourceStore(data)
    const resourceB = (await catalog.read()).resources.find(item => item.id === localIdB)!
    if (resourceB.payload.kind !== 'skill') throw new Error('Expected a file-backed Skill')
    const packageDir = resourceB.payload.directory
    assert.ok(await stat(packageDir).then(s => s.isDirectory()).catch(() => false), 'package directory exists after obtain')
    const copied = await service.call({ action: 'local.copy', localId: localIdB, name: 'copy-a' }, callPlugin) as { resource: { id: string } }
    const localIdC = copied.resource.id
    const resourceC = (await catalog.read()).resources.find(item => item.id === localIdC)!
    if (resourceC.payload.kind !== 'skill') throw new Error('Expected a copied Skill')
    await localResourceLibrary(data).recordPublished({ publicationId: idP, version: '1.0.0', localId: localIdC })
    await service.call({ action: 'local.remove', accountCleanup: { mode: 'skip', reason: '此用例只移除本机内容' }, localId: localIdC }, callPlugin)
    assert.ok(await stat(packageDir).then(s => s.isDirectory()).catch(() => false), 'shared package directory survives removing the published copy')
    await assert.rejects(stat(resourceC.payload.directory), { code: 'ENOENT' })
    await assert.rejects(stat(resourceC.payload.directory + '.manifest.json'), { code: 'ENOENT' })
    const listAfterC = await service.call({ action: 'local.list' }) as { missing: string[] }
    assert.ok(!listAfterC.missing.includes(localIdB), 'the acquired entry is not marked missing')
    await service.call({ action: 'local.remove', accountCleanup: { mode: 'skip', reason: '此用例只移除本机内容' }, localId: localIdB }, callPlugin)
    assert.ok(!await stat(packageDir).then(s => s.isDirectory()).catch(() => false), 'package directory is removed once no entry references it')
    await assert.rejects(stat(packageDir + '.manifest.json'), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

const revA = 'a'.repeat(64), revB = 'b'.repeat(64)
const catalogRev = 'f'.repeat(64)
const pendingSkill = { id: 'local-1', revision: revA, category: 'skill', name: 'pending-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\here', content: '---\nname: pending-skill\n---\n# x' } }
const pendingMcp = { ...pendingSkill, category: 'mcp', payload: { kind: 'mcp', transport: 'stdio', command: 'fixture-mcp' } }
const statusApplications = [
  { resourceId: 'local-1', target: 't-icode', category: 'skill', nativeId: 'build/skill/pending-skill', appliedRevision: revB },
  { resourceId: 'local-1', target: 't-pi', category: 'skill', nativeId: 'review/skill/pending-skill', appliedRevision: revA },
]
const statusTargets = [
  { owner: { adapterId: 'chrys', instanceId: 'ins-1', environment: 'local' }, name: 'iCode', target: 't-icode', applicationTargets: [['build', '构建']], requiresCredentials: [], requiresParameters: [], applied: true, appliedApplicationTargets: ['build'] },
  { owner: { adapterId: 'pi', instanceId: 'pi', environment: 'local' }, name: 'Pi', target: 't-pi', applicationTargets: [['review', '评审']], requiresCredentials: [], requiresParameters: [], applied: true, appliedApplicationTargets: ['review'] },
]
const statusApplied = [{ localId: 'local-1', target: 't-icode', nativeId: 'build/skill/pending-skill', version: '1.0.0', appliedRevision: catalogRev }]
const statusAcquired = [{ publicationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '1.1.0', localId: 'local-1', localRevision: revA, acquiredAt: '2026-01-01T00:00:00.000Z' }]

let resourcePageBundle: Promise<string> | undefined
async function compilePageUi(contributionId: string, handleSource: string, prelude = '', signedOut = false) {
  const { build } = await import('esbuild')
  resourcePageBundle ??= build({
    stdin: { contents: "export { mount } from './business/domain/agent-resources/src/client/ui/index.ts'", resolveDir: process.cwd() },
    bundle: true, platform: 'browser', format: 'iife', globalName: 'resourcePageUi', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' },
  }).then(result => result.outputFiles[0].text)
  return build({ banner: { js: await resourcePageBundle }, stdin: { contents: `
const { mount } = resourcePageUi;
window.calls=[];
window.pageLifetime=new AbortController();
${prelude}
const handle=(body)=>{
${handleSource}
};
${applicationFixtureHandler}
${signedOut ? "window.setResourceIdentity({revision:2,status:'ready',value:{identity:null,identityRevision:'signed-out'}});" : ''}
const observation={observeBrowserOperation:(n,a,run)=>run({event(){},result(){}}),tracedJson:async(name,url,init)=>{const body=JSON.parse(init.body);const recorded={action:body.action,body};window.calls.push(recorded);try{const result=await fixtureHandle(body);recorded.result=result;return {response:{ok:true,status:200},value:{result}}}catch(error){if(error instanceof DOMException)throw error;return {response:{ok:false,status:500},value:{error:error.message}}}}};
mount(document.getElementById('root'),{device:'local',preview:false,state:resourceState,contributionId:'${contributionId}',signal:window.pageLifetime.signal,navigation:window.fixtureNavigation,setDirty(){},reportError(e){throw e},observation});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' } })
}

async function legacyBrowseFixture(state: 'v1' | 'pending') {
  const fixture = await legacyLibraryFixture(state, ['mcp-market'])
  const browser = await launchTestBrowser()
  const close = async () => { try { await browser.close() } finally { await fixture.close() } }
  try {
    const before = await fixture.snapshot()
    const dependency = { resourceId: randomUUID(), version: '2.3.4' }
    const review = skill('code-review', 'code-review')
    const notes = skill('release-notes', 'release-notes', [dependency])
    const first = publication(randomUUID(), 'release-notes', [{ version: '1.0.0', bundle: notes }])
    const publications = [
      { ...first, description: '整理本次发布的改动、已知问题和升级说明。' },
      { ...publication(dependency.resourceId, 'code-review', [{ version: dependency.version, bundle: review }]), description: '检查代码变更，汇总风险和测试建议。' },
      { ...publication(randomUUID(), 'meeting-summary', [{ version: '1.0.0', bundle: skill('meeting-summary', 'meeting-summary') }]), description: '从会议记录中提取关键决定和待办事项。' },
    ]
    const local = fixture.published.find(item => item.localId === fixture.sourceId)!
    const published = publication(local.publicationId, 'source-skill', [
      { version: local.version, bundle: skill('source-skill', 'local') },
      { version: '2.0.0', bundle: skill('source-skill', 'remote') },
    ])
    const draft = { ...publication(randomUUID(), 'project-guide', []), status: 'draft' as const }
    const download = downloadPeer(fixture.root, publications, new Map([
      [`${first.id}@1.0.0`, notes], [`${dependency.resourceId}@${dependency.version}`, review],
    ]))
    const remoteCalls: string[] = [], calls: string[] = []
    const peer = async (id: string, input: unknown) => {
      const request = input as any
      if (id === 'skill-market' || id === 'mcp-market') {
        if (request.action === 'market.login') return { state: 'ok' }
        return { state: 'ok', page: 1, pageSize: request.pageSize, total: 1, items: [{ id: 'catalog', skillId: 'catalog', publisherId: 'tools', publisher: '工具团队', name: 'city-catalog', version: '1.0.0', description: '查询城市目录与地区信息。' }] }
      }
      if (request.action === 'status') return { account: { userId: 'user-a', username: '测试用户' } }
      if (request.action === 'directory') return []
      if (request.action === 'invoke' || request.action === 'invoke-bound') remoteCalls.push(request.input.action)
      if (request.action === 'invoke-bound') {
        const cmd = request.input
        if (cmd.action === 'visible-groups') return { groups: [] }
        if (cmd.action === 'catalog.page') return catalogResourcePage(publications, cmd.query)
        if (cmd.action === 'resource.detail') return first
        if (cmd.action === 'publication.page' || cmd.action === 'publication.detail') return publicationUiReadFixture(cmd, [published, draft], { subject: 'user-a', groups: [] })
        if (['version.withdraw', 'version.relist', 'resource.withdraw', 'resource.relist', 'resource.ownership'].includes(cmd.action)) return published
      }
      return download(id, input)
    }
    const invoke = (body: { action: string }) => { calls.push(body.action); return fixture.resources(body, peer) }
    const { build } = await import('esbuild')
    const built = await build({ stdin: { contents: `
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
${resourceUiStateFixture}
const observation={observeBrowserOperation:(_n,_a,run)=>run({event(){},result(){}}),tracedJson:async(_n,_url,init)=>({response:{ok:true,status:200},value:{result:await window.invokeResource(JSON.parse(init.body))}})};
mount(document.querySelector('main'),{state:resourceState,contributionId:window.contribution,signal:resourceStateLifetime.signal,observation,navigation:{go:path=>window.route=path}});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', write: false, define: { BUNDLE_VERSION: '"test"' } })
    const page = await browser.newPage({ viewport: { width: 1160, height: 660 } })
    page.setDefaultTimeout(6000)
    await page.exposeFunction('invokeResource', invoke)
    const open = async (mode: string) => {
      await page.goto('about:blank')
      await page.setContent('<!doctype html><html data-theme="light"><body style="padding:24px"><main></main></body></html>')
      await page.addStyleTag({ content: uiCss })
      await page.evaluate(value => { (window as any).contribution = value }, 'agent-resource-' + mode)
      await page.addScriptTag({ content: built.outputFiles[0]!.text })
      await page.locator('[data-legacy-library]').waitFor()
    }
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const capture = async (name: string) => { if (state === 'v1') await captureResourceUi(page, 'upgrade-' + name) }
    return { fixture, before, first, published, peer, remoteCalls, calls, page, open, button, capture, close }
  } catch (error) { await close(); throw error }
}

for (const state of ['v1', 'pending'] as const) caseTest(`旧库预览显示依赖名称和版本，不获取资源或写入记录：${state}`, {
  category: 'unit', reason: '详情初始的依赖占位不能证明预览成功，必须从下载的依赖包解析出具体名称和版本。', timeout: 60_000,
}, async () => {
  const { fixture, before, first, page, open, calls, remoteCalls, capture, close } = await legacyBrowseFixture(state)
  try {
    await open('market')
    await page.locator('article').filter({ hasText: first.name }).getByRole('button', { name: '查看详情' }).click()
    const dialog = page.getByRole('dialog')
    await assertLocatorText(dialog.locator('dd').filter({ hasText: 'code-review' }), 'code-review@2.3.4')
    await assertLocatorDisabled(dialog.getByRole('button', { name: '获取' }))
    await capture('detail')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    assert.ok(calls.includes('resource.inspect'))
    assert.equal(calls.includes('resource.obtain'), false)
    assert.equal(remoteCalls.includes('acquisition.record'), false)
    assert.deepEqual(await fixture.snapshot(), before)
  } finally { await close() }
})

for (const state of ['v1', 'pending'] as const) caseTest(`我的发布重新检查升级结果后恢复重试发布和本机版本标记：${state}`, {
  category: 'unit', reason: '同一页面升级前禁止读取本机版本，升级后只标记旧库中有发布记录的版本。', timeout: 60_000,
}, async () => {
  const { fixture, page, open, button, calls, close } = await legacyBrowseFixture(state)
  try {
    await open('published')
    await assertLocatorCount(button('发布资源'), 0)
    await assertLocatorDisabled(button('重试发布'))
    const dialog = page.getByRole('dialog')
    const version = (text: string) => dialog.locator('.arc-version-row').filter({ has: page.getByText(text, { exact: true }) })
    await button('版本历史').click()
    await assertLocatorCount(version('1.0.0'), 1)
    await assertLocatorCount(dialog.getByText('本机已有此版本'), 0)
    assert.equal(calls.includes('local.publication-versions'), false)
    await button('关闭').click()
    await fixture.upgrade()
    await button('重新检查').click()
    await assertLocatorCount(page.locator('[data-legacy-library]'), 0)
    await assertLocatorCount(button('发布资源'), 1)
    await assertLocatorEnabled(button('重试发布'))
    await button('版本历史').click()
    await assertLocatorCount(version('1.0.0').getByText('本机已有此版本'), 1)
    await assertLocatorCount(version('2.0.0'), 1)
    await assertLocatorCount(version('2.0.0').getByText('本机已有此版本'), 0)
    assert.ok(calls.includes('local.publication-versions'))
  } finally { await close() }
})

for (const state of ['v1', 'pending'] as const) caseTest(`旧库仅限制依赖本机的操作，保留广场和发布管理：${state}`, {
  category: 'unit', reason: '在真实临时旧库上挂载三个页面，使用模拟云端验证可用操作、禁用原因、写入保护及升级后的恢复。', timeout: 60_000,
}, async () => {
  const { fixture, before, published, peer, remoteCalls, calls, page, open, button, capture, close } = await legacyBrowseFixture(state)
  try {
    await open('local')
    await assertLocatorCount(page.locator('article:visible, pre:visible'), 0)
    await capture('local')
    await button('查看升级方法').click()
    await page.locator('pre:visible').waitFor()
    await capture('guide')
    if (state === 'pending') await captureResourceUi(page, 'upgrade-interrupted')
    await button('前往资源广场').click()
    await page.waitForFunction(() => (window as any).route === '#resources')
    await open('market')
    await assertLocatorDisabled(button('获取').first())
    await assertLocatorAttribute(button('获取').first(), 'title', /升级本机资源库/)
    await capture('square')
    await button('企业市场').click()
    await assertLocatorDisabled(button('订阅'))
    await capture('market')
    await button('查看升级方法').click()
    await page.setViewportSize({ width: 460, height: 760 })
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    const notice = page.locator('[data-legacy-library]')
    assert.equal(await notice.evaluate(node => node.scrollWidth <= node.clientWidth), true)
    await capture('narrow')
    await page.setViewportSize({ width: 1160, height: 660 })
    await page.locator('.market-kind-toggle').getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByText('市场插件 skill-market 未安装或未启用', { exact: true }).waitFor()
    await assertLocatorCount(notice, 1)
    await assertLocatorCount(button('订阅'), 0)
    await open('published')
    await assertLocatorDisabled(button('重试发布'))
    await assertLocatorEnabled(button('归属与共享范围'))
    await assertLocatorEnabled(button('下架'))
    await capture('published')
    await button('版本历史').click()
    const dialog = page.getByRole('dialog')
    await assertLocatorCount(dialog.getByRole('button', { name: '下架' }), 2)
    await assertLocatorCount(dialog.getByText('本机已有此版本'), 0)
    assert.equal(calls.includes('local.publication-versions'), false)
    await capture('history')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await button('归属与共享范围').click()
    await dialog.getByRole('heading', { name: /归属与共享范围/ }).waitFor()
    await capture('ownership')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    for (const action of ['resource.relist', 'resource.withdraw', 'version.relist', 'version.withdraw', 'resource.ownership', 'publication.detail']) {
      await fixture.resources({ action, id: published.id, version: '1.0.0' }, peer)
      assert.equal(remoteCalls.at(-1), action)
    }
    const previous = remoteCalls.length
    for (const action of ['local.page', 'local.apply', 'local.remove', 'publish.prepare', 'version.publish', 'resource.obtain', 'resource.subscribe', 'resource.check-update', 'acquisition.restore']) {
      assert.equal((await fixture.resources({ action }, peer)).state, 'legacy')
    }
    assert.equal(remoteCalls.length, previous)
    assert.deepEqual(await fixture.snapshot(), before)
    await open('market')
    await fixture.upgrade()
    await button('重新检查').click()
    await page.locator('[data-legacy-library]').waitFor({ state: 'detached' })
    await page.locator('button.resource-apply-entry:enabled').first().waitFor()
    await capture('ready')
  } finally { await close() }
})

for (const contributionId of ['agent-resource-local', 'agent-resource-market', 'agent-resource-published']) caseTest(`legacy resource page is read-only and can refresh after an offline upgrade: ${contributionId}`, {
  category: 'unit', reason: 'Renders each real page, asserts there is no destructive reset control or call, and refreshes the production state gate after external conversion.',
}, async () => {
  const legacy = { guard: 'resource-library-status-v1', state: 'legacy', paths: ['C:/Teams/plugins/agent-resources/data/configuration-resources.json'] }
  const built = await compilePageUi(contributionId, `
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='local.legacy-status')return window.upgraded?{guard:'resource-library-status-v1',state:'ready'}:${JSON.stringify(legacy)};
if(!window.upgraded)return ${JSON.stringify(legacy)};
if(body.action==='local.discovery.plan'||body.action==='local.discovery.settings')return {planId:'initial',revision:'r',locations:[],selected:[],issues:[]};
if(body.action==='local.discovery.cancel')return null;
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='publication.list')return window.__resourcePublicationFixture({...body,action:'publication.page'},[],{subject:'user-a',groups:[]});
return [];`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    const blocked = page.locator('[data-legacy-library]')
    await blocked.getByText('本机资源库需要升级', { exact: true }).waitFor()
    assert.equal(await blocked.getByText(legacy.paths[0]!).count(), 1)
    assert.equal(await page.getByRole('button', { name: '清空旧资源记录', exact: true }).count(), 0)
    await blocked.getByRole('button', { name: '重新检查', exact: true }).click()
    assert.equal(await blocked.isVisible(), true)
    await page.evaluate(() => { (window as any).upgraded = true })
    await blocked.getByRole('button', { name: '重新检查', exact: true }).click()
    await blocked.waitFor({ state: 'detached' })
    if(contributionId==='agent-resource-market')await page.waitForFunction(()=>{const node=document.querySelector('[data-results]');return node?.getAttribute('data-empty')==='true'&&node.childElementCount===0})
    else if (contributionId === 'agent-resource-local') {
      await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
      await page.getByRole('tab', { name: '已添加' }).click()
      await page.getByRole('heading', { name: '还没有资源', exact: true }).waitFor()
    } else await page.getByRole('heading', { name: '还没有发布的资源', exact: true }).waitFor()
    assert.equal(await page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    assert.equal(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'local.reset-legacy')), false)
  } finally { await browser.close() }
})

const statusPrelude = `
const skillResource=${JSON.stringify(pendingSkill)};
const applications=${JSON.stringify(statusApplications)};
const targets=${JSON.stringify(statusTargets)};
const appliedRecords=${JSON.stringify(statusApplied)};
const acquiredRecords=${JSON.stringify(statusAcquired)};`
const statusLocalList = `if(body.action==='local.list')return {catalog:{resources:[skillResource],applications,revision:skillResource.revision},acquired:acquiredRecords,derived:[],subscriptions:[],missing:[],applied:appliedRecords};
if(body.action==='catalog.list')return [];`

for (const kind of ['foreign-managed', 'unmanaged'] as const) for (const outcome of ['installed', 'changed', 'cancelled'] as const) caseTest(`Skill card applies directly and handles ${kind} ${outcome}`, { category: 'unit', reason: 'Browser coverage verifies direct shared installation, the exact confirmation key, truthful support text, cancellation and changed-target failure without replay or Agent discovery.' }, async () => {
  const resource = { ...pendingSkill, id: '11111111-1111-1111-1111-111111111111' }
  const address = JSON.stringify(['shared-skill-v2', 'c:\\users\\test\\.agents', resource.name])
  const setup = [
    'const resource=' + JSON.stringify(resource) + ',nativeId=' + JSON.stringify(address) + ';',
    "window.installed??=false;window.attempts??=0;window.presenceQueries??=0;",
    "if(body.action==='local.skill-discovery'){window.presenceQueries++;return {directory:'C:/Users/test/.agents/skills',agents:[{id:'chrys',name:'iCode'},{id:'codex',name:'Codex'}],failures:[]}};",
    "const link={resourceId:resource.id,target:'user-shared-skills',category:'skill',nativeId,appliedRevision:resource.revision};",
    "const sharedInstallation={directory:'C:/Users/test/.agents/skills/pending-skill',state:window.installed?'owned':'foreign-managed'};",
    "if(body.action==='local.list')return {catalog:{resources:[resource],applications:window.installed?[link]:[],revision:'catalog'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};",
    "if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:'catalog',resourceRevision:resource.revision,eligibility:{allowed:true},relations:window.installed?[{...link,key:JSON.stringify([link.resourceId,link.target,link.category,link.nativeId]),state:'current',label:'shared',sharedInstallation}]:[],targets:[{owner:{adapterId:'user-shared-skills',instanceId:'user-shared-skills',environment:'local'},name:'shared',target:'user-shared-skills',requiresCredentials:[],requiresParameters:[],sharedInstallation,...(window.installed?{applied:true}:{}),rows:[{rowId:'shared',label:'machine',action:window.installed?'none':'apply',relationState:window.installed?'current':'unapplied',applicationKeys:[],requiresCredentials:[],requiresParameters:[]}]}]};",
    "if(body.action==='local.apply'){window.attempts++;if(!body.confirmedOverwrite)return {overwrite:true,nativeId,targetKey:'a'.repeat(64),conflict:" + JSON.stringify(kind === 'unmanaged' ? { kind, target: 'C:/Users/test/.agents/skills/pending-skill', actualDigest: 'b'.repeat(64) } : { kind, target: 'shared', existing: { resourceId: '22222222-2222-2222-2222-222222222222', environmentLabel: 'TEST', digest: 'b'.repeat(64) }, locallyModified: false }) + '};',
    outcome === 'changed' ? "throw new Error('安装目标在确认后已变化，本次操作已停止');}" : outcome === 'installed' && kind === 'unmanaged' ? "return new Promise(resolve=>{window.releaseApply=()=>{window.installed=true;resolve({appliedRevision:'catalog',nativeId})}});}" : "window.installed=true;return {appliedRevision:'catalog',nativeId};}",
    "if(body.action==='acquisition.history')return [];throw new Error('Unexpected '+body.action);",
  ].join('\n')
  const built = await compilePageUi('agent-resource-local', setup)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    const article = page.locator('article').filter({ has: page.getByRole('heading', { name: resource.name, exact: true }) })
    await article.getByRole('button', { name: '应用到本机', exact: true }).click()
    assert.equal(await page.getByRole('heading', { name: '应用到 Agent：' + resource.name }).count(), 0)
    assert.equal(await article.locator('table').count(), 0)
    if (kind === 'unmanaged') await assertLocatorInnerText(page.getByRole('dialog'), /未由 Teams 管理.*替换整个目录.*正文和附件/)
    await page.getByRole('dialog').getByRole('button', { name: outcome === 'cancelled' ? '取消' : '确认', exact: true }).click()
    if (outcome === 'installed' && kind === 'unmanaged') {
      await page.waitForFunction(() => typeof (window as any).releaseApply === 'function')
      const applying = article.getByRole('button', { name: '应用到本机', exact: true })
      assert.equal(await applying.isDisabled(), true)
      assert.equal(await applying.getAttribute('aria-busy'), 'true', 'the accepted pending operation has visible and accessible progress')
      assert.notEqual(await applying.evaluate(element => getComputedStyle(element, '::before').animationName), 'none')
      await page.evaluate(() => (window as any).releaseApply())
    }
    if (outcome === 'installed') {
      await article.getByRole('columnheader', { name: '可发现的 Agent' }).waitFor()
      await article.getByText(/iCode \/ Codex/).waitFor()
      assert.equal(await article.getByText(/OpenCode|Pi/).count(), 0)
      assert.equal(await page.evaluate(() => (window as unknown as { presenceQueries: number }).presenceQueries), 1)
      assert.equal(await article.getByRole('button', { name: '应用到本机' }).count(), 0)
      await article.getByLabel('Skill 安装位置与发现说明').hover()
      await page.getByRole('tooltip').getByText(/实际加载受各 Agent 设置控制/).waitFor()
      await assertLocatorInnerText(page.getByRole('tooltip'), /C:\/Users\/test\/\.agents\/skills\/pending-skill/)
    } else if (outcome === 'changed') await page.getByRole('dialog').getByText(/确认后已变化/).waitFor()
    else await article.getByRole('button', { name: '应用到本机' }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const writes = calls.filter(call => call.action === 'local.apply')
    assert.equal(writes.length, outcome === 'cancelled' ? 1 : 2)
    if (outcome !== 'cancelled') assert.equal(writes[1].body.expectedTargetKey, 'a'.repeat(64))
    assert.equal(calls.some(call => /probe|configuration/.test(call.action)), false)
  } finally { await browser.close() }
})

caseTest('application tables keep column widths across cards and changing status text', { category: 'unit', reason: 'Real browser geometry compares different application states at wide and narrow viewport sizes; long names and status text must wrap without shifting column boundaries or overflowing cells.' }, async () => {
  const resources = ['short-skill', 'long-skill'].map((name, index) => ({ ...pendingSkill, id: `${index + 1}`.repeat(8) + '-1111-1111-1111-111111111111', name }))
  const setup = `
    const resources=${JSON.stringify(resources)};
    const links=resources.map(resource=>({resourceId:resource.id,target:'user-shared-skills',category:'skill',nativeId:JSON.stringify(['shared-skill-v2','c:\\\\users\\\\test\\\\.agents',resource.name]),appliedRevision:resource.revision}));
    if(body.action==='local.list')return {catalog:{resources,applications:links,revision:'catalog'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
    if(body.action==='local.skill-discovery')return {directory:'C:/Users/test/.agents/skills',agents:[{id:'chrys',name:'iCode'},{id:'codex',name:'Codex'}],failures:[]};
    if(body.action==='local.apply-targets'){const index=resources.findIndex(r=>r.id===body.localId),resource=resources[index],link=links[index];return {contractVersion:2,catalogRevision:'catalog',resourceRevision:resource.revision,eligibility:{allowed:true},targets:[],relations:[{...link,key:JSON.stringify([link.resourceId,link.target,link.category,link.nativeId]),state:'current',label:'shared',sharedInstallation:{directory:'C:/Users/test/.agents/skills/'+resource.name,state:index?'foreign-managed':'owned'}}]};}
    if(body.action==='acquisition.list')return {contractVersion:1,guard:'acquisition-revision-v1',rows:[]};
    if(body.action==='acquisition.history')return [];throw new Error('Unexpected '+body.action);
  `
  const built = await compilePageUi('agent-resource-local', setup), browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.addStyleTag({ content: uiCss })
    await page.getByText('已被其他来源替换', { exact: true }).waitFor()
    const widths = () => page.locator('.arc-apps').evaluateAll(tables => tables.map(table => [...table.querySelectorAll('thead th')].map(cell => cell.getBoundingClientRect().width)))
    for (const width of [1100, 420]) {
      await page.setViewportSize({ width, height: 900 })
      const before = await widths()
      assert.equal(before.length, 2)
      assert.deepEqual(before[0], before[1], 'different statuses cannot redistribute columns')
      await page.locator('.arc-apps .arc-status').first().evaluate(element => { element.textContent = '待同步 · 资源已到 v2026.11.28-attachment-update' })
      const after = await widths()
      assert.deepEqual(after, before, 'a status change cannot redistribute columns')
      const overflow = await page.locator('.arc-apps td').evaluateAll(cells => cells.some(cell => cell.scrollWidth > cell.clientWidth + 1))
      assert.equal(overflow, false, 'cell contents must wrap within their allocated widths')
    }
    await page.locator('.arc-apps .arc-status').first().evaluate(element => { element.textContent = '待同步' })
    await page.screenshot({ path: 'coverage/manual-feedback-layout.png', fullPage: true })
  } finally { await browser.close() }
})

for (const mode of ['absent', 'failed', 'legacy'] as const) caseTest('Skill discovery display preserves truthful paths for ' + mode, { category: 'unit', reason: 'No detected installation differs from a failed presence read; a legacy relation displays the current shared root without claiming it is the lost installation address.' }, async () => {
  const resource = pendingSkill, target = 'user-shared-skills', nativeId = mode === 'legacy' ? 'skill/pending-skill' : JSON.stringify(['shared-skill-v2', 'c:\\users\\test\\.agents', resource.name])
  const link = { resourceId: resource.id, target, category: 'skill', nativeId, appliedRevision: resource.revision }
  const sharedInstallation = mode === 'legacy' ? { directory: 'C:/Users/test/.agents/skills', state: 'legacy-address', message: '旧地址未保存，不能据此删除。' }
    : { directory: 'C:/Users/test/.agents/skills/pending-skill', state: 'owned' }
  const setup = `
    const resource=${JSON.stringify(resource)}, link=${JSON.stringify(link)};
    if(body.action==='local.list')return {catalog:{resources:[resource],applications:[link],revision:'catalog'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
    if(body.action==='local.skill-discovery')return {directory:'C:/Users/test/.agents/skills',agents:[],failures:${JSON.stringify(mode === 'failed' ? [{ name: 'iCode', message: 'permission denied' }] : [])}};
    if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:'catalog',resourceRevision:resource.revision,eligibility:{allowed:true},targets:[],relations:[{...link,key:JSON.stringify([link.resourceId,link.target,link.category,link.nativeId]),state:'current',label:'shared',sharedInstallation:${JSON.stringify(sharedInstallation)}}]};
    if(body.action==='acquisition.history')return [];throw new Error('Unexpected '+body.action);
  `
  const built = await compilePageUi('agent-resource-local', setup), browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByText(mode === 'failed' ? 'Agent 检测未完成' : '未检测到支持共享目录的 Agent', { exact: false }).waitFor()
    if (mode === 'legacy') await page.getByText('旧应用记录', { exact: true }).waitFor()
    await page.getByLabel('Skill 安装位置与发现说明').hover()
    const tooltip = page.getByRole('tooltip'); await tooltip.waitFor()
    const text = await tooltip.innerText()
    assert.match(text, /C:\/Users\/test\/\.agents\/skills/)
    if (mode === 'failed') assert.match(text, /iCode 检测失败：permission denied/)
    if (mode === 'legacy') { assert.match(text, /当前共享目录/); assert.doesNotMatch(text, /安装目录：/); assert.match(text, /不能据此删除/) }
  } finally { await browser.close() }
})

for (const missing of [false, true]) caseTest('Skill card synchronizes its exact shared address with missing target=' + missing, { category: 'unit', reason: 'An unchanged version with a newer resource revision must sync directly. A missing installation changes the backend row action to apply while retaining its exact address; both paths must remain executable without opening the role picker.' }, async () => {
  const nativeId = JSON.stringify(['shared-skill-v2', 'c:\\users\\test\\.agents', pendingSkill.name])
  const built = await compilePageUi('agent-resource-local', `
window.synced??=false;
const resource=${JSON.stringify({ ...pendingSkill, revision: revB })}, nativeId=${JSON.stringify(nativeId)};
const link={resourceId:resource.id,target:'user-shared-skills',category:'skill',nativeId,appliedRevision:window.synced?resource.revision:${JSON.stringify(revA)}};
const key=JSON.stringify([link.resourceId,link.target,link.category,link.nativeId]);
const sharedInstallation={directory:'C:/Users/test/.agents/skills/pending-skill',state:window.synced||!${missing}?'owned':'absent'};
if(body.action==='local.list')return {catalog:{resources:[resource],applications:[link],revision:'catalog'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='local.apply-targets')return {
  contractVersion:2,catalogRevision:'catalog',resourceRevision:resource.revision,eligibility:{allowed:true},
  relations:[{...link,key,state:window.synced?'current':'outdated',label:'shared',rowId:'machine',sharedInstallation}],
  targets:[{owner:{adapterId:'user-shared-skills',instanceId:'user-shared-skills',environment:'local'},name:'shared',target:'user-shared-skills',requiresCredentials:[],requiresParameters:[],sharedInstallation,
    rows:[{rowId:'machine',label:'machine',expectedNativeId:nativeId,action:window.synced?'none':${missing}?'apply':'sync',relationState:window.synced?'current':'outdated',applicationKeys:[key],requiresCredentials:[],requiresParameters:[]}]}]
};
if(body.action==='local.apply'){window.synced=true;return {appliedRevision:'catalog',nativeId};}
throw new Error('Unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '同步', exact: true }).click()
    await page.getByText('最新', { exact: true }).waitFor()
    assert.equal(await page.getByRole('heading', { name: '同步到 Agent：pending-skill' }).count(), 0)
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const writes = calls.filter(call => call.action === 'local.apply')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].body.expectedNativeId, nativeId)
    assert.equal(writes[0].body.expectedRevision, 'catalog')
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 0)
  } finally { await browser.close() }
})

const copySelection = { operationId: 'fixture-copy', paths: ['SKILL.md'], key: 'fixture-review' }
const copySkillFiles = `
if(body.action==='local.skill-files.open')return {operationId:'fixture-copy',entryRoot:'C:/skills/fixture',realRoot:'C:/skills/fixture',selected:['SKILL.md'],model:{choices:[{path:'SKILL.md',external:false,broken:false,bytes:44}],references:[],limits:[],purpose:{kind:'copy'}}};
if(body.action==='local.skill-files.review')return {key:'fixture-review',risks:[]};
if(body.action==='local.skill-files.cancel')return null;`

caseTest('copy name dialog warns about duplicate local names but allows coexistence', { category: 'unit', reason: 'A real browser drives the production local mount: saving a local copy opens a naming dialog checked against the local library in real time — a taken name shows an inline coexistence note (same-name entries coexist and are distinguished by their source badges, matching the publish flow auto-copy behavior) and still submits; a fresh name proceeds the same way.' }, async () => {
  const origin = { id: 'local-1', revision: 'r'.repeat(64), category: 'skill', name: 'origin-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\here', content: '---\nname: origin-skill\n---\n# x' } }
  const taken = { ...origin, id: 'local-2', name: 'origin-skill-local' }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[${JSON.stringify(origin)},${JSON.stringify(taken)}],applications:[],revision:'r'},acquired:[{publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.0.0',localId:'local-1',localRevision:'r',acquiredAt:'2026-01-01T00:00:00.000Z'}],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
${copySkillFiles}
if(body.action==='local.copy'){const resource={...${JSON.stringify(origin)},id:'local-3',name:body.name};return {state:'completed',resource,catalog:{resources:[resource]},warnings:[]};}
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'origin-skill', exact: true }).waitFor()
    await page.locator('article').filter({ has: page.getByRole('heading', { name: 'origin-skill', exact: true }) }).getByRole('button', { name: '另存本地副本' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('本地已有同名资源，副本将与它并存').waitFor()
    await dialog.getByRole('checkbox', { name: 'SKILL.md' }).waitFor()
    await dialog.getByText('正在核对…').waitFor({ state: 'hidden' })
    assert.equal(await dialog.getByRole('button', { name: '确定', exact: true }).isDisabled(), false)
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    let calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'local.copy')?.body, { action: 'local.copy', selection: copySelection, localId: 'local-1', name: 'origin-skill-local' })
    await page.locator('article').filter({ has: page.getByRole('heading', { name: 'origin-skill', exact: true }) }).getByRole('button', { name: '另存本地副本' }).click()
    await dialog.getByLabel('副本名称').fill('fresh-copy')
    assert.equal(await dialog.getByText('本地已有同名资源，副本将与它并存').count(), 0)
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.filter(call => call.action === 'local.copy').at(-1)?.body, { action: 'local.copy', selection: copySelection, localId: 'local-1', name: 'fresh-copy' })
  } finally { await browser.close() }
})

caseTest('MCP application copies only the directory and keeps actions visible while scrolling', {
  category: 'unit', reason: '使用有本机修改的程序目录和多个应用目标，核对复制值、资源区复制范围和短窗口的操作按钮。',
}, async () => {
  const directory = 'D:/Teams/我的资源/mcp-programs/runs/0a946ad8-3658-437a-8a82-cfa865d3f2b8/files'
  const resource = { ...pendingMcp, name: 'mcp-city-catalog', mcpProgram: { installationId: 'current' }, payload: { ...pendingMcp.payload, distribution: { type: 'bundle', format: 'zip' } } }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[card],applications:[],revision:'catalog'},mcpInstallations:[installation]};
if(body.action==='acquisition.list')return [];
if(body.action==='local.mcp.check-runtime')return {state:'ready'};
if(body.action==='local.apply-targets')return {targets:['iCode','Codex','OpenCode','Gemini CLI','Claude Code'].map((name,index)=>({
  owner:{adapterId:['chrys','codex','opencode','gemini','claude-code'][index],instanceId:'ins-'+index,environment:'local'},name,
  applicationTargets:index===0?[['Code','Code'],['QA','QA']]:[],requiresParameters:[],requiresCredentials:[]}))};
throw new Error('unexpected '+body.action);`, `
const card=${JSON.stringify(resource)};
const installation={id:'current',name:card.name,resourceId:card.id,digest:'a'.repeat(64),directory:${JSON.stringify(directory)},agents:[],blocked:false,canReinstall:true,state:'current'};
Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value}}});`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 980, height: 540 } })
    page.setDefaultTimeout(6_000)
    await page.setContent('<main id="root"></main>')
    await page.addStyleTag({ content: uiCss })
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('Claude Code', { exact: true }).waitFor()
    const summary = dialog.getByText(/将使用现有运行目录/)
    assert.equal(await summary.evaluate(el => !!el.closest('[data-no-copy]')), true)
    assert.equal((await summary.innerText()).includes(directory), false)
    await assertLocatorAttribute(page.locator('#agent-resource-local'), 'data-no-copy', '')
    await summary.hover()
    await assertLocatorCount(page.getByRole('tooltip'), 0)
    await dialog.getByText(directory, { exact: true }).hover()
    const apply = dialog.getByRole('button', { name: /^应用所选/ })
    const close = dialog.getByRole('button', { name: '关闭', exact: true })
    await captureResourceUi(page, 'mcp-apply-directory')
    const copy = dialog.getByRole('button', { name: '复制路径', exact: true })
    await assertLocatorText(copy, '')
    await copy.click()
    await dialog.getByRole('button', { name: '已复制' }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).copied), directory)
    await captureResourceUi(page, 'mcp-apply-copied')
    await copy.waitFor()
    for (const viewport of [{ width: 980, height: 540 }, { width: 390, height: 460 }]) {
      await page.setViewportSize(viewport)
      await summary.evaluate(el => el.parentElement!.scrollTop = 0)
      if (viewport.width === 390) await captureResourceUi(page, 'mcp-apply-directory-narrow')
      const before = [await apply.boundingBox(), await close.boundingBox()]
      assert.ok(before.every(rect => rect && rect.y >= 0 && rect.y + rect.height <= viewport.height))
      await dialog.getByText('Claude Code', { exact: true }).scrollIntoViewIfNeeded()
      assert.ok(await summary.evaluate(el => el.parentElement!.scrollTop > 0))
      assert.deepEqual([await apply.boundingBox(), await close.boundingBox()], before)
      await captureResourceUi(page, 'mcp-apply-scrolled-' + viewport.width)
    }
    await close.click()
    await dialog.waitFor({ state: 'detached' })
  } finally { await browser.close() }
})

caseTest('MCP program manager distinguishes eligible files from interrupted, in-use and uncertain installations', {
  category: 'unit', reason: '未关联的旧程序仍可能存在安装信息异常、写入保护或清理中断，不能全部推荐清理。',
}, async () => {
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[card],applications:[],revision:'catalog'},mcpInstallations:items};
if(body.action==='acquisition.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.mcp.installation-dates')return Object.fromEntries(items.map(item=>[item.id,item.id==='missing'?{problem:'安装目录不存在'}:{createdAt:'2026-12-08T09:00:00Z'}]));
throw new Error('unexpected '+body.action);`, `
const card=${JSON.stringify({ ...pendingMcp, name: 'mcp-city-catalog', mcpProgram: { installationId: 'current' } })};
Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value}}});
const items=[
  {id:'current',state:'current',agents:['codex'],blocked:true,canReinstall:true,directory:'D:/Teams/我的资源/mcp-programs/runs/0a946ad8-3658-437a-8a82-cfa865d3f2b8/files'},
  {id:'old',state:'history'},
  {id:'linked',state:'history',agents:['chrys'],blocked:true},
  {id:'pending',state:'history',blocked:true,reason:'写入结果待核对'},
  {id:'missing',state:'history'},
  {id:'cleanup',resourceId:'removed',name:'mcp-choose-entry',state:'deleting'}
].map(item=>({name:card.name,resourceId:card.id,digest:'a'.repeat(64),directory:'C:/mcp/'+item.id,agents:[],blocked:false,canReinstall:false,...item}));`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 1080 } })
    page.setDefaultTimeout(6_000)
    await page.setContent('<main id="root"></main>')
    await page.addStyleTag({ content: uiCss })
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '管理 MCP 程序' }).click()
    const dialog = page.getByRole('dialog', { name: '管理 MCP 程序' })
    await dialog.getByText('1 份可清理', { exact: true }).click()
    await dialog.getByText('写入结果待核对', { exact: true }).waitFor()
    await dialog.getByText('需核对', { exact: true }).waitFor()
    await dialog.getByText('清理未完成', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '继续清理' }).waitFor()
    const eligible = dialog.getByText('可清理', { exact: true })
    await assertLocatorCount(eligible, 1)
    assert.equal(await eligible.evaluate(tag => tag.parentElement!.parentElement!.nextElementSibling?.getAttribute('data-installation')), 'old')
    await captureResourceUi(page, 'mcp-program-states')
    const current = dialog.locator('details[data-installation="current"]')
    const old = dialog.locator('details[data-installation="old"]')
    for (const details of [current, old]) await details.locator('summary').click()
    await captureResourceUi(page, 'mcp-program-directories')
    for (const details of [current, old]) {
      const copy = details.getByRole('button', { name: '复制路径' })
      assert.equal(await copy.evaluate(node => {
        const last = Array.from(node.previousElementSibling!.getClientRects()).at(-1)!
        const icon = node.getBoundingClientRect()
        return !node.textContent && icon.width <= 28 && icon.left >= last.right && icon.left - last.right < 10 && icon.top < last.bottom
      }), true)
      await copy.press('Enter')
      await details.getByRole('button', { name: '已复制' }).waitFor()
      assert.equal(await page.evaluate(() => (window as any).copied), await details.locator('code').textContent())
    }
    await assertLocatorEnabled(dialog.getByRole('button', { name: '关闭' }))
  } finally { await browser.close() }
})

caseTest('MCP program manager keeps details open across redraws and confirms exact installation changes', {
  category: 'unit', reason: '真实资源页面独立管理窗口，覆盖同名、保留目录、后台回填、重装、清理、账号切换及异常恢复入口。',
}, async () => {
  const resource = { ...pendingMcp, name: 'demo', mcpProgram: { installationId: 'current' }, payload: { ...pendingMcp.payload, distribution: { type: 'bundle', format: 'zip' } } }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[card],applications:[],revision:'catalog'},mcpInstallations:items};
if(body.action==='acquisition.list')return new Promise(resolve=>{window.releaseHistory=()=>resolve([])});
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.mcp.installation-dates')return Object.fromEntries(items.map(item=>[item.id,{createdAt:item.id==='old'?'2026-10-10T08:00:00Z':item.id==='keep'?'2026-11-08T09:00:00Z':'2026-12-08T09:00:00Z'}]));
if(body.action==='local.mcp.check-runtime')return {state:'invalid',problem:'运行目录或程序入口缺失。'};
if(body.action==='local.mcp.cleanup-plan')return {key:window.didTry?'retry-key':'delete-key',directory:'C:/retained',name:'demo',deletionNotice:'请先备份本地文件'};
if(body.action==='local.mcp.cleanup'){if(!window.didTry){window.didTry=true;return {cleaned:false,state:'busy',message:${JSON.stringify(new ProgramBusyError(null).message)}}}items=items.filter(row=>row.id!==body.installationId);return {cleaned:true}}
if(body.action==='local.mcp.reinstall'){
 card.mcpProgram.installationId='new';
 items=[{...current,id:'new',directory:'C:/new',agents:[],blocked:false},
   ...Array.from({length:30},(_,i)=>({...current,id:'older-'+i,state:'history',agents:[],blocked:false,canReinstall:false})),
   ...items.map(row=>row.id==='current'?{...row,state:'history',canReinstall:false}:row)];
 return {};
}
throw new Error('unexpected '+body.action);`, `
const card=${JSON.stringify(resource)};
const current={id:'current',name:'demo',resourceId:card.id,digest:'a'.repeat(64),directory:'C:/current',agents:['codex'],blocked:true,canReinstall:true,state:'current'};
let items=[{...current,id:'keep',state:'retained',resourceId:'removed',directory:'C:/retained',agents:[],canReinstall:false,blocked:false},
 current,{...current,id:'old',state:'history',directory:'C:/old',agents:['chrys'],canReinstall:false}];`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 980, height: 720 } })
    page.setDefaultTimeout(6_000)
    await page.setContent('<main id="root"></main>')
    await page.addStyleTag({ content: uiCss })
    await page.addScriptTag({ content: built.outputFiles![0].text })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const dialog = page.getByRole('dialog', { name: '管理 MCP 程序' })
    await button('管理 MCP 程序').waitFor()
    assert.equal(await button('重新安装').count(), 0)
    assert.equal(await page.getByText('MCP 程序文件', { exact: true }).count(), 0)
    await button('另存本地副本').click()
    await page.getByText(/不包含运行目录中的本地修改和运行数据/).waitFor()
    await button('取消').click()
    await button('管理 MCP 程序').click()
    assert.equal(await dialog.locator('section').count(), 2)
    assert.equal(await button('重新安装').count(), 1)
    assert.equal(await button('删除程序文件').count(), 1)
    await dialog.getByText(/旧程序会保留在本机/).waitFor()
    await dialog.getByText(/留存程序 · 暂无关联 Agent/).waitFor()
    await dialog.getByText('可清理', { exact: true }).waitFor()
    await assertLocatorCount(dialog.locator('section').first().getByText('可清理', { exact: true }), 0)
    await dialog.getByText('对应的 MCP 已从「我的资源」移除，程序文件仍保存在本机。').waitFor()
    assert.equal(await dialog.getByText('历史程序 · 已关联 iCode').isVisible(), false)
    await dialog.getByText('历史程序（1 份，其中 1 份仍有关联）').click()
    await dialog.getByText('当前程序 · 已关联 Codex').getByText(/安装于 2026\/12/).waitFor()
    await dialog.getByText('历史程序 · 已关联 iCode').getByText(/安装于 2026\/10/).waitFor()
    await assertLocatorInnerText(dialog.locator('section').first(), /当前程序.*Codex/)
    await dialog.getByText('文件详情', { exact: true }).first().click()
    await page.waitForFunction(() => !!(window as any).releaseHistory)
    await page.evaluate(() => (window as any).releaseHistory())
    await page.waitForFunction(() => (window as any).calls.some((c: any) => c.action === 'acquisition.list' && c.result))
    await dialog.getByText('C:/current').waitFor()
    await captureResourceUi(page, 'mcp-program-manager')
    await button('删除程序文件').click()
    await page.getByText(/请先备份本地文件/).waitFor()
    await button('取消').click()
    assert.equal(await page.evaluate(() => (window as any).calls.some((c: any) => c.action === 'local.mcp.cleanup')), false)
    await button('删除程序文件').click()
    await button('永久删除').click()
    await page.getByText('暂时无法删除程序文件').waitFor()
    const retry = page.locator('dialog[open]')
    await assertLocatorAttribute(retry, 'data-no-copy', '')
    await retry.getByText(/请关闭正在浏览该目录的文件资源管理器窗口/).waitFor()
    assert.equal(await retry.getByText(/请先备份本地文件/).count(), 0)
    assert.equal(await retry.getByText(/C:\/retained/).isVisible(), false)
    assert.equal(await button('稍后处理').evaluate(node => node === document.activeElement), true)
    await retry.getByText('查看详情').click()
    await retry.getByText(/C:\/retained/).waitFor()
    assert.equal(await dialog.locator('section').count(), 2)
    await button('重新删除').click()
    assert.deepEqual(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.mcp.cleanup').map((c: any) => c.body.expectedKey)), ['delete-key', 'retry-key'])
    await dialog.locator('section').nth(1).waitFor({ state: 'detached' })
    const cleanup = await page.evaluate(() => (window as any).calls.find((c: any) => c.action === 'local.mcp.cleanup').body)
    assert.equal(cleanup.installationId, 'keep')
    assert.equal(cleanup.expectedKey, 'delete-key')
    await dialog.getByText('C:/current').waitFor()
    await button('重新安装').click()
    await page.getByText(/Codex 仍使用原目录/).waitFor()
    await button('取消').click()
    await button('关闭').click()
    await button('应用到 Agent').click()
    await page.getByText('MCP 程序文件异常', { exact: true }).waitFor()
    await button('确认').click()
    await page.waitForFunction(() => (window as any).calls.some((c: any) => c.action === 'local.mcp.reinstall'))
    const writes = await page.evaluate(() => (window as any).calls.filter((c: any) => ['local.mcp.reinstall', 'local.apply'].includes(c.action)).map((c: any) => c.body))
    assert.deepEqual(writes, [{ action: 'local.mcp.reinstall', localId: resource.id, expectedRevision: 'catalog', expectedInstallationId: 'current' }])
    await button('管理 MCP 程序').click()
    await dialog.locator('summary').filter({ hasText: /^历史程序/ }).click()
    await dialog.getByText('历史程序 · 已关联 Codex').waitFor()
    await dialog.getByText('历史程序（32 份，其中 2 份仍有关联）').waitFor()
    await dialog.getByText('30 份可清理', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('searchbox').count(), 0)
    await page.setViewportSize({ width: 980, height: 450 })
    const history = dialog.locator('details[data-history]')
    const summary = history.locator(':scope > summary')
    await summary.click()
    const expandAtBottom = async (toggle: Locator, end: Locator) => {
      await toggle.evaluate(node => node.scrollIntoView({ block: 'end' }))
      await toggle.click()
      await page.waitForFunction(node => {
        const list = node.closest('section')!.parentElement!.getBoundingClientRect()
        const rect = node.getBoundingClientRect()
        return rect.height > 0 && rect.top >= list.top && rect.bottom <= list.bottom + 1
      }, await end.elementHandle())
    }
    const firstDetails = history.locator('details').first()
    await expandAtBottom(summary, firstDetails.locator('summary'))
    await expandAtBottom(firstDetails.locator('summary'), firstDetails.getByRole('button', { name: '复制路径', includeHidden: true }))
    await page.setViewportSize({ width: 980, height: 720 })
    const beforeScroll = await button('关闭').boundingBox()
    await dialog.getByText('历史程序 · 暂无关联 Agent').last().scrollIntoViewIfNeeded()
    assert.deepEqual(await button('关闭').boundingBox(), beforeScroll)
    assert.equal(await dialog.locator('section').first().evaluate(node => node.parentElement!.scrollTop > 0), true)
    await button('重新安装').click()
    await page.getByText('重新安装 MCP 程序', { exact: true }).waitFor()
    await page.evaluate(() => (window as any).setResourceIdentity({ revision: 2, status: 'ready', value: { identity: null, identityRevision: 'signed-out' } }))
    await page.getByRole('dialog').first().waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => (window as any).calls.filter((c: any) => c.action === 'local.mcp.reinstall').length), 1)
  } finally { await browser.close() }
})

caseTest('disabled Gemini explains blocked sync and confirms record-only cancellation', {
  category: 'unit', reason: '历史 Gemini CLI 记录显示停用原因，取消操作须确认仅移除记录并指向原地址。',
}, async () => {
  const reason = '所选 Agent 适配器未安装或已不再支持'
  const resource = { ...pendingMcp, name: 'mcp-choose-entry', revision: revB }
  const link = { resourceId: resource.id, category: 'mcp', target: '["gemini","gemini"]', nativeId: '38562d9adfcb23f332e23c7070732d64/mcp/mcp-choose-entry', appliedRevision: revA }
  const relation = { ...link, key: JSON.stringify([link.resourceId, link.target, link.category, link.nativeId]), state: 'outdated', label: '未解析目标', syncDisabledReason: reason }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[${JSON.stringify(resource)}],applications:[${JSON.stringify(link)}],revision:'catalog'},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='acquisition.list')return [];
if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:'catalog',resourceRevision:'${resource.revision}',eligibility:{allowed:true},targets:[],relations:[${JSON.stringify(relation)}]};
if(body.action==='local.unapply-plan')return {resourceId:body.localId,resourceName:'mcp-choose-entry',category:'mcp',target:body.target,targetName:'Gemini CLI',nativeId:body.nativeId,revision:'catalog',key:'gemini-plan',policy:{kind:'record-only',reason:'unreachable'},unreachable:{reason:'adapter-unsupported',message:${JSON.stringify(reason)}}};
if(body.action==='local.unapply')return {status:'completed',effects:[{kind:'entry',state:'untouched'}],binding:'removed',revision:'next',rescued:true};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 480 } })
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.addStyleTag({ content: uiCss })
    await page.getByText('gemini（gemini）', { exact: true }).hover()
    assert.equal(await page.getByRole('tooltip').count(), 0)
    const sync = page.getByRole('button', { name: '同步', exact: true })
    assert.equal(await sync.isDisabled(), true)
    await sync.hover()
    await page.getByRole('tooltip').filter({ hasText: reason }).waitFor()
    await assertLocatorInnerText(page.getByRole('tooltip'), reason)
    await captureResourceUi(page, 'gemini-sync-disabled')

    const unapply = page.getByRole('button', { name: '取消应用', exact: true })
    await unapply.click()
    await page.getByText('仅移除应用记录？', { exact: true }).waitFor()
    await page.getByText(/工具中的配置和文件会保留/).waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'local.unapply')), false)
    await unapply.click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.unapply'))
    const request = await page.evaluate(() => (window as any).calls.find((call: any) => call.action === 'local.unapply').body)
    assert.equal(request.allowUnreachable, true)
    assert.equal(request.expectedPlanKey, 'gemini-plan')
    assert.equal(request.target, link.target)
    assert.equal(request.nativeId, link.nativeId)
  } finally { await browser.close() }
})

caseTest('Agent application labels hide internal addresses while preserving exact multi-address operations', { category: 'unit', reason: '显式 DTO 驱动生产列表及弹窗，覆盖五类 Agent、真实角色、同实例多记录和不可解析关系；编号不改变同步与取消请求的精确地址。' }, async () => {
  const entries = [
    { adapter: 'chrys', name: 'iCode · 0.38.0', records: [{ nativeId: 'Code/mcp/test-mcp', label: 'Code Agent', role: 'Code' }, { nativeId: 'missing-role/mcp/test-mcp', unresolved: true }] },
    { adapter: 'gemini', name: 'Gemini CLI · 0.71.1', records: [{ nativeId: '38562d9adfcb23f332e23c7070732d64/mcp/test-mcp' }] },
    { adapter: 'codex', name: 'Codex · cli · 0.174.0', records: [{ nativeId: 'mcp:test-mcp' }, { nativeId: 'mcp:second-address', label: '应用 2', outdated: true }] },
    { adapter: 'dsh', name: 'DeepSeek Harness · 0.2.2-rc.5', records: [{ nativeId: 'a93677f5f2432c86abace9b8ed296af1/mcp-row/test-mcp' }] },
    { adapter: 'opencode', name: 'OpenCode · 2.0.9', records: [{ nativeId: '06fc4b154bd735dd69816886c6b3bfd5/mcp/test-mcp' }] },
    { adapter: 'detached', name: '未解析目标', records: [{ nativeId: 'unreachable/mcp/test-mcp', unresolved: true, outdated: true, syncDisabledReason: '目标实例尚未接入或不可解析' }] },
  ]
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[resource],applications:links,revision:'catalog'},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='acquisition.list')return [];
if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:'catalog',resourceRevision:resource.revision,eligibility:{allowed:true},targets:entries.filter(e=>e.adapter!=='detached').map(e=>({owner:e.owner,name:e.name,target:e.target,requiresCredentials:[],requiresParameters:[],rows:links.filter(link=>link.target===e.target&&!link.unresolved).map(link=>({rowId:link.rowId,label:link.label,...(link.role?{applicationTarget:link.role}:{}),expectedNativeId:link.nativeId,relationState:link.appliedRevision===resource.revision?'current':'outdated',action:link.appliedRevision===resource.revision?'none':'sync',applicationKeys:[link.key],requiresCredentials:[],requiresParameters:[]}))})),relations:links.map(link=>({...link,state:link.appliedRevision===resource.revision?'current':'outdated',...(link.unresolved?{syncDisabledReason:link.syncDisabledReason??'目标实例或应用角色不可解析'}:{})}))};
if(body.action==='local.apply'){links.find(link=>link.nativeId===body.expectedNativeId).appliedRevision=resource.revision;return {appliedRevision:'catalog',nativeId:body.expectedNativeId};}
if(body.action==='local.unapply-plan')return {resourceId:resource.id,resourceName:resource.name,category:'mcp',target:body.target,targetName:'Codex',nativeId:body.nativeId,revision:'catalog',key:'exact-plan',policy:{kind:'remove-entry'}};
if(body.action==='local.unapply'){links=links.filter(link=>link.nativeId!==body.nativeId);return {status:'completed',effects:[{kind:'entry',state:'removed'}],binding:'removed',revision:'catalog'};}
throw new Error('unexpected '+body.action);`, `
const resource=${JSON.stringify({ ...pendingMcp, name: 'mcp-choose-entry', revision: revB })};
const entries=${JSON.stringify(entries)}.map(e=>({...e,owner:{adapterId:e.adapter,instanceId:e.adapter,environment:'local'},target:JSON.stringify([e.adapter,e.adapter])}));
let links=entries.flatMap(e=>e.records.map((record,index)=>{const link={...record,resourceId:resource.id,target:e.target,category:'mcp',appliedRevision:record.outdated?'${revA}':resource.revision,label:record.unresolved?'未解析目标':record.label??(e.records.length>1?'应用 1':e.name),...(record.unresolved?{}:{rowId:e.adapter+'-'+index})};return {...link,key:JSON.stringify([link.resourceId,link.target,link.category,link.nativeId])}}));`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.addStyleTag({ content: uiCss })
    await page.setViewportSize({width:1360,height:940})
    const cells = page.locator('.arc-apps tbody tr td:first-child')
    await cells.getByText('iCode · 0.38.0 · Code Agent', { exact: true }).waitFor()
    assert.deepEqual(await cells.allTextContents(), ['iCode · 0.38.0 · Code Agent', 'iCode · 0.38.0 · 未解析目标', 'Gemini CLI · 0.71.1', 'Codex · cli · 0.174.0 · 应用 1', 'Codex · cli · 0.174.0 · 应用 2', 'DeepSeek Harness · 0.2.2-rc.5', 'OpenCode · 2.0.9', 'detached（detached）'])
    for (const cell of [cells.nth(2), cells.last()]) {
      await cell.hover()
      assert.equal(await cell.getAttribute('tabindex'), null)
      assert.equal(await cell.getAttribute('title'), null)
      assert.equal(await page.getByRole('tooltip').count(), 0)
    }
    const refused = page.locator('.arc-apps tbody tr').last().getByRole('button', { name: '同步', exact: true })
    assert.equal(await refused.isDisabled(), true)
    await refused.hover()
    const reason = page.getByRole('tooltip').filter({ hasText: '目标实例尚未接入或不可解析' })
    await reason.waitFor()
    await assertLocatorInnerText(reason, '目标实例尚未接入或不可解析')
    await captureResourceUi(page, 'targets-sync-disabled')
    await cells.first().hover()
    await reason.waitFor({ state: 'hidden' })
    await refused.locator('..').focus()
    await reason.waitFor()
    await page.keyboard.press('Escape')
    await reason.waitFor({ state: 'hidden' })
    await captureResourceUi(page, 'targets-quiet-list')
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '取消 Gemini CLI · 0.71.1', exact: true }).waitFor()
    await dialog.getByText('Gemini CLI · 0.71.1', { exact: true }).last().hover()
    assert.equal(await page.getByRole('tooltip').count(), 0)
    await captureResourceUi(page, 'targets-quiet-dialog')
    assert.doesNotMatch(await dialog.innerText(), /38562d9adfcb|a93677f5|06fc4b15|missing-role\/mcp|（chrys）|用户配置|项目配置/)
    await dialog.getByRole('button', { name: '同步 应用 2', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action==='local.apply'))
    await dialog.getByRole('button', { name: '取消 Codex · cli · 0.174.0 · 应用 1', exact: true }).click()
    await page.getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action==='local.unapply'))
    const calls = await page.evaluate(() => (window as any).calls)
    assert.equal(calls.find((call: any) => call.action==='local.apply').body.expectedNativeId, 'mcp:second-address')
    assert.equal(calls.find((call: any) => call.action==='local.apply').body.owner.adapterId, 'codex')
    assert.equal(calls.find((call: any) => call.action==='local.unapply').body.nativeId, 'mcp:test-mcp')
    assert.equal(calls.find((call: any) => call.action==='local.unapply').body.target, '["codex","codex"]')
    assert.equal(calls.find((call: any) => call.action==='local.unapply').body.expectedPlanKey, 'exact-plan')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    assert.equal(await page.locator('[role="tooltip"]').count(), 0, '重绘及关闭清理已挂载的详情浮层')
  } finally { await browser.close() }
})

caseTest('local page renders the application status table with per-row sync and unapply', { category: 'unit', reason: 'A real browser drives the production local mount: each application row shows target, applied version (registry first, then derived from the acquired revision, then dash) and pending state; unapply issues the exact unapply command.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')return {targets};
if(body.action==='local.unapply-plan')return {resourceId:body.localId,resourceName:skillResource.name,category:'skill',target:body.target,targetName:'iCode',nativeId:body.nativeId,revision:body.expectedRevision,key:'backend-plan',policy:{kind:'remove-role',role:'build'}};
if(body.action==='local.unapply')return {status:'completed',effects:[{kind:'role-path',role:'build',state:'removed'},{kind:'installation',state:'retained',reason:'other-references'}],binding:'removed',resources:[skillResource],applications:[],revision:'r2'};
throw new Error('unexpected '+body.action);`, statusPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await assertLocatorInnerText(page.getByText('iCode · 构建', { exact: true }), /iCode/)
    await page.getByText('Pi · 评审', { exact: true }).waitFor()
    await page.getByText('v1.0.0', { exact: true }).waitFor()
    assert.equal(await page.getByText('待同步', { exact: true }).getAttribute('title'), '资源已到 v1.1.0')
    await page.getByText('最新', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '取消应用', exact: true }).count(), 2)
    await page.getByRole('button', { name: '取消应用', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'local.unapply'))
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'local.unapply')?.body, { action: 'local.unapply', localId: 'local-1', target: 't-icode', nativeId: 'build/skill/pending-skill', expectedRevision: revA, expectedPlanKey: 'backend-plan' })
  } finally { await browser.close() }
})

caseTest('a provenance skill renders as a source resource with no status table or apply entry', { category: 'unit', reason: '来源资源（provenance 档案）不是应用：卡片徽标「来自 iCode」、meta 显示来源、不渲染应用状态表与「应用到 Agent」，移除按钮文案为「取消共享」。档案不驱动任何已应用/待同步语义。' }, async () => {
  const sharedPrelude = `
const skillResource=${JSON.stringify({ ...pendingSkill, provenance: { target: '["chrys","ins-1"]', nativeId: 'Code/skill/pending-skill' } })};
const applications=[];
const targets=[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'["chrys","ins-1"]',requiresCredentials:[],requiresParameters:[]}];`
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[skillResource],applications,revision:skillResource.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets};
throw new Error('unexpected '+body.action);`, sharedPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByText('来自 iCode', { exact: true }).waitFor()
    await page.getByText(/由 iCode 发现/).waitFor()
    assert.equal(await page.getByRole('table', { name: '' }).count() + await page.locator('table.arc-apps').count(), 0, 'no status table for a provenance card')
    assert.equal(await page.getByRole('button', { name: '应用到 Agent', exact: true }).count(), 0, 'no apply entry for a source resource')
    assert.equal(await page.getByText('已登记', { exact: true }).count(), 0, 'no registered row — the archive is not an application')
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 0, 'nothing to sync')
    await page.getByRole('button', { name: '移除资源', exact: true }).waitFor()
    await page.getByRole('button', { name: '另存本地副本', exact: true }).waitFor()
    await page.getByRole('button', { name: '发布', exact: true }).waitFor()
  } finally { await browser.close() }
})

caseTest('项目徽标与名称分开，信息按钮查看完整来源，简介默认收起，移除前说明保留原件与线上版本', {
  category: 'unit', reason: '以正式卡片渲染验证来源信息的可见范围、入口显隐与发布关联确认。',
}, async () => {
  const projectName = '长期维护项目'.repeat(30) + '北京'
  const entryRoot = 'D:/projects/a/.agents/skills/pending-skill'
  const built = await compilePageUi('agent-resource-local', `
const model = ${JSON.stringify({ ...pendingSkill, description: '按需展示的简介' })}
if (body.action === 'local.list') {
  const visible = {visible:true,enabled:true}, hidden = {visible:false,enabled:false}
  const publication = {publicationId:'publication',localId:model.id,version:'1.0.0',localRevision:model.revision}
  const card = {localId:model.id,source:'collected',missing:false,applicationCount:0,pendingCount:0,applicationVersions:{},removalOperation:'unshare',publication,
    skillSource:{entryRoot:${JSON.stringify(entryRoot)}, realRoot:'D:/real/pending-skill',origin:{kind:'project',projectName:${JSON.stringify(projectName)},worktree:'D:/projects/a'}},
    actions:{apply:hidden,checkUpdate:hidden,copy:visible,edit:hidden,remove:visible,publish:visible}}
  return {catalog:{resources:[model],applications:[],revision:'catalog'},acquired:[],published:[publication],derived:[],subscriptions:[],missing:[],applied:[],
    applicationView:{resources:{[model.id]:{allowed:false,reason:'来源 Skill'}},applications:{}},cards:{[model.id]:card}}
}
if (body.action === 'catalog.list' || body.action === 'acquisition.list') return []
if (body.action === 'local.remove-plan') return {resourceId:model.id,resourceName:model.name,resourceRevision:model.revision,revision:'catalog',operation:'unshare',hasRecoverableSource:false,applications:[]}
throw new Error('unexpected ' + body.action)`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 980, height: 800 } })
    await page.setContent(`<html data-theme="light"><style>${uiCss}</style><main id="root"></main></html>`)
    await page.addScriptTag({ content: built.outputFiles[0].text })
    const badge = page.getByText('来自项目', { exact: true })
    await badge.waitFor()
    const project = page.getByText(projectName, { exact: true })
    await page.getByText('来自「', { exact: true }).waitFor()
    await page.getByText('」项目', { exact: true }).waitFor()
    await project.waitFor()
    assert.equal(await project.evaluate(node => node.scrollWidth > node.clientWidth), true)
    const gap = await page.evaluate(() => {
      const table = document.querySelector('[data-local-id]')!.closest('.arc-table-card')!, bar = document.querySelector('.resource-filters')!
      return { actual: table.getBoundingClientRect().top - bar.getBoundingClientRect().bottom, expected: parseFloat(getComputedStyle(bar).getPropertyValue('--ui-space-inner')) }
    })
    assert.equal(gap.actual, gap.expected)
    const description = page.getByText('按需展示的简介', { exact: true })
    assert.equal(await description.count(), 0)
    await page.getByRole('button', { name: '简介' }).click()
    await description.waitFor()
    const refresh = page.getByRole('button', { name: '刷新', exact: true })
    const previous = await description.elementHandle()
    await refresh.click()
    await page.waitForFunction(node => !node.isConnected, previous)
    await description.waitFor({ timeout: 4000 })
    await captureResourceUi(page, 'local-source-project')
    await page.getByRole('button', { name: '简介' }).click()
    await description.waitFor({ state: 'hidden' })
    assert.equal(await page.getByRole('button', { name: /^(应用|同步|检查更新|重新下载)$/ }).count(), 0)
    const info = page.getByRole('button', { name: '查看来源详情' })
    await info.click()
    await project.nth(1).waitFor({ timeout: 4000 })
    await page.getByText(entryRoot, { exact: true }).waitFor()
    await page.getByText('D:/real/pending-skill', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '复制路径' }).count(), 3)
    await captureResourceUi(page, 'local-source-details')
    await page.getByRole('heading', { name: 'pending-skill' }).click()
    await project.nth(1).waitFor({ state: 'hidden', timeout: 4000 })
    await info.hover()
    await project.nth(1).waitFor({ timeout: 4000 })
    await info.click()
    await page.getByText(entryRoot, { exact: true }).waitFor({ timeout: 4000 })
    await page.getByRole('heading', { name: 'pending-skill' }).click()
    await page.getByRole('button', { name: '移除资源', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('移除「pending-skill」？', { exact: true }).waitFor()
    await dialog.getByText(/仅从「我的资源」移除，不删除项目文件和链接。/).waitFor()
    await dialog.getByText('已发布的版本不会下架，但移除后无法再从这里发布新版本。', { exact: true }).waitFor()
    assert.equal(await dialog.getByText(/账号/).count(), 0)
    await dialog.getByText(entryRoot, { exact: false }).waitFor({ state: 'hidden' })
    await captureResourceUi(page, 'remove-project')
    await dialog.getByText('查看详情', { exact: true }).click()
    await dialog.getByText(entryRoot, { exact: false }).waitFor()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).calls.some((item: any) => item.action === 'local.remove')), false)
  } finally { await browser.close() }
})

for (const theme of ['light', 'dark']) caseTest(`source Skill removal uses a short label and confirms the original files are retained: ${theme}`, {
  category: 'unit', reason: '来源徽标保留；取消确认不写入，确认只提交资源移除，不发原生取消应用，并展示来源文件保留的结果。',
}, async () => {
  const source={...pendingSkill,provenance:{target:'["chrys","ins-1"]',nativeId:'source'}}
  const built=await compilePageUi('agent-resource-local',`
const model=${JSON.stringify(source)};
if(body.action==='local.list')return {catalog:{resources:window.sourceRemoved?[]:[model],applications:[],revision:'catalog'},acquired:[],published:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='acquisition.list')return [];
if(body.action==='local.remove-plan')return {resourceId:model.id,resourceName:model.name,resourceRevision:model.revision,revision:'catalog',operation:'unshare',hasRecoverableSource:true,applications:[]};
if(body.action==='local.remove'){window.sourceRemoved=true;return {resources:[],applications:[],revision:'removed'}};
throw new Error('unexpected '+body.action);`)
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage({viewport:{width:1200,height:850}})
    await page.setContent(`<html data-theme="${theme}"><style>${uiCss}body{margin:24px;background:var(--ui-color-bg);color:var(--ui-color-text)}</style><main id="root"></main></html>`)
    await page.addScriptTag({content:built.outputFiles[0].text})
    await page.getByText('来自 iCode',{exact:true}).waitFor()
    assert.equal(await page.getByText(/无法查询账号获取记录/).count(),0,'夹具明确返回空获取记录，截图不混入无关错误')
    await page.getByRole('button',{name:'移除资源',exact:true}).click()
    const dialog=page.getByRole('dialog')
    await dialog.getByText('移除「pending-skill」？',{exact:true}).waitFor()
    await dialog.getByText('仅从「我的资源」移除，不删除原文件和链接。',{exact:true}).waitFor()
    assert.equal(await dialog.getByText(/发布|账号/).count(),0)
    await captureResourceUi(page,`collect-17-source-removal-${theme}`)
    await dialog.getByRole('button',{name:'取消',exact:true}).click()
    assert.equal(await page.evaluate(()=>(window as any).calls.some((call:any)=>call.action==='local.remove')),false)
    await page.getByRole('button',{name:'移除资源',exact:true}).click()
    await page.getByRole('dialog').getByRole('button',{name:'移除',exact:true}).click()
    await page.getByRole('heading',{name:'还没有资源',exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>(window as any).calls.filter((call:any)=>call.action==='local.remove').length),1)
    assert.equal(await page.evaluate(()=>(window as any).calls.some((call:any)=>/unapply|native.*save/.test(call.action))),false)
    await captureResourceUi(page,`collect-18-source-removed-${theme}`)
  }finally{await browser.close()}
})

caseTest('source card unshare rejects unsupported application rows without a cleanup dispatch', { category: 'unit', reason: 'Deleting the pre-release compatibility path must remove its UI cleanup route as well. An unsupported source row fails before unapply or resource removal.' }, async () => {
  const source = { ...pendingSkill, provenance: { target: '["chrys","ins-1"]', nativeId: 'source' } }
  const row = { resourceId: source.id, target: '["chrys","ins-1"]', category: 'skill', nativeId: 'source', appliedRevision: source.revision }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[${JSON.stringify(source)}],applications:[${JSON.stringify(row)}],revision:'r1'},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.remove-plan')throw new Error('来源 Skill 存在不支持的应用记录，无法取消共享');
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '移除资源', exact: true }).click()
    await page.getByText('来源 Skill 存在不支持的应用记录，无法取消共享', { exact: true }).waitFor()
    const actions = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls.map(call => call.action))
    assert.equal(actions.includes('local.unapply'), false)
    assert.equal(actions.includes('local.remove'), false)
    assert.equal(await page.getByText('清理残留应用记录', { exact: true }).count(), 0)
  } finally { await browser.close() }
})

caseTest('invalid provenance is visible without crashing the resource list', { category: 'unit', reason: 'A malformed catalog response must display the invalid archive explicitly while other resource cards remain usable.' }, async () => {
  const bad = { ...pendingSkill, provenance: { target: 'foo', nativeId: 'source' } }
  const good = { ...pendingSkill, id: 'good-card', name: 'healthy-skill' }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:${JSON.stringify([bad, good])},applications:[],revision:'r1'},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'healthy-skill', exact: true }).waitFor()
    await page.getByText('来源档案无效', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '移除资源', exact: true }).count(), 2, '来源异常和正常资源均保留移除入口')
    assert.equal(await page.locator('article').filter({ has: page.getByRole('heading', { name: 'healthy-skill', exact: true }) }).getByRole('button', { name: '移除资源', exact: true }).count(), 1, '异常来源不影响正常资源的操作')
  } finally { await browser.close() }
})

caseTest('a provenance mcp card keeps the apply entry and status table alongside its source badge', { category: 'unit', reason: '非 Skill 来源卡（收编的 MCP）：档案只是“来自 X”徽标，应用/取消/状态表照常渲染（v3 徽标与行为解耦）。' }, async () => {
  const sourceMcp = { id: 'local-9', revision: revA, category: 'mcp', name: 'source-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http' as const, url: 'https://m.example.com/v1' }, provenance: { target: '["chrys","ins-1"]', nativeId: 'Code/mcp/source-mcp' } }
  const prelude = `
const mcpResource=${JSON.stringify(sourceMcp)};
const applications=[{resourceId:'local-9',target:'["chrys","ins-1"]',category:'mcp',nativeId:'Code/mcp/source-mcp',appliedRevision:${JSON.stringify(revA)}}];
const targets=[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'["chrys","ins-1"]',applicationTargets:[['Code','Code']],requiresCredentials:[],requiresParameters:[],applied:true}];`
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[mcpResource],applications,revision:mcpResource.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets};
throw new Error('unexpected '+body.action);`, prelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'source-mcp' }).waitFor()
    await page.getByText('来自 iCode', { exact: true }).waitFor()
    await page.getByText(/由 iCode 发现/).waitFor()
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).waitFor()
    await page.locator('table.arc-apps').waitFor()
    await page.getByRole('button', { name: '移除资源', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '移除资源', exact: true }).count(), 1, 'all cards use the concise removal label')
  } finally { await browser.close() }
})

caseTest('a native skill card with provenance keeps the apply entry and status table', { category: 'unit', reason: 'category=skill 但载荷是 native 的收编卡（如 Pi/OpenCode 的 Skill 发现设置）不是来源 Skill：服务端 apply/bind 与配置页 choices 都以 payload.kind==="skill" 判定来源，资源中心必须同口径——保留「来自 X」徽标、应用入口、状态表与「移除资源」，不能把可应用的卡藏成「取消共享」。' }, async () => {
  const nativeSkill = { id: 'local-7', revision: revA, category: 'skill', name: 'skill-discovery', toolType: 'chrys', payload: { kind: 'native', format: 'toml', content: 'skills = true\n' }, provenance: { target: '["chrys","ins-1"]', nativeId: 'settings' } }
  const prelude = `
const nativeSkill=${JSON.stringify(nativeSkill)};
const applications=[{resourceId:'local-7',target:'["chrys","ins-1"]',category:'skill',nativeId:'settings',appliedRevision:${JSON.stringify(revA)}}];
const targets=[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'["chrys","ins-1"]',applicationTargets:[],requiresCredentials:[],requiresParameters:[],applied:true}];`
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[nativeSkill],applications,revision:nativeSkill.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets};
throw new Error('unexpected '+body.action);`, prelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'skill-discovery' }).waitFor()
    await page.getByText('来自 iCode', { exact: true }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).waitFor()
    await page.locator('table.arc-apps').waitFor()
    await page.getByRole('button', { name: '移除资源', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '移除资源', exact: true }).count(), 1, 'native payloads retain their removal action')
  } finally { await browser.close() }
})

caseTest('a same-name sibling skill shows an info hint with the conflict consequence', { category: 'unit', reason: '同名 Skill 卡片的 hover/focus 提示保留实际冲突后果，普通鼠标指针不显示问号，页面卸载释放浮层。' }, async () => {
  const twinSkill = { id: 'local-10', revision: revA, category: 'skill', name: 'twin-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\here\\twin-skill', content: '---\nname: twin-skill\n---\n# x' } }
  const prelude = `
const primary=${JSON.stringify({ ...pendingSkill, name: 'twin-skill' })};
const twin=${JSON.stringify(twinSkill)};
const applications=[];
const targets=[];`
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources:[primary,twin],applications,revision:primary.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets};
throw new Error('unexpected '+body.action);`, prelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'twin-skill' }).first().waitFor()
    const hint = page.getByRole('img', { name: '同名资源提示' })
    await hint.nth(1).waitFor()
    assert.equal(await hint.count(), 2, 'both same-name cards carry the hint')
    assert.equal(await hint.first().evaluate(element => getComputedStyle(element).cursor), 'default')
    await hint.first().hover()
    await page.getByRole('tooltip').getByText(/同名 Skill.*询问是否覆盖/).waitFor()
    await page.mouse.move(0, 0)
    await hint.nth(1).focus()
    await page.getByRole('tooltip').getByText(/同名 Skill.*询问是否覆盖/).last().waitFor()
    await page.evaluate(() => (window as any).pageLifetime.abort())
    await page.getByRole('tooltip').waitFor({ state: 'detached' })
  } finally { await browser.close() }
})

caseTest('same-name hints cover every displayed non-Skill category without claiming an application conflict', { category: 'unit', reason: 'Actual local cards for Model, MCP, Agent and Plugin share the accessible hint; distinct names remain unmarked and both themes retain the generic message without a help cursor. The test waits for every independent React root before counting; Hook remains outside the shared-resource contract.' }, async () => {
  const categories = ['model', 'mcp', 'agent', 'plugin']
  const resources = categories.flatMap(category => [0, 1].map(n => ({ id: `${category}-${n}`, revision: revA, category, name: `duplicate-${category}`, toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: test\n' } })))
  resources.push({ ...resources[0]!, id: 'unique-model', name: 'unique-model' })
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources,applications:[],revision:'catalog'},acquired:[{publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.0.0',localId:'mcp-1',localRevision:'${revA}',acquiredAt:'2026-01-01T00:00:00.000Z'}],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
throw new Error('unexpected '+body.action);`, `const resources=${JSON.stringify(resources)};`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'unique-model', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '管理 MCP 程序' }).count(), 0)
    const hints = page.getByRole('img', { name: '同名资源提示' })
    await hints.nth(categories.length * 2 - 1).waitFor()
    assert.equal(await hints.count(), categories.length * 2)
    for (const category of categories) {
      const cards = page.locator('article').filter({ has: page.getByRole('heading', { name: 'duplicate-' + category, exact: true }) })
      assert.equal(await cards.getByRole('button', { name: '另存本地副本', exact: true }).count(), 2, category + ' 支持独立另存')
      const badges = await cards.locator('.resource-badge').allTextContents()
      assert.deepEqual(badges.sort(), ['本机创建', category === 'mcp' ? '广场获取' : '本机创建'].sort(), '同名提示不得给来源徽标附加内部编号')
    }
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme)
      for (let i = 0; i < categories.length; i++) {
        const hint = hints.nth(i * 2)
        assert.equal(await hint.evaluate(element => getComputedStyle(element).cursor), 'default')
        await hint.hover()
        await page.getByRole('tooltip').getByText('存在同名资源', { exact: true }).last().waitFor()
        await assertLocatorInnerText(page.getByRole('tooltip').last(), '存在同名资源')
      }
    }
  } finally { await browser.close() }
})

caseTest('an in-place content update with an unchanged version still surfaces sync', { category: 'unit', reason: 'A real browser drives the production local mount: an applied resource whose catalog entry advanced in place (entry revision moves, version string unchanged) must render 待同步 with a working sync entry — the decision anchors on the bind revision, not on the version label or the different-domain catalog-revision sidecar value.' }, async () => {
  const inPlacePrelude = `
const skillResource=${JSON.stringify({ ...pendingMcp, revision: revB })};
const applications=[{resourceId:'local-1',target:'t-icode',category:'mcp',nativeId:'build/mcp/pending-skill',appliedRevision:${JSON.stringify(revA)}}];
const appliedRecords=[{localId:'local-1',target:'t-icode',nativeId:'build/mcp/pending-skill',version:'1.0.0',appliedRevision:${JSON.stringify(catalogRev)}}];
const acquiredRecords=[{publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.0.0',localId:'local-1',localRevision:${JSON.stringify(revB)},acquiredAt:'2026-01-01T00:00:00.000Z'}];`
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')return {targets:[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'t-icode',applicationTargets:[['build','构建']],requiresCredentials:[],requiresParameters:[],applied:true,appliedApplicationTargets:['build']}]};
if(body.action==='local.apply')return {appliedRevision:'r3',nativeId:'build/mcp/pending-skill',target:'t-icode',applicationRecord:{status:'recorded'}};
throw new Error('unexpected '+body.action);`, inPlacePrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByText('待同步', { exact: true }).waitFor()
    assert.equal(await page.getByText(/待同步 · 资源已到/).count(), 0, 'same-version updates must not claim a new version arrived')
    await page.getByRole('button', { name: '同步', exact: true }).click()
    const dialog = page.locator('.resource-dialog').filter({ has: page.getByRole('heading', { name: '同步到 Agent：pending-skill' }) })
    await dialog.getByRole('heading', { name: '同步到 Agent：pending-skill' }).waitFor()
    await assertLocatorInnerText(dialog, /重新应用 v1\.0\.0/)
    await dialog.getByText('iCode · 构建：已保存 · 生效未确认', { exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.equal(calls.find(call => call.action === 'local.apply')?.body.applicationTarget, 'build')
    const appliedCall = calls.find(call => call.action === 'local.apply')!
    assert.equal(appliedCall.body.localId, 'local-1')
    assert.equal(appliedCall.body.expectedNativeId, 'build/mcp/pending-skill')
    assert.deepEqual(appliedCall.body.owner, { adapterId: 'chrys', instanceId: 'ins-1', environment: 'local' })
    assert.deepEqual(appliedCall.body.applicationRecord, { target: 't-icode', version: '1.0.0' })
    assert.equal(calls.some(call => call.action === 'local.applied-record'), false, 'the UI must not perform a second version write')
    const receipt = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; result?: unknown }> }).calls.find(call => call.action === 'local.apply')?.result)
    assert.deepEqual(receipt, { appliedRevision: 'r3', nativeId: 'build/mcp/pending-skill', target: 't-icode', applicationRecord: { status: 'recorded' } })
    assert.equal(await dialog.getByText(/应用版本登记失败/).count(), 0)
  } finally { await browser.close() }
})

caseTest('a version-label change without an entry revision advance stays 最新 with no sync entry', { category: 'unit', reason: 'A real browser drives the production local mount: the pending decision anchors on the bind revision, so a version-source label moving while the applied entry revision is unchanged must keep the row 最新 and render no sync button — guarding against the decision being driven by version labels again.' }, async () => {
  const guardPrelude = `
const skillResource=${JSON.stringify(pendingSkill)};
const applications=[{resourceId:'local-1',target:'t-icode',category:'skill',nativeId:'build/skill/pending-skill',appliedRevision:${JSON.stringify(revA)}}];
const appliedRecords=[{localId:'local-1',target:'t-icode',nativeId:'build/skill/pending-skill',version:'1.0.0',appliedRevision:${JSON.stringify(catalogRev)}}];
const acquiredRecords=[{publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.1.0',localId:'local-1',localRevision:${JSON.stringify(revA)},acquiredAt:'2026-01-01T00:00:00.000Z'}];`
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')return {targets:[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'t-icode',applicationTargets:[['build','构建']],requiresCredentials:[],requiresParameters:[],applied:true,appliedApplicationTargets:['build']}]};
throw new Error('unexpected '+body.action);`, guardPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByText('最新', { exact: true }).waitFor()
    assert.equal(await page.getByText('待同步', { exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 0)
  } finally { await browser.close() }
})

caseTest('the apply dialog does not treat the catalog-revision sidecar value as staleness', { category: 'unit', reason: 'A real browser drives the production local mount: the dialog stale decision anchors on the bind revision, so an up-to-date applied role row must render no sync button and no bulk checkbox even though the applied-record sidecar carries a different-domain catalog revision — guarding the dialog against the always-stale regression.' }, async () => {
  const dialogGuardPrelude = `
const skillResource=${JSON.stringify(pendingMcp)};
const applications=[{resourceId:'local-1',target:'t-icode',category:'mcp',nativeId:'build/mcp/pending-skill',appliedRevision:${JSON.stringify(revA)}}];
const appliedRecords=[{localId:'local-1',target:'t-icode',nativeId:'build/mcp/pending-skill',version:'1.0.0',appliedRevision:${JSON.stringify(catalogRev)}}];
const acquiredRecords=[{publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.0.0',localId:'local-1',localRevision:${JSON.stringify(revA)},acquiredAt:'2026-01-01T00:00:00.000Z'}];`
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')return {targets:[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'t-icode',applicationTargets:[['build','构建']],requiresCredentials:[],requiresParameters:[],applied:true,appliedApplicationTargets:['build']}]};
throw new Error('unexpected '+body.action);`, dialogGuardPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    const dialog = page.locator('.resource-dialog').filter({ has: page.getByRole('heading', { name: '应用到 Agent：pending-skill' }) })
    await dialog.getByRole('heading', { name: '应用到 Agent：pending-skill' }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '同步 构建', exact: true }).count(), 0, 'an up-to-date applied role must not render a sync button')
    assert.equal(await dialog.getByRole('checkbox', { name: '选择 构建', exact: true }).count(), 0, 'an up-to-date applied role must not join the bulk selection')
  } finally { await browser.close() }
})

caseTest('sync mode locates the pending target, shows the version transition and records the applied version', { category: 'unit', reason: 'A real browser drives the production local mount: the row sync button opens the apply dialog in sync mode showing the current-to-new version transition, and the dialog auto-triggers the pending role-row sync (stale row renders a sync button) registering the new version for that target.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')return {targets};
if(body.action==='local.apply')return {appliedRevision:'r2',nativeId:'build/mcp/pending-skill',target:'t-icode',applicationRecord:{status:'recorded'}};
throw new Error('unexpected '+body.action);`, statusPrelude.replace(JSON.stringify(pendingSkill), JSON.stringify(pendingMcp)).replaceAll('/skill/', '/mcp/').replaceAll('"category":"skill"', '"category":"mcp"'))
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByRole('button', { name: '同步', exact: true }).click()
    const dialog = page.locator('.resource-dialog').filter({ has: page.getByRole('heading', { name: '同步到 Agent：pending-skill' }) })
    await dialog.getByRole('heading', { name: '同步到 Agent：pending-skill' }).waitFor()
    await assertLocatorInnerText(dialog, /当前 1\.0\.0 → 新版 1\.1\.0/)
    await dialog.getByText('iCode · 构建：已保存 · 生效未确认', { exact: true }).waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    const apply = calls.find(call => call.action === 'local.apply')!
    assert.equal(apply.body.applicationTarget, 'build')
    assert.equal(apply.body.expectedRevision, revA)
    const appliedCall = calls.find(call => call.action === 'local.apply')!
    assert.equal(appliedCall.body.localId, 'local-1')
    assert.equal(appliedCall.body.expectedNativeId, 'build/mcp/pending-skill')
    assert.deepEqual(appliedCall.body.owner, { adapterId: 'chrys', instanceId: 'ins-1', environment: 'local' })
    assert.deepEqual(appliedCall.body.applicationRecord, { target: 't-icode', version: '1.1.0' })
    assert.equal(calls.some(call => call.action === 'local.applied-record'), false, 'the UI must not perform a second version write')
    const receipt = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; result?: unknown }> }).calls.find(call => call.action === 'local.apply')?.result)
    assert.deepEqual(receipt, { appliedRevision: 'r2', nativeId: 'build/mcp/pending-skill', target: 't-icode', applicationRecord: { status: 'recorded' } })
    assert.equal(await dialog.getByText(/应用版本登记失败/).count(), 0)
  } finally { await browser.close() }
})

const subscriptionFixture = { localId: 'local-1', source: 'skill-market', remoteId: 'rm-1', skillId: 'sk-1', remoteVersion: '1.0.0', publicationId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', subscribedAt: '2026-01-01T00:00:00.000Z' }
const marketPrelude = `
const skillResource=${JSON.stringify(pendingSkill)};
const subscription=${JSON.stringify(subscriptionFixture)};`
const marketLocalList = `if(body.action==='local.list')return {catalog:{resources:[skillResource],applications:[],revision:skillResource.revision},acquired:[{publicationId:subscription.publicationId,version:'1.0.0',localId:'local-1',localRevision:skillResource.revision,acquiredAt:'2026-01-01T00:00:00.000Z'}],derived:[],subscriptions:[subscription],missing:[],applied:[]};
if(body.action==='catalog.list')return [];`

caseTest('local cards render before remote ownership and honor backend action eligibility', { category: 'unit', reason: 'Controlled unresolved metadata demonstrates that local rendering and existing target warming do not wait on remote names; an explicit backend-disabled update entry must not be reconstructed from raw acquisition records.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return window.__resourceApplicationFixture(body,{catalog:{resources:[skillResource],applications:[],revision:skillResource.revision},acquired:[{publicationId:subscription.publicationId,version:'1',localId:'local-1',localRevision:skillResource.revision}],derived:[],published:[],subscriptions:[],missing:[],applied:[]},null).then(state=>{state.cards['local-1'].actions.checkUpdate={visible:true,enabled:false,reason:'来源记录需核对'};return state});
if(body.action==='catalog.list')return new Promise(resolve=>{window.releaseOwnership=()=>resolve([])});
if(body.action==='local.apply-targets')return {targets:[]};
throw new Error('unexpected '+body.action);`, marketPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    const check = page.getByRole('button', { name: '检查更新' })
    assert.equal(await check.isDisabled(), true)
    assert.equal(await check.getAttribute('title'), '来源记录需核对')
    await page.waitForFunction(() => (window as any).calls.some((item: any) => item.action === 'local.apply-targets'))
    assert.equal(await page.getByText(/归属名称待解析/).count(), 1)
    await page.evaluate(() => (window as any).releaseOwnership())
  } finally { await browser.close() }
})

caseTest('copy failure stops overwrite and an update timeout remains unconfirmed without retry', { category: 'unit', reason: 'Real browser orchestration checks no forced request after a backup failure, unchanged update context through overwrite, and a timed-out write that may already have completed.' }, async () => {
  const basis = { localId: 'local-1', sourceKey: JSON.stringify(['skill-market', 'rm-1', 'sk-1', subscriptionFixture.publicationId]), recordedVersion: '1.0.0', targetVersion: '1.1.0' }
  const check = { state: 'available', recordedVersion: '1.0.0', targetVersion: '1.1.0', recordedVersionVisible: true, next: { action: 'resource.subscribe', kind: 'skill', remoteId: 'rm-1', skillId: 'sk-1', version: '1.1.0', updateBasis: basis } }
  const compile = (mode: 'copy-failure' | 'timeout') => compilePageUi('agent-resource-local', `
${marketLocalList}
if(body.action==='resource.check-update')return ${JSON.stringify(check)};
if(body.action==='resource.subscribe'){
 if('${mode}'==='timeout'){window.updateCommitted=true;return Promise.reject(new DOMException('timeout','TimeoutError'))}
 if(body.conflictResolution)return {contractVersion:1,guard:'acquisition-v1',state:'unconfirmed',warnings:[],copies:[],written:[],message:'副本磁盘写入失败'};
 return {state:'conflict',message:'本地资源已修改',conflict:{id:'rm-1',localId:'local-1',name:'pending-skill',category:'skill',version:'1.0.0',nextVersion:'1.1.0'}};
}
if(body.action==='local.copy')throw new Error('副本磁盘写入失败');
throw new Error('unexpected '+body.action);`, marketPrelude)
  const browser = await launchTestBrowser()
  try {
    for (const mode of ['copy-failure', 'timeout'] as const) {
      const built = await compile(mode), page = await browser.newPage()
      await page.setContent('<main id="root"></main>')
      await page.addScriptTag({ content: built.outputFiles![0].text })
      await page.getByRole('button', { name: '检查更新' }).click()
      await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
      if (mode === 'copy-failure') {
        await page.getByRole('dialog').getByRole('button', { name: '另存一份再获取' }).click()
        await page.getByRole('dialog').getByText('副本磁盘写入失败',{exact:false}).waitFor()
      } else {
        await page.getByRole('dialog', { name: '结果尚未确认' }).waitFor()
        await page.getByText(/操作可能仍在后台执行/).waitFor()
        assert.equal(await page.evaluate(() => (window as any).updateCommitted), true)
      }
      const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
      const writes = calls.filter(item => item.action === 'resource.subscribe')
      assert.equal(writes.length,mode==='copy-failure'?2:1,'only an explicit conflict decision sends the second command');assert.equal(calls.some(x=>x.action==='local.copy'),false)
      assert.deepEqual(writes[0]!.body.updateBasis, basis)
      await page.close()
    }
  } finally { await browser.close() }
})

caseTest('market subscription conflicts surface the unified three choices', { category: 'unit', reason: 'A real browser drives the production local mount: a locally modified market subscription with a newer remote version must offer the same three-way dialog as square obtains — overwrite forces the subscribe, save-copy copies the modified local resource first, cancel issues neither.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${marketLocalList}
if(body.action==='resource.check-update')return {state:'available',recordedVersion:'1.0.0',targetVersion:'1.1.0',recordedVersionVisible:true,next:{action:'resource.subscribe',kind:'skill',remoteId:'rm-1',skillId:'sk-1',version:'1.1.0',updateBasis:{localId:'local-1',sourceKey:JSON.stringify(['skill-market','rm-1','sk-1',subscription.publicationId]),recordedVersion:'1.0.0',targetVersion:'1.1.0'}}};
if(body.action==='resource.subscribe'){if(body.conflictResolution)return {state:'ok',localId:'local-1',credentials:[],warnings:[]};return {state:'conflict',message:'本地资源已修改，请先另存为本地资源，不能覆盖获取版本',conflict:{id:'rm-1',name:'pending-skill',category:'skill',localId:'local-1',version:'1.0.0',nextVersion:'1.1.0'}};}
if(body.action==='local.copy'){const resource={id:'copy-1',name:body.name};return {state:'completed',resource,catalog:{resources:[resource]},warnings:[]};}
throw new Error('unexpected '+body.action);`, marketPrelude)
  const browser = await launchTestBrowser()
  const callsOf = (page: import('playwright').Page) => page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
  const openConflict = async (page: import('playwright').Page) => {
    await page.getByRole('button', { name: '检查更新' }).click()
    await page.getByRole('dialog').getByText('「pending-skill」：本机记录 1.0.0 → 准备获取 1.1.0。').waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
    await page.getByRole('dialog').getByText('Teams 中的资源有改动').waitFor()
  }
  try {
    const overwrite = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await overwrite.setContent('<html><body><main id="root"></main></body></html>')
    await overwrite.addScriptTag({ content: built.outputFiles![0].text })
    await overwrite.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await openConflict(overwrite)
    await overwrite.getByRole('dialog').getByRole('button', { name: '覆盖本地内容并获取' }).click()
    await overwrite.getByText('已获取市场版本 1.1.0').waitFor()
    const overwriteCalls = await callsOf(overwrite)
    assert.equal(overwriteCalls.filter(call => call.action === 'local.copy').length, 0)
    assert.equal(overwriteCalls.filter(call => call.action === 'resource.subscribe').map(call => !!call.body.conflictResolution).join(), 'false,true')

    const copy = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await copy.setContent('<html><body><main id="root"></main></body></html>')
    await copy.addScriptTag({ content: built.outputFiles![0].text })
    await copy.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await openConflict(copy)
    const nameInput = copy.getByRole('dialog').getByLabel('pending-skill 副本名称')
    assert.equal(await nameInput.inputValue(), 'pending-skill-local')
    await nameInput.fill('my-keep')
    await copy.getByRole('dialog').getByRole('button', { name: '另存一份再获取' }).click()
    await copy.getByText('已获取市场版本 1.1.0').waitFor()
    const copyCalls = await callsOf(copy)
    assert.equal(copyCalls.filter(call=>call.action==='local.copy').length,0); assert.deepEqual((copyCalls.filter(call=>call.action==='resource.subscribe')[1].body.conflictResolution as any).names,{'rm-1':'my-keep'})
    assert.equal(copyCalls.filter(call => call.action === 'resource.subscribe' && !!call.body.conflictResolution).length, 1)

    const cancel = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await cancel.setContent('<html><body><main id="root"></main></body></html>')
    await cancel.addScriptTag({ content: built.outputFiles![0].text })
    await cancel.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await openConflict(cancel)
    await cancel.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await cancel.getByRole('dialog').getByText('Teams 中的资源有改动').waitFor({ state: 'detached' })
    const cancelCalls = await callsOf(cancel)
    assert.equal(cancelCalls.filter(call => call.action === 'local.copy' || call.action === 'resource.subscribe' && !!call.body.conflictResolution).length, 0)
  } finally { await browser.close() }
})

const publishModel = { id: 'local-1', revision: revA, category: 'model', name: 'k3', description: 'd', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: k3\nname: k3\nprovider: anthropic\nmodel_id: k3-v2\napi_key: sk-x\n' } }
const publishBundle = { definition: { category: 'model', name: 'k3', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: k3\nname: k3\nprovider: anthropic\nmodel_id: k3-v2\napi_key: ${credential:MODEL_API_KEY}\n' } }, files: [], dependencies: [] }
const previousBundle = { definition: { category: 'model', name: 'k3', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: k3\nname: k3\nprovider: anthropic\nmodel_id: k3\napi_key: ${credential:MODEL_API_KEY}\n' } }, files: [], dependencies: [] }
const publishSha = digest(JSON.stringify(publishBundle))
const copySha = digest(JSON.stringify(publishBundle) + '-copied')
const publishIdentity = { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
const livePublication = { id: 'pub-1', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' }, name: 'k3', category: 'model', toolType: 'icode', status: 'published', versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z' }], createdAt: '2026-01-01T00:00:00.000Z' }
const groupPublication = { ...livePublication, id: 'pub-2', owner: { kind: 'group', groupId: 'g1' }, visibility: { kind: 'group', groupId: 'g1' }, versions: [{ ...livePublication.versions[0], version: '2.0.0' }] }
const publishOwners = [
  { owner: { kind: 'personal', subject: 'user-a' }, label: '个人发布', visibilities: [{ kind: 'private' }] },
  { owner: { kind: 'group', groupId: 'g1' }, label: '团队发布：一组', visibilities: [{ kind: 'group', groupId: 'g1' }] },
  { owner: { kind: 'group', groupId: 'g2' }, label: '团队发布：二组', visibilities: [{ kind: 'group', groupId: 'g2' }, { kind: 'public' }] },
]
const publishPlan = { state: 'options', source: publishModel, identity: publishIdentity, targets: [] as unknown[], owners: publishOwners, groups: [{ id: 'g1', name: '一组' }, { id: 'g2', name: '二组' }], sourceNote: '', newNeedsCopy: false }
const publishPrelude = `const model=${JSON.stringify(publishModel)};const bundle=${JSON.stringify(publishBundle)};const previous=${JSON.stringify(previousBundle)};const plan=${JSON.stringify(publishPlan)};const online=${JSON.stringify(livePublication)};`
const publishLocalList = `if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='local.list' && window.__published && window.__refreshFailures>0){window.__refreshFailures--;throw new Error('raw list error')}
if(body.action==='local.list')return {catalog:{resources:[model,...(window.__copies||[])],applications:[],revision:model.revision},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.copy')throw new Error('UI must not copy before final publishing');
if(body.action==='acquisition.list')return [];
if(body.action==='publication.list'||body.action==='catalog.list')return [];
if(body.action==='publish.prepare'){
 if(body.stage==='options' && window.__holdOptions)return new Promise(resolve=>{window.__finishOptions=()=>resolve(window.__plan)});
 if(body.stage==='options')return window.__plan||plan;
 if(window.__prepareTimeout)throw new DOMException('read timeout','TimeoutError');
 if(window.__preparePending)return new Promise(resolve=>{window.__finishRead=()=>resolve({state:'content',source:model,target:body.target,identity:plan.identity,review:bundle,packageSha256:'${publishSha}',sourceFingerprint:'${'f'.repeat(64)}',needsCopy:false,comparison:{state:'no-version'}})});
 const version=body.target.id==='pub-2'?'2.0.0':'1.0.0';const needsCopy=!!(window.__plan||plan).newNeedsCopy;
 return {state:'content',source:{...model,id:body.localId},target:body.target,identity:plan.identity,review:window.__longContent?{...bundle,definition:{...bundle.definition,payload:{...bundle.definition.payload,content:bundle.definition.payload.content+'\\n# reviewed line'.repeat(500)}}}:bundle,packageSha256:needsCopy?'${copySha}':'${publishSha}',sourceFingerprint:'${'f'.repeat(64)}',needsCopy,comparison:body.target.kind==='new'?{state:'no-version'}:{state:window.__identical||body.target.id==='pub-2'?'same':'different',version,sha256:'${publishSha}',withdrawn:false,previous:body.target.id==='pub-2'?bundle:previous}};
}
if(body.action==='version.publish'){
 if(window.__transportTimeout)throw new DOMException('timeout','TimeoutError');
 if(window.__malformedReceipt)return {};
 if(window.__rejectPublish)throw new Error('版本号已存在，请返回修改版本号');
 if(window.__uploadError)throw new Error(window.__uploadError);
 if(window.__terminalPublish)return {publicationId:'pub-1',localId:body.localId,version:body.version,warnings:[],...window.__terminalPublish};
 window.__published=true;
 return {state:'published',publication:{...online,id:body.target.id||'new-pub'},localId:body.localId,...(body.createCopy?{publishedLocalId:'local-2',createdCopy:{id:'local-2',name:model.name,state:'completed'}}:{}),version:body.version,localLink:'recorded',accountHistory:'recorded',warnings:[],...window.__completed};
}
throw new Error('unexpected '+body.action);`

for (const colorMode of ['light', 'dark']) caseTest(`publish wizard preserves drafts and submits only after final approval: ${colorMode}`, { category: 'unit', reason: '真实生产页面验证同一向导的前端草稿、切换目标、返回修改与取消零写入；提交只调用一次本机发布用例，覆盖明确拒绝和未知结果。后端实际存储另行验证。' }, async () => {
  const built = await compilePageUi('agent-resource-local', publishLocalList, publishPrelude)
  const browser = await launchTestBrowser()
  const callsOf = (page: import('playwright').Page) => page.evaluate(() => (window as any).calls as Array<{ action: string; body: any }>)
  const open = async (plan = publishPlan, holdOptions = false) => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
    await page.setContent(`<html data-theme="${colorMode}"><head><style>${uiCss}</style></head><body><main id="root"></main></body></html>`)
    await page.evaluate(({ plan, holdOptions }) => {
      Object.assign(window, { __plan: plan, __holdOptions: holdOptions })
    }, { plan, holdOptions })
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'k3' }).waitFor()
    await page.getByRole('button', { name: '发布', exact: true }).click()
    if (holdOptions) {
      await page.waitForFunction(() => typeof (window as any).__finishOptions === 'function' && document.activeElement === document.body)
      await page.evaluate(() => (window as any).__finishOptions())
    }
    await page.getByRole('heading', { name: '发布资源：k3' }).waitFor()
    return page
  }
  const next = async (page: import('playwright').Page) => {
    await page.getByRole('dialog').getByRole('button', { name: '下一步', exact: true }).click()
    await page.getByRole('heading', { name: '核对共享内容与差异', exact: true }).waitFor()
  }
  try {
    const targets = [livePublication, groupPublication].map(publication => ({ publication, allowed: true, needsCopy: false }))
    const page = await open({ ...publishPlan, targets, owners: publishOwners })
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('版本号').fill('1.3.0')
    await dialog.getByLabel('版本说明').fill('个人版本草稿')
    await dialog.getByRole('tab', { name: '＋ 新发布' }).click()
    await selectAntdOption(page, dialog.getByRole('combobox', { name: '归属' }), '团队发布：二组')
    await selectAntdOption(page, dialog.getByRole('combobox', { name: '共享范围' }), '公开')
    await dialog.getByLabel('版本号').fill('3.2.1')
    await dialog.getByLabel('版本说明').fill('团队新发布')
    assert.equal((await callsOf(page)).filter(call => call.action === 'publish.prepare' && call.body.stage === 'content').length, 0, '填写和切换目标不提前下载核对包')
    for (let i = 0; i < 2; i++) {
      await next(page)
      await page.waitForFunction(() => !document.querySelector('[aria-label="发布"]')?.classList.contains('ant-btn-loading'))
      await captureResourceUi(page, `publish-review-${colorMode}`)
      await dialog.getByRole('button', { name: '返回修改', exact: true }).click()
      assert.equal(await dialog.getByLabel('版本号').inputValue(), '3.2.1')
      assert.equal(await dialog.getByLabel('版本说明').inputValue(), '团队新发布')
      assert.equal(await dialog.getByRole('combobox', { name: '归属' }).getAttribute('aria-expanded'), 'false')
      await assertLocatorText(dialog, /团队发布：二组.*公开/s)
    }
    await dialog.getByRole('tab', { name: '个人发布', exact: true }).click()
    assert.equal(await dialog.getByLabel('版本号').inputValue(), '1.3.0')
    assert.equal(await dialog.getByLabel('版本说明').inputValue(), '个人版本草稿')
    await next(page)
    const reviewed = (await callsOf(page)).filter(call => call.action === 'publish.prepare' && call.body.stage === 'content').at(-1)!
    assert.deepEqual(reviewed.body.target, { kind: 'existing', id: livePublication.id, owner: livePublication.owner, visibility: livePublication.visibility })
    await assertLocatorText(dialog, /个人发布.*仅自己/s)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal((await callsOf(page)).some(call => ['local.copy', 'version.publish', 'resource.create', 'acquisition.record'].includes(call.action)), false)

    for (const needsCopy of [false, true]) {
      const fresh = await open({ ...publishPlan, newNeedsCopy: needsCopy })
      const wizard = fresh.getByRole('dialog')
      await fresh.evaluate(() => { (window as any).__prepareTimeout = true })
      await wizard.getByRole('button', {name:'下一步',exact:true}).click()
      await wizard.getByRole('alert').getByText('暂时无法读取发布内容，请稍后重试。').waitFor()
      assert.equal(await wizard.getByRole('button',{name:'下一步',exact:true}).isDisabled(),false)
      await fresh.evaluate(() => { (window as any).__prepareTimeout = false })
      await wizard.getByLabel('版本号').press('Enter')
      await fresh.getByRole('heading',{name:'核对共享内容与差异'}).waitFor()
      assert.equal((await callsOf(fresh)).some(call => ['local.copy', 'version.publish'].includes(call.action)), false)
      await fresh.evaluate(() => { (window as any).__rejectPublish = true })
      await wizard.getByRole('button', { name: '发布', exact: true }).click()
      await wizard.getByRole('alert').getByText('该版本号已被使用，请更换版本号。').waitFor()
      await fresh.getByRole('heading',{name:'发布资源：k3'}).waitFor()
      await wizard.getByLabel('版本号').fill('1.0.2')
      await fresh.evaluate(() => { (window as any).__rejectPublish = false })
      await next(fresh)
      await wizard.getByRole('button', { name: '发布', exact: true }).click()
      await fresh.getByText('「k3」v1.0.2 已发布。', { exact: true }).waitFor()
      const calls = await callsOf(fresh), commits = calls.filter(call => call.action === 'version.publish')
      assert.equal(commits.length, 2, '明确拒绝后仅按用户的新确认提交')
      assert.equal(commits[1].body.localId, 'local-1')
      assert.equal(commits[1].body.createCopy, needsCopy)
      assert.equal(commits[1].body.sourceFingerprint, 'f'.repeat(64))
      assert.equal(commits[1].body.reviewedPackageSha256, needsCopy ? copySha : publishSha)
      assert.equal(calls.some(call => ['local.copy', 'resource.create', 'local.record-published', 'acquisition.record'].includes(call.action)), false)
    }
    for (const fault of ['timeout','malformed']) {
      const unknown = await open()
      await unknown.evaluate(value => { (window as any).__transportTimeout = value === 'timeout'; (window as any).__malformedReceipt = value === 'malformed' },fault)
      await next(unknown)
      await unknown.getByRole('dialog').getByRole('button', { name: '发布', exact: true }).click()
      await unknown.getByRole('heading', {name:'发布结果待确认'}).waitFor()
      assert.equal(await unknown.getByRole('dialog').getByRole('button', { name: /^(发布|重试发布|返回修改)$/ }).count(), 0)
      await unknown.getByRole('button', { name: '关闭', exact: true }).click()
      assert.equal((await callsOf(unknown)).filter(call => call.action === 'version.publish').length, 1)
    }

    const accountChanged = await open()
    await next(accountChanged)
    await accountChanged.evaluate(() => (window as any).setResourceIdentity({revision:2,status:'ready',value:{identity:null,identityRevision:'changed'}}))
    await accountChanged.getByRole('heading', { name: '核对共享内容与差异' }).waitFor({ state: 'detached' })
    assert.equal((await callsOf(accountChanged)).some(call => ['version.publish', 'local.copy'].includes(call.action)), false)

    const long = await open(publishPlan, true)
    await long.evaluate(() => { (window as any).__longContent = true })
    await next(long)
    const body = long.locator('.ant-modal-body')
    assert.equal(await body.evaluate(node=>node.scrollHeight>node.clientHeight),true)
    const actionBox = await long.getByRole('dialog').getByRole('button',{name:'发布',exact:true}).boundingBox()
    assert.ok(actionBox && actionBox.y>=0 && actionBox.y+actionBox.height<=900,'长内容下发布操作保持在可视范围')
    const background = await long.locator('.ant-modal-container').evaluate(node=>getComputedStyle(node).backgroundColor)
    await long.evaluate(mode=>{document.documentElement.dataset.theme=mode},colorMode==='light'?'dark':'light')
    await long.waitForFunction(before=>getComputedStyle(document.querySelector('.ant-modal-container')!).backgroundColor!==before,background)

    await long.evaluate(() => {
      document.body.dataset.theme = 'dark'
      document.body.style.setProperty('--ui-color-elevated', 'rgb(31, 47, 63)')
    })
    await long.waitForFunction(() => getComputedStyle(document.querySelector('.ant-modal-container')!).backgroundColor === 'rgb(31, 47, 63)')
    await long.evaluate(() => document.body.style.setProperty('--ui-color-elevated', 'rgb(42, 58, 74)'))
    await long.waitForFunction(() => getComputedStyle(document.querySelector('.ant-modal-container')!).backgroundColor === 'rgb(42, 58, 74)')
    await captureResourceUi(long, `fixup-publish-scoped-theme-${colorMode}`)
    await long.getByRole('dialog').press('Escape')
    await long.waitForFunction(()=>document.activeElement?.textContent==='发布')
    assert.equal(await long.getByRole('button',{name:'发布',exact:true}).evaluate(node=>node===document.activeElement),true,'关闭后焦点归还入口')

    const pending = await open()
    await pending.evaluate(()=>{(window as any).__preparePending=true})
    await pending.getByRole('button',{name:'下一步',exact:true}).click()
    await pending.waitForFunction(()=>typeof (window as any).__finishRead==='function')
    await pending.getByRole('button',{name:'取消',exact:true}).click()
    await pending.evaluate(()=>(window as any).__finishRead())
    assert.equal(await pending.getByRole('heading',{name:'核对共享内容与差异'}).count(),0,'只读准备取消后的晚到回复不重开窗口')
    assert.equal((await callsOf(pending)).some(call=>call.action==='version.publish'||call.action==='local.copy'),false)
  } finally { await browser.close() }
})

for (const theme of ['light', 'dark']) caseTest(`publish failure actions distinguish first upload, update and unknown result: ${theme}`, {
  category: 'unit', reason: '生产发布向导接收受控直传错误和发布回执，验证首次上传与结果未知只允许查看，更新重试先重新核对且不重复提交。',
}, async () => {
  const built = await compilePageUi('agent-resource-local', publishLocalList, publishPrelude + `
window.fixtureNavigation={go:async route=>{window.destination=route}};`)
  const browser = await launchTestBrowser()
  const network = '发布包直传对象存储失败（网络错误）'
  try {
    for (const scenario of ['first', 'update', 'unknown', 'rejected', 'draft-policy']) {
      const page = await browser.newPage({viewport: {width: 1000, height: 660}})
      await page.setContent(`<html data-theme="${theme}"><head><style>${uiCss}</style></head><body><main id="root"></main></body></html>`)
      const existing = scenario === 'update' || scenario === 'rejected'
      const plan = existing ? {...publishPlan, targets: [{publication: livePublication, allowed: true, needsCopy: false}]} : publishPlan
      const cause = scenario === 'draft-policy' ? '发布来源在提交前已变化，请重新准备' : network
      const fault = existing ? { __uploadError: scenario === 'rejected' ? '发布包直传被对象存储拒绝（HTTP 403：private-detail）' : network }
        : { __terminalPublish: scenario === 'unknown'
          ? {state:'unconfirmed', message:'发布提交已发出，结果尚未确认：' + network}
          : {state:'draft-created', message:`发布目标已创建或复用（pub-1），本次版本未确认发布：${cause}。请到我的发布核实并使用重试发布`} }
      await page.evaluate(value => { Object.assign(window, value) }, {__plan: plan, ...fault})
      await page.addScriptTag({content: built.outputFiles[0]!.text})
      await page.getByRole('button', {name: '发布', exact: true}).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('版本说明').fill('保留的版本说明')
      await dialog.getByRole('button', {name: '下一步'}).click()
      await dialog.getByRole('button', {name: '发布', exact: true}).click()
      const unknown = scenario === 'unknown'
      await dialog.getByRole('heading', {name: unknown ? '发布结果待确认' : '发布失败', exact: true}).waitFor()
      const text = await dialog.innerText()
      assert.match(text, existing ? /「k3」v1\.0\.1/ : /「k3」v1\.0\.0/)
      assert.doesNotMatch(text, /对象存储|发布目标|pub-1|private-detail|不要直接重发/)
      assert.equal(text.includes('网络连接异常'), scenario === 'first' || scenario === 'update')
      if (scenario === 'draft-policy') assert.match(text, /资源内容已发生变化，请重新核对后发布。/)
      assert.equal(await dialog.getByRole('button', {name: '重试发布'}).count(), existing ? 1 : 0)
      if (['first', 'update', 'unknown'].includes(scenario)) await captureResourceUi(page, `publish-${scenario}-${theme}`)
      if (existing) {
        assert.match(text, /已发布的版本不受影响/)
        if (scenario === 'rejected') assert.match(text, /上传请求被拒绝/)
        await dialog.getByRole('button', {name:'重试发布'}).click()
        await dialog.getByRole('heading', {name:'核对共享内容与差异'}).waitFor()
        await assertLocatorInnerText(dialog, /保留的版本说明/)
        const reads = await page.evaluate(() => (window as any).calls.filter((c:any) => c.action === 'publish.prepare' && c.body.stage === 'content'))
        assert.equal(reads.length, 2)
        assert.deepEqual(reads[1].body.target, reads[0].body.target)
        await dialog.getByRole('button', {name:'取消',exact:true}).click()
      } else {
        assert.match(text, unknown ? /避免重复提交/ : /发布记录已保留/)
        await dialog.getByRole('button', {name:unknown ? '查看发布结果' : '前往我的发布'}).click()
        await page.waitForFunction(() => (window as any).destination === '#publications')
      }
      assert.equal(await page.evaluate(() => (window as any).calls.filter((c:any) => c.action === 'version.publish').length), 1)
      await page.close()
    }
  } finally { await browser.close() }
})

caseTest('publishing distinguishes preflight validation from submission conflicts and retains user input', {
  category: 'unit', reason: '生产发布界面区分填写时已有的版本和提交时新出现的冲突，逐类验证权限、内容、共享范围、下架和上传凭证错误，未知错误保留原文。',
}, async () => {
  const built = await compilePageUi('agent-resource-local', publishLocalList, publishPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent(`<html><style>${uiCss}</style><main id="root"></main></html>`)
    await page.evaluate(plan => { (window as any).__plan = plan }, {...publishPlan, targets: [{publication: livePublication, allowed: true, needsCopy: false}]})
    await page.addScriptTag({content: built.outputFiles[0]!.text})
    await page.getByRole('button', {name:'发布', exact:true}).click()
    const dialog = page.getByRole('dialog')
    const next = dialog.getByRole('button', {name:'下一步'})
    await dialog.getByLabel('版本号').fill('1.0.0')
    await next.click()
    await dialog.getByText('版本号已存在，请修改版本号', {exact:true}).waitFor()
    await dialog.getByLabel('版本号').fill('1.1.0')
    await dialog.getByLabel('版本说明').fill('保留这次输入')
    const errors = [
      ['该版本号已发布，不可覆盖；请改用新的版本号发布', '该版本号已被使用，请更换版本号。'],
      ['发布归属或共享范围已变化，请重新核对', '资源的共享范围已发生变化，请重新核对后发布。'],
      ['资源内容在核对后已变化，请重新核对后再发布', '资源内容已发生变化，请重新核对后发布。'],
      ['所选归属或共享范围不再允许发布', '你已没有权限向当前范围发布资源，请重新选择。'],
      ['资源不可发布', '该资源已下架，请前往「我的发布」重新上架。'],
      ['发布票据无效', '暂时无法上传资源，请稍后重试。'],
      ['发布直传票据形态无效，请升级客户端后重试', '暂时无法上传资源，请升级客户端后重试。'],
      ['资源依赖版本不可获取', '资源依赖版本不可获取'],
    ] as const
    for (const [error, message] of errors) {
      await page.evaluate(reason => { (window as any).__uploadError = reason }, error)
      await next.click()
      await dialog.getByRole('button', {name: '发布', exact: true}).click()
      await dialog.getByRole('alert').getByText(message, {exact:true}).waitFor()
      assert.equal(await dialog.getByLabel('版本号').inputValue(), '1.1.0')
      assert.equal(await dialog.getByLabel('版本说明').inputValue(), '保留这次输入')
    }
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: {action: string}) => call.action === 'version.publish').length), errors.length)
  } finally { await browser.close() }
})

for (const theme of ['light', 'dark']) caseTest(`published result explains remaining issues without repeating publication: ${theme}`, {
  category:'unit', reason:'真实浏览器验证发布成功后本机关联、账号历史和列表刷新八种组合，刷新失败可重试，成功仅清除刷新提示，不重复发布或补写记录。',
}, async () => {
  const built = await compilePageUi('agent-resource-local', publishLocalList, publishPrelude + `
window.fixtureNavigation={go:async route=>{window.destination=route}};`)
  const browser = await launchTestBrowser()
  const historyTitle = '发布成功，历史记录可能未更新'
  const historyText = '「k3」v1.0.0 已成功发布，可正常使用。但登记失败，更换设备后，可能无法通过「恢复历史获取」恢复此版本。'
  const localTitle = '发布成功，本机记录未更新'
  const combinedTitle = '发布成功，部分记录未更新'
  try {
    for (const scenario of ['success','local','history','refresh','local-history','local-refresh','history-refresh','local-history-refresh','partial-copy']) {
      const local = scenario.includes('local'), history = scenario.includes('history'), refresh = scenario.includes('refresh')
      const copy = scenario === 'partial-copy'
      const page = await browser.newPage({viewport: {width: 1000, height: 660}})
      await page.setContent(`<html data-theme="${theme}"><style>${uiCss}</style><main id="root"></main></html>`)
      const warnings = [
        ...(local ? ['线上已发布，本机关联未完成：internal-link-error'] : []),
        ...(history ? ['线上已发布，账号历史登记未完成：internal-account-error'] : []),
        ...(copy ? ['副本「k3」已保存（internal-copy-id），附属记录未完成：error'] : []),
      ]
      await page.evaluate(value => { Object.assign(window, value) }, {
        __plan: {...publishPlan, newNeedsCopy: copy}, __refreshFailures: refresh ? 2 : 0,
        __completed: {localLink: local ? 'failed' : 'recorded', accountHistory: history ? 'failed' : 'recorded', warnings,
          ...(copy ? {createdCopy:{id:'local-2',name:'k3',state:'partial'}} : {})},
      })
      await page.addScriptTag({content: built.outputFiles[0]!.text})
      const dialog = page.getByRole('dialog')
      const count = (action: string) => page.evaluate(name => (window as any).calls.filter((call: {action: string}) => call.action === name).length, action)
      await page.getByRole('button', {name:'发布',exact:true}).click()
      await dialog.getByRole('button', {name:'下一步'}).click()
      await dialog.getByRole('button', {name:'发布',exact:true}).click()
      if (refresh || local || copy) {
        const title = scenario === 'local' ? localTitle : scenario === 'refresh' ? '发布成功，页面刷新失败' : combinedTitle
        await dialog.getByRole('heading', {name:title, exact:true}).waitFor()
        const text = await dialog.innerText()
        assert.match(text, /「k3」v1\.0\.0 已成功发布/)
        assert.doesNotMatch(text, /internal-|raw list error|发布失败|重试发布/)
        assert.equal(text.includes('恢复历史获取'), history)
        assert.equal(text.includes('前往我的发布'), local)
        assert.equal(text.includes('重新刷新'), refresh)
        if (copy) assert.match(text, /本机副本已保存/)
        await dialog.getByRole('button', {name: scenario === 'refresh' ? '稍后再说' : '关闭', exact: true}).waitFor()
        await page.waitForFunction(() => {
          const modal = document.querySelector<HTMLElement>('.ant-modal')
          return modal && !/-(appear|enter|leave)/.test(modal.className) && getComputedStyle(modal).opacity === '1' &&
            modal.getBoundingClientRect().width >= modal.offsetWidth - 1 && modal.offsetWidth > 0
        })
        await captureResourceUi(page, `publish-${scenario}-${theme}`)
      }
      if (refresh) {
        const refreshButton = dialog.getByRole('button', {name:'重新刷新'})
        const reads = await count('local.page')
        await refreshButton.click()
        await dialog.getByText('刷新失败，请检查网络后重试。').waitFor()
        if (scenario === 'refresh') {
          await dialog.locator('.ant-btn-loading, .ant-btn-loading-icon').first().waitFor({state: 'detached'})
          await captureResourceUi(page, `publish-retry-failed-${theme}`)
        }
        assert.equal(await count('local.page'), reads + 1)
        await refreshButton.click()
        await refreshButton.waitFor({state:'detached'})
        assert.equal(await count('local.page'), reads + 2)
        if (local) {
          await dialog.getByRole('heading', {name:history ? combinedTitle : localTitle}).waitFor()
          assert.doesNotMatch(await dialog.innerText(), /刷新失败|未能刷新/)
          assert.equal((await dialog.innerText()).includes('恢复历史获取'), history)
        } else await dialog.waitFor({state:'detached'})
      }
      if (local) {
        await dialog.getByRole('button', {name:'前往我的发布'}).click()
        await page.waitForFunction(() => (window as any).destination === '#publications')
      } else if (copy) {
        await dialog.getByRole('button', {name:'关闭', exact:true}).click()
      } else if (history || !refresh) {
        const toast = page.getByRole('status', {name:history ? historyTitle : '发布成功', exact:true})
        await toast.waitFor()
        assert.equal(await dialog.count(), 0)
        if (history) await toast.getByText(historyText, {exact:true}).waitFor()
        assert.equal(await toast.getByRole('button',{name:'前往我的发布'}).count(), history ? 0 : 1)
        if (!refresh) await captureResourceUi(page, `publish-${scenario}-${theme}`)
        await toast.getByRole('button', {name:'知道了'}).click()
      }
      assert.equal(await count('version.publish'), 1)
      assert.equal(await count('local.record-published'), 0)
      assert.equal(await count('acquisition.record'), 0)
      await page.close()
    }
  } finally { await browser.close() }
})

caseTest('publish CLI binds reviewed source facts and never caches an unfinished target as committed', { category:'unit',reason:'通过真实 CLI 适配器验证新提交合同、未完成回执不缓存及线上成功后本机失败的已提交事实只返回缓存、不再次发布。' }, async () => {
  const {executeOwnerCli,createCliOperationCache} = await import('../../../domain/agent-resources/src/client/cli.js')
  const cache = createCliOperationCache(), commands: Record<string,unknown>[] = []
  const payload = {target:{kind:'existing',id:'22222222-2222-4222-8222-222222222222'},identity:publishIdentity,createCopy:true,sourceFingerprint:'f'.repeat(64)}
  const values = {resource:'11111111-1111-4111-8111-111111111111',version:'1.0.0','reviewed-sha256':publishSha,input:JSON.stringify(payload),'operation-id':'draft-test'}
  let receipt: unknown = {state:'draft-created',publicationId:payload.target.id,localId:values.resource,version:values.version,message:'target created',warnings:[]}
  const forward = async (command: Record<string,unknown>) => { commands.push(command); return receipt }
  const bad = await executeOwnerCli({action:'agent-resources-cli.publish-commit',values:{...values,input:JSON.stringify({target:payload.target,identity:payload.identity})}},forward,cache)
  assert.equal(bad.status,'rejected'); assert.equal(commands.length,0)
  for (let i=0;i<2;i++) await executeOwnerCli({action:'agent-resources-cli.publish-commit',values},forward,cache)
  assert.equal(commands.length,2); assert.equal(cache.committed.size,0)
  assert.deepEqual(commands[0],{action:'version.publish',localId:values.resource,version:values.version,reviewedPackageSha256:publishSha,...payload})
  receipt = {state:'published',localId:values.resource,version:values.version,publication:livePublication,localLink:'failed',accountHistory:'recorded',warnings:['线上已发布，本机关联失败']}
  const committedValues = {...values,'operation-id':'published-test'}
  const first = await executeOwnerCli({action:'agent-resources-cli.publish-commit',values:committedValues},forward,cache)
  const again = await executeOwnerCli({action:'agent-resources-cli.publish-commit',values:committedValues},forward,cache)
  assert.deepEqual(again,first); assert.equal(commands.length,3,'线上成功的部分回执不重放发布')
})

const identityStub = `if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};`

caseTest('check-update forwards the backend candidate and names its publisher before pulling', { category: 'unit', reason: 'A real browser drives the production local mount: when the source publication has a newer release carrying publishedBy, the pull confirmation names the resolved publisher (directory lookup, not the raw subject) and the confirm proceeds to obtain exactly that version.' }, async () => {
  const originSkill = { id: 'local-1', revision: revA, category: 'skill', name: 'origin-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\here', content: '---\nname: origin-skill\n---\n# x' } }
  const sourcePub = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner: { kind: 'personal', subject: 'user-b' }, visibility: { kind: 'public' }, name: 'origin-skill', category: 'skill', toolType: null, status: 'published', versions: [{ version: '1.0.0', sha256: revA, bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z' }, { version: '1.1.0', sha256: revB, bytes: 1, credentialRefs: [], createdAt: '2026-01-02T00:00:00.000Z', publishedBy: 'user-b' }], createdAt: '2026-01-01T00:00:00.000Z' }
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
if(body.action==='directory.lookup')return body.userIds.map(id=>({id,username:'Bob'}));
if(body.action==='local.list')return {catalog:{resources:[${JSON.stringify(originSkill)}],applications:[],revision:'${revA}'},acquired:[{publicationId:'${sourcePub.id}',version:'1.0.0',localId:'local-1',localRevision:'${revA}',acquiredAt:'2026-01-01T00:00:00.000Z'}],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='catalog.list')return [${JSON.stringify(sourcePub)}];
if(body.action==='resource.check-update')return {state:'available',recordedVersion:'1.0.0',targetVersion:'1.1.0',recordedVersionVisible:true,publishedBy:'user-b',next:{action:'resource.obtain',id:'${sourcePub.id}',version:'1.1.0',updateBasis:{localId:'local-1',sourceKey:JSON.stringify(['acquired','${sourcePub.id}']),recordedVersion:'1.0.0',targetVersion:'1.1.0'}}};
if(body.action==='resource.obtain')return {state:'ok',acquired:[{id:body.id,version:body.version}]};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'origin-skill' }).waitFor()
    await page.getByRole('button', { name: '检查更新' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText(/本机记录 1\.0\.0 → 准备获取 1\.1\.0。发布者 Bob/).waitFor()
    await dialog.getByRole('button', { name: '确认', exact: true }).click()
    await page.getByText('已获取到我的资源').waitFor()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'resource.obtain')?.body, { action: 'resource.obtain', id: sourcePub.id, version: '1.1.0', updateBasis: { localId: 'local-1', sourceKey: JSON.stringify(['acquired', sourcePub.id]), recordedVersion: '1.0.0', targetVersion: '1.1.0' } })
  } finally { await browser.close() }
})

caseTest('published maintenance cards restore their exact local target without an ordinary check-update entry', { category: 'unit', reason: 'The real browser receives a missing maintenance card from the backend projection. Both repair and ensure-content send its explicit restoration identity; no ordinary update is offered and no other acquisition target is selected.' }, async () => {
  const linkedSkill = { id: 'local-1', revision: revA, category: 'skill', name: 'linked-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\here', content: '---\nname: linked-skill\n---\n# x' } }
  const publicationId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
if(body.action==='directory.lookup')return body.userIds.map(id=>({id,username:'Bob'}));
if(body.action==='local.list')return {catalog:{resources:[${JSON.stringify(linkedSkill)}],applications:[],revision:'${revA}'},acquired:[],derived:[],subscriptions:[],missing:['local-1'],applied:[],published:[{publicationId:'${publicationId}',version:'1.0.0',localId:'local-1',localRevision:'${revA}',sha256:'${revB}',publishedAt:'2026-01-01T00:00:00.000Z'}]};
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='catalog.list')return [];
if(body.action==='resource.obtain'){if(!body.conflictResolution)return {state:'conflict',conflicts:[{id:body.id,name:'linked-skill',category:'skill',localId:'local-1',version:body.version,nextVersion:body.version,canCopy:false,problemKind:'missing',problem:'缺少主文件 SKILL.md'}]};return {state:'ok',acquired:[{id:body.id,version:body.version}],warnings:['旧目录未能清理']};}
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    for (const entry of ['重新下载 linked-skill', '应用到本机']) {
      const page = await browser.newPage()
      await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
      await page.getByRole('heading', { name: 'linked-skill' }).waitFor()
      assert.equal(await page.getByRole('button', { name: '检查更新', exact: true }).count(), 0)
      await page.getByRole('button', { name: entry, exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: '恢复原版', exact: true }).click()
      await page.getByText(/旧目录未能清理/).first().waitFor({ timeout: 5000 })
      await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'resource.obtain'))
      const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string; body: any }>)
      const obtain = calls.find(call => call.action === 'resource.obtain')!.body
      assert.equal(obtain.id, publicationId); assert.equal(obtain.version, '1.0.0')
      assert.equal(obtain.restoreTarget.purpose, 'restore-content')
      assert.equal(obtain.restoreTarget.localId, 'local-1')
      assert.equal(obtain.restoreTarget.publicationId, publicationId)
      assert.equal(obtain.restoreTarget.version, '1.0.0')
      assert.equal(obtain.restoreTarget.resourceRevision, revA)
      assert.equal(obtain.restoreTarget.sha256, revB)
      assert.equal(typeof obtain.restoreTarget.sourceKey, 'string')
      assert.equal(calls.some(call => call.action === 'resource.check-update'), false)
      assert.equal(calls.filter(call => call.action === 'resource.obtain').length, 2)
      await page.close()
    }
  } finally { await browser.close() }
})

for (const source of ['published', 'market'] as const) for (const outcome of ['applied', 'changed', 'cancelled'] as const) caseTest(`restored Skill application ${source} ${outcome}`, { category: 'unit', reason: 'The production page must continue a confirmed content repair with the refreshed card revision, while a later revision change or cancelled repair must not send an installation. Browser fixtures verify request sequencing; file-backed service tests cover installation persistence.' }, async () => {
  const resource = { id: 'local-1', revision: revA, category: 'skill', name: 'restored-skill', toolType: null, payload: { kind: 'skill', directory: 'C:/fixture/restored-skill', content: '---\nname: restored-skill\n---\n# restored' } }
  const publicationId = subscriptionFixture.publicationId
  const nativeId = JSON.stringify(['shared-skill-v2', 'c:\\users\\test\\.agents', resource.name])
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
const resource={...${JSON.stringify(resource)},revision:window.restored?'${revB}':'${revA}'};
const link={publicationId:'${publicationId}',localId:resource.id,localRevision:resource.revision,version:'1.0.0',sha256:'${revB}',publishedAt:'2026-01-01T00:00:00.000Z',acquiredAt:'2026-01-01T00:00:00.000Z'};
if(body.action==='local.list')return {catalog:{resources:[resource],applications:[],revision:resource.revision},acquired:${source === 'market' ? '[link]' : '[]'},published:${source === 'published' ? '[link]' : '[]'},subscriptions:${source === 'market' ? JSON.stringify([subscriptionFixture]) : '[]'},derived:[],missing:window.restored?[]:[resource.id],applied:[]};
if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:resource.revision,resourceRevision:window.restored&&${outcome === 'changed'}?'${'c'.repeat(64)}':resource.revision,eligibility:{allowed:true},relations:[],targets:[{owner:{adapterId:'user-shared-skills',instanceId:'user-shared-skills',environment:'local'},target:'user-shared-skills',name:'本机',requiresCredentials:[],requiresParameters:[],rows:[{rowId:'shared',label:'本机',action:'apply',relationState:'unapplied',applicationKeys:[],requiresCredentials:[],requiresParameters:[]}]}]};
if(body.action==='catalog.list')return [];
if(body.action==='resource.obtain'||body.action==='resource.subscribe'){if(!body.conflictResolution)return {state:'conflict',conflicts:[{id:'${publicationId}',name:resource.name,category:'skill',localId:resource.id,version:'1.0.0',nextVersion:'1.0.0',canCopy:false,problemKind:'missing',problem:'缺少主文件 SKILL.md'}]};window.restored=true;return {state:'ok',localId:resource.id,acquired:[{id:'${publicationId}',version:'1.0.0'}]};}
if(body.action==='local.apply'){if(body.expectedRevision!=='${revB}')throw new Error('Stale repair revision');window.applied=true;return {appliedRevision:'catalog-applied',nativeId:${JSON.stringify(nativeId)}};}
if(body.action==='local.applied-record')return {};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '应用到本机', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: outcome === 'cancelled' ? '取消' : '恢复原版', exact: true }).click()
    if (outcome !== 'cancelled') await page.waitForFunction(() => (window as any).applied || document.querySelector('[role="dialog"]')?.textContent?.includes('资源内容已变化'))
    const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string; body: any }>)
    const repairs = calls.filter(call => ['resource.obtain', 'resource.subscribe'].includes(call.action))
    const writes = calls.filter(call => call.action === 'local.apply')
    assert.equal(repairs.length, outcome === 'cancelled' ? 1 : 2)
    assert.equal(writes.length, outcome === 'applied' ? 1 : 0)
    if (outcome !== 'cancelled') {
      assert.equal(repairs[0].action, source === 'market' ? 'resource.subscribe' : 'resource.obtain')
      assert.equal(repairs[0].body.restoreTarget.localId, resource.id)
      assert.equal(repairs[0].body.restoreTarget.resourceRevision, revA)
      assert.ok(calls.slice(calls.indexOf(repairs[0]) + 1).some(call => call.action === 'local.detail' && call.body.localId === 'local-1'), 'repair completion must refresh the local card before applying')
    }
    if (outcome === 'applied') {
      assert.equal(writes[0].body.localId, resource.id)
      assert.equal(writes[0].body.expectedRevision, revB)
      assert.equal(await page.evaluate(() => Boolean((window as any).applied)), true)
    } else if (outcome === 'changed') await page.getByRole('dialog').getByText('资源内容已变化，请重新读取后应用', { exact: false }).waitFor()
  } finally { await browser.close() }
})

caseTest('create-model entry lives on the local page header only', { category: 'unit', reason: 'A real browser drives both production mounts: the create-model button moved to the local page header and opens the model form, while the market page no longer hosts any publish entry.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
throw new Error('unexpected '+body.action);`)
  const marketBuilt = await compilePageUi('agent-resource-market', `
${identityStub}
if(body.action==='catalog.list')return [];
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const local = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await local.setContent('<html><body><main id="root"></main></body></html>')
    await local.addScriptTag({ content: built.outputFiles![0].text })
    await local.getByRole('button', { name: '添加资源', exact: true }).waitFor()
    await local.getByRole('button', { name: '添加资源', exact: true }).click()
    await local.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    await local.getByRole('dialog').getByRole('heading', { name: '创建模型' }).waitFor()

    const market = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await market.setContent('<html><body><main id="root"></main></body></html>')
    await market.addScriptTag({ content: marketBuilt.outputFiles![0].text })
    await market.getByRole('region', { name: '资源工具栏' }).waitFor()
    assert.equal(await market.getByRole('button', { name: '添加资源', exact: true }).count(), 0)
  } finally { await browser.close() }
})

const localOnlyModel = { id: 'local-2', revision: revB, category: 'model', name: 'hand-made', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: hand-made\nname: hand-made\nprovider: openai\nmodel_id: gpt\n' } }
const createModelUiHandler = `
if(body.action==='local.list'){
  if(window.createdModel && window.refreshFails)throw new Error('读取本机资源失败');
  return {catalog:{resources:window.createdModel?[window.createdModel]:[],applications:[],revision:'fixture'},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
}
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.create-model'){
  if(window.createMode==='rejected')throw new Error('模型目录不可写');
  if(window.createMode==='field')throw new Error('服务地址必须是 HTTP 或 HTTPS URL');
  if(window.createMode==='timeout')throw new DOMException('Timed out','TimeoutError');
  if(window.createMode==='malformed')return {};
  const resource={...${JSON.stringify(localOnlyModel)},name:body.model.name};
  if(window.createMode==='pending')return new Promise(resolve=>{window.finishCreate=()=>{window.createdModel=resource;resolve(resource)}});
  window.createdModel=resource;return resource;
}
throw new Error('unexpected '+body.action);`

for (const mode of ['light', 'dark']) caseTest(`create-model stays local and preserves its draft through validation and rejection: ${mode}`, {
  category: 'unit', reason: '真实生产页面的受控浏览器验证：未登录只创建六字段本机模型，取消不写，字段校验/明确失败留窗，连续提交只发一次；后端实际落盘由 resource-sharing.test.ts 覆盖。',
}, async () => {
  const built = await compilePageUi('agent-resource-local', createModelUiHandler, '', true)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 850 } })
    await page.setContent(`<html data-theme="${mode}"><head><style>${uiCss}</style></head><body><main id="root"></main></body></html>`)
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '添加资源', exact: true }).click()
    await page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '创建模型', exact: true })
    assert.equal(await dialog.getByLabel('资源归属').count(), 0)
    assert.equal(await dialog.getByLabel('发布版本').count(), 0)
    assert.equal(await dialog.getByText(/发布到资源广场|核对发布内容/).count(), 0)
    await dialog.getByLabel('名称', { exact: true }).fill('取消草稿')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.create-model').length), 0)
    await page.getByRole('button', { name: '添加资源', exact: true }).click()
    await page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await dialog.getByText('请填写名称', { exact: true }).waitFor()
    await dialog.getByText('请填写有效的模型 ID（仅可打印 ASCII）', { exact: true }).waitFor()
    assert.equal(await dialog.getByLabel('名称', { exact: true }).getAttribute('aria-invalid'), 'true')
    assert.ok(await dialog.getByLabel('名称', { exact: true }).getAttribute('aria-describedby'))
    assert.equal(await dialog.getByLabel('名称', { exact: true }).evaluate(node => document.activeElement === node), true)
    await dialog.getByLabel('名称', { exact: true }).fill('hand-made')
    await dialog.getByLabel('模型 ID', { exact: true }).fill('模型')
    await dialog.getByLabel('服务地址', { exact: true }).fill('ftp://example.test')
    await dialog.getByLabel('API 密钥', { exact: true }).fill('密钥')
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await dialog.getByText('服务地址必须是 HTTP 或 HTTPS URL', { exact: true }).waitFor()
    await dialog.getByText('API 密钥只能包含可打印 ASCII；支持 {{ENV_VAR}}', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.create-model').length), 0)
    await captureResourceUi(page, `create-model-errors-${mode}`)
    await dialog.getByLabel('模型 ID', { exact: true }).fill('gpt-test')
    await dialog.getByLabel('服务地址', { exact: true }).fill('https://example.test/v1')
    await dialog.getByLabel('API 密钥', { exact: true }).fill('test-key')
    await dialog.getByLabel('描述', { exact: true }).fill('本机测试模型')
    await page.evaluate(() => { (window as any).createMode = 'field' })
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await dialog.getByText('服务地址必须是 HTTP 或 HTTPS URL', { exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '服务地址')
    await dialog.getByLabel('服务地址', { exact: true }).fill('https://example.test/v2')
    await page.evaluate(() => { (window as any).createMode = 'rejected' })
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await dialog.getByRole('alert').getByText('模型目录不可写', { exact: true }).waitFor()
    assert.equal(await dialog.getByLabel('API 密钥', { exact: true }).inputValue(), 'test-key')
    assert.equal(await dialog.getByLabel('描述', { exact: true }).inputValue(), '本机测试模型')
    await page.evaluate(() => { (window as any).createMode = 'pending' })
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    await page.waitForFunction(() => typeof (window as any).finishCreate === 'function')
    await dialog.locator('form').evaluate(node => { (node as HTMLFormElement).requestSubmit(); (node as HTMLFormElement).requestSubmit() })
    assert.equal(await dialog.getByRole('button', { name: '取消', exact: true }).isDisabled(), true)
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.create-model').length), 3)
    await page.evaluate(() => (window as any).finishCreate())
    await page.getByText('已创建模型「hand-made」', { exact: true }).waitFor()
    await page.getByRole('heading', { name: 'hand-made', exact: true }).waitFor()
    assert.equal(await dialog.count(), 0)
    const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string; body: any }>)
    assert.deepEqual(calls.filter(call => call.action === 'local.create-model').at(-1)?.body, { action: 'local.create-model', model: { name: 'hand-made', provider: 'openai', modelId: 'gpt-test', baseUrl: 'https://example.test/v2', apiKey: 'test-key', description: '本机测试模型' } })
    assert.equal(calls.some(call => !call.action.startsWith('local.')), false, '未登录创建不访问账号、发布、获取记录接口')
  } finally { await browser.close() }
})

for (const outcome of ['timeout', 'malformed', 'refresh-failed']) caseTest(`create-model does not repeat a write after an uncertain result or failed refresh: ${outcome}`, {
  category: 'unit', reason: '生产表单对受控超时/损坏回执停止再次提交；保存成功但列表刷新失败时只重读，并保留成功事实。',
}, async () => {
  const built = await compilePageUi('agent-resource-local', createModelUiHandler, `window.createMode='${outcome}';window.refreshFails=${outcome === 'refresh-failed'};`, true)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '添加资源', exact: true }).click()
    await page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '创建模型', exact: true })
    await dialog.getByLabel('名称', { exact: true }).fill('hand-made')
    await dialog.getByLabel('模型 ID', { exact: true }).fill('gpt-test')
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    if (outcome === 'refresh-failed') {
      await page.getByRole('heading', { name: '操作已完成，刷新失败' }).waitFor()
      await page.getByText(/已创建模型「hand-made」。页面刷新失败：读取本机资源失败/).waitFor()
      assert.equal(await dialog.count(), 0)
      await page.evaluate(() => { (window as any).refreshFails = false })
      await page.getByRole('button', { name: '重试刷新', exact: true }).click()
      await page.getByRole('heading', { name: 'hand-made', exact: true }).waitFor()
    } else {
      await dialog.getByRole('alert').getByText(/结果尚未确认/).waitFor()
      assert.equal(await dialog.getByLabel('名称', { exact: true }).inputValue(), 'hand-made')
      assert.equal(await dialog.getByRole('button', { name: '确定', exact: true }).isDisabled(), true)
      await dialog.locator('form').evaluate(node => (node as HTMLFormElement).requestSubmit())
      await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    }
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.create-model').length), 1)
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => !call.action.startsWith('local.'))), false)
  } finally { await browser.close() }
})

caseTest('a locally collected skill offers the local-copy action so a managed apply is reachable', { category: 'unit', reason: 'A skill collected from another Agent tool has no acquisition record; the local page must still offer "save local copy" because copying it into the managed library is the only in-product way to make it applicable to an Agent (managed install) — and the apply failure message points at exactly this action.' }, async () => {
  const skill = { id: 'local-9', revision: 'r'.repeat(64), category: 'skill', name: 'foreign-skill', toolType: null, payload: { kind: 'skill', directory: 'C:\\codex\\skills\\foreign-skill', content: '---\nname: foreign-skill\n---\n# x' } }
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
if(body.action==='local.list')return {catalog:{resources:[${JSON.stringify(skill)}],applications:[],revision:'r'},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
${copySkillFiles}
if(body.action==='local.copy'){const resource={...${JSON.stringify(skill)},id:'local-10',name:body.name};return {state:'completed',resource,catalog:{resources:[resource]},warnings:[]};}
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'foreign-skill', exact: true }).waitFor()
    await page.locator('article').filter({ has: page.getByRole('heading', { name: 'foreign-skill', exact: true }) }).getByRole('button', { name: '另存本地副本' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('副本名称').fill('foreign-skill-local')
    await dialog.getByRole('button', { name: '确定', exact: true }).click()
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.deepEqual(calls.find(call => call.action === 'local.copy')?.body, { action: 'local.copy', selection: copySelection, localId: 'local-9', name: 'foreign-skill-local' })
  } finally { await browser.close() }
})

const removalPrelude = `
const skillResource=${JSON.stringify(pendingSkill)};
const handMade=${JSON.stringify(localOnlyModel)};
const acquiredRecords=${JSON.stringify(statusAcquired)};`

caseTest('removal warns for machine-local resources, uses the backend removal plan and cascade removal for applied targets', { category: 'unit', reason: 'A real browser drives the production local mount: a resource without obtain or subscription sources carries the machine-local warning, a resource with applications shows them in a prominent list box before removal, and forwards confirmed revisions and applications to the backend local.remove-cascade operation, which owns unapply chaining and account cleanup.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
if(body.action==='local.list')return {catalog:{resources:[skillResource,handMade],applications:[{resourceId:'local-1',target:'t1',category:'skill',nativeId:'pending-skill',appliedRevision:skillResource.revision}],revision:skillResource.revision},acquired:acquiredRecords,derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[{owner:{adapterId:'chrys',instanceId:'ins-1',environment:'local'},name:'iCode',target:'t1',requiresCredentials:[],requiresParameters:[]}]};
if(body.action==='local.remove-plan'){const card=body.localId==='local-1'?skillResource:handMade;return {resourceId:card.id,resourceName:card.name,resourceRevision:card.revision,revision:skillResource.revision,operation:'remove',hasRecoverableSource:body.localId==='local-1',applications:body.localId==='local-1'?[{resourceId:card.id,resourceName:card.name,category:'skill',target:'t1',targetName:'iCode',nativeId:'pending-skill',revision:skillResource.revision,key:'inventory-plan',policy:{kind:'record-only',reason:'inventory'}}]:[]};}
if(body.action==='local.remove-cascade')return {removed:true,state:'removed',unapplied:[{target:'t1',nativeId:'pending-skill',effects:[{kind:'entry',state:'untouched'}]}],currentRevision:'removed-revision',catalog:{resources:[],applications:[],revision:'removed-revision'}};
if(body.action==='local.remove')return {resources:[],applications:[],revision:'removed-revision'};
if(body.action==='acquisition.remove')return {};
throw new Error('unexpected '+body.action);`, removalPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'hand-made' }).waitFor()
    await page.locator('article', { hasText: 'hand-made' }).getByRole('button', { name: '移除资源' }).click()
    const localOnlyDialog = page.getByRole('dialog')
    await localOnlyDialog.getByText('该资源内容仅存本机（无订阅来源），移除后 Teams 侧内容无法恢复。').waitFor()
    await localOnlyDialog.getByRole('button', { name: '移除', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls.some(call => call.action === 'local.remove' && call.body.localId === 'local-2'))
    await page.locator('article', { hasText: 'pending-skill' }).getByRole('button', { name: '移除资源' }).click()
    const appliedDialog = page.getByRole('dialog')
    await appliedDialog.getByText('已应用于 1 个目标').waitFor()
    await appliedDialog.getByText('iCode').waitFor()
    await appliedDialog.getByText('仅移除本机应用记录；本次不操作原生配置与文件。').waitFor()
    await appliedDialog.getByRole('button', { name: '移除', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls.some(call => call.action === 'local.remove-cascade' && call.body.localId === 'local-1'))
    const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
    assert.equal(calls.filter(call => call.action === 'local.unapply').length, 0, 'cascade removal runs inside Owner rather than per-step UI unapply')
    assert.deepEqual(calls.find(call => call.action === 'local.remove-cascade' && call.body.localId === 'local-1')?.body, {
      action: 'local.remove-cascade',
      localId: 'local-1',
      expectedRevision: revA,
      expectedResourceRevision: revA,
      applications: [{ target: 't1', nativeId: 'pending-skill', expectedPlanKey: 'inventory-plan' }],
      accountCleanup: { mode: 'current-account' },
    })
    assert.equal(calls.some(call => call.action === 'acquisition.remove'), false, 'the UI does not choose an account cleanup route')
  } finally { await browser.close() }
})

caseTest('local cards badge their source with market subscription highlighted', { category: 'unit', reason: 'Each local card must carry the required source tag (市场订阅/广场获取/本地副本/本机创建) as a visual badge — market subscriptions in the success tone, machine-created muted — with the source version snapshot kept in the meta line.' }, async () => {
  const originResource = { ...pendingSkill, name: 'origin-skill' }
  const copyResource = { ...pendingSkill, id: 'local-3', name: 'copy-skill' }
  const subscribedResource = { ...pendingSkill, id: 'local-4', name: 'sub-skill' }
  const prelude = `
const resources=[${JSON.stringify(subscribedResource)},${JSON.stringify(originResource)},${JSON.stringify(copyResource)},${JSON.stringify(localOnlyModel)}];
const acquired=[{publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.1.0',localId:${JSON.stringify(originResource.id)},localRevision:${JSON.stringify(revA)},acquiredAt:'2026-01-01T00:00:00.000Z'}];
const derived=[{localId:${JSON.stringify(copyResource.id)},publicationId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',version:'1.0.0'}];
const subscriptions=[{localId:${JSON.stringify(subscribedResource.id)},source:'skill-market',remoteId:'rm-1',skillId:'sk-1',remoteVersion:'1.0.5',publicationId:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',subscribedAt:'2026-01-01T00:00:00.000Z'}];`
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list')return {catalog:{resources,applications:[],revision:${JSON.stringify(revA)}},acquired,derived,subscriptions,missing:[],applied:[]};
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='catalog.list')return [{id:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',owner:{kind:'personal',subject:'user-b'},visibility:{kind:'public'},name:'origin-skill',category:'skill',toolType:null,status:'published',versions:[],createdAt:'2026-01-01T00:00:00.000Z'}];
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='directory.lookup')return body.userIds.map((id: string) => ({ id, username: 'Bob' }));
throw new Error('unexpected '+body.action);`, prelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    const badgeOf = (name: string) => page.locator('article', { hasText: name }).locator('.resource-badge')
    await assertLocatorInnerText(badgeOf('sub-skill'), '市场订阅')
    assert.match(await badgeOf('sub-skill').getAttribute('class') ?? '', /resource-badge-ok/)
    await assertLocatorInnerText(badgeOf('origin-skill'), '广场获取')
    await assertLocatorInnerText(badgeOf('copy-skill'), '本地副本')
    await assertLocatorInnerText(badgeOf('hand-made'), '本机创建')
    assert.match(await badgeOf('hand-made').getAttribute('class') ?? '', /resource-badge-mute/)
    await assertLocatorInnerText(page.locator('article', { hasText: 'sub-skill' }), /市场 1\.0\.5/)
    await page.locator('article', { hasText: 'origin-skill' }).getByText(/广场获取 · Bob · v1\.1\.0/).waitFor()
    await assertLocatorInnerText(page.locator('article', { hasText: 'origin-skill' }), /广场获取 · Bob · v1\.1\.0/)
    assert.doesNotMatch(await page.locator('article', { hasText: 'copy-skill' }).innerText(), /源自获取/)
  } finally { await browser.close() }
})

caseTest('local page paints before target resolution and enriches the status table when it lands', { category: 'unit', reason: 'The local mount must render the resource list without waiting for agent-management target probing (adapter probes can take tens of seconds): rows paint immediately with sync disabled while cancellation remains available through its independent backend plan, then resolved names and sync become available.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')return new Promise(resolve=>{window.resolveTargets=()=>resolve({targets})});
throw new Error('unexpected '+body.action);`, statusPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByText('正在核对本机安装…').waitFor()
    await assertLocatorCount(page.locator('.arc-apps .arc-status.ok'), 0)
    await page.locator('.arc-apps .arc-status.loading', { hasText: '正在核对安装' }).waitFor()
    const pendingUnapply = page.getByRole('button', { name: '取消应用', exact: true }).first()
    assert.equal(await pendingUnapply.isDisabled(), false)
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).isDisabled(), true)
    assert.equal(await page.getByText('正在解析…', { exact: true }).count(), 2, '解析期间不把内部地址当作目标名称')
    await page.locator('.arc-apps tbody tr td:first-child').first().hover()
    assert.equal(await page.getByRole('tooltip').count(), 0, '解析过程中不弹出内部地址')
    await page.evaluate(() => (window as unknown as { resolveTargets: () => void }).resolveTargets!())
    await page.getByText('iCode · 构建', { exact: true }).waitFor()
    await page.getByText('Pi · 评审', { exact: true }).waitFor()
    assert.equal(await page.getByText('正在核对本机安装…').count(), 0)
    await page.locator('.arc-apps .arc-status.ok', { hasText: '最新' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '取消应用', exact: true }).first().isDisabled(), false)
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).isDisabled(), false)
  } finally { await browser.close() }
})

caseTest('target resolution failure keeps the list visible with an explicit failure note', { category: 'unit', reason: 'A failing apply-targets call must not blank the page: the first-phase paint stays, the table shows the explicit failure reason, sync stays disabled, and cancellation can independently obtain its authoritative backend plan.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
${statusLocalList}
if(body.action==='local.apply-targets')throw new Error('目标实例探测超时');
throw new Error('unexpected '+body.action);`, statusPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0, '后台核验失败在对应卡片展示，不逐条弹窗打断列表')
    await page.getByText('目标实例解析失败：目标实例探测超时（重新进入本页可重试）').waitFor()
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).isDisabled(), true)
    assert.equal(await page.getByRole('button', { name: '取消应用', exact: true }).first().isDisabled(), false)
  } finally { await browser.close() }
})


caseTest('resource removal stops after a partial cancellation failure and retains the resource card', { category: 'unit', reason: 'A multi-target cascade removal runs inside Owner: completed cancellations stay completed, but any later failure must prevent resource deletion and expose the known native effects and partial progress.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
let completed=0;
const plans=['first','second'].map((target)=>({resourceId:skillResource.id,resourceName:skillResource.name,category:'skill',target,targetName:target,nativeId:'opaque-'+target,revision:skillResource.revision,key:'plan-'+target,policy:{kind:'remove-role',role:'Code'}}));
if(body.action==='local.list')return {catalog:{resources:[skillResource],applications:plans.slice(completed).map(plan=>({resourceId:plan.resourceId,target:plan.target,category:'skill',nativeId:plan.nativeId,appliedRevision:skillResource.revision})),revision:completed?'r2':skillResource.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.remove-plan')return {resourceId:skillResource.id,resourceName:skillResource.name,resourceRevision:skillResource.revision,revision:skillResource.revision,operation:'remove',hasRecoverableSource:true,applications:plans};
if(body.action==='local.remove-cascade'){
 completed=1;
 return {
  removed:false,
  state:'partial-failure',
  unapplied:[{target:'first',nativeId:'opaque-first',effects:[{kind:'role-path',role:'Code',state:'removed'},{kind:'installation',state:'retained',reason:'other-references'}]}],
  remaining:[{target:'second',nativeId:'opaque-second',expectedPlanKey:'plan-second'}],
  currentRevision:'r2',
  stage:'unapply',
  error:'引用检查失败',
  failed:{target:'second',nativeId:'opaque-second',result:{status:'failed',message:'引用检查失败',effects:[{kind:'role-path',role:'Code',state:'removed'},{kind:'installation',state:'unknown'}],binding:'retained'}}
 };
}
if(body.action==='local.remove')throw new Error('must not remove');
throw new Error('unexpected '+body.action);`, statusPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByRole('button', { name: '移除资源', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click()
    await page.getByRole('dialog').getByText(/引用检查失败/).waitFor()
    await page.getByRole('dialog').getByText(/已取消 Code 的目录引用/).waitFor()
    await page.getByRole('dialog').getByText(/已取消 1 个应用，本机资源尚未移除/).waitFor()
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string; body: Record<string, unknown> }>)
    assert.equal(calls.some(call => call.action === 'local.remove'), false)
    const cascades = calls.filter(call => call.action === 'local.remove-cascade')
    assert.equal(cascades.length, 1)
    assert.deepEqual(cascades[0]!.body.applications, [
      { target: 'first', nativeId: 'opaque-first', expectedPlanKey: 'plan-first' },
      { target: 'second', nativeId: 'opaque-second', expectedPlanKey: 'plan-second' },
    ])
  } finally { await browser.close() }
})

caseTest('cascade removal UI re-enters local.remove-cascade after unreachable confirmation and completes', { category: 'unit', reason: 'When Owner returns unapply-blocked for an unreachable target during cascade removal, the UI must prompt the user and re-enter local.remove-cascade with allowUnreachable and the updated revision/plan key.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `
let cascadeStep=0;
const plans=[{resourceId:skillResource.id,resourceName:skillResource.name,category:'skill',target:'t1',targetName:'iCode',nativeId:'opaque-1',revision:skillResource.revision,key:'plan-1',policy:{kind:'remove-role',role:'Code'}}];
if(body.action==='local.list')return {catalog:{resources:cascadeStep>=2?[]:[skillResource],applications:cascadeStep>=2?[]:[{resourceId:skillResource.id,target:'t1',category:'skill',nativeId:'opaque-1',appliedRevision:skillResource.revision}],revision:cascadeStep>=2?'r3':skillResource.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.remove-plan')return {resourceId:skillResource.id,resourceName:skillResource.name,resourceRevision:skillResource.revision,revision:skillResource.revision,operation:'remove',hasRecoverableSource:true,applications:plans};
if(body.action==='local.remove-cascade'){
 cascadeStep++;
 if(cascadeStep===1){
  return {
   removed:false,
   state:'unapply-blocked',
   unapplied:[],
   remaining:body.applications,
   currentRevision:skillResource.revision,
   blocked:{target:'t1',nativeId:'opaque-1',result:{status:'confirmation-required',reason:'unreachable',plan:{...plans[0],revision:'r2',key:'plan-rescue',policy:{kind:'record-only',reason:'unreachable'},unreachable:{reason:'instance-missing',message:'目标实例已卸载'}},effects:[],binding:'retained'}}
  };
 }
 return {removed:true,state:'removed',unapplied:[{target:'t1',nativeId:'opaque-1',effects:[{kind:'entry',state:'untouched'}],rescued:true}],currentRevision:'r3',catalog:{resources:[],applications:[],revision:'r3'}};
}
throw new Error('unexpected '+body.action);`, statusPrelude)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'pending-skill' }).waitFor()
    await page.getByRole('button', { name: '移除资源', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click()
    const rescueDialog = page.getByRole('dialog')
    await rescueDialog.getByText('目标不可达').waitFor()
    await rescueDialog.getByRole('button', { name: '确认', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.filter((call: any) => call.action === 'local.remove-cascade').length === 2)
    const cascades = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.remove-cascade').map((call: any) => call.body))
    assert.equal(cascades[1].expectedRevision, 'r2')
    assert.deepEqual(cascades[1].applications, [{ target: 't1', nativeId: 'opaque-1', expectedPlanKey: 'plan-rescue', allowUnreachable: true }])
  } finally { await browser.close() }
})

caseTest('unapply and removal confirmations expire with their original page and account', { category: 'unit', reason: 'Obsolete confirmations must close and never authorize a new native cancellation or resource removal after account changes or page teardown.' }, async () => {
  const browser = await launchTestBrowser()
  try {
    for (const operation of ['unapply', 'remove', 'unshare'] as const) {
      const source = operation === 'unshare' ? { ...pendingSkill, provenance: { target: '["chrys","ins-1"]', nativeId: 'source' } } : pendingSkill
      const built = await compilePageUi('agent-resource-local', `
const model=${JSON.stringify(source)};
if(body.action==='local.list')return {catalog:{resources:[model],applications:${operation === 'unapply' ? 'applications' : '[]'},revision:model.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets};
if(body.action==='local.unapply-plan')return {resourceId:body.localId,resourceName:model.name,category:'skill',target:body.target,targetName:'iCode',nativeId:body.nativeId,revision:body.expectedRevision,key:'backend-plan',policy:{kind:'remove-role',role:'build'}};
if(body.action==='local.remove-plan')return {resourceId:model.id,resourceName:model.name,resourceRevision:model.revision,revision:model.revision,operation:'${operation === 'unshare' ? 'unshare' : 'remove'}',hasRecoverableSource:true,applications:[]};
throw new Error('unexpected '+body.action);`, statusPrelude)
      for (const invalidation of ['identity', 'page'] as const) {
        const page = await browser.newPage()
        await page.setContent('<main id="root"></main>')
        await page.addScriptTag({ content: built.outputFiles![0].text })
        await page.getByRole('heading', { name: 'pending-skill', exact: true }).waitFor()
        await page.getByRole('button', { name: operation === 'unapply' ? '取消应用' : operation === 'unshare' ? '移除资源' : '移除资源', exact: true }).first().click()
        const dialog = page.getByRole('dialog')
        await dialog.waitFor()
        await page.evaluate(kind => {
          const w = window as any
          w.obsoleteConfirmation = [...document.querySelectorAll('[role="dialog"] button')].find(button => ['确认', '移除'].includes(button.textContent ?? ''))
          if (kind === 'page') w.pageLifetime.abort()
          else w.setResourceIdentity({ revision: 2, status: 'ready', value: { identity: { contractVersion: 1, subject: 'user-b', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, identityRevision: 'user-b' } })
        }, invalidation)
        await dialog.waitFor({ state: 'detached' })
        await page.evaluate(() => (window as any).obsoleteConfirmation.click())
        const writes = await page.evaluate(() => (window as any).calls.filter((call: any) => ['local.unapply', 'local.remove'].includes(call.action)))
        assert.equal(writes.length, 0, `${operation}/${invalidation} must not submit a stale write`)
        await page.close()
      }
    }
  } finally { await browser.close() }
})

caseTest('a partial standalone copy refreshes the saved card and never reports total failure or replays the copy', { category: 'unit', reason: 'The backend partial result confirms a saved resource. The UI must retain that fact, refresh the library, and distinguish sidecar or refresh failures from a failed copy.' }, async () => {
  const browser = await launchTestBrowser()
  try {
    for (const refreshFails of [false, true]) {
      const built = await compilePageUi('agent-resource-local', `
if(body.action==='local.list'){
 if(window.__copies&&${refreshFails})throw new Error('列表刷新失败');
 return {catalog:{resources:[skillResource,...(window.__copies||[])],applications:[],revision:skillResource.revision},acquired:[],derived:[],subscriptions:[],missing:[],applied:[]};
}
if(body.action==='catalog.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
${copySkillFiles}
if(body.action==='local.copy'){const resource={...skillResource,id:'local-2',name:body.name};window.__copies=[resource];return {state:'partial',resource,catalog:{resources:[skillResource,resource]},warnings:['副本已保存，附属记录失败']};}
throw new Error('unexpected '+body.action);`, statusPrelude)
      const page = await browser.newPage()
      await page.setContent('<main id="root"></main>')
      await page.addScriptTag({ content: built.outputFiles![0].text })
      await page.getByRole('button', { name: '另存本地副本', exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: '确定', exact: true }).click()
      await page.getByRole('heading', { name: refreshFails ? '操作已完成，刷新失败' : '部分完成', exact: true }).waitFor()
      await page.getByText(/副本已保存，附属记录失败/).waitFor()
      assert.equal(await page.getByRole('heading', { name: '操作失败', exact: true }).count(), 0)
      if (!refreshFails) await page.getByRole('heading', { name: 'pending-skill-local', exact: true }).waitFor()
      const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string }>)
      assert.equal(calls.filter(call => call.action === 'local.copy').length, 1)
      assert.equal(calls.filter(call => call.action === 'local.page').length, 2)
      assert.equal(calls.some(call => call.action === 'version.publish'), false)
      await page.close()
    }
  } finally { await browser.close() }
})


for (const operation of ['apply', 'sync'] as const) for (const choice of ['copy', 'overwrite', 'cancel', 'partial', 'target-cancel'] as const) caseTest(`changed library recovery dialog ${operation} ${choice}`, { category: 'unit', reason: 'A real browser checks the same-dialog copy name, valid-edit three-way choices, apply/sync continuation, copy receipt failure and target-cancel messaging. File-backed acquisition cases separately prove persistence and content integrity.' }, async () => {
  const id = subscriptionFixture.publicationId, nativeId = 'shared-skill-fixture'
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
const resource={id:'local-1',revision:window.restored?'${revB}':'${revA}',category:'skill',name:'edited-skill',toolType:null,payload:{kind:'skill',directory:'C:/fixture/edited-skill',content:'unused UI fixture'}};
const link={resourceId:resource.id,target:'user-shared-skills',category:'skill',nativeId:'${nativeId}',appliedRevision:'old-install'};
if(body.action==='local.list')return {catalog:{resources:[resource],applications:${operation === 'sync' ? '[link]' : '[]'},revision:resource.revision},acquired:[{publicationId:'${id}',localId:resource.id,localRevision:resource.revision,version:'1.0.0',sha256:'${revB}',acquiredAt:'2026-01-01'}],published:[],subscriptions:[],derived:[],missing:[],applied:[],contentChecks:{'local-1':{changed:!window.restored,canCopy:true}}};
if(body.action==='local.apply-targets')return {contractVersion:2,catalogRevision:resource.revision,resourceRevision:resource.revision,eligibility:{allowed:true},relations:${operation === 'sync' ? "[{...link,key:JSON.stringify([link.resourceId,link.target,link.category,link.nativeId]),state:'outdated',label:'本机',rowId:'shared'}]" : '[]'},targets:[{owner:{adapterId:'user-shared-skills',instanceId:'user-shared-skills',environment:'local'},target:'user-shared-skills',name:'本机',requiresCredentials:[],requiresParameters:[],rows:[{rowId:'shared',label:'本机',action:'${operation}',relationState:'${operation === 'sync' ? 'outdated' : 'unapplied'}',${operation === 'sync' ? "expectedNativeId:'"+nativeId+"'," : ''}applicationKeys:[],requiresCredentials:[],requiresParameters:[]}]}]};
if(body.action==='catalog.list')return [];
if(body.action==='resource.obtain'){
 if(!body.conflictResolution)return {state:'conflict',conflicts:[{id:'${id}',name:resource.name,category:'skill',localId:resource.id,version:'1.0.0',nextVersion:'1.0.0',canCopy:true}]};
 if(${choice === 'partial'})return {contractVersion:1,guard:'acquisition-v1',state:'partial',message:'副本已保存，回执尚未完成',written:[],warnings:[],copies:[{id:'backup',name:'edited-copy'}]};
 window.restored=true;return {state:'ok',localId:resource.id,acquired:[{id:'${id}',version:'1.0.0'}],copies:body.conflictResolution.choice==='copy'?[{id:'backup',name:body.conflictResolution.names['${id}']}]:[]};
}
if(body.action==='local.apply'){if(${choice === 'target-cancel'}&&!body.confirmedOverwrite)return {overwrite:true,nativeId:'${nativeId}',targetKey:'d'.repeat(64)};window.applied=true;return {appliedRevision:'applied',nativeId:'${nativeId}',target:'user-shared-skills'};}
if(body.action==='local.applied-record')return {};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: operation === 'apply' ? '应用到本机' : '同步', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Teams 中的资源有改动' }).waitFor()
    await assertLocatorInnerText(dialog, operation === 'apply' ? /继续应用前需先恢复为 v1\.0\.0/ : /继续同步前需先恢复为 v1\.0\.0/)
    const input = dialog.getByRole('textbox', { name: 'edited-skill 副本名称' })
    await input.fill('Invalid Name')
    assert.equal(await dialog.getByRole('button', { name: '另存一份再恢复' }).isDisabled(), true)
    assert.equal(await dialog.getByRole('button', { name: '放弃改动，恢复原版' }).isEnabled(), true)
    await input.fill('edited-skill')
    await dialog.getByText('已有同名资源，将保留两份独立资源。').waitFor()
    await input.fill('edited-copy')
    await dialog.getByRole('button', { name: choice === 'cancel' ? '取消' : choice === 'copy' || choice === 'partial' ? '另存一份再恢复' : '放弃改动，恢复原版', exact: true }).click()
    if (choice === 'target-cancel') {
      await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.apply'))
      await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
      await page.getByRole('dialog').getByText(/已恢复到 Teams；尚未应用到共享目录。/).waitFor()
    } else if (choice === 'partial') await page.getByRole('dialog').getByText('副本已保存，回执尚未完成', { exact: false }).waitFor()
    else if (choice !== 'cancel') await page.waitForFunction(() => (window as any).applied === true)
    const calls = await page.evaluate(() => (window as any).calls as Array<{action:string;body:any}>)
    const writes = calls.filter(call => call.action === 'resource.obtain' && call.body.conflictResolution)
    assert.equal(writes.length, choice === 'cancel' ? 0 : 1)
    const installations = calls.filter(call => call.action === 'local.apply')
    assert.equal(installations.length, choice === 'cancel' || choice === 'partial' ? 0 : 1)
    if (choice === 'copy') assert.equal(writes[0].body.conflictResolution.names[id], 'edited-copy')
    if (operation === 'sync' && installations.length) assert.equal(installations[0].body.expectedNativeId, nativeId)
    if (installations.length) assert.deepEqual(installations[0].body.applicationRecord, { target: 'user-shared-skills', version: '1.0.0' })
    assert.equal(calls.some(call => call.action === 'local.applied-record'), false, 'the resource owner records the application once; the UI must not repeat it')
  } finally { await browser.close() }
})

caseTest('resource owner applies and records one version while preserving conflicts and partial success', {
  category: 'unit', reason: 'Exercises the real resource owner and local receipt store: stale plans fail before native writes, conflicts never record, and receipt corruption cannot erase an applied native fact.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-apply-owner-'))
  try {
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', bundle = skill('owner-apply', 'v1')
    const { service, callPlugin } = await recordingClient(root, [publication(id, 'owner-apply', [{ bundle, version: '1.0.0' }])], new Map([[`${id}@1.0.0`, bundle]]))
    await service.call({ action: 'resource.obtain', id, version: '1.0.0' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), inventory = await localResourceLibrary(data).readInventory()
    const resource = inventory.catalog.resources[0]!, owner = { adapterId: 'chrys', instanceId: 'one', environment: 'local' as const }, target = JSON.stringify(['chrys', 'one'])
    const store = configurationResourceStore(data)
    const command = () => store.read().then(catalog => ({ action: 'local.apply', localId: resource.id, category: resource.category, owner, credentials: {}, parameters: {}, expectedRevision: catalog.revision!, applicationRecord: { target, version: '1.0.0' } }))
    let writes = 0, conflict = true, receiptTarget = target
    const nativeFile = join(root, 'native-application')
    const peer = async (plugin: string, input: unknown): Promise<unknown> => {
      if (plugin !== 'agent-management') return callPlugin(plugin, input)
      const request = input as { action: string; expectedRevision?: string; expectedTarget?: string; owner?: unknown }
      if (request.action === 'apply.targets') throw new Error('full adapter enumeration must not run during apply')
      const currentCatalog = await store.read()
      assert.equal(request.action, 'resource.apply'); assert.equal(request.expectedRevision, currentCatalog.revision); assert.deepEqual(request.owner, owner)
      if (request.expectedTarget !== target) throw new Error('应用目标已变化，请重新读取后应用')
      if (conflict) return { overwrite: true, nativeId: 'skill/owner-apply' }
      writes++; await writeFile(nativeFile, 'applied')
      const bound = await store.bind({ resourceId: resource.id, target, category: resource.category, nativeId: 'skill/owner-apply', appliedRevision: resource.revision, created: true }, currentCatalog.revision!)
      return { nativeId: 'skill/owner-apply', appliedRevision: bound.revision!, target: receiptTarget }
    }
    const initialCommand = await command()
    await assert.rejects(service.call({ ...initialCommand, applicationRecord: { target, version: '2.0.0' } }, peer), /版本或目录已变化/)
    await assert.rejects(service.call({ ...initialCommand, applicationRecord: { target: 'other-instance', version: '1.0.0' } }, peer), /目标已变化/)
    await assert.rejects(service.call({ ...initialCommand, applicationRecord: { target, version: '' } }, peer), /无效应用版本登记/)
    assert.equal(writes, 0)
    assert.deepEqual(await service.call(initialCommand, peer), { overwrite: true, nativeId: 'skill/owner-apply' })
    await assert.rejects(readFile(join(data, 'applied.json')), { code: 'ENOENT' })
    conflict = false
    const applied = await service.call(await command(), peer)
    const boundRevision = (await store.read()).revision!
    assert.deepEqual(applied, { nativeId: 'skill/owner-apply', appliedRevision: boundRevision, target, applicationRecord: { status: 'recorded' } })
    assert.equal(writes, 1)
    assert.deepEqual(JSON.parse(await readFile(join(data, 'applied.json'), 'utf8')), [{ localId: resource.id, target, version: '1.0.0', nativeId: 'skill/owner-apply', appliedRevision: boundRevision }])
    const savedRecord = await readFile(join(data, 'applied.json'), 'utf8')
    receiptTarget = 'incorrect-owner-receipt'
    const mismatched = await service.call(await command(), peer)
    assert.equal(mismatched.applicationRecord.status, 'failed')
    assert.match(mismatched.applicationRecord.message, /返回目标与版本登记请求不一致/)
    assert.equal(await readFile(join(data, 'applied.json'), 'utf8'), savedRecord)
    receiptTarget = target
    await writeFile(join(data, 'applied.json'), '[{}]')
    const partial = await service.call(await command(), peer)
    const partialRevision = (await store.read()).revision!
    assert.equal(writes, 3); assert.equal(await readFile(nativeFile, 'utf8'), 'applied')
    assert.equal(partial.appliedRevision, partialRevision); assert.equal(partial.applicationRecord.status, 'failed')
    assert.match(partial.applicationRecord.message, /应用版本记录损坏/)
    assert.equal(await readFile(join(data, 'applied.json'), 'utf8'), '[{}]')
    const listed = await service.call({ action: 'agent-resources-cli.local-list', values: {} })
    assert.equal(listed.status, 'unknown', 'the CLI must not turn corrupt owner state into an empty inventory')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('agent-resources CLI exercises local CRUD, apply/unapply, publications and secret market login against real Owner', {
  category: 'unit',
  reason: 'Verifies end-to-end CLI read/write commands, CAS revision conflicts, overwrite confirmation, partial apply receipts, two-phase unapply, publication governance and secret password-env enforcement without plaintext passwords in argv.',
}, async () => {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  const { ownerCliContributions } = await import('../../../domain/agent-resources/src/client/cli.js')
  const { checkedCliContributions, checkedPluginCliResult } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { CliRegistry } = await import('../../../../framework/shared/cli/cli-registry.js')
  assert.equal(checkedCliContributions(ownerCliContributions).length, ownerCliContributions.length)

  const loginContribution = ownerCliContributions.find(c => c.id === 'write-market-login')!
  assert.equal(loginContribution.definition.options?.find(o => o.name === 'password')?.secret, true)
  const registry = new CliRegistry()
  let receivedLogin: Record<string, unknown> | undefined
  registry.register({ definition: loginContribution.definition, async execute(values) { receivedLogin = values; return { exitCode: 0, value: values } } })
  await assert.rejects(registry.run(['resources', 'market', 'login', '--kind', 'skill', '--account', 'alice', '--password', 'plaintext', '--operation-id', 'op-1'], 'teams'), /secret option.*--password-env/)
  process.env.TEST_MARKET_CLI_SECRET = 's3cr3t-value'
  try {
    const run = await registry.run(['resources', 'market', 'login', '--kind', 'skill', '--account', 'alice', '--password-env', 'TEST_MARKET_CLI_SECRET', '--operation-id', 'op-1'], 'teams')
    assert.equal(run.exitCode, 0)
    assert.equal(receivedLogin?.password, 's3cr3t-value')
  } finally { delete process.env.TEST_MARKET_CLI_SECRET }

  const root = await mkdtemp(join(tmpdir(), 'teams-resources-cli-owner-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const data = join(root, 'agent-resources', 'data')
    let service!: { call(input: unknown, peer?: (id: string, body: any) => Promise<unknown>): Promise<any> }
    await agentResources({ effect() {}, provide(_id: string, value: any) { service = value } } as unknown as Context, { dataDir: data })

    let overwrite = true
    let failAppliedRecord = false
    let pubStatus = 'published'
    let pubRevision = `v1:${'a'.repeat(64)}`
    let unapplyPlanKey = 'plan-key-1'
    const owner = { adapterId: 'chrys', instanceId: '/opt/icode', environment: 'local' as const }
    const targetKey = JSON.stringify([owner.adapterId, owner.instanceId])
    const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'b'.repeat(64)}` }
    const pubId = '11111111-1111-4111-8111-111111111111'

    const peer = async (plugin: string, body: any): Promise<any> => {
      if (plugin === 'account-access') {
        if (body.action === 'request-identity') return identity
        if (body.action === 'invoke-bound') {
          const cmd = body.input
          if (cmd.action === 'publication.list') return { contractVersion: 1, guard: 'management-revision-v1', owners: [], cards: [{ publication: { id: pubId, name: 'm1', category: 'model', status: pubStatus }, managementRevision: pubRevision }] }
          if (cmd.action === 'publication.publish-options') return { publications: [], owners: [{ owner: { kind: 'personal', subject: 'alice' }, label: '个人发布', visibilities: [{ kind: 'private' }, { kind: 'public' }] }], groups: [] }
          if (cmd.action === 'resource.withdraw') {
            if (cmd.expectedManagementRevision !== pubRevision) throw Object.assign(new Error('发布信息已变化，请重新核对'), { status: 409 })
            pubStatus = 'withdrawn'; pubRevision = `v1:${'c'.repeat(64)}`
            return { id: pubId, status: pubStatus }
          }
          if (cmd.action === 'resource.relist') {
            if (cmd.expectedManagementRevision !== pubRevision) throw Object.assign(new Error('发布信息已变化，请重新核对'), { status: 409 })
            pubStatus = 'published'; pubRevision = `v1:${'d'.repeat(64)}`
            return { id: pubId, status: pubStatus }
          }
          if (cmd.action === 'resource.ownership') {
            throw Object.assign(new Error('没有目标归属的维护权限'), { status: 403 })
          }
        }
      }
      if (plugin === 'agent-management') {
        if (body.action === 'resource.apply') {
          if (body.expectedRevision === 'stale') throw Object.assign(new Error('资源目录已变化，请重新读取'), { status: 409 })
          if (overwrite && body.confirmedOverwrite !== true) return { overwrite: true, nativeId: 'model/demo' }
          if (failAppliedRecord) await writeFile(join(data, 'applied.json'), '[{}]')
          const store = configurationResourceStore(data)
          const current = await store.read()
          const targetResource = current.resources.find(item => item.id === body.resourceId)
          if (targetResource && current.revision) {
            const bound = await store.bind({ resourceId: targetResource.id, target: targetKey, category: targetResource.category, nativeId: 'model/demo', appliedRevision: targetResource.revision, created: true }, current.revision)
            return { nativeId: 'model/demo', appliedRevision: bound.revision!, target: targetKey }
          }
          return { nativeId: 'model/demo', appliedRevision: 'applied-rev-1', target: targetKey }
        }
        if (body.action === 'resource.unapply.plan') {
          return { resourceId: body.resourceId, resourceName: 'demo', category: 'model', target: body.target, targetName: 'iCode', nativeId: body.nativeId, revision: body.expectedRevision, key: unapplyPlanKey, policy: { kind: 'remove-entry' } }
        }
        if (body.action === 'resource.unapply') {
          if (body.expectedPlanKey && body.expectedPlanKey !== unapplyPlanKey) return { status: 'plan-changed', plan: { key: unapplyPlanKey }, effects: [], binding: 'retained' }
          return { status: 'completed', effects: [{ kind: 'entry', state: 'removed' }], binding: 'removed', revision: 'post-unapply-rev', resources: [], applications: [] }
        }
        if (body.action === 'resource.unbind') return { revision: 'post-unbind-rev', resources: [], applications: [] }
      }
      if (plugin === 'skill-market') {
        if (body.action === 'market.login') return { authenticated: true, account: body.account }
        if (body.action === 'market.list') return { state: 'ok', items: [], page: body.page, pageSize: body.pageSize, total: 0 }
      }
      throw new Error(`unexpected peer call: ${plugin} ${JSON.stringify(body)}`)
    }
    const cli = async (id: string, values: Record<string, unknown>) => checkedPluginCliResult(await service.call({ action: `agent-resources-cli.${id}`, values }, peer))

    const marketDefault = await cli('market-list', { kind: 'skill' })
    assert.equal(marketDefault.status, 'ok')
    assert.equal((marketDefault.value as { page: number; pageSize: number }).page, 1)
    assert.equal((marketDefault.value as { page: number; pageSize: number }).pageSize, 20)
    const loginOk = await cli('market-login', { kind: 'skill', account: 'alice', password: 'secret', 'operation-id': 'login-1' })
    assert.equal(loginOk.status, 'ok')

    const created = await cli('local-create-model', { input: JSON.stringify({ name: 'cli-model', provider: 'openai', modelId: 'gpt-4o' }), 'operation-id': 'cm-1' })
    assert.equal(created.status, 'ok')
    const model = created.value as { id: string; revision: string }
    const updated = await cli('local-update-model', { resource: model.id, input: JSON.stringify({ name: 'cli-model', provider: 'openai', modelId: 'gpt-4.1' }), 'operation-id': 'um-1' })
    assert.equal(updated.status, 'ok')
    const copied = await cli('local-copy', { resource: model.id, name: 'cli-model-copy', 'operation-id': 'cp-1' })
    assert.equal(copied.status, 'ok')
    const copyRes = (copied.value as { resource: { id: string; revision: string }; catalog: { revision: string } })

    const staleApply = await cli('apply', { resource: model.id, 'expected-revision': 'stale', target: JSON.stringify({ owner, category: 'model' }), 'operation-id': 'ap-stale' })
    assert.equal(staleApply.status, 'rejected'); assert.equal(staleApply.status === 'rejected' && staleApply.error.code, 'revision-conflict')
    const overwritePrompt = await cli('apply', { resource: model.id, 'expected-revision': copyRes.catalog.revision, target: JSON.stringify({ owner, category: 'model' }), 'operation-id': 'ap-1' })
    assert.equal(overwritePrompt.status, 'ok'); assert.equal((overwritePrompt.value as { overwrite?: boolean }).overwrite, true)
    const confirmedApply = await cli('apply', { resource: model.id, 'expected-revision': copyRes.catalog.revision, target: JSON.stringify({ owner, category: 'model' }), 'confirm-overwrite': true, 'operation-id': 'ap-2' })
    assert.equal(confirmedApply.status, 'ok'); assert.equal((confirmedApply.value as { nativeId: string }).nativeId, 'model/demo')

    const plan = await cli('unapply-plan', { resource: model.id, target: targetKey, 'native-id': 'model/demo', 'expected-revision': copyRes.catalog.revision })
    assert.equal(plan.status, 'ok'); assert.equal((plan.value as { key: string }).key, unapplyPlanKey)
    const driftedUnapply = await cli('unapply', { resource: model.id, target: targetKey, 'native-id': 'model/demo', 'expected-revision': copyRes.catalog.revision, 'expected-plan-key': 'wrong-key', 'operation-id': 'un-1' })
    assert.equal(driftedUnapply.status, 'ok'); assert.equal((driftedUnapply.value as { status: string }).status, 'plan-changed')
    const completedUnapply = await cli('unapply', { resource: model.id, target: targetKey, 'native-id': 'model/demo', 'expected-revision': copyRes.catalog.revision, 'expected-plan-key': unapplyPlanKey, 'operation-id': 'un-2' })
    assert.equal(completedUnapply.status, 'ok'); assert.equal((completedUnapply.value as { status: string }).status, 'completed')

    const rmPlan = await cli('remove-plan', { resource: copyRes.resource.id })
    assert.equal(rmPlan.status, 'ok')
    const staleRm = await cli('remove', { resource: copyRes.resource.id, 'expected-revision': 'stale', 'expected-resource-revision': copyRes.resource.revision, 'account-cleanup': 'skip', 'skip-reason': 'local only', 'operation-id': 'rm-stale' })
    assert.equal(staleRm.status, 'rejected'); assert.equal(staleRm.status === 'rejected' && staleRm.error.code, 'revision-conflict')
    const removedCopy = await cli('remove', { resource: copyRes.resource.id, 'expected-revision': (rmPlan.value as { revision: string }).revision, 'expected-resource-revision': copyRes.resource.revision, 'account-cleanup': 'skip', 'skip-reason': 'local only', 'operation-id': 'rm-1' })
    assert.equal(removedCopy.status, 'ok')

    const bareForce = await cli('obtain', { resource: pubId, version: '1.0.0', input: JSON.stringify({ force: true }), 'operation-id': 'ob-force' })
    assert.equal(bareForce.status, 'rejected'); assert.equal(bareForce.status === 'rejected' && bareForce.error.code, 'invalid-input')

    const pubs = await cli('publications-list', {})
    assert.equal(pubs.status, 'ok')
    const staleWithdraw = await cli('publications-withdraw', { resource: pubId, 'expected-revision': `v1:${'0'.repeat(64)}`, 'operation-id': 'wd-stale' })
    assert.equal(staleWithdraw.status, 'rejected'); assert.equal(staleWithdraw.status === 'rejected' && staleWithdraw.error.code, 'revision-conflict')
    const withdrawn = await cli('publications-withdraw', { resource: pubId, 'expected-revision': pubRevision, 'operation-id': 'wd-1' })
    assert.equal(withdrawn.status, 'ok'); assert.equal((withdrawn.value as { status: string }).status, 'withdrawn')
    const relisted = await cli('publications-relist', { resource: pubId, 'expected-revision': pubRevision, 'operation-id': 'rl-1' })
    assert.equal(relisted.status, 'ok'); assert.equal((relisted.value as { status: string }).status, 'published')
    const deniedOwn = await cli('publications-ownership', { resource: pubId, 'owner-type': 'group', 'owner-id': '22222222-2222-4222-8222-222222222222', visibility: 'group', 'visibility-group-id': '22222222-2222-4222-8222-222222222222', 'expected-revision': pubRevision, 'operation-id': 'own-1' })
    assert.equal(deniedOwn.status, 'rejected'); assert.equal(deniedOwn.status === 'rejected' && deniedOwn.error.code, 'permission-denied')

    overwrite = false
    failAppliedRecord = true
    const latestList = await cli('local-list', {})
    assert.equal(latestList.status, 'ok')
    const latestRev = (latestList.status === 'ok' ? latestList.value as { catalog: { revision: string } } : { catalog: { revision: '' } }).catalog.revision
    await writeFile(join(data, 'published.json'), JSON.stringify([{ publicationId: pubId, version: '1.0.0', localId: model.id, localRevision: (updated.value as { revision: string }).revision, sha256: 'a'.repeat(64), publishedAt: '2026-01-01T00:00:00.000Z' }]))
    const partialApply = await cli('apply', { resource: model.id, 'expected-revision': latestRev, target: JSON.stringify({ owner, category: 'model', applicationRecord: { target: targetKey, version: '1.0.0' } }), 'operation-id': 'ap-partial' })
    assert.equal(partialApply.status, 'ok')
    assert.equal((partialApply.value as { nativeId: string; applicationRecord: { status: string } }).nativeId, 'model/demo')
    assert.equal((partialApply.value as { applicationRecord: { status: string } }).applicationRecord.status, 'failed')

    failAppliedRecord = false
    await writeFile(join(data, 'applied.json'), '[]')
    const retryRev = (partialApply.value as { appliedRevision: string }).appliedRevision
    const retryPartial = await cli('apply', { resource: model.id, 'expected-revision': retryRev, target: JSON.stringify({ owner, category: 'model', applicationRecord: { target: targetKey, version: '1.0.0' } }), 'operation-id': 'ap-partial' })
    assert.equal(retryPartial.status, 'ok')
    assert.equal((retryPartial.value as { applicationRecord: { status: string } }).applicationRecord.status, 'recorded')

    const replayLogin = await cli('market-login', { kind: 'skill', account: 'alice', password: 'secret', 'operation-id': 'login-1' })
    assert.deepEqual(replayLogin, loginOk)
    const conflictLogin = await cli('market-login', { kind: 'skill', account: 'bob', password: 'secret', 'operation-id': 'login-1' })
    assert.equal(conflictLogin.status, 'rejected')
    assert.equal(conflictLogin.status === 'rejected' && conflictLogin.error.code, 'revision-conflict')
    const crossActionConflict = await cli('local-copy', { resource: model.id, name: 'conflict-copy', 'operation-id': 'login-1' })
    assert.equal(crossActionConflict.status, 'rejected')
    assert.equal(crossActionConflict.status === 'rejected' && crossActionConflict.error.code, 'revision-conflict')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('local.remove-cascade chains unapply updates, surfaces partial progress and enforces operation-id cache rules', {
  category: 'unit',
  reason: 'Exercises real agentResources Owner local.remove-cascade and CLI remove-cascade across multi-target chaining, interactive unapply-blocked, partial failure after progress, warnings preservation, and SHA-256 operation-id idempotency without caching partial/blocked states or raw secrets.',
}, async () => {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  const { executeOwnerCli, createCliOperationCache } = await import('../../../domain/agent-resources/src/client/cli.js')
  const { checkedPluginCliResult } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const root = await mkdtemp(join(tmpdir(), 'ra-remove-cascade-'))
  try {
    const data = join(root, 'agent-resources', 'data')
    let service!: { call(input: unknown, call?: (plugin: string, body: unknown) => Promise<unknown>): Promise<any> }
    const ctx = { effect() {}, provide(_id: string, value: unknown) { service = value as typeof service } } as unknown as Context
    await agentResources(ctx, { dataDir: data })
    const created = await service.call({ action: 'local.create-model', model: { name: 'cascade-model', provider: 'openai', modelId: 'gpt-4o' } }) as { id: string; revision: string }
    const targetA = JSON.stringify(['chrys', 'ins-1'])
    const targetB = JSON.stringify(['pi', 'pi'])
    const store = configurationResourceStore(data)
    let catalog = await store.read()
    catalog = await store.bind({ resourceId: created.id, target: targetA, category: 'model', nativeId: 'model/a', appliedRevision: created.revision }, catalog.revision!)
    catalog = await store.bind({ resourceId: created.id, target: targetB, category: 'model', nativeId: 'model/b', appliedRevision: created.revision }, catalog.revision!)
    await writeFile(join(data, 'acquired.json'), JSON.stringify([{ publicationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '1.0.0', localId: created.id, localRevision: created.revision, sha256: 'a'.repeat(64), acquiredAt: '2026-01-01T00:00:00.000Z' }]))

    const unapplyLog: Array<Record<string, unknown>> = []
    let blockSecond: 'plan-changed' | 'failed' | 'none' = 'plan-changed'
    const peer = async (plugin: string, body: any): Promise<any> => {
      if (plugin === 'account-access' && body.action === 'request-identity') {
        return { contractVersion: 1, subject: 'user-a', serviceBindingId: `sha256:${'a'.repeat(64)}` }
      }
      if (plugin === 'agent-management' && body.action === 'resource.unapply') {
        unapplyLog.push(body)
        if (body.target === targetB && blockSecond === 'plan-changed') {
          return {
            status: 'plan-changed',
            plan: { resourceId: created.id, resourceName: 'cascade-model', category: 'model', target: targetB, targetName: 'Pi', nativeId: 'model/b', revision: body.expectedRevision, key: 'plan-b-v2', policy: { kind: 'remove-entry' } },
            effects: [],
            binding: 'retained',
          }
        }
        if (body.target === targetB && blockSecond === 'failed') {
          return { status: 'failed', message: '目标写入失败', effects: [{ kind: 'entry', state: 'unknown' }], binding: 'retained' }
        }
        const updated = await store.unbind(body.target, 'model', body.nativeId, created.id, body.expectedRevision)
        return { status: 'completed', effects: [{ kind: 'entry', state: 'removed' }], binding: 'removed', ...updated }
      }
      throw new Error(`unexpected peer: ${plugin} ${JSON.stringify(body)}`)
    }
    const cli = async (id: string, values: Record<string, unknown>) => checkedPluginCliResult(await service.call({ action: `agent-resources-cli.${id}`, values }, peer))

    const blocked = await cli('remove-cascade', {
      resource: created.id,
      'expected-revision': catalog.revision!,
      'expected-resource-revision': created.revision,
      applications: JSON.stringify([
        { target: targetA, nativeId: 'model/a', expectedPlanKey: 'plan-a' },
        { target: targetB, nativeId: 'model/b', expectedPlanKey: 'plan-b' },
      ]),
      'account-cleanup': 'skip',
      'skip-reason': 'keep account history',
      'operation-id': 'cascade-op-1',
    })
    assert.equal(blocked.status, 'ok')
    const blockedValue = blocked.value as { removed: boolean; state: string; unapplied: unknown[]; remaining: Array<{ target: string }>; currentRevision: string; blocked: { result: { status: string } } }
    assert.equal(blockedValue.removed, false)
    assert.equal(blockedValue.state, 'unapply-blocked')
    assert.equal(blockedValue.unapplied.length, 1)
    assert.equal(blockedValue.remaining.length, 1)
    assert.equal(blockedValue.remaining[0]!.target, targetB)
    assert.equal(blockedValue.blocked.result.status, 'plan-changed')
    assert.equal(unapplyLog.length, 2)
    assert.equal(unapplyLog[1]!.expectedRevision, blockedValue.currentRevision, 'second unapply used revision from first unapply')

    blockSecond = 'failed'
    const partialFail = await cli('remove-cascade', {
      resource: created.id,
      'expected-revision': blockedValue.currentRevision,
      'expected-resource-revision': created.revision,
      applications: JSON.stringify([{ target: targetB, nativeId: 'model/b', expectedPlanKey: 'plan-b-v2' }]),
      'account-cleanup': 'skip',
      'skip-reason': 'keep account history',
      'operation-id': 'cascade-op-1',
    })
    assert.equal(partialFail.status, 'ok')
    assert.equal((partialFail.value as { removed: boolean; state: string }).removed, false)
    assert.equal((partialFail.value as { state: string }).state, 'partial-failure')

    blockSecond = 'none'
    const done = await cli('remove-cascade', {
      resource: created.id,
      'expected-revision': blockedValue.currentRevision,
      'expected-resource-revision': created.revision,
      applications: JSON.stringify([{ target: targetB, nativeId: 'model/b', expectedPlanKey: 'plan-b-v2' }]),
      'account-cleanup': 'skip',
      'skip-reason': 'keep account history',
      'operation-id': 'cascade-op-1',
    })
    assert.equal(done.status, 'ok')
    const doneValue = done.value as { removed: boolean; state: string; unapplied: unknown[]; warnings?: string[] }
    assert.equal(doneValue.removed, true)
    assert.equal(doneValue.state, 'removed')
    assert.equal(doneValue.unapplied.length, 1)
    assert.ok(doneValue.warnings?.some(w => w.includes('keep account history')))

    const callsBeforeReplay = unapplyLog.length
    const replayed = await cli('remove-cascade', {
      resource: created.id,
      'expected-revision': blockedValue.currentRevision,
      'expected-resource-revision': created.revision,
      applications: JSON.stringify([{ target: targetB, nativeId: 'model/b', expectedPlanKey: 'plan-b-v2' }]),
      'account-cleanup': 'skip',
      'skip-reason': 'keep account history',
      'operation-id': 'cascade-op-1',
    })
    assert.deepEqual(replayed, done)
    assert.equal(unapplyLog.length, callsBeforeReplay)

    const cache = createCliOperationCache()
    let forwardCount = 0
    const secretVal = 'super-secret-password-xyz'
    const loginRes = await executeOwnerCli({
      action: 'agent-resources-cli.market-login',
      values: { kind: 'skill', account: 'alice', password: secretVal, 'operation-id': 'sec-op' },
    }, async () => { forwardCount++; return { authenticated: true } }, cache)
    assert.equal(loginRes.status, 'ok')
    assert.equal(forwardCount, 1)
    const entry = cache.committed.get('sec-op')!
    assert.match(entry.fingerprint, /^[a-f0-9]{64}$/)
    assert.equal(JSON.stringify(entry).includes(secretVal), false, 'raw secret must never appear in operation cache')
    const conflictRes = await executeOwnerCli({
      action: 'agent-resources-cli.market-login',
      values: { kind: 'skill', account: 'alice', password: 'different-password', 'operation-id': 'sec-op' },
    }, async () => { forwardCount++; return { authenticated: true } }, cache)
    assert.equal(conflictRes.status, 'rejected')
    assert.equal(conflictRes.status === 'rejected' && conflictRes.error.code, 'revision-conflict')
    assert.equal(forwardCount, 1, 'conflict must reject before calling forward')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource publish CLI distinguishes deterministic template rejection from an unconfirmed remote commit', { category: 'unit', reason: 'Production CLI envelopes exercise exact publication errors and preserve genuinely uncertain commit results; rejected preparation must never be reported as a possible completed publication.' }, async () => {
  const { executeOwnerCli } = await import('../../../domain/agent-resources/src/client/cli.js')
  const cases = [
    { message: 'iCode Model 包含未验证字段 future_runtime_option；请在原生配置中移除或单独处理后发布', status: 'rejected', code: 'invalid-input' },
    { message: 'iCode Model 含身份不一致或不能共享的网络/请求扩展', status: 'rejected', code: 'invalid-input' },
    { message: 'iCode Model 名称必须与资源名称一致，请从来源模型重新保存公共资源', status: 'rejected', code: 'invalid-input' },
    { message: 'iCode Model 原生标识必须是非空字符串，请从来源模型重新保存公共资源', status: 'rejected', code: 'invalid-input' },
    { message: 'iCode Model 含未开放共享字段 bypass_proxy、chat_options；必须通过发布准备生成共享包', status: 'rejected', code: 'unsupported' },
    { message: '更改服务商、服务地址或 API 样式可能导致目标模型保留的本机设置（额外请求头）失效或引发请求异常；必须先在目标模型中确认或清理这些本机设置后再同步', status: 'rejected', code: 'invalid-input' },
    { message: '此工具的原生类别尚无可验证的共享投影；请保持本机使用', status: 'rejected', code: 'unsupported' },
    { message: '模型包含未支持的运行字段 future_runtime_option；不能应用到此目标', status: 'rejected', code: 'unsupported' },
    { message: '密钥仍被遮蔽，请重新填写或保留凭据引用', status: 'rejected', code: 'invalid-input' },
    { message: '模型 http_headers 含无法恢复的遮蔽凭据，请在原生配置中使用环境变量引用后重新保存公共资源', status: 'rejected', code: 'unsupported' },
    { message: '发布提交已发出，结果尚未确认', status: 'unknown', code: 'result-unknown' },
    { message: 'iCode Model 包含未验证字段 remote-reply', name: 'PublishResultUnconfirmed', status: 'unknown', code: 'result-unknown' },
  ]
  for (const [index, scenario] of cases.entries()) {
    let forwards = 0
    const result = await executeOwnerCli({ action: 'agent-resources-cli.publish-prepare', values: { resource: '11111111-1111-4111-8111-111111111111', stage: 'options', 'operation-id': 'classification-' + index } }, async command => {
      assert.equal(command.action, 'publish.prepare'); forwards++
      const error = new Error(scenario.message)
      if ('name' in scenario && typeof scenario.name === 'string') error.name = scenario.name
      throw error
    })
    assert.equal(forwards, 1)
    assert.equal(result.status, scenario.status)
    assert.equal(result.status !== 'ok' && result.error?.code, scenario.code)
  }
})

for (const entry of ['existing', 'create'] as const) caseTest(`${entry} model publication review discloses excluded field names and submits the exact reviewed package without source annotations`, { category: 'unit', reason: 'A real browser drives both publication entries, consumes an explicit backend exclusion report, checks focusable disclosure and tooltip cleanup, and binds the review action to the reported package digest.' }, async () => {
  const handler = "if(body.action==='local.create-model')return model;" + publishLocalList.replace("return {state:'content',source:{", "return {state:'content',omittedFields:['metadata','verify_ssl','bypass_proxy','http_headers','chat_options'],source:{")
  const localOnlyContent = 'metadata: {private_note: private-annotation}\nhttp_headers: \'{"Authorization":"source-header-secret"}\'\nchat_options: \'{"reasoning_effort":"high"}\'\n'
  const built = await compilePageUi('agent-resource-local', handler, publishPrelude + 'model.payload.content+=' + JSON.stringify(localOnlyContent) + ';')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'k3', exact: true }).waitFor()
    if (entry === 'existing') {
      await page.getByRole('button', { name: '发布', exact: true }).click()
    } else {
      await page.getByRole('button', { name: '添加资源', exact: true }).click()
      await page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
      const createDialog = page.getByRole('dialog')
      await createDialog.getByRole('heading', { name: '创建模型', exact: true }).waitFor()
      await createDialog.getByLabel('名称', { exact: true }).fill('k3')
      await selectAntdOption(page, createDialog.getByRole('combobox', { name: '服务商' }), 'Anthropic')
      await createDialog.getByLabel('模型 ID', { exact: true }).fill('k3-v2')
      await createDialog.getByRole('button', { name: '确定', exact: true }).click()
      await page.getByRole('button', { name: '发布', exact: true }).waitFor()
      await page.getByRole('button', { name: '发布', exact: true }).click()
    }
    const optionsDialog = page.getByRole('dialog')
    await optionsDialog.getByRole('heading', { name: '发布资源：k3' }).waitFor()
    await optionsDialog.getByRole('button', { name: '下一步', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: '核对共享内容与差异' }).waitFor()
    await assertLocatorInnerText(dialog.locator('pre'), publishBundle.definition.payload.content)
    const info = dialog.getByLabel('查看未共享字段', { exact: true })
    await info.focus()
    await page.getByRole('tooltip').filter({ hasText: '本次未共享字段：本地元数据、验证 TLS 证书、绕过代理、额外请求头、Chat 选项' }).waitFor()
    assert.equal((await page.locator('body').innerText()).includes('private-annotation'), false)
    assert.equal((await page.locator('body').innerText()).includes('source-header-secret'), false)
    assert.equal((await page.locator('body').innerText()).includes('reasoning_effort'), false)
    const before = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'version.publish').length)
    assert.equal(before, 0)
    await dialog.getByRole('button', { name: '发布', exact: true }).click()
    await page.getByText('「k3」v1.0.0 已发布。', { exact: true }).waitFor()
    assert.equal(await page.getByRole('tooltip').count(), 0, 'closing the review releases its tooltip')
    const sent = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'version.publish'))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].body.reviewedPackageSha256, publishSha)
    assert.equal(JSON.stringify(sent[0]).includes('private-annotation'), false)
  } finally { await browser.close() }
})

caseTest('legacy masked model credentials are editable as references and never prefilled as real application secrets', { category: 'unit', reason: 'A browser drives the production model editor and apply dialog using a JSON source card. The UI must preserve placeholder intent when editing and require real input before applying a masked legacy card.' }, async () => {
  const legacy = { ...publishModel, payload: { kind: 'native', format: 'json', content: JSON.stringify({ id: 'k3', name: 'k3', provider: 'openai', model_id: 'example', api_key: '***', metadata: { note: 'local' } }) } }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='local.list')return {catalog:{resources:[model],applications:[],revision:model.revision},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list'||body.action==='publication.list')return [];
if(body.action==='local.update-model')return {...model,name:body.model.name};
if(body.action==='local.apply-targets')return {targets:[{owner:{adapterId:'chrys',instanceId:'model-test',environment:'local'},name:'iCode',requiresCredentials:['MODEL_API_KEY'],requiresParameters:[]}]};
throw new Error('unexpected '+body.action);`, `const model=${JSON.stringify(legacy)};`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'k3', exact: true }).waitFor()
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    const edit = page.getByRole('dialog')
    assert.equal(await edit.getByLabel('API 密钥', { exact: true }).inputValue(), '${credential:MODEL_API_KEY}')
    await edit.getByLabel('名称', { exact: true }).fill('renamed')
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByText('「renamed」修改已保存。已应用的 Agent 不会自动更新。', { exact: true }).waitFor()
    const updates = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.update-model'))
    assert.equal(updates.length, 1)
    assert.equal(updates[0].body.model.apiKey, '${credential:MODEL_API_KEY}')
    await page.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    const apply = page.getByRole('dialog')
    const key = apply.getByLabel('凭据 MODEL_API_KEY', { exact: true })
    await key.waitFor()
    assert.equal(await key.inputValue(), '')
    assert.equal(await apply.getByRole('button', { name: '应用 应用此目标', exact: true }).isDisabled(), true)
    assert.equal(await page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'local.apply')), false)
  } finally { await browser.close() }
})

caseTest('model cards and editor surface editable shared advanced parameters, place toggle next to chips and preserve custom providers', { category: 'unit', reason: 'A browser drives the production local card, model edit dialog and create-model dialog with shared advanced parameters, omitted-default models and local-only settings. Effective defaults (including provider) must always surface, card spacing must stay clear of actions, select alignment must match inputs, and edits must remain incremental.' }, async () => {
  const rich = {
    ...publishModel,
    id: 'rich-model',
    name: 'vertex-custom',
    payload: {
      kind: 'native',
      format: 'yaml',
      content: 'id: vertex-custom\nname: vertex-custom\nprovider: vertex-ai\nmodel_id: gemini-2.5-pro\napi_style: responses\napi_key: sk-raw-secret\nmax_context_tokens: 100000\nhttp_read_timeout: 600\nvision: true\nfoo_unknown: 1\nbypass_proxy: true\nhttp_headers: \'{"Authorization":"Bearer header-secret","X-Tenant":"team-a"}\'\nmetadata:\n  note: local-only-note\n',
    },
  }
  const minimal = {
    ...publishModel,
    id: 'minimal-model',
    name: '日常1-deepseek-v4-pro',
    payload: {
      kind: 'native',
      format: 'yaml',
      content: 'id: minimal-model\nname: 日常1-deepseek-v4-pro\nmodel_id: deepseek-v4-pro\n',
    },
  }
  const built = await compilePageUi('agent-resource-local', `
if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
if(body.action==='local.list')return {catalog:{resources:[richModel,minimalModel],applications:[],revision:richModel.revision},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(body.action==='catalog.list'||body.action==='publication.list')return [];
if(body.action==='local.update-model')return {...(body.localId===minimalModel.id?minimalModel:richModel),name:body.model.name};
if(body.action==='local.create-model')return {...richModel,id:'created-model',name:body.model.name,revision:'created-rev'};
if(body.action==='publish.prepare')return {state:'options',identity:{subject:'user-a'},groups:[]};
if(body.action==='local.apply-targets')return {targets:[]};
throw new Error('unexpected '+body.action);`, `const richModel=${JSON.stringify(rich)};const minimalModel=${JSON.stringify(minimal)};`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'vertex-custom', exact: true }).waitFor()
    const richCard = page.locator('article.ui-section').filter({ has: page.getByRole('heading', { name: 'vertex-custom', exact: true }) })
    const cardBox = richCard.locator('.arc-model-params')
    await cardBox.waitFor()
    const barText = await cardBox.locator('.arc-param-bar').innerText()
    assert.match(barText, /vertex-ai/)
    assert.match(barText, /gemini-2\.5-pro/)
    assert.match(barText, /100K 上下文/)
    assert.match(barText, /视觉/)
    const cardToggle = cardBox.getByRole('button', { name: '模型参数 ▾', exact: true })
    const metrics = await richCard.evaluate(card => {
      const chips = card.querySelectorAll('.arc-model-params .arc-param-chip')
      const lastChip = chips[chips.length - 1]!.getBoundingClientRect()
      const toggle = card.querySelector('.arc-model-params .arc-param-toggle')!.getBoundingClientRect()
      const paramsRect = card.querySelector('.arc-model-params')!.getBoundingClientRect()
      const actionsRect = card.querySelector(':scope > .ui-actions')!.getBoundingClientRect()
      const verticalGap = paramsRect.top >= actionsRect.bottom ? paramsRect.top - actionsRect.bottom : actionsRect.top - paramsRect.bottom
      return { toggleGap: toggle.left - lastChip.right, actionsGap: verticalGap }
    })
    assert.ok(metrics.toggleGap >= 0 && metrics.toggleGap < 48, `「模型参数 ▾」应紧跟在胶囊后面，实际间距 ${metrics.toggleGap}px`)
    assert.ok(metrics.actionsGap >= 6, `无应用模型卡片胶囊区与操作按钮应留出舒适间距，实际 ${metrics.actionsGap}px`)
    await cardToggle.click()
    const expandedLayout = await richCard.evaluate(card => {
      const dl = card.querySelector('.arc-param-grid')!
      const style = getComputedStyle(dl)
      const paramsRect = card.querySelector('.arc-model-params')!.getBoundingClientRect()
      const actionsRect = card.querySelector(':scope > .ui-actions')!.getBoundingClientRect()
      const verticalGap = paramsRect.top >= actionsRect.bottom ? paramsRect.top - actionsRect.bottom : actionsRect.top - paramsRect.bottom
      return { bg: style.backgroundColor, padTop: style.paddingTop, actionsGap: verticalGap }
    })
    assert.equal(expandedLayout.bg, 'rgba(0, 0, 0, 0)', '展开参数网格不得被框架 .ui-section dl 覆盖出灰底框')
    assert.equal(expandedLayout.padTop, '0px')
    assert.ok(expandedLayout.actionsGap >= 6, `展开参数面板后与操作按钮仍应保持间距，实际 ${expandedLayout.actionsGap}px`)
    const cardParams = await cardBox.locator('.arc-param-panel').innerText()
    assert.match(cardParams, /最大上下文[\s\S]*100000/)
    assert.match(cardParams, /最大输出[\s\S]*32000/)
    assert.match(cardParams, /读取超时（秒）[\s\S]*600/)
    assert.match(cardParams, /API 样式[\s\S]*Responses/)
    assert.match(cardParams, /流式输出[\s\S]*是/)
    assert.match(cardParams, /另含未验证字段：foo_unknown（暂不支持发布）/)
    assert.equal(cardParams.includes('sk-raw-secret'), false)
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await richCard.getByRole('button', { name: '收起参数 ▴', exact: true }).waitFor()
    assert.equal(await richCard.locator('.arc-param-panel').isVisible(), true)
    assert.equal(cardParams.includes('header-secret'), false)
    assert.equal(cardParams.includes('local-only-note'), false)
    assert.equal(cardParams.includes('team-a'), false)
    await richCard.getByRole('button', { name: '编辑', exact: true }).click()
    const edit = page.getByRole('dialog')
    const providerText = (dialog: Locator) => dialog.getByRole('combobox', { name: '服务商', exact: true }).locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " ant-select ")][1]').locator('.ant-select-content').innerText()
    assert.equal(await providerText(edit), 'vertex-ai')
    const selectAlignment = await edit.evaluate(dialog => {
      const input = dialog.querySelector('input[type="text"]')!
      const select = dialog.querySelector('.ant-select')!
      const iStyle = getComputedStyle(input), sStyle = getComputedStyle(select)
      return { inputPadLeft: iStyle.paddingLeft, selectPadLeft: sStyle.paddingLeft, inputLeft: input.getBoundingClientRect().left, selectLeft: select.getBoundingClientRect().left }
    })
    assert.equal(selectAlignment.selectLeft, selectAlignment.inputLeft, '服务商下拉框应与输入框左对齐')
    assert.equal(selectAlignment.selectPadLeft, selectAlignment.inputPadLeft, '服务商下拉框左内边距应与输入框一致')
    const editToggle = edit.getByRole('button', { name: '其余模型参数 ▾', exact: true })
    assert.equal(await edit.locator('.arc-param-panel').isVisible(), false, '编辑弹窗其余模型参数默认收起')
    await editToggle.click()
    assert.equal(await edit.getByLabel('最大上下文词元', { exact: true }).inputValue(), '100000')
    assert.equal(await edit.getByLabel('最大输出词元', { exact: true }).inputValue(), '32000')
    assert.equal(await edit.getByLabel('读取超时（秒）', { exact: true }).inputValue(), '600')
    assert.equal(await edit.getByLabel('API 样式', { exact: true }).inputValue(), 'responses')
    assert.equal(await edit.getByLabel('视觉输入', { exact: true }).isChecked(), true)
    const editText = await edit.locator('.arc-param-panel').innerText()
    assert.match(editText, /另含未验证字段：foo_unknown（暂不支持发布，保存时原样保留）/)
    assert.equal(editText.includes('sk-raw-secret'), false)
    assert.equal(editText.includes('header-secret'), false)
    assert.equal(editText.includes('local-only-note'), false)
    await edit.getByLabel('最大输出词元', { exact: true }).fill('120000')
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await edit.getByText('最大输出词元必须小于最大上下文词元').waitFor()
    assert.equal(await edit.isVisible(), true)
    await edit.getByLabel('最大输出词元', { exact: true }).fill('16000')
    await edit.getByLabel('最大上下文词元', { exact: true }).fill('200000')
    await edit.getByLabel('API 样式', { exact: true }).selectOption('chat_completions')
    await edit.getByLabel('读取超时（秒）', { exact: true }).fill('')
    await edit.getByLabel('视觉输入', { exact: true }).uncheck()
    await edit.getByLabel('名称', { exact: true }).fill('vertex-renamed')
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByText('「vertex-renamed」修改已保存。已应用的 Agent 不会自动更新。', { exact: true }).waitFor()
    const updates = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.update-model'))
    assert.equal(updates.length, 1)
    assert.equal(updates[0].body.model.provider, 'vertex-ai')
    assert.equal(updates[0].body.model.name, 'vertex-renamed')
    assert.equal(updates[0].body.model.max_context_tokens, 200000)
    assert.equal(updates[0].body.model.max_output_tokens, 16000)
    assert.equal(updates[0].body.model.api_style, 'chat_completions')
    assert.equal(updates[0].body.model.http_read_timeout, null)
    assert.equal(updates[0].body.model.vision, false)
    assert.equal(Object.hasOwn(updates[0].body.model, 'http_connect_timeout'), false, '未修改的高级参数不重复提交')
    assert.equal(Object.hasOwn(updates[0].body.model, 'stream'), false, '未点击的布尔开关不物化默认值')

    const minimalCard = page.locator('article.ui-section').filter({ has: page.getByRole('heading', { name: '日常1-deepseek-v4-pro', exact: true }) })
    const minimalBar = await minimalCard.locator('.arc-param-bar').innerText()
    assert.match(minimalBar, /OpenAI/)
    assert.match(minimalBar, /deepseek-v4-pro/)
    assert.match(minimalBar, /200K 上下文/)
    assert.match(minimalBar, /300s 超时/)
    await minimalCard.getByRole('button', { name: '模型参数 ▾', exact: true }).click()
    const minimalParams = await minimalCard.locator('.arc-param-panel').innerText()
    assert.match(minimalParams, /服务商[\s\S]*OpenAI/)
    assert.match(minimalParams, /API 样式[\s\S]*Chat Completions/)
    assert.match(minimalParams, /最大上下文[\s\S]*200000/)
    assert.match(minimalParams, /思考块处理[\s\S]*自动/)
    await minimalCard.getByRole('button', { name: '编辑', exact: true }).click()
    const minimalEdit = page.getByRole('dialog')
    assert.equal(await providerText(minimalEdit), 'OpenAI')
    await minimalEdit.getByRole('button', { name: '其余模型参数 ▾', exact: true }).click()
    assert.equal(await minimalEdit.getByLabel('API 样式', { exact: true }).inputValue(), 'chat_completions')
    assert.equal(await minimalEdit.getByLabel('最大上下文词元', { exact: true }).inputValue(), '200000')
    assert.equal(await minimalEdit.getByLabel('流式输出', { exact: true }).isChecked(), true)
    await minimalEdit.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByText('「日常1-deepseek-v4-pro」修改已保存。已应用的 Agent 不会自动更新。', { exact: true }).waitFor()
    await page.getByRole('status').filter({ hasText: '「日常1-deepseek-v4-pro」修改已保存。' }).getByRole('button', { name: '知道了', exact: true }).click()
    const allUpdates = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.update-model'))
    assert.equal(allUpdates.length, 2)
    assert.equal(allUpdates[1].body.model.provider, 'openai')
    assert.equal(Object.hasOwn(allUpdates[1].body.model, 'max_context_tokens'), false)
    await minimalCard.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    const minimalApply = page.getByRole('dialog')
    await minimalApply.getByText('此模型未配置 API 密钥；如需鉴权，应用后可在 Agent 管理中补充（或走环境变量）。', { exact: true }).waitFor()
    await minimalApply.getByRole('button', { name: '关闭', exact: true }).click()
    await richCard.getByRole('button', { name: '应用到 Agent', exact: true }).click()
    const richApply = page.getByRole('dialog')
    assert.equal(await richApply.getByText('此模型未配置 API 密钥').count(), 0)
    await richApply.getByRole('button', { name: '关闭', exact: true }).click()

    await page.getByRole('button', { name: '添加资源', exact: true }).click()
    await page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    const createDialog = page.getByRole('dialog')
    await createDialog.getByRole('heading', { name: '创建模型', exact: true }).waitFor()
    const createToggle = createDialog.getByRole('button', { name: '其余模型参数 ▾', exact: true })
    await assertLocatorHidden(createDialog.locator('.arc-param-panel'), '创建模型弹窗其余模型参数默认收起')
    await createDialog.getByLabel('名称', { exact: true }).fill('new-rich-model')
    await createDialog.getByLabel('模型 ID', { exact: true }).fill('gpt-5.2')
    await createToggle.click()
    await createDialog.getByLabel('API 样式', { exact: true }).selectOption('responses')
    await createDialog.getByLabel('最大上下文词元', { exact: true }).fill('128000')
    await createDialog.getByLabel('读取超时（秒）', { exact: true }).fill('450')
    await createDialog.getByLabel('视觉输入', { exact: true }).check()
    await createDialog.getByRole('button', { name: '确定', exact: true }).click()
    await page.waitForFunction(() => (window as any).calls.some((call: any) => call.action === 'local.create-model'))
    const creates = await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.create-model'))
    assert.equal(creates.length, 1)
    assert.equal(creates[0].body.model.name, 'new-rich-model')
    assert.equal(creates[0].body.model.api_style, 'responses')
    assert.equal(creates[0].body.model.max_context_tokens, 128000)
    assert.equal(creates[0].body.model.http_read_timeout, 450)
    assert.equal(creates[0].body.model.vision, true)
    assert.equal(Object.hasOwn(creates[0].body.model, 'stream'), false, '未触碰的开关不物化默认值')
  } finally { await browser.close() }
})

caseTest('publish attachment review distinguishes text, binary and corrupt encodings before confirmation', {
  category: 'unit', reason: '生产发布向导核对真实 Skill 包：UTF-8、BOM与合法替换字符正确显示，非 UTF-8 附件明确不可预览；展开新旧附件时若编码损坏，阻止确认，返回填写页后保留草稿且零提交。',
}, async () => {
  const { build } = await import('esbuild')
  const built = await build({ stdin: { resolveDir: process.cwd(), contents: `
import {showPublishWizard} from './business/domain/agent-resources/src/client/ui/publish-wizard.tsx';
window.submitted=0;
void showPublishWizard({trigger:document.createElement('button'),plan:window.plan,signal:new AbortController().signal,
 prepare:async()=>window.reviewContent,
 readFile:async(content,side,file,offset)=>({state:'file',identity:content.identity,packageSha256:content.packageSha256,side,path:file.path,sha256:file.sha256,offset,totalBytes:file.bytes,content:window.packages[side].files.find(item=>item.path===file.path).content}),
 submit:async()=>{window.submitted++;throw Error('测试不允许发布')},
 failure:error=>({message:error.message,unconfirmed:false})});
` }, bundle: true, write: false, platform: 'browser', format: 'iife' })
  const bundle = skill('preview-skill', 'Preview')
  const source = { id: 'preview-local', name: 'preview-skill', category: 'skill', toolType: null, revision: revA }
  const plan = { ...publishPlan, source, targets: [], newNeedsCopy: false }
  const metadata = (value: ResourcePackage) => ({ ...value, files: value.files.map(({ path, sha256, content }) => ({ path, sha256, bytes: Buffer.from(content, 'base64').length })) })
  const attachment = (content: string) => ({ path: 'notes.dat', content, sha256: digest(Buffer.from(content, 'base64')) })
  const browser = await launchTestBrowser()
  try {
    for (const mode of ['utf8', 'bom', 'binary', 'corrupt-new', 'corrupt-old', 'noncanonical']) {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } }), errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      const text = (mode === 'bom' ? String.fromCharCode(0xfeff) : '') + '附件说明与合法字符 �'
      const content = mode === 'binary' ? Buffer.from([0xff, 0x00, 0x89]).toString('base64') : mode === 'corrupt-new' ? '%broken%' : mode === 'noncanonical' ? 'AB==' : Buffer.from(text).toString('base64')
      const previousText = '旧版附件说明 �'
      const current = { ...bundle, files: [...bundle.files, attachment(content)] }
      const previous = { ...bundle, files: [...bundle.files, attachment(mode === 'corrupt-old' ? '%broken%' : Buffer.from(previousText).toString('base64'))] }
      await page.setContent(`<html data-theme="light"><style>${uiCss}</style><main></main></html>`)
      await page.evaluate(value => { Object.assign(window, value) }, { plan, packages: { current, previous }, reviewContent: { state: 'content', target: { kind: 'new', owner: publishOwners[0]!.owner, visibility: publishOwners[0]!.visibilities[0] }, source, identity: publishIdentity, review: metadata(current), packageSha256: digest(JSON.stringify(current)), sourceFingerprint: 'f'.repeat(64), needsCopy: false, comparison: { state: 'different', version: '1.0.0', withdrawn: false, sha256: digest(JSON.stringify(previous)), previous: metadata(previous) } } })
      await page.addScriptTag({ content: built.outputFiles[0]!.text })
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('版本号', { exact: true }).fill('2.3.4')
      await dialog.getByLabel('版本说明', { exact: true }).fill('保留这份草稿')
      await dialog.getByRole('button', { name: '下一步', exact: true }).click()
      await dialog.getByRole('heading', { name: '核对共享内容与差异', exact: true }).waitFor()
      await dialog.getByText(/修改 · notes.dat/).click()
      if (mode.startsWith('corrupt') || mode === 'noncanonical') {
        await dialog.getByText('附件「notes.dat」编码无效，请重新读取后核对', { exact: true }).waitFor()
        await assertLocatorDisabled(dialog.getByRole('button', { name: '发布', exact: true }))
        await dialog.getByRole('button', { name: '返回修改', exact: true }).click()
        await assertLocatorValue(dialog.getByLabel('版本号', { exact: true }), '2.3.4')
        await assertLocatorValue(dialog.getByLabel('版本说明', { exact: true }), '保留这份草稿')
        await assertLocatorCount(dialog.getByRole('button', { name: '发布', exact: true }), 0)
      } else {
        await dialog.getByText(new RegExp(previousText)).waitFor()
        if (mode === 'binary') await dialog.getByText(/此附件不是 UTF-8 文本/).waitFor()
        else {
          await dialog.getByText(/附件说明与合法字符/).waitFor()
          assert.ok((await dialog.locator('pre').allTextContents()).some(value => value.endsWith(text)), '完整保留文本、BOM和合法的 Unicode 替换字符')
          await assertLocatorCount(dialog.getByText(/此附件不是 UTF-8 文本/), 0)
        }
      }
      if (process.env.ICODE_UI_SCREENSHOTS) {
        await page.waitForFunction(() => !document.querySelector('[class*="ant-motion-collapse"]') && document.getAnimations().every(animation => !(animation instanceof CSSTransition) || animation.playState !== 'running'))
      }
      await captureResourceUi(page, `fixup-attachment-${mode}`)
      assert.equal(await page.evaluate(() => (window as any).submitted), 0)
      assert.deepEqual(errors, [])
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await page.close()
    }
  } finally { await browser.close() }
})

for (const refreshFails of [false, true]) caseTest(`MCP create previews before writing and checks the original operation after a lost confirmation response: refreshFails=${refreshFails}`, { category: 'unit', reason: 'The production Ant Design modal must create exactly once, show parsed attributes before confirmation and query an unknown result. A later list failure cannot reopen confirmation or prevent closing.' }, async () => {
  const resource = { id: '44444444-4444-4444-8444-444444444444', category: 'mcp', name: 'new-http-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: {} }, revision: 'b'.repeat(64) }
  const built = await compilePageUi('agent-resource-local', `
${identityStub}
if(body.action==='local.list'){if(${refreshFails}&&window.createdMcp)throw new Error('list refresh denied');return {catalog:{resources:window.createdMcp?[${JSON.stringify(resource)}]:[],applications:[],revision:window.createdMcp?'catalog-2':null},acquired:[],derived:[],subscriptions:[],published:[],missing:[],applied:[]};}
if(body.action==='catalog.list'||body.action==='acquisition.list')return [];
if(body.action==='local.apply-targets')return {targets:[]};
if(body.action==='local.mcp.preview')return {contractVersion:1,form:body.form,definition:${JSON.stringify(resource)},format:'HTTP',fileCount:0,bytes:0,requirements:'需要接收者可访问 HTTP 服务',reviewedHash:'a'.repeat(64),catalogRevision:null};
if(body.action==='local.mcp.confirm'){window.createdMcp=true;throw new DOMException('lost response','TimeoutError');}
if(body.action==='local.mcp.status')return {state:'completed',resource:${JSON.stringify(resource)}};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '添加资源' }).click()
    await page.getByRole('menuitem', { name: '创建 MCP' }).click()
    const dialog = page.getByRole('dialog', { name: '创建 MCP' })
    await selectAntdOption(page, dialog.getByLabel('资源形式'), 'HTTP 服务地址')
    assert.equal(await dialog.getByLabel('MCP 名称').evaluate(input => !!input.closest('[data-no-copy]')), true)
    await dialog.getByLabel('MCP 名称').fill(resource.name); await dialog.getByLabel('HTTP 地址').fill('https://example.test/mcp')
    await dialog.getByRole('button', { name: '识别并预览' }).click()
    await dialog.getByText('需要接收者可访问 HTTP 服务').waitFor()
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.mcp.confirm').length), 0)
    await dialog.getByRole('button', { name: '确认添加' }).click()
    if (refreshFails) {
      await dialog.getByText(/MCP 已保存，列表刷新失败/).waitFor()
      await assertLocatorCount(dialog.getByRole('button', { name: '确认添加' }), 0)
      await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    } else await page.getByRole('heading', { name: resource.name, exact: true }).waitFor()
    await assertLocatorCount(page.getByRole('dialog', { name: '创建 MCP' }), 0)
    const commands = await page.evaluate(() => (window as any).calls.map((call: any) => call.action))
    assert.equal(commands.filter((action: string) => action === 'local.mcp.confirm').length, 1)
    assert.equal(commands.filter((action: string) => action === 'local.mcp.status').length, 1)
  } finally { await browser.close() }
})

caseTest('MCP create confirmation closes when the account identity changes and cannot write through an obsolete dialog', { category: 'unit', reason: 'MCP import approval belongs to the account and page that reviewed it; changing identity must remove the approval surface before any confirmation command.' }, async () => {
  const built = await compilePageUi('agent-resource-local', `${identityStub}
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[],subscriptions:[],published:[],missing:[],applied:[]};
if(body.action==='catalog.list'||body.action==='acquisition.list')return [];
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main id="root"></main>'); await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('button', { name: '添加资源' }).click(); await page.getByRole('menuitem', { name: '创建 MCP' }).click()
    await page.getByRole('dialog', { name: '创建 MCP' }).waitFor()
    await page.evaluate(() => (window as any).setResourceIdentity({ revision: 2, status: 'ready', value: { identity: { contractVersion: 1, subject: 'other-user', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, identityRevision: 'other-user' } }))
    await page.getByRole('dialog', { name: '创建 MCP' }).waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'local.mcp.confirm').length), 0)
  } finally { await browser.close() }
})
