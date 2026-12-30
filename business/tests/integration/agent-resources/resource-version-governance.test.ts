// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { publishObjectKey, type PublishedResource, type PublishManifest, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPackage } from '../../../domain/agent-resources/src/shared/validation.js'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const skill = (content = '---\nname: governor-skill\n---\n# Skill'): ResourcePackage => {
  const primary = Buffer.from(content), attachment = Buffer.from('fixture')
  return { definition: { category: 'skill', name: 'governor-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files: [
    { path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) },
    { path: 'references/help.txt', content: attachment.toString('base64'), sha256: digest(attachment) },
  ], dependencies: [] }
}
const model = (): ResourcePackage => ({ definition: { category: 'model', name: 'governor-model', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: governor-model\nname: governor-model\nprovider: openai\nmodel_id: gpt-5\n' } }, files: [], dependencies: [] })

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
const publishToServer = async (call: (input: unknown) => Promise<unknown>, objects: Map<string, { bytes: Buffer; contentType: string }>, id: string, version: string, bundle: ResourcePackage, note?: string) => {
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
  return call({ action: 'version.publish', id, version, manifest, ...(uploadToken !== undefined ? { uploadToken } : {}), ...(note ? { note } : {}) })
}
const fetchBundleFromServer = async (call: (input: unknown) => Promise<unknown>, objects: Map<string, { bytes: Buffer; contentType: string }>, id: string, version: string): Promise<ResourcePackage> => {
  await call({ action: 'resource.get', id, version, contractVersion: 2 })
  const descriptor = await call({ action: 'resource.content.resolve', reference: { id, version } }) as { key: string }
  const stored = objects.get(descriptor.key)
  if (!stored) throw new Error('test backing store miss')
  return checkedPackage(JSON.parse(stored.bytes.toString('utf8')))
}

caseTest('version governance records publication metadata and enforces release-level withdrawal', { category: 'unit', reason: 'Fake-ctx service harness with stubbed team roster verifies catalog field validation and non-UI service rules in isolation.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-governance-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    const { storage, objects } = makeStorage()
    agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
    const groupId = randomUUID(), owner = randomUUID(), member = randomUUID(), outsider = randomUUID()
    const roles = new Map<string, string>([[owner, 'owner'], [member, 'member']])
    const invoke = (subject: string, input: unknown) => service.call(input, { subject }, async (id, command) => {
      assert.equal(id, 'team-groups-server')
      assert.deepEqual(command, { action: 'visible-groups' })
      const role = roles.get(subject)
      return { revision: 1, groups: role ? [{ id: groupId, name: 'Test', myRole: role, capabilities: [] }] : [] }
    })
    const groupOwner = { kind: 'group', groupId } as const
    const published = async (result: Promise<unknown>) => { const item = await result as PublishedResource; assert.equal(item.status, 'published'); return item }

    const dependent = await invoke(owner, { action: 'resource.create', owner: groupOwner, visibility: { kind: 'group', groupId }, name: 'governor-model', category: 'model', toolType: 'icode' }) as PublishedResource
    await publishToServer(input => invoke(owner, input), objects, dependent.id, '1.0.0', model())
    const governed = await invoke(owner, { action: 'resource.create', owner: groupOwner, visibility: { kind: 'group', groupId }, name: 'governor-skill', category: 'skill', toolType: null }) as PublishedResource
    const first = await published(publishToServer(input => invoke(owner, input), objects, governed.id, '1.0.0', { ...skill(), dependencies: [{ resourceId: dependent.id, version: '1.0.0' }] }, '初版：修复导入问题'))
    assert.equal(first.versions.find(release => release.version === '1.0.0')?.note, '初版：修复导入问题')
    assert.equal(first.versions.find(release => release.version === '1.0.0')?.dependencyCount, 1)
    const second = await published(publishToServer(input => invoke(owner, input), objects, governed.id, '1.1.0', skill('---\nname: governor-skill\n---\n# v2')))
    assert.equal(second.versions.find(release => release.version === '1.1.0')?.note, undefined)
    assert.equal(second.versions.find(release => release.version === '1.1.0')?.dependencyCount, 0)

    await assert.rejects(publishToServer(input => invoke(owner, input), objects, governed.id, '1.2.0', skill(), 'x'.repeat(2049)), /版本摘要/)
    const writeCatalog = async (transform: (item: PublishedResource) => unknown) => {
      const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8')) as { resources: PublishedResource[] }
      await writeFile(join(root, 'catalog.json'), JSON.stringify({ ...catalog, resources: catalog.resources.map(transform) }))
    }
    await writeCatalog(item => item.id === governed.id ? { ...item, versions: item.versions.map(release => release.version === '1.0.0' ? { ...release, note: 42 } : release) } : item)
    await assert.rejects(invoke(owner, { action: 'catalog.list' }), /资源目录损坏/)
    await writeCatalog(item => item.id === governed.id ? { ...item, versions: item.versions.map(release => release.version === '1.0.0' ? { ...release, note: null, dependencyCount: 33 } : release) } : item)
    await assert.rejects(invoke(owner, { action: 'catalog.list' }), /资源目录损坏/)
    await writeCatalog(item => item.id === governed.id ? { ...item, versions: item.versions.map(release => release.version === '1.0.0' ? { ...release, note: null, dependencyCount: 1, withdrawn: 'yes' } : release) } : item)
    await assert.rejects(invoke(owner, { action: 'catalog.list' }), /资源目录损坏/)
    await writeCatalog(item => ({ ...item, versions: item.versions.map(({ note, dependencyCount, withdrawn, ...release }) => release) }))
    assert.equal((await invoke(member, { action: 'catalog.list' }) as PublishedResource[]).length, 2)

    const regrouped = await invoke(owner, { action: 'resource.create', owner: groupOwner, visibility: { kind: 'public' }, name: 'governor-skill', category: 'skill', toolType: null }) as PublishedResource
    assert.equal(regrouped.id, governed.id)
    const revisible = await invoke(owner, { action: 'resource.create', owner: groupOwner, visibility: { kind: 'private' }, name: 'governor-skill', category: 'skill', toolType: null }) as PublishedResource
    assert.equal(revisible.id, governed.id)
    await invoke(owner, { action: 'resource.withdraw', id: governed.id })
    await assert.rejects(invoke(owner, { action: 'resource.create', owner: groupOwner, visibility: { kind: 'group', groupId }, name: 'governor-skill', category: 'skill', toolType: null }), /已下架，请在/)
    await invoke(owner, { action: 'resource.relist', id: governed.id })

    await invoke(owner, { action: 'version.withdraw', id: governed.id, version: '1.1.0' })
    const memberCatalog = (await invoke(member, { action: 'catalog.list' }) as PublishedResource[]).find(item => item.id === governed.id)
    assert.deepEqual(memberCatalog?.versions.map(release => release.version), ['1.0.0'])
    assert.equal(memberCatalog?.versions.at(-1)?.version, '1.0.0')
    await assert.rejects(invoke(member, { action: 'resource.get', id: governed.id, version: '1.1.0', contractVersion: 2 }), /资源版本已下架/)
    assert.equal((await fetchBundleFromServer(input => invoke(member, input), objects, governed.id, '1.0.0')).definition.name, 'governor-skill')
    const launch = await invoke(member, { action: 'resource.launch-get', id: governed.id, version: '1.1.0', contractVersion: 2 }) as { contractVersion: number; resource: PublishedResource }
    assert.equal(launch.contractVersion, 2)
    assert.equal(launch.resource.name, 'governor-skill')
    const ownerCatalog = (await invoke(owner, { action: 'catalog.list' }) as PublishedResource[]).find(item => item.id === governed.id)
    assert.deepEqual(ownerCatalog?.versions.map(release => release.version), ['1.0.0', '1.1.0'])
    await assert.rejects(fetchBundleFromServer(input => invoke(owner, input), objects, governed.id, '1.1.0'), /资源版本已下架/)
    for (const subject of [owner, member]) {
      await assert.rejects(invoke(subject, { action: 'resource.content.resolve', reference: { id: governed.id, version: '1.1.0', purpose: 'get' } }), /资源版本已下架/)
      const descriptor: any = await invoke(subject, { action: 'resource.content.resolve', reference: { id: governed.id, version: '1.1.0', purpose: 'launch' } })
      assert.ok(descriptor, 'existing work launch may still resolve the pinned release')
    }
    const comparison: any = await invoke(owner, { action: 'resource.content.resolve', reference: { id: governed.id, version: '1.1.0', purpose: 'publish-compare' } })
    assert.equal(comparison.sha256, ownerCatalog!.versions.find(release => release.version === '1.1.0')!.sha256)
    await assert.rejects(invoke(member, { action: 'resource.content.resolve', reference: { id: governed.id, version: '1.1.0', purpose: 'publish-compare' } }), /发布维护权限/)
    await invoke(owner, { action: 'resource.withdraw', id: governed.id })
    await assert.rejects(invoke(owner, { action: 'resource.get', id: governed.id, version: '1.0.0', contractVersion: 2 }), /资源已下架/)
    await assert.rejects(invoke(owner, { action: 'resource.content.resolve', reference: { id: governed.id, version: '1.0.0' } }), /资源已下架/)
    await invoke(owner, { action: 'resource.relist', id: governed.id })
    await invoke(owner, { action: 'version.relist', id: governed.id, version: '1.1.0' })
    assert.deepEqual((await invoke(member, { action: 'catalog.list' }) as PublishedResource[]).find(item => item.id === governed.id)?.versions.map(release => release.version), ['1.0.0', '1.1.0'])
    assert.deepEqual((await invoke(owner, { action: 'publication.list' }) as Array<{ id: string; versions: Array<{ withdrawn?: boolean }> }>).find(item => item.id === governed.id)?.versions.map(release => release.withdrawn), [undefined, undefined])

    await assert.rejects(invoke(member, { action: 'version.withdraw', id: governed.id, version: '1.0.0' }), /维护权限/)
    await assert.rejects(invoke(owner, { action: 'version.withdraw', id: governed.id, version: '9.9.9' }), /资源版本不存在/)
    await assert.rejects(invoke(owner, { action: 'version.relist', id: governed.id, version: '1.0.0' }), /未处于下架状态/)
    await invoke(owner, { action: 'version.withdraw', id: governed.id, version: '1.0.0' })
    await assert.rejects(invoke(owner, { action: 'version.withdraw', id: governed.id, version: '1.0.0' }), /资源版本已下架/)

    await invoke(owner, { action: 'version.withdraw', id: governed.id, version: '1.1.0' })
    assert.equal((await invoke(member, { action: 'catalog.list' }) as PublishedResource[]).some(item => item.id === governed.id), false)
    const withdrawnView = (await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(item => item.id === governed.id)
    assert.equal(withdrawnView?.status, 'withdrawn')
    assert.equal(withdrawnView?.withdrawnImplicitly, true)
    assert.deepEqual(withdrawnView?.versions.map(release => release.withdrawn), [true, true])
    await assert.rejects(invoke(member, { action: 'resource.get', id: governed.id, version: '1.0.0', contractVersion: 2 }), /无权获取资源/)
    await assert.rejects(invoke(owner, { action: 'version.relist', id: governed.id, version: '1.1.0' }), /资源已整体下架/)
    await assert.rejects(invoke(owner, { action: 'version.withdraw', id: governed.id, version: '1.0.0' }), /资源已整体下架/)
    const relisted = await invoke(owner, { action: 'resource.relist', id: governed.id }) as PublishedResource
    assert.equal(relisted.status, 'published')
    assert.equal(relisted.withdrawnImplicitly, undefined)
    assert.deepEqual(relisted.versions.map(release => release.withdrawn), [true, undefined], '只有最后下架的 1.1.0 被恢复，1.0.0 保持下架')
    assert.equal((await invoke(member, { action: 'catalog.list' }) as PublishedResource[]).some(item => item.id === governed.id), true)
    await invoke(owner, { action: 'version.relist', id: governed.id, version: '1.0.0' })
    assert.deepEqual((await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(item => item.id === governed.id)?.versions.map(release => release.withdrawn), [undefined, undefined])

    await publishToServer(input => invoke(owner, input), objects, dependent.id, '1.1.0', { ...model(), dependencies: [{ resourceId: governed.id, version: '1.1.0' }] })
    await invoke(owner, { action: 'version.withdraw', id: governed.id, version: '1.1.0' })
    await assert.rejects(publishToServer(input => invoke(owner, input), objects, dependent.id, '1.2.0', { ...model(), dependencies: [{ resourceId: governed.id, version: '1.1.0' }] }), /不可获取/)
    assert.equal((await invoke(outsider, { action: 'catalog.list' }) as PublishedResource[]).length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('manual withdrawal keeps version states while sequential full withdrawal restores only the last release', { category: 'unit', reason: 'Fake-ctx service harness verifies the withdrawal state machine: a manual resource.withdraw snapshots version states for relist, whereas withdrawing every release one by one flips the resource implicitly withdrawn and resource.relist restores exactly the last withdrawn release by withdrawnAt; catalog guards reject malformed new fields.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-wm-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    const { storage, objects } = makeStorage()
    agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
    const invoke = (subject: string, input: unknown) => service.call(input, { subject }, async () => ({ revision: 1, groups: [] }))
    const owner = 'user-a'
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const item = await invoke(owner, { action: 'resource.create', owner: { kind: 'personal', subject: owner }, visibility: { kind: 'public' }, name: 'governor-skill', category: 'skill', toolType: null }) as PublishedResource
    for (const version of ['1.0.0', '1.1.0', '1.2.0']) await publishToServer(input => invoke(owner, input), objects, item.id, version, skill(`---\nname: governor-skill\n---\n# ${version}`))

    await invoke(owner, { action: 'version.withdraw', id: item.id, version: '1.0.0' })
    await invoke(owner, { action: 'resource.withdraw', id: item.id })
    let view = (await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(entry => entry.id === item.id)!
    assert.equal(view.status, 'withdrawn')
    assert.equal(view.withdrawnImplicitly, undefined, '主动下架不带自动转标记')
    await invoke(owner, { action: 'resource.relist', id: item.id })
    view = (await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(entry => entry.id === item.id)!
    assert.equal(view.status, 'published')
    assert.deepEqual(view.versions.map(release => release.withdrawn), [true, undefined, undefined], '主动下架的重新上架恢复版本快照：1.0.0 保持下架')

    await delay(3)
    await invoke(owner, { action: 'version.withdraw', id: item.id, version: '1.1.0' })
    assert.equal((await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(entry => entry.id === item.id)!.status, 'published', '还有在架版本时资源不下架')
    await delay(3)
    await invoke(owner, { action: 'version.withdraw', id: item.id, version: '1.2.0' })
    view = (await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(entry => entry.id === item.id)!
    assert.equal(view.status, 'withdrawn')
    assert.equal(view.withdrawnImplicitly, true)
    const withdrawnAt = view.versions.map(release => release.withdrawnAt)
    assert.ok(withdrawnAt.every(value => typeof value === 'string' && value), '每次版本下架都记录 withdrawnAt')
    await assert.rejects(invoke(owner, { action: 'version.relist', id: item.id, version: '1.2.0' }), /资源已整体下架/)
    await invoke(owner, { action: 'resource.relist', id: item.id })
    view = (await invoke(owner, { action: 'publication.list' }) as PublishedResource[]).find(entry => entry.id === item.id)!
    assert.equal(view.status, 'published')
    assert.deepEqual(view.versions.map(release => release.withdrawn), [true, true, undefined], '自动转的重新上架仅恢复最后下架的 1.2.0')
    assert.equal(view.versions.find(entry => entry.version === '1.2.0')?.withdrawnAt, undefined, '被恢复版本的 withdrawnAt 随重新上架清除')

    const writeCatalog = async (transform: (entry: PublishedResource) => unknown) => {
      const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8')) as { resources: PublishedResource[] }
      await writeFile(join(root, 'catalog.json'), JSON.stringify({ ...catalog, resources: catalog.resources.map(transform) }))
    }
    await writeCatalog(entry => entry.id === item.id ? { ...entry, withdrawnImplicitly: 'yes' } : entry)
    await assert.rejects(invoke(owner, { action: 'publication.list' }), /资源目录损坏/)
    await writeCatalog(entry => entry.id === item.id ? { ...entry, withdrawnImplicitly: undefined, versions: entry.versions.map(release => ({ ...release, withdrawnAt: 42 })) } : entry)
    await assert.rejects(invoke(owner, { action: 'publication.list' }), /资源目录损坏/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.get and resource.launch-get reject an old client omitting contractVersion before permission and version checks', { category: 'unit', reason: 'After the get contract bumped to contractVersion 2, a mixed-version deployment must reject an old client (request without contractVersion) with 409 before permission/version/category checks, so the legacy client never misreads the upgraded response shape.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-get-contract-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    const { storage, objects } = makeStorage()
    agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
    const groupId = randomUUID(), owner = randomUUID(), member = randomUUID()
    const roles = new Map<string, string>([[owner, 'owner'], [member, 'member']])
    const invoke = (subject: string, input: unknown) => service.call(input, { subject }, async (id, command) => {
      assert.equal(id, 'team-groups-server')
      assert.deepEqual(command, { action: 'visible-groups' })
      const role = roles.get(subject)
      return { revision: 1, groups: role ? [{ id: groupId, name: 'Test', myRole: role, capabilities: [] }] : [] }
    })
    const governed = await invoke(owner, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'governor-skill', category: 'skill', toolType: null }) as { id: string }
    await publishToServer(input => invoke(owner, input), objects, governed.id, '1.0.0', skill())
    assert.equal((await fetchBundleFromServer(input => invoke(member, input), objects, governed.id, '1.0.0')).definition.name, 'governor-skill')
    await assert.rejects(invoke(member, { action: 'resource.get', id: governed.id, version: '1.0.0' }), /客户端版本过旧：获取契约已升级/)
    await assert.rejects(invoke(member, { action: 'resource.launch-get', id: governed.id, version: '1.0.0' }), /客户端版本过旧：获取契约已升级/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
