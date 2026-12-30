// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { checkedPublicationManagementPage, publishObjectKey, type CatalogPageQuery, type PublicationManagementPage, type PublishedResource, type PublishManifest, type ResourcePackage, type ResourcePage, type ResourcePageMeta } from '@icode-teams/internal-agent-domain/agent-resources'
import { resourcePublicationStore } from '../../../domain/agent-resources/src/service/store.js'
import type { registerResourceService } from '../../../domain/agent-resources/src/service/index.js'
import { catalogReader } from '../../../domain/agent-resources/src/service/catalog.js'
import { checkedPackage } from '../../../domain/agent-resources/src/shared/validation.js'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { declareConfigurationWriter, initializeConfigurationLibrary } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { pluginStateErrorCode } from '../../../../framework/shared/plugin-contracts/plugins.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import { packAgentResources, packAgentResourcesService } from '../../../domain/agent-resources/pack.js'
import { configurationLibrary } from '../../../foundation/agent-management/src/client/configuration-library.js'
import { isAcquiredResource } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { installManagedSkill, planManagedSkillInstall } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { ConfigurationPort, ConfigurationDocument, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { publicationOwnerChoices, publicationOwnerKey, publicationScopeKey } from '../../../domain/agent-resources/src/service/publication-policy.js'
import { dependencySatisfied } from '../../../../framework/shared/dependencies/dependencies.js'

caseTest('shared resource regression suite includes every resource test and its application and work boundaries', { category: 'harness', reason: 'Discovers resource test files independently of the suite registry so a new regression cannot silently be omitted from the complete resource baseline.' }, async () => {
  const suites = JSON.parse(await readFile(new URL('../../../../engineering/testing/test-suites.json', import.meta.url), 'utf8')) as Record<string, string[]>
  const suite = suites['agent-resource-sharing']
  assert.ok(suite, 'Register the shared resource baseline in engineering/testing/test-suites.json')
  const local = (await readdir(new URL('.', import.meta.url))).filter(name => name.endsWith('.test.ts')).map(name => 'business/tests/integration/agent-resources/' + name)
  const boundaries = ['resource-application', 'unified-configuration', 'codex-skill-unapply', 'icode-skill-unapply', 'opencode-skill-unapply', 'pi-skill-unapply'].map(name => 'business/tests/integration/agent-management/' + name + '.test.ts')
  for (const file of [...local, ...boundaries, 'business/tests/integration/agent-execution/native-coordinator.test.ts']) {
    assert.ok(suite.includes(file), `Add ${file} to the agent-resource-sharing suite and update its README coverage map`)
  }
  assert.equal(new Set(suite).size, suite.length, 'The shared resource baseline must not run duplicate files')
})

async function managementFixture(run: (fixture: ReturnType<typeof registerResourceService> & {
  root: string; alice: string; bob: string; groupId: string
  call(subject: string, input: unknown, roster?: () => Promise<unknown>): Promise<unknown>
  storage: PluginObjectStorage; objects: Map<string, { bytes: Buffer; contentType: string }>
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'publication-management-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { registerResourceService } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal: { subject: string }, peer: () => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attrs: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    const { storage, objects } = makeStorage(), alice = randomUUID(), bob = randomUUID(), groupId = randomUUID()
    const { store, acquisitions } = registerResourceService(ctx, { dataDir: root, objectStorage: storage })
    const roster = async () => ({ revision: 1, groups: [{ id: groupId, name: '协作团队', myRole: 'admin' }] })
    await run({ root, alice, bob, groupId, storage, objects, store, acquisitions, call: (subject, input, peer = roster) => service.call(input, { subject }, peer) })
  } finally { await rm(root, { recursive: true, force: true }) }
}

caseTest('management view shares final ownership rules and preserves existing name conflict scope', { category: 'unit', reason: 'Real service commands and persisted catalog prove the management DTO, single-field final-state guard, private conflict projection and unchanged per-owner name semantics.' }, async () => managementFixture(async ({ call, alice, bob, groupId, root }) => {
  const create = (subject: string, name: string, owner = { kind: 'personal', subject } as PublishedResource['owner'], category = 'skill') => call(subject, { action: 'resource.create', owner, visibility: owner.kind === 'personal' ? { kind: 'private' } : { kind: 'group', groupId }, name, category, toolType: null }) as Promise<PublishedResource>
  const a = await create(alice, 'same-name'), b = await create(bob, 'same-name')
  for (const [subject, item] of [[alice, a], [bob, b]] as const) await call(subject, { action: 'resource.visibility', id: item.id, visibility: { kind: 'group', groupId } })
  const free = await create(alice, 'free-name')
  const before = await readFile(join(root, 'catalog.json'))
  await assert.rejects(call(alice, { action: 'resource.owner', id: free.id, owner: { kind: 'group', groupId } }), /同时调整归属/)
  assert.deepEqual(await readFile(join(root, 'catalog.json')), before)
  await call(alice, { action: 'resource.ownership', id: free.id, owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId } })
  const team = await create(alice, 'same-name', { kind: 'group', groupId })
  await create(alice, 'same-name', { kind: 'personal', subject: alice }, 'mcp')
  const page = checkedPublicationManagementPage(await call(alice, { action: 'publication.list', view: 'management' }))
  assert.equal(page.cards.some(c => c.publication.id === b.id), false, 'other personal publications are not leaked')
  assert.equal(page.cards.find(c => c.publication.id === a.id)?.ownership.blockedOwnerKeys[publicationOwnerKey(team.owner)], '团队内已有同名资源')
  assert.equal(page.cards.find(c => c.publication.id === a.id)?.ownership.blockedScopeKeys[publicationScopeKey({ kind: 'group', groupId })], '团队内已有同名资源')
  assert.equal(page.cards.find(c => c.publication.category === 'mcp')?.ownership.blockedOwnerKeys[publicationOwnerKey(team.owner)], undefined)
  const options = await call(alice, { action: 'publication.publish-options' }) as { owners: Array<{ owner: PublishedResource['owner']; visibilities: PublishedResource['visibility'][] }> }
  assert.deepEqual(page.owners.map(o => ({ owner: o.owner, visibilities: o.scopes.map(s => s.visibility) })), options.owners.map(o => ({ owner: o.owner, visibilities: o.visibilities })))
  assert.ok(Array.isArray(await call(alice, { action: 'publication.list' })), 'existing list consumers retain their array contract')
}))

caseTest('publicationOwnerChoices places team scope before public for group owners and private first for personal owners', { category: 'unit', reason: 'Direct policy unit test ensures switching owner to a team defaults to the team group scope rather than public, matching publicationManagementPage defaultScopeKey.' }, async () => {
  const roster = new Map([
    ['g-admin', { id: 'g-admin', name: '平台团队', myRole: 'admin' as const }],
    ['g-owner', { id: 'g-owner', name: '核心团队', myRole: 'owner' as const }],
    ['g-member', { id: 'g-member', name: '只读团队', myRole: 'member' as const }],
  ])
  const choices = publicationOwnerChoices('user-a', roster)
  assert.deepEqual(choices.map(item => item.owner), [
    { kind: 'personal', subject: 'user-a' },
    { kind: 'group', groupId: 'g-admin' },
    { kind: 'group', groupId: 'g-owner' },
  ])
  assert.deepEqual(choices[0]!.visibilities, [
    { kind: 'private' },
    { kind: 'group', groupId: 'g-admin' },
    { kind: 'group', groupId: 'g-owner' },
    { kind: 'group', groupId: 'g-member' },
    { kind: 'public' },
  ])
  assert.deepEqual(choices[1]!.visibilities, [
    { kind: 'group', groupId: 'g-admin' },
    { kind: 'public' },
  ])
  assert.deepEqual(choices[2]!.visibilities, [
    { kind: 'group', groupId: 'g-owner' },
    { kind: 'public' },
  ])
})

caseTest('management confirmation revision rejects same-card changes without rewriting catalog', { category: 'unit', reason: 'Service entry and file bytes/mtime prove rejection occurs before catalog commit; unrelated card writes do not invalidate a confirmation and missing revisions still receive authoritative checks.' }, async () => managementFixture(async ({ call, alice, root }) => {
  const create = (name: string) => call(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name, category: 'skill', toolType: null }) as Promise<PublishedResource>
  const item = await create('confirmation'), other = await create('unrelated')
  const page = await call(alice, { action: 'publication.list', view: 'management' }) as PublicationManagementPage
  const revision = page.cards.find(c => c.publication.id === item.id)!.managementRevision
  await call(alice, { action: 'resource.visibility', id: other.id, visibility: { kind: 'public' } })
  await call(alice, { action: 'resource.visibility', id: item.id, visibility: { kind: 'public' }, expectedManagementRevision: revision })
  const file = join(root, 'catalog.json'), raw = await readFile(file), before = await stat(file)
  await assert.rejects(call(alice, { action: 'resource.withdraw', id: item.id, expectedManagementRevision: revision }), { status: 409, message: '发布信息已变化，请重新核对' })
  assert.deepEqual(await readFile(file), raw); assert.equal((await stat(file)).mtimeMs, before.mtimeMs)
  await assert.rejects(call(alice, { action: 'resource.withdraw', id: item.id, expectedManagementRevision: 'bad' }), /状态标识无效/)
  assert.deepEqual(await readFile(file), raw)
  await call(alice, { action: 'resource.withdraw', id: item.id })
  assert.equal((await call(alice, { action: 'publication.list' }) as PublishedResource[]).find(p => p.id === item.id)?.status, 'withdrawn')
}))

caseTest('management lifecycle preserves implicit withdrawal, timestamp ties and inconsistent cards', { category: 'unit', reason: 'Actual service mutations verify last-live consequences, frozen version actions, manual versus implicit restore, stable timestamp ties and explicit refusal of damaged metadata without repair.' }, async () => managementFixture(async ({ call, alice, store, root }) => {
  const item = await call(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'public' }, name: 'lifecycle', category: 'skill', toolType: null }) as PublishedResource
  const release = (version: string, withdrawn = false) => ({ version, sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01', ...(withdrawn ? { withdrawn: true, withdrawnAt: '2026-01-02' } : {}) })
  await store.update(data => { const live = data.resources[0]!; live.status = 'published'; live.versions = [release('1.0.0', true), release('2.0.0')] })
  const read = async () => checkedPublicationManagementPage(await call(alice, { action: 'publication.list', view: 'management' })).cards[0]!
  const view = await read()
  assert.deepEqual(view.versions['2.0.0']!.withdraw.effect, { kind: 'withdraw-version', version: '2.0.0', resourceWillWithdraw: true })
  await call(alice, { action: 'version.withdraw', id: item.id, version: '2.0.0', expectedManagementRevision: view.managementRevision })
  await call(alice, { action: 'resource.withdraw', id: item.id })
  const down = await read()
  assert.equal(down.publication.withdrawnImplicitly, true, 'a repeated whole withdraw cannot erase the implicit restore marker')
  assert.equal(down.versions['2.0.0']!.relist.visible, false)
  await assert.rejects(call(alice, { action: 'version.relist', id: item.id, version: '2.0.0' }), /整体下架/)
  await call(alice, { action: 'resource.relist', id: item.id, expectedManagementRevision: down.managementRevision })
  assert.deepEqual((await read()).publication.versions.map(v => !!v.withdrawn), [true, false])
  await call(alice, { action: 'resource.withdraw', id: item.id }); await call(alice, { action: 'resource.relist', id: item.id })
  assert.deepEqual((await read()).publication.versions.map(v => !!v.withdrawn), [true, false], 'manual restore does not restore individually withdrawn versions')
  await store.update(data => { const live = data.resources[0]!; live.status = 'withdrawn'; live.withdrawnImplicitly = true; live.versions = [release('1.0.0', true), release('2.0.0', true)] })
  assert.equal(((await read()).actions.relist.effect as { restoreVersion: string }).restoreVersion, '1.0.0', 'equal timestamps keep stored order')
  await call(alice, { action: 'resource.relist', id: item.id })
  assert.deepEqual((await read()).publication.versions.map(v => !!v.withdrawn), [false, true])
  await store.update(data => { const live = data.resources[0]!; live.status = 'withdrawn'; live.versions = [release('1.0.0', true)]; delete live.withdrawnImplicitly })
  const damaged = await read(), raw = await readFile(join(root, 'catalog.json'))
  assert.equal(damaged.actions.relist.enabled, false); assert.match(damaged.stateReason!, /缺少自动下架状态/)
  await assert.rejects(call(alice, { action: 'resource.relist', id: item.id }), /缺少自动下架状态/)
  assert.deepEqual(await readFile(join(root, 'catalog.json')), raw)
}))

caseTest('concurrent management writes accept one confirmation and another version change invalidates the card', { category: 'unit', reason: 'Concurrent real service commands share one displayed digest; exactly one can commit. Changes to a different version of the same publication invalidate the whole-card confirmation, while presentation-only metadata does not.' }, async () => managementFixture(async ({ call, alice, groupId, store }) => {
  const item = await call(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'concurrent', category: 'skill', toolType: null }) as PublishedResource
  const read = async () => checkedPublicationManagementPage(await call(alice, { action: 'publication.list', view: 'management' })).cards[0]!
  const original = await read()
  await store.update(data => { const live = data.resources[0]!; live.owner = { subject: alice, kind: 'personal' }; live.description = 'display-only change' })
  assert.equal((await read()).managementRevision, original.managementRevision, 'object property ordering and description do not change the management contract')
  const writes = await Promise.allSettled([
    call(alice, { action: 'resource.visibility', id: item.id, visibility: { kind: 'public' }, expectedManagementRevision: original.managementRevision }),
    call(alice, { action: 'resource.visibility', id: item.id, visibility: { kind: 'group', groupId }, expectedManagementRevision: original.managementRevision }),
  ])
  assert.equal(writes.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = writes.find(result => result.status === 'rejected') as PromiseRejectedResult
  assert.equal(rejected.reason.status, 409)
  const accepted = (writes.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<PublishedResource>).value
  assert.deepEqual((await store.read()).resources[0]!.visibility, accepted.visibility)
  await store.update(data => { const live = data.resources[0]!; live.status = 'published'; live.versions = ['1.0.0', '2.0.0'].map(version => ({ version, sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01' })) })
  const before = await read()
  await call(alice, { action: 'version.withdraw', id: item.id, version: '1.0.0', expectedManagementRevision: before.managementRevision })
  await assert.rejects(call(alice, { action: 'version.withdraw', id: item.id, version: '2.0.0', expectedManagementRevision: before.managementRevision }), { status: 409, message: '发布信息已变化，请重新核对' })
  const live = (await store.read()).resources[0]!
  assert.equal(live.status, 'published'); assert.equal(live.versions[1]!.withdrawn, undefined)
}))

for (const change of ['ownership', 'visibility', 'withdrawal'] as const) caseTest(`in-flight version publish cannot register after ${change === 'ownership' ? 'ownership transfers to another manager' : change === 'visibility' ? 'the audience changes' : 'the resource is withdrawn'}`, { category: 'unit', reason: 'A controlled real object-stat await in the service publishing path lets a second admin change ownership, visibility or withdraw before commit; persisted versions/description and the retained uploaded object prove the exact failure boundary.' }, async () => managementFixture(async ({ call, alice, bob, groupId, storage, objects, store }) => {
  const item = await call(alice, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'test-skill', category: 'skill', toolType: null }) as PublishedResource
  const bundle = skill(); bundle.definition.description = 'must not be registered'
  const manifest = manifestOf(bundle), ticket = await call(alice, { action: 'version.publish.ticket', id: item.id, version: '1.0.0', manifest }) as { uploadToken: string }
  objects.set(manifest.objectKey, { bytes: Buffer.from(JSON.stringify(bundle)), contentType: 'application/json' })
  let enteredResolve!: () => void, resumeResolve!: () => void
  const entered = new Promise<void>(resolve => { enteredResolve = resolve }), resume = new Promise<void>(resolve => { resumeResolve = resolve }), originalStat = storage.stat
  let hold = true
  storage.stat = async input => { if (hold) { hold = false; enteredResolve(); await resume } return originalStat(input) }
  const address = change === 'visibility' ? { reviewedTarget: { id: item.id, owner: item.owner, visibility: item.visibility } } : { id: item.id }
  const pending = call(alice, { action: 'version.publish', ...address, version: '1.0.0', manifest, uploadToken: ticket.uploadToken })
  const rejected = assert.rejects(pending, { status: 409, message: change === 'ownership' ? '发布归属已变化，请重新读取后发布；对象可能已上传，本次未登记新版本' : change === 'visibility' ? '共享范围已变化，请重新读取后发布；对象可能已上传，本次未登记新版本' : '资源不可发布' })
  await entered
  try {
    if (change === 'visibility') await call(bob, { action: 'resource.visibility', id: item.id, visibility: { kind: 'public' } })
    else await call(bob, change === 'ownership' ? { action: 'resource.ownership', id: item.id, owner: { kind: 'personal', subject: bob }, visibility: { kind: 'private' } } : { action: 'resource.withdraw', id: item.id })
  }
  finally { resumeResolve() }
  await rejected
  const live = (await store.read()).resources[0]!
  if (change === 'ownership') assert.deepEqual(live.owner, { kind: 'personal', subject: bob })
  else if (change === 'visibility') assert.deepEqual(live.visibility, { kind: 'public' })
  else { assert.deepEqual(live.owner, item.owner); assert.equal(live.status, 'withdrawn') }
  assert.equal(live.versions.length, 0); assert.equal(live.description, undefined)
  assert.equal(objects.has(manifest.objectKey), true, 'uploaded bytes can remain; failure does not pretend to roll back object storage')
  if (change === 'ownership') {
    const published = await store.publish({ id: item.id, ownerKey: publicationOwnerKey(live.owner), scopeKey: publicationScopeKey(live.visibility) }, '1.0.0', manifest, undefined, bob)
    assert.equal(published.description, 'must not be registered'); assert.deepEqual((await store.read()).resources[0], published, 'description and version share the same catalog commit and receipt')
  }
}))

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
const skill = (content = '---\nname: test-skill\n---\n# Skill') : ResourcePackage => {
  const primary = Buffer.from(content), attachment = Buffer.from('fixture')
  return { definition: { category: 'skill', name: 'test-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files: [
    { path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) },
    { path: 'references/help.txt', content: attachment.toString('base64'), sha256: digest(attachment) },
  ], dependencies: [] }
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
const fetchBundleFromServer = async (call: (input: unknown) => Promise<unknown>, objects: Map<string, { bytes: Buffer; contentType: string }>, id: string, version: string): Promise<ResourcePackage> => {
  await call({ action: 'resource.get', id, version, contractVersion: 2 })
  const descriptor = await call({ action: 'resource.content.resolve', reference: { id, version } }) as { key: string }
  const stored = objects.get(descriptor.key)
  if (!stored) throw new Error('test backing store miss')
  return checkedPackage(JSON.parse(stored.bytes.toString('utf8')))
}

caseTest('resource publication enforces identity, group membership, immutable versions and withdrawal', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-server-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    const { storage, objects } = makeStorage()
    await agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
    const groupId = randomUUID(), alice = randomUUID(), bob = randomUUID(), outsider = randomUUID()
    const memberships = new Map<string, string>([[alice, 'owner'], [bob, 'member']])
    const invoke = (subject: string, input: unknown) => service.call(input, { subject }, async (id, command) => {
      assert.equal(id, 'team-groups-server')
      assert.deepEqual(command, { action: 'visible-groups' })
      const role = memberships.get(subject)
      return { revision: 1, groups: role ? [{ id: groupId, name: 'Test', myRole: role, capabilities: [] }] : [] }
    })
    await assert.rejects(service.call({ action: 'catalog.list' }), /需要已验证/)
    await assert.rejects(service.call({ action: 'catalog.list' }, { subject: alice }), /名册不可用/)
    const created = await invoke(alice, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    await assert.rejects(invoke(bob, { action: 'version.publish', id: created.id, version: '1.0.0', manifest: manifestOf(skill()) }), /维护权限/)
    const described = skill()
    described.definition.description = '共享测试 Skill'
    await publishToServer(input => invoke(alice, input), objects, created.id, '1.0.0', described)
    await assert.rejects(publishToServer(input => invoke(alice, input), objects, created.id, '1.0.0', skill('---\nname: test-skill\n---\nother')), /不可覆盖/)
    const listed = await invoke(bob, { action: 'catalog.list' }) as Array<{ description?: string }>
    assert.equal(listed.length, 1)
    assert.equal(listed[0].description, '共享测试 Skill')
    await assert.rejects(invoke(outsider, { action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }), /无权获取/)
    const downloaded = await fetchBundleFromServer(input => invoke(bob, input), objects, created.id, '1.0.0')
    assert.equal(downloaded.files.length, 2)
    memberships.delete(bob)
    await assert.rejects(invoke(bob, { action: 'resource.get', id: created.id, version: '1.0.0', contractVersion: 2 }), /无权获取/)
    await invoke(alice, { action: 'resource.withdraw', id: created.id })
    assert.deepEqual(await invoke(outsider, { action: 'catalog.list' }), [])
    const managed = await invoke(alice, { action: 'publication.list' }) as Array<{ id: string; status: string }>
    assert.equal(managed.find(item => item.id === created.id)?.status, 'withdrawn')
    await assert.rejects(publishToServer(input => invoke(alice, input), objects, created.id, '1.0.1', skill()), /不可发布/)
    await assert.rejects(invoke(bob, { action: 'resource.relist', id: created.id }), /维护权限/)
    await invoke(alice, { action: 'resource.relist', id: created.id })
    assert.equal((await invoke(alice, { action: 'catalog.list' }) as unknown[]).length, 1)
    await assert.rejects(invoke(alice, { action: 'resource.relist', id: created.id }), /下架状态/)
    await invoke(alice, { action: 'resource.withdraw', id: created.id })
    await assert.rejects(invoke(alice, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'test-skill', category: 'skill', toolType: null }), /已下架/)
    const personal = await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    const redraft = await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    assert.equal(redraft.id, personal.id)
    await publishToServer(input => invoke(alice, input), objects, personal.id, '1.0.0', skill())
    assert.deepEqual(await invoke(outsider, { action: 'catalog.list' }), [])
    memberships.set(bob, 'member')
    await assert.rejects(invoke(alice, { action: 'resource.visibility', id: personal.id, visibility: { kind: 'group', groupId } }), /团队内已有同名资源/)
    const mcp = await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'test-skill', category: 'mcp', toolType: null }) as { id: string }
    const mcpBundle: ResourcePackage = { definition: { category: 'mcp', name: 'test-skill', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }, files: [], dependencies: [] }
    await publishToServer(input => invoke(alice, input), objects, mcp.id, '1.0.0', mcpBundle)
    await invoke(alice, { action: 'resource.visibility', id: mcp.id, visibility: { kind: 'group', groupId } })
    assert.equal((await invoke(bob, { action: 'catalog.list' }) as unknown[]).length, 1)
    await assert.rejects(invoke(bob, { action: 'resource.visibility', id: personal.id, visibility: { kind: 'public' } }), /维护权限/)
    await invoke(alice, { action: 'resource.visibility', id: personal.id, visibility: { kind: 'public' } })
    assert.equal((await invoke(outsider, { action: 'catalog.list' }) as unknown[]).length, 1)
    const reused = await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'public' }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string }
    assert.equal(reused.id, personal.id)
    await publishToServer(input => invoke(alice, input), objects, reused.id, '1.0.1', skill())
    assert.deepEqual((await invoke(alice, { action: 'publication.list' }) as Array<{ id: string; versions: Array<{ version: string }> }>).find(item => item.id === personal.id)?.versions.map(release => release.version), ['1.0.0', '1.0.1'])
    const regrouped = await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'group', groupId }, name: 'test-skill', category: 'skill', toolType: null }) as { id: string; visibility: { kind: string } }
    assert.equal(regrouped.id, personal.id)
    assert.equal(regrouped.visibility.kind, 'public')
    await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'solo-skill', category: 'skill', toolType: null })
    const teamSolo = await invoke(alice, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'solo-skill', category: 'skill', toolType: null }) as { id: string }
    await assert.rejects(invoke(alice, { action: 'resource.owner', id: teamSolo.id, owner: { kind: 'personal', subject: alice } }), /个人名下已有同名资源/)
    await assert.rejects(invoke(alice, { action: 'resource.owner', id: personal.id, owner: { kind: 'group', groupId } }), /团队内已有同名资源/)
    await assert.rejects(invoke(bob, { action: 'resource.owner', id: teamSolo.id, owner: { kind: 'personal', subject: bob } }), /维护权限/)
    await assert.rejects(invoke(alice, { action: 'resource.owner', id: teamSolo.id, owner: { kind: 'group', groupId: 'not-a-uuid' } }), /无效归属/)
    const teamFree = await invoke(alice, { action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'free-skill', category: 'skill', toolType: null }) as { id: string }
    const toPersonal = await invoke(alice, { action: 'resource.owner', id: teamFree.id, owner: { kind: 'personal', subject: alice } }) as { owner: { kind: string; subject?: string } }
    assert.equal(toPersonal.owner.kind, 'personal'); assert.equal(toPersonal.owner.subject, alice)
    const toTeam = await invoke(alice, { action: 'resource.owner', id: teamFree.id, owner: { kind: 'group', groupId } }) as { owner: { kind: string; groupId?: string } }
    assert.equal(toTeam.owner.kind, 'group'); assert.equal(toTeam.owner.groupId, groupId)
    const soloFree = await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'solo-free', category: 'skill', toolType: null }) as { id: string }
    const moved = await invoke(alice, { action: 'resource.ownership', id: soloFree.id, owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId } }) as { owner: { kind: string; groupId?: string }; visibility: { kind: string; groupId?: string } }
    assert.equal(moved.owner.kind, 'group'); assert.equal(moved.owner.groupId, groupId)
    assert.equal(moved.visibility.kind, 'group'); assert.equal(moved.visibility.groupId, groupId)
    await invoke(alice, { action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'solo-free', category: 'skill', toolType: null })
    await assert.rejects(invoke(alice, { action: 'resource.ownership', id: soloFree.id, owner: { kind: 'personal', subject: alice }, visibility: { kind: 'public' } }), /个人名下已有同名资源/)
    const ownershipListing = await invoke(alice, { action: 'publication.list' }) as Array<{ id: string; owner: { kind: string; groupId?: string }; visibility: { kind: string; groupId?: string } }>
    const soloRecord = ownershipListing.find(item => item.id === soloFree.id)!
    assert.equal(soloRecord.owner.kind, 'group', 'a rejected ownership change leaves both fields untouched')
    assert.equal(soloRecord.visibility.kind, 'group', 'a rejected ownership change leaves both fields untouched')
    await assert.rejects(invoke(alice, { action: 'resource.ownership', id: soloFree.id, owner: { kind: 'personal', subject: alice }, visibility: { kind: 'group', groupId: 'not-a-uuid' } }), /无效归属或共享范围/)
    await writeFile(join(root, 'catalog.json'), JSON.stringify({ schemaVersion: 1, resources: [{ ...personal, owner: { kind: 'unknown' } }] }))
    await assert.rejects(invoke(alice, { action: 'catalog.list' }), /资源目录损坏/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Hook sharing is rejected while retained native data and publication catalogs remain readable', { category: 'unit', reason: 'Retained Hook fixtures verify disabled sharing operations cannot invalidate data or enter another resource through dependencies.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-retained-hook-'))
  try {
    const subject = randomUUID(), id = randomUUID()
    const definition: ResourcePackage['definition'] = { category: 'hook', name: 'hooks.yaml', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'version: 1\nhooks:\n  - id: audit\n    event: before_tool_call\n    enabled: false\n    run: {type: command, argv: [audit-tool]}\n' } }
    const hookBundle: ResourcePackage = { definition, files: [], dependencies: [] }
    const raw = JSON.stringify(hookBundle)
    const retained: PublishedResource = { id, owner: { kind: 'personal', subject }, visibility: { kind: 'public' }, name: definition.name, category: 'hook', toolType: 'icode', status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
    const { storage, objects } = makeStorage()
    const serviceRoot = join(root, 'service'), store = resourcePublicationStore(serviceRoot, storage)
    await store.update(data => { data.resources.push(retained) })
    const localRoot = join(root, 'agent-resources', 'data')
    const localStore = configurationResourceStore(localRoot)
    const localState = await localStore.save(definition, null)
    const local = localResourceLibrary(localRoot)
    await local.initialize()
    const catalogFile = join(localRoot, 'configuration-resources.json')
    const localBytes = await readFile(catalogFile, 'utf8')
    assert.deepEqual((await local.list()).catalog, localState)
    await assert.rejects(preparePackage(localState.resources[0]), /Hook 不属于共享资源类型/)
    assert.throws(() => checkedPackage(hookBundle), /Hook 不属于共享资源类型/)
    await assert.rejects(local.obtain(retained, hookBundle, '1.0.0'), /Hook 不属于共享资源类型/)
    assert.equal(await readFile(catalogFile, 'utf8'), localBytes)

    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    await agentResourcesServer(ctx, { dataDir: serviceRoot, objectStorage: storage })
    const invoke = (input: unknown) => service.call(input, { subject }, async () => ({ groups: [] }))
    assert.deepEqual(await invoke({ action: 'catalog.list' }), [])
    assert.deepEqual(await invoke({ action: 'publication.list' }), [])
    await assert.rejects(invoke({ action: 'resource.create', owner: retained.owner, visibility: retained.visibility, name: retained.name, category: 'hook', toolType: 'icode' }), /Hook 不属于共享资源类型/)
    await assert.rejects(invoke({ action: 'resource.get', id, version: '1.0.0', contractVersion: 2 }), /Hook 不属于共享资源类型/)
    await assert.rejects(invoke({ action: 'version.publish', id, version: '2.0.0', manifest: manifestOf(hookBundle) }), /Hook 不属于共享资源类型/)
    await assert.rejects(invoke({ action: 'resource.visibility', id, visibility: { kind: 'private' } }), /Hook 不属于共享资源类型/)
    const created = await invoke({ action: 'resource.create', owner: retained.owner, visibility: retained.visibility, name: 'test-skill', category: 'skill', toolType: null }) as PublishedResource
    await assert.rejects(invoke({ action: 'version.publish', id: created.id, version: '1.0.0', manifest: manifestOf({ ...skill(), dependencies: [{ resourceId: id, version: '1.0.0' }] }) }), /资源依赖版本不可获取/)
    await publishToServer(invoke, objects, created.id, '1.0.0', skill())
    const allowedDefinitions: ResourcePackage['definition'][] = [
      { category: 'agent', name: 'Code', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'name: Code\ninstructions: Review code\n' } },
      { category: 'model', name: 'Default model', toolType: 'pi', payload: { kind: 'native', format: 'json', content: '{"defaultProvider":"openai","defaultModel":"gpt-4"}' } },
      { category: 'mcp', name: 'shared-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } },
      { category: 'plugin', name: 'Plugins', toolType: 'opencode', payload: { kind: 'native', format: 'jsonc', content: '{"plugins":["@example/agent-plugin@1.2.3"]}' } },
    ]
    for (const definition of allowedDefinitions) {
      if (definition.payload.kind === 'skill') throw new Error('This fixture covers non-Skill templates')
      const bundle = await preparePackage({ ...definition, payload: definition.payload, id: randomUUID(), revision: 'local' })
      const item = await invoke({ action: 'resource.create', owner: retained.owner, visibility: retained.visibility, name: definition.name, category: definition.category, toolType: definition.toolType }) as PublishedResource
      await publishToServer(invoke, objects, item.id, '1.0.0', bundle)
      assert.deepEqual(await fetchBundleFromServer(invoke, objects, item.id, '1.0.0'), bundle)
    }
    assert.deepEqual((await invoke({ action: 'catalog.list' }) as PublishedResource[]).map(item => item.category).sort(), ['agent', 'mcp', 'model', 'plugin', 'skill'])
    assert.deepEqual((await store.read()).resources.find(item => item.id === id), retained)
    await invoke({ action: 'resource.withdraw', id })
    assert.equal((await store.read()).resources.find(item => item.id === id)?.status, 'withdrawn')
    await assert.rejects(invoke({ action: 'resource.relist', id }), /Hook 不属于共享资源类型/)
    assert.equal((await store.read()).resources.find(item => item.id === id)?.status, 'withdrawn')
    await writeFile(join(serviceRoot, 'catalog.json'), '{damaged')
    await assert.rejects(invoke({ action: 'catalog.list' }), SyntaxError)
    await writeFile(catalogFile, '{damaged')
    await assert.rejects(local.list(), (reason: unknown) => (reason as { code?: unknown })?.code === pluginStateErrorCode)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('package rejects traversal, mismatched bytes and inline MCP credentials', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, () => {
  const bundle = skill()
  assert.equal(checkedPackage(bundle).files.length, 2)
  assert.throws(() => checkedPackage({ ...bundle, files: [{ ...bundle.files[0], path: '../secret' }] }), /路径/)
  assert.throws(() => checkedPackage({ ...bundle, files: [{ ...bundle.files[0], path: 'CON.txt' }] }), /路径/)
  assert.throws(() => checkedPackage({ ...bundle, files: [...bundle.files, { ...bundle.files[1], path: 'REFERENCES/help.txt' }] }), /路径/)
  assert.throws(() => checkedPackage({ ...bundle, files: [{ ...bundle.files[0], sha256: '0'.repeat(64) }] }), /摘要/)
  assert.throws(() => checkedPackage({ ...bundle, files: [{ ...bundle.files[0], privateToken: 'secret' }] }), /路径或摘要/)
  assert.throws(() => checkedPackage({ ...bundle, definition: { ...bundle.definition, toolType: 'codex' } }), /通用工具类型/)
  assert.throws(() => checkedPackage({ definition: { category: 'mcp', name: 'http', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer secret' } } }, files: [], dependencies: [] }), /凭据或参数引用/)
  assert.equal(checkedPackage({ definition: { category: 'mcp', name: 'http', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }, files: [], dependencies: [] }).definition.category, 'mcp')
  assert.equal(checkedPackage({ definition: { category: 'mcp', name: 'http', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: '${credential:API_TOKEN}' } } }, files: [], dependencies: [] }).definition.category, 'mcp')
  assert.throws(() => checkedPackage({ definition: { category: 'mcp', name: 'local', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: '/usr/bin/node', args: ['--token=secret'] } }, files: [], dependencies: [] }), /stdio/)
})

caseTest('local library creates validated iCode model definitions ready for publication', { category: 'unit', reason: 'Temporary resource catalog verifies wizard input validation, native YAML drafting, same-name coexistence and credential projection at prepare.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-model-'))
  try {
    const local = localResourceLibrary(root)
    await assert.rejects(local.createModel({ name: 'x', provider: '中文服务商', modelId: 'm' }), /服务商（可打印 ASCII）/)
    await assert.rejects(local.createModel({ name: 'x', provider: 'openai', modelId: '' }), /请填写/)
    const customProvider = await local.createModel({ name: 'custom-provider-model', provider: 'vertex-ai', modelId: 'gemini-2.5-pro' })
    assert.equal((customProvider.payload as { kind: string; content: string }).content.includes('provider: vertex-ai'), true)
    const created = await local.createModel({ name: '团队评审模型', provider: 'anthropic', modelId: 'claude-sonnet-4-5', baseUrl: 'https://fixture.example/v1', apiKey: 'sk-fixture', description: '评审用模型' })
    assert.equal(created.category, 'model'); assert.equal(created.toolType, 'icode')
    const ascii = await local.createModel({ name: 'review-model', provider: 'openai', modelId: 'gpt-5.2' })
    const native = ascii.payload as { kind: string; content: string }
    assert.equal(native.content.startsWith('id: review-model\n'), true)
    const bundle = await preparePackage(created)
    assert.equal(bundle.definition.name, '团队评审模型'); assert.equal(bundle.definition.description, '评审用模型')
    const payload = bundle.definition.payload as { kind: string; content: string }
    assert.match(payload.content, /^id: model-[0-9a-f]{8}$/m)
    assert.equal(payload.content.includes('provider: anthropic'), true)
    assert.equal(payload.content.includes('sk-fixture'), false)
    assert.equal(payload.content.includes('${credential:MODEL_API_KEY}'), true)
    const namesake = await local.createModel({ name: '团队评审模型', provider: 'openai', modelId: 'm' })
    assert.notEqual(namesake.id, created.id)
    const renamed = await local.updateModel(created.id, { name: 'review-model', provider: 'openai', modelId: 'm' })
    assert.equal(renamed.name, 'review-model')
    assert.match((renamed.payload as { kind: string; content: string }).content, /^id: model-[0-9a-f]{8}$/m)
    const withAdvanced = await local.createModel({
      name: 'advanced-model', provider: 'openai', modelId: 'gpt-5',
      api_style: 'responses', max_context_tokens: 128000, max_output_tokens: 16000,
      vision: true, http_read_timeout: 450, thinking_block_binding: 'drop_block',
    })
    const advContent = (withAdvanced.payload as { kind: string; content: string }).content
    assert.match(advContent, /api_style: responses/)
    assert.match(advContent, /max_context_tokens: 128000/)
    assert.match(advContent, /http_read_timeout: 450/)
    assert.match(advContent, /vision: true/)
    const advBundle = await preparePackage(withAdvanced)
    assert.match((advBundle.definition.payload as { kind: string; content: string }).content, /http_read_timeout: 450/)
    const advUpdated = await local.updateModel(withAdvanced.id, {
      name: 'advanced-model', provider: 'openai', modelId: 'gpt-5',
      max_context_tokens: 256000, vision: false, api_style: null,
    })
    const advAfter = (advUpdated.payload as { kind: string; content: string }).content
    assert.match(advAfter, /max_context_tokens: 256000/)
    assert.match(advAfter, /vision: false/)
    assert.equal(advAfter.includes('api_style:'), false, '传 null 应移除该字段以恢复默认值')
    assert.match(advAfter, /http_read_timeout: 450/, '未传入的既有共享高级字段必须原样保留')
    assert.match(advAfter, /thinking_block_binding: drop_block/, '未传入的既有共享高级字段必须原样保留')
    await assert.rejects(local.createModel({ name: 'bad-tokens', provider: 'openai', modelId: 'm', max_context_tokens: 1000, max_output_tokens: 2000 }), /最大输出词元必须小于最大上下文词元/)
    await assert.rejects(local.updateModel(withAdvanced.id, { name: 'advanced-model', provider: 'openai', modelId: 'gpt-5', verify_ssl: false }), /无效的模型定义字段/)
    await assert.rejects(local.updateModel(randomUUID(), { name: 'x', provider: 'openai', modelId: 'm' }), /仅支持编辑/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP publish preparation extracts known local credential values', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const original = { id: randomUUID(), revision: 'local', category: 'mcp', name: 'http', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer local-secret' } } } as SharedConfigurationResource
  const bundle = await preparePackage(original)
  assert.equal(bundle.definition.payload.kind, 'mcp')
  if (bundle.definition.payload.kind !== 'mcp') return
  assert.equal(bundle.definition.payload.headers?.Authorization, '${credential:AUTHORIZATION}')
  assert.equal(JSON.stringify(bundle).includes('local-secret'), false)
  const stdio = await preparePackage({ ...original, name: 'stdio', payload: { kind: 'mcp', transport: 'stdio', command: 'node', args: ['/home/alice/server.js', '--token=local-secret'], env: { API_TOKEN: 'local-secret' } } })
  if (stdio.definition.payload.kind !== 'mcp') throw new Error('expected MCP')
  assert.deepEqual(stdio.definition.payload.args, ['${parameter:ARG_1}', '${parameter:ARG_2}'])
  assert.equal(stdio.definition.payload.env?.API_TOKEN, '${credential:API_TOKEN}')
  assert.equal(JSON.stringify(stdio).includes('/home/alice'), false)
})

caseTest('damaged acquisition records block Manager edits instead of dropping protection', { category: 'unit', reason: 'A corrupt acquisition file must fail explicitly before the Manager can modify a downloaded definition.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-corrupt-acquisition-'))
  try {
    await writeFile(join(root, 'acquired.json'), JSON.stringify([{ localId: randomUUID() }]))
    await assert.rejects(isAcquiredResource(root, randomUUID()), /获取记录损坏/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Skill publication no longer applies the former 2 MiB channel gate after moving to object storage', { category: 'unit', reason: '2026-10-31 团队发布改为对象存储整包上传，2 MiB 原始字节门已移除；大于 2 MiB 的 skill 制品可完整 preparePackage，实际上限由对象存储 maxUploadBytes 决定。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-oversized-skill-'))
  try {
    const skillDirectory = join(root, 'skill')
    await mkdir(skillDirectory)
    const primary = '---\nname: test-skill\n---\n# Skill'
    await writeFile(join(skillDirectory, 'SKILL.md'), primary)
    await writeFile(join(skillDirectory, 'large.bin'), Buffer.alloc(2 * 1024 * 1024 + 1))
    const catalog = await configurationResourceStore(join(root, 'catalog')).save({ category: 'skill', name: 'test-skill', toolType: null, payload: { kind: 'skill', directory: skillDirectory, content: primary } }, null)
    const resource = catalog.resources[0]!
    const bundle = await preparePackage(resource)
    assert.ok(bundle.files.some(file => file.path === 'large.bin'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource migration keeps IDs, revisions and applications and rejects divergence', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-migration-'))
  try {
    const manager = join(root, 'agent-management', 'data'), resources = join(root, 'agent-resources', 'data')
    const original = configurationResourceStore(manager)
    let catalog = await original.save({ category: 'mcp', name: 'fixture', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }, null)
    const item = catalog.resources[0]
    catalog = await original.bind({ resourceId: item.id, target: 'codex', category: 'mcp', nativeId: 'fixture', appliedRevision: item.revision }, catalog.revision!)
    const v2 = JSON.stringify({ version: 2, resources: catalog.resources, applications: catalog.applications })
    await writeFile(join(manager, 'configuration-resources.json'), v2)
    await declareConfigurationWriter(manager, 'agent-management')
    await declareConfigurationWriter(resources, 'agent-resources')
    await initializeConfigurationLibrary(resources)
    assert.equal(await readFile(join(manager, 'configuration-resources.json'), 'utf8'), v2)
    await initializeConfigurationLibrary(resources)
    assert.deepEqual(await configurationResourceStore(resources).read(), catalog)
    const file = join(resources, 'configuration-resources.json')
    const raw = JSON.parse(await readFile(file, 'utf8'))
    raw.applications = []
    await writeFile(file, JSON.stringify(raw))
    await initializeConfigurationLibrary(resources)
    assert.equal((await configurationResourceStore(resources).read()).applications.length, 0)
    await writeFile(join(manager, 'configuration-resources.json'), '{broken')
    await assert.rejects(initializeConfigurationLibrary(resources), (reason: unknown) => /SyntaxError|JSON|损坏/.test(String(reason)) && (reason as { code?: unknown })?.code === pluginStateErrorCode)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('obtaining a full Skill verifies bytes and leaves applied revisions unchanged on update', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-client-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data')
    const local = localResourceLibrary(dataDir)
    await local.initialize()
    const id = randomUUID()
    const first = skill()
    const raw = JSON.stringify(first)
    const entry = { id, owner: { kind: 'personal' as const, subject: 'alice' }, visibility: { kind: 'public' as const }, name: 'test-skill', category: 'skill' as const, toolType: null, status: 'published' as const, createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
    const obtained = await local.obtain(entry, first, '1.0.0')
    const record = (await local.list()).catalog.resources.find(item => item.id === obtained.localId)!
    assert.equal(record.payload.kind, 'skill')
    if (record.payload.kind !== 'skill') throw new Error('expected skill')
    assert.equal(await readFile(join(record.payload.directory, 'references/help.txt'), 'utf8'), 'fixture')
    const copy = await local.copy(record.id, 'test-skill-local')
    assert.notEqual(copy.resource?.id, record.id)
    if (copy.resource?.payload.kind !== 'skill') throw new Error('expected copied Skill')
    assert.match(await readFile(join(copy.resource.payload.directory, 'SKILL.md'), 'utf8'), /name: test-skill-local/)
    assert.match(await readFile(join(record.payload.directory, 'SKILL.md'), 'utf8'), /name: test-skill/)
    assert.equal((await local.list()).derived[0].publicationId, id)
    const store = configurationResourceStore(dataDir)
    const linked = await store.bind({ resourceId: record.id, target: 'codex', category: 'skill', nativeId: 'test-skill', appliedRevision: record.revision }, copy.catalog.revision!)
    const second = skill('---\nname: test-skill\n---\n# Updated')
    const secondRaw = JSON.stringify(second)
    entry.versions.push({ version: '2.0.0', sha256: digest(secondRaw), bytes: Buffer.byteLength(secondRaw), credentialRefs: [], createdAt: new Date().toISOString() })
    const refreshed = await local.obtain(entry, second, '2.0.0')
    assert.equal(refreshed.localId, record.id)
    assert.equal(refreshed.catalog.applications[0].appliedRevision, linked.applications[0].appliedRevision)
    assert.notEqual(refreshed.catalog.resources[0].revision, linked.applications[0].appliedRevision)
    await assert.rejects(local.remove(record.id), /仍应用于/)
    await store.unbind('codex', 'skill', 'test-skill', record.id, refreshed.catalog.revision!)
    await local.remove(record.id)
    assert.equal((await local.list()).catalog.resources.some(item => item.id === record.id), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('managed Skill installation preserves attachments and refuses same-name or modified targets', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-native-skill-'))
  try {
    const data = join(root, 'agent-resources', 'data'), native = join(root, 'native')
    const local = localResourceLibrary(data); await local.initialize()
    const id = randomUUID(), bundle = skill()
    const script = Buffer.from('#!/bin/sh\nexit 0\n')
    bundle.files.push({ path: 'scripts/run.sh', content: script.toString('base64'), sha256: digest(script), executable: true })
    const raw = JSON.stringify(bundle)
    const resource = { id, owner: { kind: 'personal' as const, subject: 'alice' }, visibility: { kind: 'public' as const }, name: 'test-skill', category: 'skill' as const, toolType: null, status: 'published' as const, createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
    const acquired = await local.obtain(resource, bundle, '1.0.0')
    const source = (await local.list()).catalog.resources.find(item => item.id === acquired.localId)!.payload
    if (source.kind !== 'skill') throw new Error('expected Skill')
    const planned = await planManagedSkillInstall(data, source.directory, native, 'test-skill', acquired.localId)
    assert.equal(planned.existing, false)
    const installed = await installManagedSkill(data, source.directory, native, 'test-skill', acquired.localId)
    assert.equal(await readFile(join(installed.target, 'references/help.txt'), 'utf8'), 'fixture')
    if (process.platform !== 'win32') assert.equal((await stat(join(installed.target, 'scripts/run.sh'))).mode & 0o111, 0o100)
    assert.equal((await planManagedSkillInstall(data, source.directory, native, 'test-skill', acquired.localId)).existing, true)
    await chmod(join(installed.target, 'scripts/run.sh'), 0o600)
    if (process.platform !== 'win32') await assert.rejects(installManagedSkill(data, source.directory, native, 'test-skill', acquired.localId), /本地修改/)
    await chmod(join(installed.target, 'scripts/run.sh'), 0o700)
    await writeFile(join(installed.target, 'references/help.txt'), 'locally changed')
    await assert.rejects(installManagedSkill(data, source.directory, native, 'test-skill', acquired.localId), /本地修改/)
    const other = join(root, 'other-native', 'skills', 'test-skill')
    await mkdir(other, { recursive: true }); await writeFile(join(other, 'SKILL.md'), bundle.definition.payload.kind === 'skill' ? bundle.definition.payload.content : '')
    await assert.rejects(installManagedSkill(data, source.directory, join(root, 'other-native'), 'test-skill', acquired.localId), /同名目录/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('oversized Skill package is obtained and installed after the size gates were removed', { category: 'unit', reason: '2026-10-21 维护者批准取消入库闸与安装闸的 2 MiB 检查：大于 2 MiB 的 skill 制品可完整 obtain 与安装；下载闸 100 MiB 仍为上限。回归证明取消后大包通过、修改检测等其他校验不被掩盖。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-oversized-install-'))
  try {
    const data = join(root, 'agent-resources', 'data'), native = join(root, 'native')
    const local = localResourceLibrary(data); await local.initialize()
    const id = randomUUID(), bundle = skill()
    const big = Buffer.alloc(3 * 1024 * 1024)
    bundle.files.push({ path: 'assets/big.bin', content: big.toString('base64'), sha256: digest(big) })
    const raw = JSON.stringify(bundle)
    const resource = { id, owner: { kind: 'personal' as const, subject: 'alice' }, visibility: { kind: 'public' as const }, name: 'test-skill', category: 'skill' as const, toolType: null, status: 'published' as const, createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
    const acquired = await local.obtain(resource, bundle, '1.0.0')
    const source = (await local.list()).catalog.resources.find(item => item.id === acquired.localId)!.payload
    if (source.kind !== 'skill') throw new Error('expected Skill')
    const installed = await installManagedSkill(data, source.directory, native, 'test-skill', acquired.localId)
    assert.equal((await readFile(join(installed.target, 'assets/big.bin'))).length, 3 * 1024 * 1024)
    await writeFile(join(installed.target, 'assets/big.bin'), 'tampered')
    await assert.rejects(installManagedSkill(data, source.directory, native, 'test-skill', acquired.localId), /本地修改/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('client and Service artifacts carry the Agent resource plugin manifests', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-pack-'))
  try {
    const client = await packAgentResources('1.2.3', join(root, 'client.json'))
    await packAgentResourcesService('1.2.3', join(root, 'server.json'))
    assert.equal(client.manifest.id, 'agent-resources')
    assert.ok(client.manifest.capabilities?.includes('resource-library-v3'))
    const serverRequirement = client.manifest.dependencies!.find(dependency => dependency.componentId === 'agent-resources-server')!
    for (const suffix of ['', '-test.1']) {
      for (const previous of ['1.0.43', '1.0.48', '1.0.49', '1.0.52', '1.0.53', '1.0.54', '1.0.55', '1.0.56']) {
        assert.equal(dependencySatisfied(previous + suffix, serverRequirement.range), false, `服务端 ${previous}${suffix} 不支持广场单卡检查更新`)
      }
      assert.equal(dependencySatisfied('1.0.57' + suffix, serverRequirement.range), true)
    }
    assert.equal(dependencySatisfied('1.0.32', serverRequirement.range), false, 'the older server cannot satisfy the management-view consumer')
    assert.equal(dependencySatisfied('1.0.33', serverRequirement.range), false, 'the previous candidate lacks the current page contract')
    assert.equal(dependencySatisfied('1.0.38', serverRequirement.range), false, 'the previous server lacks the fresh single-resource detail action')
    assert.equal(dependencySatisfied('1.0.39', serverRequirement.range), false, 'older servers cannot validate MCP program distributions')
    assert.equal(dependencySatisfied('1.0.40', serverRequirement.range), false)
    assert.equal(dependencySatisfied('1.0.41', serverRequirement.range), false)
    assert.equal(dependencySatisfied('1.0.42-test.1', serverRequirement.range), false, 'the published old Service lacks mcpDistributionVersion')
    assert.equal(dependencySatisfied('1.0.42', serverRequirement.range), false)
    const managerRequirement = client.manifest.dependencies!.find(dependency => dependency.componentId === 'agent-management')!
    for (const suffix of ['', '-test.1']) {
      for (const previous of ['2.0.26', '2.0.33', '2.0.34', '2.0.38', '2.0.39']) assert.equal(dependencySatisfied(previous + suffix, managerRequirement.range), false)
      assert.equal(dependencySatisfied('2.0.40' + suffix, managerRequirement.range), false)
      assert.equal(dependencySatisfied('2.0.41' + suffix, managerRequirement.range), true)
    }
    assert.ok(managerRequirement.actions?.includes('skill.discovery.locations'))
    assert.ok(managerRequirement.actions?.includes('resource.skill.capability'))
    const projectRequirement = client.manifest.dependencies!.find(dependency => dependency.componentId === 'project-management')!
    assert.ok(projectRequirement.actions?.includes('binding.member-list'))
    for (const suffix of ['', '-test.1']) {
      assert.equal(dependencySatisfied('1.0.59' + suffix, projectRequirement.range), false)
      assert.equal(dependencySatisfied('1.0.60' + suffix, projectRequirement.range), false)
      assert.equal(dependencySatisfied('1.0.61' + suffix, projectRequirement.range), false)
      assert.equal(dependencySatisfied('1.0.62' + suffix, projectRequirement.range), false)
      assert.equal(dependencySatisfied('1.0.63' + suffix, projectRequirement.range), true)
    }
    assert.equal(dependencySatisfied('2.0.21', managerRequirement.range), false, 'older managers cannot materialize MCP distributions')
    assert.equal(dependencySatisfied('2.0.22', managerRequirement.range), false)
    assert.equal(dependencySatisfied('2.0.23-test.1', managerRequirement.range), false, 'older managers do not export MCP recovery actions')
    assert.equal(dependencySatisfied('2.0.23', managerRequirement.range), false)
    assert.equal(dependencySatisfied('2.0.24-test.1', managerRequirement.range), false)
    assert.equal(dependencySatisfied('2.0.24', managerRequirement.range), false)
    assert.equal(dependencySatisfied('2.0.25-test.1', managerRequirement.range), false)
    assert.equal(dependencySatisfied('2.0.25', managerRequirement.range), false)
    const coreRequirement = client.manifest.dependencies!.find(dependency => dependency.componentId === 'client-core')!
    for (const suffix of ['', '-test.1']) {
      for (const previous of ['1.0.72', '1.0.78']) assert.equal(dependencySatisfied(previous + suffix, coreRequirement.range), false)
      assert.equal(dependencySatisfied('1.0.79' + suffix, coreRequirement.range), true)
    }
    assert.equal(dependencySatisfied('1.0.68', coreRequirement.range), false, 'older Core uploads do not attest the trusted upload context')
    assert.equal(dependencySatisfied('1.0.69', coreRequirement.range), false)
    assert.equal(dependencySatisfied('1.0.70-test.1', coreRequirement.range), false)
    assert.equal(dependencySatisfied('1.0.70', coreRequirement.range), false)
    assert.equal(dependencySatisfied('1.0.71-test.1', coreRequirement.range), false)
    assert.equal(dependencySatisfied('1.0.71', coreRequirement.range), false)
    assert.equal((JSON.parse(await readFile(join(root, 'server.json'), 'utf8')) as { componentId: string }).componentId, 'agent-resources-server')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('acquired V2 MCP stays protected after cutover and cannot bypass managed application', { category: 'unit', reason: 'Isolated component contracts, temporary files and injected dependencies verify package and local store behavior.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-apply-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data'), local = localResourceLibrary(dataDir)
    const bundle: ResourcePackage = { definition: { category: 'mcp', name: 'fixture', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }, files: [], dependencies: [] }
    const raw = JSON.stringify(bundle), id = randomUUID()
    const resource = { id, owner: { kind: 'personal' as const, subject: 'alice' }, visibility: { kind: 'public' as const }, name: 'fixture', category: 'mcp' as const, toolType: null, status: 'published' as const, createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
    await local.initialize()
    const fetched = await local.obtain(resource, bundle, '1.0.0')
    const store = configurationResourceStore(dataDir)
    let writes = 0
    const document: ConfigurationDocument = { resource: { id: 'mcp:fixture', name: 'fixture', scope: 'user' }, content: 'https://example.test/mcp', revision: 'native-1', format: 'toml', native: {} }
    const port = { target: 'codex', toolType: 'codex', categories: ['mcp'], list: async () => [], read: async () => document, groups: () => [], patch: (_category: unknown, _document: unknown, content: string) => content, validate() {},
      definition: (_category: unknown, _document: unknown, content: string) => ({ category: 'mcp' as const, name: 'fixture', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: content } }),
      applyDefinition: async () => document,
      save: async (_category: unknown, _document: unknown, content: string) => { writes++; return { ...document, content, revision: 'native-2' } },
    } as ConfigurationPort
    const client = { read: store.read, save: store.save, bind: store.bind, unbind: (t: string, c: any, n: string, rid: string, r: string) => store.unbind(t, c, n, rid, r), isAcquired: (value: string) => isAcquiredResource(dataDir, value) }
    const manager = configurationLibrary(port, client, 'codex')
    await manager.read()
    const acquired = fetched.catalog.resources[0]
    await assert.rejects(manager.save('mcp', document, document.content, acquired), /我的资源/)
    assert.equal(writes, 0)
    const application = { resourceId: acquired.id, target: 'codex', category: 'mcp', nativeId: document.resource.id, appliedRevision: acquired.revision, created: true }
    await writeFile(join(dataDir, 'configuration-resources.json'), JSON.stringify({ version: 2, resources: [acquired], applications: [application] }))
    await declareConfigurationWriter(dataDir, 'agent-resources')
    await declareConfigurationWriter(join(root, 'agent-management', 'data'), 'agent-management')
    assert.equal((await local.initialize()).state, 'ready')
    await manager.read()
    assert.equal(manager.linked('mcp', document.resource.id)?.resource.id, acquired.id)
    await assert.rejects(manager.save('mcp', document, 'https://changed.test/mcp'), /不可直接修改/)
    assert.equal(writes, 0, 'the native adapter is not called after a protected definition edit')
    assert.deepEqual((await store.read()).applications, [application])
  } finally { await rm(root, { recursive: true, force: true }) }
})


caseTest('单卡检查只返回可见的最后发布版且不读取获取记录', {
  category: 'unit', reason: '真实服务入口和隔离的损坏获取记录验证读取边界、权限、撤回与协议校验。',
}, async () => managementFixture(async ({ root, call, alice, bob, groupId, store }) => {
  const publicationId = randomUUID(), recordedVersion = '9.0'
  const request = { action: 'catalog.check-update', publicationId, recordedVersion }
  const version = { version: recordedVersion, bytes: 1, sha256: 'a'.repeat(64), credentialRefs: ['private'], createdAt: '2026-02-02' }
  const resource: PublishedResource = {
    id: publicationId, name: '检查', category: 'skill', toolType: null, createdAt: '2026-01-01', status: 'published',
    owner: { kind: 'personal', subject: alice }, visibility: { kind: 'group', groupId },
    versions: [{ ...version, withdrawn: true }, { ...version, version: '2', createdAt: '2026-02-01' },
      { ...version, version: '1', createdAt: '2026-01-01', publishedBy: alice }, { ...version, version: '3', withdrawn: true }],
  }
  const unavailable = { state: 'unavailable', publicationId, recordedVersion }
  const identity = { publicationId, recordedVersion, category: 'skill', toolType: null }
  const ready = { ...identity, state: 'ready', recordedVersionVisible: false, candidate: { version: '1', sha256: version.sha256, bytes: 1, publishedBy: alice } }
  const save = () => store.update(data => { data.resources = [resource] })
  await writeFile(join(root, 'account-acquisitions.json'), '[{}]')
  assert.deepEqual(await call(bob, request), unavailable)
  await save()
  assert.deepEqual(await call(bob, request, async () => ({ groups: [] })), unavailable)
  assert.deepEqual(await call(bob, request, async () => ({ groups: [{ id: groupId, myRole: 'member' }] })), ready)
  assert.deepEqual(await call(alice, request), { ...ready, recordedVersionVisible: true })
  await assert.rejects(call(bob, request, async () => null), /团队名册响应无效/)
  resource.versions[0]!.bytes = 0
  await save()
  assert.deepEqual(await call(bob, request), ready)
  await assert.rejects(call(alice, request), /版本回复无效/)
  resource.versions[0]!.bytes = 1
  resource.versions[1]!.bytes = 0
  await save()
  await assert.rejects(call(bob, request), /版本回复无效/)
  resource.versions[1]!.bytes = 1
  for (const entry of resource.versions) entry.withdrawn = true
  await save()
  assert.deepEqual(await call(bob, request), unavailable)
  assert.deepEqual(await call(alice, request), { ...identity, state: 'no-version' })
  resource.versions[1]!.withdrawn = false
  for (const status of ['withdrawn', 'draft'] as const) {
    resource.status = status
    await save()
    assert.deepEqual(await call(alice, request), unavailable)
  }
  resource.status = 'published'
  resource.category = 'hook'
  await save()
  assert.deepEqual(await call(alice, request), unavailable)
  await writeFile(join(root, 'catalog.json'), '{}')
  await assert.rejects(call(alice, request), /资源目录损坏/)
  for (const invalid of [{ ...request, subject: alice }, { ...request, publicationId: 'a'.repeat(36) }, { ...request, recordedVersion: '' }]) {
    await assert.rejects(call(alice, invalid, async () => null), /无效资源更新检查请求/)
  }
  const invalidPage = { action: 'catalog.page', query: { page: 0, pageSize: 10 } }
  await assert.rejects(call(alice, invalidPage, async () => null), /团队名册响应无效/)
  await assert.rejects(call(alice, invalidPage), /资源目录损坏/)
}))

caseTest('广场详情仅统计获准资源，空页仍校验获取记录', {
  category: 'unit', reason: '用跨版本重复记录验证存储去重与目标范围，核对服务入口的统计参数和错误顺序。',
}, async t => managementFixture(async ({ root, call, alice, bob, store, acquisitions }) => {
  const id = randomUUID(), other = randomUUID(), file = join(root, 'account-acquisitions.json')
  const resource: PublishedResource = { id, name: '目标', category: 'skill', toolType: null, status: 'published', createdAt: '2026-01-01',
    owner: { kind: 'personal', subject: alice }, visibility: { kind: 'public' },
    versions: [{ version: '1', bytes: 1, sha256: 'b'.repeat(64), credentialRefs: [], createdAt: '2026-01-01' }] }
  await store.update(data => { data.resources.push(resource, { ...resource, id: other, name: '其他', visibility: { kind: 'private' } }) })
  const entry = { kind: 'shared', subject: alice, publicationId: id, version: '1', category: 'skill', name: resource.name, acquiredAt: '2026-01-01' }
  await writeFile(file, JSON.stringify([entry, { ...entry, version: '2' }, { ...entry, subject: bob }, { ...entry, subject: 'owner', kind: 'published' },
    { ...entry, publicationId: other }, { ...entry, subject: 'market', kind: 'market', source: 'skill-market', remoteId: 'entry' }]))
  assert.deepEqual(await acquisitions.subscriberCounts(), new Map([[id, 2], [other, 1]]))
  assert.deepEqual(await acquisitions.subscriberCounts(new Set([id])), new Map([[id, 2]]))
  assert.deepEqual(await acquisitions.subscriberCounts(new Set()), new Map())
  const counts = t.mock.method(acquisitions, 'subscriberCounts')
  const detail = { action: 'resource.detail', id }
  assert.deepEqual(await call(bob, detail), { ...resource, subscriberCount: 2 })
  await writeFile(file, '[{}]')
  await assert.rejects(call(bob, { ...detail, id: other }), /无权访问/)
  await assert.rejects(call(bob, { ...detail, id: randomUUID() }), /资源不存在/)
  assert.deepEqual(counts.mock.calls.map(call => call.arguments), [[new Set([id])]], '详情只统计获准的单个发布物，拒绝访问时不查询人数')
  const page = (keyword: string) => call(bob, { action: 'catalog.page', query: { page: 1, pageSize: 10, keyword } })
  await assert.rejects(page('无匹配'), /账号获取记录损坏/)
  await assert.rejects(page('目标'), /账号获取记录损坏/)
  await assert.rejects(call(bob, detail), /账号获取记录损坏/)
}))

caseTest('普通读者切页后才裁剪版本，排序不重复遍历历史', {
  category: 'unit', reason: '用独立版本访问计数核对可见性、排序键计算范围与分页投影，不依赖耗时阈值。',
}, () => {
  const projected = new Set<string>(), sortReads = new Map<string, number>()
  const items: PublishedResource[] = Array.from({ length: 12 }, (_, i) => {
    const id = String(i + 10), base = { version: 'a', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2025' }
    return { id, name: '资源' + (i + 1), category: 'skill', toolType: null, status: 'published', createdAt: '2027',
      owner: { kind: 'personal', subject: 'owner' }, visibility: { kind: 'public' },
      versions: [base, { ...base, version: 'b', get withdrawn() { projected.add(id); return true } },
        { ...base, version: 'c', get createdAt() { sortReads.set(id, (sortReads.get(id) ?? 0) + 1); return i === 0 ? '' : '2026' } }],
    }
  })
  const hidden = { ...items[0]!, id: 'hidden', versions: [{ ...items[0]!.versions[0]!, withdrawn: true }] }
  const page = catalogReader('reader', new Map()).page([hidden, ...items.reverse()], { page: 9, pageSize: 10 })
  assert.deepEqual(page.pagination, { page: 2, pageSize: 10, total: 12 })
  assert.deepEqual(page.items.map(item => item.id), ['21', '10'])
  assert.deepEqual(projected, new Set(['21', '10']))
  assert.equal(sortReads.size, 12)
  assert.ok([...sortReads.values()].every(reads => reads === 1))
  for (const item of page.items) assert.deepEqual(item.versions.map(version => version.version), ['a', 'c'])
  const managed = catalogReader('owner', new Map()).page([hidden, items[11]!], { page: 1, pageSize: 10 })
  assert.deepEqual(managed.items.map(item => item.id), ['hidden', '10'])
  assert.equal(managed.items[1]!.versions.length, 3)
})

caseTest('广场末版撤回后，普通读者和管理者都按上一可用版的发布时间跨页排序', {
  category: 'unit', reason: '通过真实广场分页入口验证撤回前后的页码变化，以及读者和管理者可见的版本差异。',
}, async () => managementFixture(async ({ call, alice, bob, store }) => {
  const first = { version: '1', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01' }
  const target: PublishedResource = {
    id: randomUUID(), name: '目标', category: 'skill', toolType: null, status: 'published', createdAt: first.createdAt,
    owner: { kind: 'personal', subject: alice }, visibility: { kind: 'public' },
    versions: [first, { ...first, version: '2', createdAt: '2026-03-01' }],
  }
  const others = Array.from({ length: 10 }, (_, i) => ({
    ...target, id: randomUUID(), name: '资源' + i, versions: [{ ...first, createdAt: '2026-02-01' }],
  }))
  await store.update(data => { data.resources.push(target, ...others) })
  const readPage = async (subject: string, page: number) => {
    const result = await call(subject, { action: 'catalog.page', query: { page, pageSize: 10, sort: 'recent' } }) as ResourcePage<PublishedResource>
    return result.items
  }
  assert.equal((await readPage(bob, 1))[0]?.id, target.id)
  await call(alice, { action: 'version.withdraw', id: target.id, version: '2' })
  for (const subject of [bob, alice]) {
    assert.deepEqual(new Set((await readPage(subject, 1)).map(item => item.id)), new Set(others.map(item => item.id)))
    const second = await readPage(subject, 2)
    assert.deepEqual(second.map(item => item.id), [target.id])
    assert.deepEqual(second[0]!.versions.map(entry => entry.version), subject === alice ? ['1', '2'] : ['1'])
  }
}))

caseTest('广场先筛选授权目录再切页，只统计当页订阅人数，管理页保留跨页冲突', {
  category: 'unit', reason: '真实服务入口和文件目录验证跨页搜索、AND筛选、权限总数、稳定同值排序、越界、全库冲突及详情；不以分页实现生成预期值。',
}, async t => managementFixture(async ({ call, alice, bob, groupId, store, acquisitions }) => {
  const ids = Array.from({ length: 27 }, (_, i) => `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`)
  const resources: PublishedResource[] = ids.map((id, i) => ({ id, name: `分页 ${i + 1}`, description: i === 22 ? '跨页命中 ONLY-TARGET' : '普通资源',
    category: i % 2 === 0 ? 'skill' : 'model', toolType: i % 4 === 3 ? null : i % 2 === 0 ? 'icode' : 'codex',
    owner: (i + 1) % 3 === 0 ? { kind: 'group', groupId } : { kind: 'personal', subject: alice },
    visibility: (i + 1) % 3 === 0 ? { kind: 'group', groupId } : { kind: 'public' }, status: 'published', createdAt: '2026-01-01T00:00:00.000Z',
    versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-02-01T00:00:00.000Z' }] }))
  const hidden = { ...resources[0]!, id: randomUUID(), name: 'private-other', owner: { kind: 'personal' as const, subject: bob }, visibility: { kind: 'private' as const } }
  const withdrawn = { ...resources[0]!, id: randomUUID(), name: 'withdrawn-own', status: 'withdrawn' as const }
  await store.update(data => { data.resources.push(...[...resources].reverse(), hidden, withdrawn) })
  const counts = t.mock.method(acquisitions, 'subscriberCounts')
  const query = { page: 1, pageSize: 10 }
  const page = async (filters: Partial<CatalogPageQuery> = {}) => {
    counts.mock.resetCalls()
    const result = await call(alice, { action: 'catalog.page', query: { ...query, ...filters } }) as ResourcePage<PublishedResource>
    const targets = new Set(result.items.map(item => item.id))
    assert.deepEqual(counts.mock.calls.map(call => call.arguments), [[targets]], '广场分页应在切页后只按当页 ID 统计一次，空页传空集合')
    return result
  }
  const first = await page()
  assert.deepEqual(first.pagination, { page: 1, pageSize: 10, total: 27 })
  assert.deepEqual(first.items.map(item => item.id), ids.slice(0, 10))
  const second = await page({ page: 2 })
  assert.deepEqual(second.items.map(item => item.id), ids.slice(10, 20))
  const searched = await page({ page: 999, keyword: 'only-target' })
  assert.deepEqual(searched.pagination, { page: 1, pageSize: 10, total: 1 })
  assert.deepEqual(searched.items.map(item => item.id), [ids[22]])
  const combined = await page({ category: 'skill', toolType: 'icode', groupId, scope: 'group', sort: 'name' })
  assert.deepEqual(combined.items.map(item => item.name), ['分页 3', '分页 9', '分页 15', '分页 21', '分页 27'])
  assert.equal(combined.pagination.total, 5)
  const universal = await page({ keyword: '分页 4', toolType: 'icode' })
  assert.equal(universal.items[0]?.id, ids[3], '通用工具仍匹配具体工具筛选')
  for (const pageSize of [20, 50, 100]) {
    const result = await page({ pageSize })
    assert.equal(result.items.length, Math.min(pageSize, 27)); assert.equal(result.pagination.total, 27)
  }
  const empty = await page({ keyword: '不存在的关键词' })
  assert.deepEqual(empty, { pagination: { page: 1, pageSize: 10, total: 0 }, items: [] })
  const last = await page({ page: Number.MAX_SAFE_INTEGER })
  assert.equal(last.pagination.page, 3)
  assert.deepEqual(last.items.map(item => item.id), ids.slice(20))
  assert.deepEqual(await call(alice, { action: 'catalog.owners', ids: [ids[0], hidden.id] }), [{ id: ids[0], owner: resources[0]!.owner }])
  for (const invalid of [{ ...query, page: 0 }, { ...query, page: 1.5 }, { ...query, pageSize: 11 }, { ...query, pageSize: 1000 }, { ...query, keyword: {} }, { ...query, sort: 'arbitrary' }, { ...query, extra: true }]) {
    await assert.rejects(call(alice, { action: 'catalog.page', query: invalid }), /无效资源分页/)
  }
  await assert.rejects(call(alice, { action: 'publication.page', query: { ...query, toolType: 'icode' } }), /无效资源分页/)
  const conflict = { ...resources[0]!, id: randomUUID(), owner: { kind: 'group' as const, groupId }, visibility: { kind: 'group' as const, groupId }, versions: [{ ...resources[0]!.versions[0]!, createdAt: '2025-01-01T00:00:00.000Z' }] }
  await store.update(data => { data.resources.push(conflict) })
  const managed = await call(alice, { action: 'publication.page', query }) as PublicationManagementPage & { pagination: ResourcePageMeta }
  assert.equal(managed.pagination.total, 29, '只计可管理发布，包含本人的下架项，不含他人私有项')
  assert.equal(managed.cards.length, 10)
  assert.equal(managed.cards.some(card => card.publication.id === conflict.id), false)
  assert.equal(managed.cards.find(card => card.publication.id === ids[0])?.ownership.blockedOwnerKeys[publicationOwnerKey(conflict.owner)], '团队内已有同名资源')
  const detail = checkedPublicationManagementPage(await call(alice, { action: 'publication.detail', id: conflict.id }))
  assert.deepEqual(detail.cards.map(card => card.publication.id), [conflict.id], '详情不依赖当前页')
  await assert.rejects(call(alice, { action: 'publication.detail', id: hidden.id }), /没有维护权限/)
  await store.update(data => { data.resources = data.resources.filter(item => !ids.slice(20).includes(item.id) && item.id !== conflict.id) })
  const afterDelete = await page({ page: 3 })
  assert.equal(afterDelete.pagination.page, 2)
  assert.deepEqual(afterDelete.items.map(item => item.id), ids.slice(10, 20))
}))

caseTest('local paging preserves offline inventory facts and reads only selected resource details', {
  category: 'unit', reason: '真实本机文件存储验证最近加入顺序、离线搜索分页、同名/恢复全库摘要、当前页应用关系及目录缺失边界。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-resource-pagination-'))
  try {
    const store = configurationResourceStore(root), library = localResourceLibrary(root)
    let current = await store.read()
    const ids: string[] = []
    for (let i = 1; i <= 25; i++) {
      current = await store.save({ category: 'model', name: i === 1 || i === 25 ? '同名模型' : `模型 ${i}`, description: i === 3 ? '跨页命中' : '', toolType: 'icode', payload: { kind: 'native', format: 'json', content: JSON.stringify({ provider: 'anthropic', model_id: `model-${i}` }) } }, current.revision)
      ids.push(current.resources.at(-1)!.id)
    }
    const publicationId = randomUUID()
    await writeFile(join(root, 'acquired.json'), JSON.stringify([{ localId: ids[0], publicationId, version: '1', localRevision: current.resources[0]!.revision, sha256: 'a'.repeat(64), acquiredAt: '2026-01-01' }]))
    const first = await library.page({ page: 1, pageSize: 10 })
    assert.deepEqual(first.catalog.resources.map(item => item.id), [...ids].reverse().slice(0, 10))
    assert.equal(first.pagination.total, 25); assert.equal(first.summary.hasAcquiredOrPublished, true)
    assert.equal(first.acquired.length, 0, '页外获取记录不能冒充本页条目，但全库恢复资格仍保留')
    assert.equal(first.summary.names.filter(item => item.name === '同名模型').length, 2, '跨页重名仍可提示')
    assert.equal(Object.keys(first.cards).length, 10)
    const searched = await library.page({ page: 2, pageSize: 10, keyword: '跨页命中', category: 'model' })
    assert.deepEqual(searched.catalog.resources.map(item => item.id), [ids[2]]); assert.equal(searched.pagination.page, 1)
    assert.deepEqual((await library.page({ page: 1, pageSize: 10, category: 'skill' })).catalog.resources, [])
    const detail = await library.detail(ids[0]!)
    assert.equal(detail.catalog.resources.length, 1); assert.equal(detail.catalog.resources[0]!.id, ids[0]); assert.equal(detail.acquired.length, 1)
    assert.deepEqual(await library.publicationVersions(publicationId), ['1'])
    await assert.rejects(library.detail(randomUUID()), /资源已不存在/)
    for (const pageSize of [20, 50, 100]) assert.equal((await library.page({ page: 1, pageSize })).catalog.resources.length, Math.min(pageSize, 25))
    assert.equal((await library.page({ page: 1000, pageSize: 10 })).catalog.resources.length, 5)
    await assert.rejects(library.page({ page: 1, pageSize: 0 }), /无效资源分页/)
    assert.equal((await library.list()).catalog.resources.length, 25, '本机 CLI 全量合同保留')
    await writeFile(join(root, 'acquired.json'), '{invalid')
    await assert.rejects(library.page({ page: 1, pageSize: 10 }), /JSON|Unexpected|Expected/, '页外收据损坏仍必须显式失败')
  } finally { await rm(root, { recursive: true, force: true }) }
})
