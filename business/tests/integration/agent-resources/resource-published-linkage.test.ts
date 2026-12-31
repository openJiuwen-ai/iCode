// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertLocatorDisabled, assertLocatorChecked, assertLocatorEnabled } from '../../../../engineering/testing/browser.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { publishObjectKey, type PublishedResource, type PublishManifest, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import type { PluginObjectStorage } from '../../../../framework/shared/plugin-contracts/object-storage.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import { configurationResourceStore, ConfigurationCommitUncertainError } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { writeManagedSkillManifest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { declareConfigurationWriter, confirmSkillWriters, skillWriterCapability, withSkillCatalogCommit } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectSkillSource, verifySkillSource } from '@icode-teams/plugin-sdk/node/skill-source'
import type { ClientComponentsSnapshot } from '../../../../framework/shared/plugin-contracts/client-components.js'
import { prepareSelectedSkill } from './skill-publish-fixture.js'
import { discoveryScope } from '../../../domain/agent-resources/src/client/discovery-settings.js'
import { skillFileOperations } from '../../../domain/agent-resources/src/client/skill-file-operations.js'
import { localPublishing } from '../../../domain/agent-resources/src/client/publishing.js'
import { acquisitionRecords, publicationRecords } from '../../../domain/agent-resources/src/client/mcp-transfer.js'
import { parseMcpImport } from '../../../domain/agent-resources/src/client/mcp-import-parser.js'
import { acquisitionTarget, restoreContentTarget } from '../../../domain/agent-resources/src/client/resource-policy.js'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { PublishPreparation } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { parseModel } from '@icode-teams/internal-agent-domain/chrys-model'
import { checkedPublishPreparation, publishPreviewChunkBytes } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { executeOwnerCli } from '../../../domain/agent-resources/src/client/cli.js'
import type { PublishPrepareInput } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'

caseTest('发布审阅只返回清单，按精确版本读取有界文件片段并拒绝过期或越权预览', { category: 'unit', reason: '真实发布、下载及本机文件 owner 验证新旧大附件不会进入准备响应；片段与原字节独立比对，沿用已下架版本的维护者读取权，不创建另一套下载路径。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-bounded-preview-'))
  try {
    const f = await publishingFixture(root), bundle = skillBundle('bounded-preview')
    const original = Buffer.from('旧内容😀'.repeat(200_000))
    bundle.files.push({ path: 'references/large.md', content: original.toString('base64'), sha256: digest(original) })
    const obtained = await f.local.obtain(publishedEntry(randomUUID(), bundle, '1.0.0'), bundle, '1.0.0')
    const { resource: source } = await f.local.copy(obtained.localId, 'bounded-review')
    if (source.payload.kind !== 'skill') throw new Error('Expected Skill')
    const publication = await f.invoke({ action: 'resource.create', owner: { kind: 'personal', subject: f.identity.subject }, visibility: { kind: 'public' }, name: source.name, category: 'skill', toolType: null }) as PublishedResource
    const first = await f.content(source.id, publication.id)
    await f.workflow.publish({ action: 'version.publish', selection: first.selection, localId: source.id, target: { kind: 'existing', id: publication.id }, version: '0.9.0', reviewedPackageSha256: first.packageSha256, sourceFingerprint: first.sourceFingerprint, createCopy: first.needsCopy, identity: f.identity })
    const latest = await f.content(source.id, publication.id)
    await f.workflow.publish({ action: 'version.publish', selection: latest.selection, localId: source.id, target: { kind: 'existing', id: publication.id }, version: '1.0.0', reviewedPackageSha256: latest.packageSha256, sourceFingerprint: latest.sourceFingerprint, createCopy: latest.needsCopy, identity: f.identity })
    await f.invoke({ action: 'version.withdraw', id: publication.id, version: '1.0.0' })
    const current = Buffer.from('新内容🙂'.repeat(200_000))
    const path = join(source.payload.directory, 'references', 'large.md'); await writeFile(path, current)
    const view = await f.content(source.id, publication.id)
    assert.equal(checkedPublishPreparation(view), view)
    assert.throws(() => checkedPublishPreparation({ ...view, comparison: { ...view.comparison, sha256: undefined } }), /业务事实/)
    assert.throws(() => checkedPublishPreparation({ ...view, comparison: { ...view.comparison, previous: { ...view.comparison.previous, files: [{ ...view.review.files[0], content: 'unexpected-body' }] } } }), /业务事实/)
    assert.ok(Buffer.byteLength(JSON.stringify(view)) < 16 * 1024)
    assert.equal(Object.hasOwn(view.review.files[0]!, 'content'), false)
    const request = { action: 'publish.prepare' as const, stage: 'file' as const, selection: view.selection, localId: source.id, target: { kind: 'existing' as const, id: publication.id }, identity: f.identity, reviewedPackageSha256: view.packageSha256, filePath: 'references/large.md', fileSha256: digest(current), fileSide: 'current' as const, offset: 0 }
    const cli = await executeOwnerCli({ action: 'agent-resources-cli.publish-prepare', values: { resource: source.id, stage: 'file', 'operation-id': 'preview-one-segment', input: JSON.stringify(Object.fromEntries(Object.entries(request).filter(([key]) => !['action', 'stage', 'localId'].includes(key)))) } }, command => f.workflow.prepare(command as unknown as PublishPrepareInput))
    assert.equal(cli.status, 'ok')
    if (cli.status !== 'ok') throw new Error('Expected CLI preview')
    const cliFile = checkedPublishPreparation(cli.value)
    if (cliFile.state !== 'file') throw new Error('Expected file preview')
    assert.deepEqual(Buffer.from(cliFile.content, 'base64'), current.subarray(0, publishPreviewChunkBytes))
    for (const side of ['current', 'previous'] as const) for (const offset of [0, 5, original.length - 7]) {
      const expected = side === 'current' ? current : original
      const result = await f.workflow.prepare({ ...request, fileSide: side, fileSha256: digest(expected), offset, ...(side === 'previous' ? { previousVersion: view.comparison.version, previousSha256: view.comparison.sha256 } : {}) })
      if (result.state !== 'file') throw new Error('Expected file preview')
      assert.equal(checkedPublishPreparation(result), result)
      assert.throws(() => checkedPublishPreparation({ ...result, content: result.content.slice(4) }), /业务事实/)
      assert.deepEqual(Buffer.from(result.content, 'base64'), expected.subarray(offset, offset + publishPreviewChunkBytes))
      assert.equal(result.totalBytes, expected.length)
      assert.ok(Buffer.byteLength(JSON.stringify(result)) < 48 * 1024)
    }
    await assert.rejects(f.workflow.prepare({ ...request, filePath: '../outside' }), /不属于/)
    await assert.rejects(f.workflow.prepare({ ...request, fileSha256: '0'.repeat(64) }), /不属于/)
    await assert.rejects(f.workflow.prepare({ ...request, identity: { ...f.identity, subject: 'other' } }), /账号或服务/)
    await assert.rejects(f.workflow.prepare({ ...request, fileSide: 'previous', previousVersion: '0.0.0', previousSha256: view.comparison.sha256 }), /对照版本已变化/)
    await assert.rejects(f.workflow.prepare({ ...request, offset: -1 }), /请求无效/)
    await writeFile(path, 'changed-after-review')
    await assert.rejects(f.workflow.prepare(request), /变化/)
    assert.equal(await readFile(path, 'utf8'), 'changed-after-review')
  } finally { await rm(root, { recursive: true, force: true }) }
})

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const reviewedFields = (content: Extract<PublishPreparation, {state: 'content'}>) => ({ selection: content.selection, createCopy: content.needsCopy, sourceFingerprint: content.sourceFingerprint })

const fileSnapshot = async (root: string) => {
  const files: Record<string, { sha256: string; mtimeMs: number }> = {}
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const location = join(root, path), info = await stat(location)
    if (info.isFile()) files[path] = { sha256: digest(await readFile(location)), mtimeMs: info.mtimeMs }
  }
  return files
}

caseTest('Skill card cleanup uses exact ownership and an orphaned old version cannot block a new snapshot', { category: 'unit', reason: 'Real files model separate maintenance/acquisition cards for one publication, delete the maintainer first, then revisit a version with an orphaned historical slot. Only directly owned files are removed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-card-ownership-'))
  try {
    const library = localResourceLibrary(root), first = skillBundle('card-owned'), second = skillBundle('card-owned')
    second.definition.description = 'second'
    const publication = publishedEntry(randomUUID(), first, '1.0.0')
    publication.versions.push(...publishedEntry(publication.id, second, '1.0.1').versions)
    const original = await library.obtain(publication, first, '1.0.0')
    const owned = original.catalog.resources.find(item => item.id === original.localId)!
    if (owned.payload.kind !== 'skill') throw new Error('Skill expected')
    await writeFile(join(root, 'acquired.json'), '[]')
    await library.recordPublished({ localId: owned.id, publicationId: publication.id, version: '1.0.0' })
    const acquisition = await library.obtain(publication, second, '1.0.1')
    const acquired = acquisition.catalog.resources.find(item => item.id === acquisition.localId)!
    if (acquired.payload.kind !== 'skill') throw new Error('Skill expected')
    assert.notEqual(acquired.payload.directory, owned.payload.directory)
    await library.remove(owned.id)
    await assert.rejects(stat(owned.payload.directory), { code: 'ENOENT' })
    await assert.rejects(stat(owned.payload.directory + '.manifest.json'), { code: 'ENOENT' })
    assert.ok((await stat(acquired.payload.directory)).isDirectory())
    const orphan = join(root, 'packages', publication.id, '1.0.0')
    await mkdir(orphan, { recursive: true })
    for (const file of first.files) await writeFile(join(orphan, file.path), Buffer.from(file.content, 'base64'))
    await writeManagedSkillManifest(orphan, owned.id, first.files)
    const before = await readFile(orphan + '.manifest.json', 'utf8')
    const downgraded = await library.obtain(publication, first, '1.0.0')
    assert.equal(downgraded.localId, acquired.id)
    await assert.rejects(stat(acquired.payload.directory), { code: 'ENOENT' })
    await assert.rejects(stat(acquired.payload.directory + '.manifest.json'), { code: 'ENOENT' })
    assert.equal(await readFile(orphan + '.manifest.json', 'utf8'), before)
    assert.equal((await library.readInventory()).acquired[0]!.version, '1.0.0')
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const operation of ['remove', 'switch-version'] as const) for (const condition of ['modified', 'extra-file', 'foreign-owner', 'shared-reference'] as const) caseTest(`Skill card ${operation} preserves files and ledgers when content is ${condition}`, { category: 'unit', reason: 'Real library operations must verify attachment bytes, manifest ownership and exact directory references before deleting or replacing a snapshot. Rejection preserves all files, acquisition records and application bindings.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-card-guard-'))
  try {
    const library = localResourceLibrary(root), bundle = skillBundle('protected-card')
    const publication = publishedEntry(randomUUID(), bundle, '1.0.0')
    publication.versions.push(...publishedEntry(publication.id, bundle, '1.0.1').versions)
    const saved = await library.obtain(publication, bundle, '1.0.0')
    const resource = saved.catalog.resources.find(item => item.id === saved.localId)!
    if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
    if (operation === 'switch-version') await configurationResourceStore(root).bind({ resourceId: resource.id, target: 'user-shared-skills', category: 'skill', nativeId: 'skill/protected-card', appliedRevision: resource.revision }, saved.catalog.revision!)
    if (condition === 'modified') await writeFile(join(resource.payload.directory, 'SKILL.md'), 'local changes')
    if (condition === 'extra-file') await writeFile(join(resource.payload.directory, 'extra-local.md'), 'local attachment that must survive')
    if (condition === 'foreign-owner') {
      const marker = JSON.parse(await readFile(resource.payload.directory + '.manifest.json', 'utf8'))
      await writeFile(resource.payload.directory + '.manifest.json', JSON.stringify({ ...marker, resourceId: randomUUID() }))
    }
    if (condition === 'shared-reference') {
      const catalogPath = join(root, 'configuration-resources.json')
      const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
      const { id: _id, revision: _revision, ...definition } = resource
      const duplicate = { ...definition, name: 'another-card' }
      catalog.resources.push({ ...duplicate, id: randomUUID(), revision: createHash('sha256').update(JSON.stringify(duplicate)).digest('hex') })
      await writeFile(catalogPath, JSON.stringify(catalog))
    }
    const before = await fileSnapshot(root), inventory = await library.readInventory()
    await assert.rejects(operation === 'remove' ? library.remove(resource.id) : library.obtain(publication, bundle, '1.0.1'), /修改|变化|归属|其他资源卡片/)
    assert.deepEqual(await library.readInventory(), inventory)
    assert.deepEqual(await fileSnapshot(root), before, 'rejection must not rewrite or delete any library file')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('attachment-only Skill updates advance the card revision and retain committed content after cleanup failure', { category: 'unit', reason: 'A changed attachment with identical metadata must become pending for existing installations. Fault injection after commit must retain the new card/files, report partial completion and never replay or remove them.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-card-revision-')), originalRm = fs.rm
  try {
    const library = localResourceLibrary(root), first = skillBundle('attachment-card'), second = structuredClone(first)
    const bytes = Buffer.from('new attachment')
    second.files.push({ path: 'guide.md', content: bytes.toString('base64'), sha256: digest(bytes) })
    const publication = publishedEntry(randomUUID(), first, '1.0.0')
    publication.versions.push(...publishedEntry(publication.id, second, '1.0.1').versions)
    const saved = await library.obtain(publication, first, '1.0.0'), card = saved.catalog.resources.find(item => item.id === saved.localId)!
    if (card.payload.kind !== 'skill') throw new Error('Skill expected')
    const previousDirectory = card.payload.directory
    await configurationResourceStore(root).bind({ resourceId: card.id, target: JSON.stringify(['chrys', 'test-instance']), category: 'skill', nativeId: 'Code/skill/attachment-card', appliedRevision: card.revision }, saved.catalog.revision!)
    fs.rm = (async (location, options) => { if (String(location) === previousDirectory) throw new Error('injected old-content cleanup failure'); return originalRm(location, options) }) as typeof fs.rm
    syncBuiltinESMExports()
    await assert.rejects(library.obtain(publication, second, '1.0.1'), /内容已写入.*旧内容清理未完成/)
    const state = await library.list(), fresh = state.catalog.resources.find(item => item.id === card.id)!
    assert.notEqual(fresh.revision, card.revision)
    assert.equal(state.catalog.applications[0]!.appliedRevision, card.revision)
    assert.equal(state.acquired[0]!.version, '1.0.1')
    if (fresh.payload.kind !== 'skill') throw new Error('Skill expected')
    assert.equal(await readFile(join(fresh.payload.directory, 'guide.md'), 'utf8'), 'new attachment')
    assert.ok((await stat(previousDirectory)).isDirectory())
  } finally { fs.rm = originalRm; syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

const skillBundle = (name: string): ResourcePackage => {
  const content = `---\nname: ${name}\n---\n# Skill`
  const primary = Buffer.from(content)
  return { definition: { category: 'skill', name, toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } }, files: [{ path: 'SKILL.md', content: primary.toString('base64'), sha256: digest(primary) }], dependencies: [] }
}

const publishedEntry = (id: string, bundle: ResourcePackage, version: string): PublishedResource => {
  const raw = JSON.stringify(bundle)
  return { id, owner: { kind: 'personal', subject: 'alice' }, visibility: { kind: 'public' }, name: bundle.definition.name, category: bundle.definition.category, toolType: bundle.definition.toolType, status: 'published', createdAt: new Date().toISOString(), versions: [{ version, sha256: digest(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
}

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

async function linkedPublication(root: string) {
  const snapshot: ClientComponentsSnapshot = { contractVersion: 1, ready: true, revision: 1,
    components: ['agent-management', 'agent-resources'].map(id => ({
      id, version: '2.0.0', type: 'feature', runtimeRevision: 1, active: true, capabilities: ['skill-source-v2', 'resource-library-v4'],
    })) }
  const components = { getSnapshot: () => structuredClone(snapshot), subscribe: () => () => undefined }
  const f = await publishingFixture(join(root, 'agent-resources'), components)
  await declareConfigurationWriter(join(root, 'agent-management', 'data'), 'agent-management')
  const original = join(root, 'linked-review'), refs = join(root, 'external')
  const link = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(original)
  await mkdir(refs)
  const main = '---\r\n# keep this comment\r\ndescription: 参考文档\r\nname: linked-review\r\n---\r\n请阅读 [操作](references/doc.md)\r\n'
  await writeFile(join(original, 'SKILL.md'), main)
  await writeFile(join(original, 'ordinary.md'), 'ordinary')
  await writeFile(join(original, 'test_only.py'), 'test-only')
  await writeFile(join(refs, 'doc.md'), 'selected')
  await writeFile(join(refs, 'private.txt'), 'token=sk-proj-' + 'x'.repeat(24))
  await fs.symlink(refs, join(original, 'references'), link)
  const input = { entryRoot: original, origin: { kind: 'custom' as const }, assertAllowed: async () => {} }
  const store = configurationResourceStore(f.localRoot)
  const check = await inspectSkillSource(input)
  const active = await confirmSkillWriters(components, async () => skillWriterCapability())
  const before = await withSkillCatalogCommit(f.localRoot, active, permit =>
    store.saveSkillSource(check, null, permit, () => verifySkillSource(input, check).then(() => {}), { kind: 'add' }))
  const source = before.resources[0]!
  const target = { kind: 'new' as const, owner: { kind: 'personal' as const, subject: f.identity.subject }, visibility: { kind: 'private' as const } }
  return { ...f, source, original, refs, main, store, target, localId: source.id }
}

caseTest('没有提交选集的命令行另存也要拒绝已改指的来源目录', {
  category: 'unit', reason: '使用目录联接模拟入口改指，确保普通文件不能绕过来源核验。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'copy-retarget-'))
  try {
    const f = await linkedPublication(root)
    const backup = join(root, 'prior'), replacement = join(root, 'replacement', 'linked-review')
    await fs.rename(f.original, backup)
    await mkdir(replacement, { recursive: true })
    await writeFile(join(replacement, 'SKILL.md'), f.main)
    await fs.symlink(replacement, f.original, process.platform === 'win32' ? 'junction' : 'dir')
    const before = await f.store.read()
    const result = await f.run({ action: 'agent-resources-cli.local-copy', values: {
      resource: f.localId, name: 'retarget-copy', 'operation-id': 'copy-changed-entry',
    } }) as { status: string; error: { message: string } }
    assert.notEqual(result.status, 'ok')
    assert.match(result.error.message, /重新指定目录|原目录已变/)
    assert.deepEqual(await f.store.read(), before)
    assert.equal(await readFile(join(backup, 'SKILL.md'), 'utf8'), f.main)
    assert.equal(await readFile(join(replacement, 'SKILL.md'), 'utf8'), f.main)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('链接来源首发、新版与跨目标使用精确选集，原卡和链接保持完整', {
  category: 'unit', reason: '真实本机卡片和发布服务使用隔离对象存储，验证送审文件、上版预选、上传与维护副本使用相同字节。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-linked-'))
  try {
    const f = await linkedPublication(root)
    const { localId, target, identity } = f
    const noSelection = await f.run({ action: 'agent-resources-cli.local-copy', values: { resource: localId, name: 'no-links', 'operation-id': 'copy-no-selection' } }) as { status: string; error: { message: string } }
    assert.equal(noSelection.status, 'rejected', noSelection.error?.message)
    assert.match(noSelection.error.message, /核对链接/)
    assert.equal((await f.store.read()).resources.length, 1)
    const commit = (content: Extract<PublishPreparation, {state:'content'}>, version: string) =>
      f.workflow.publish({ action: 'version.publish', localId, target: content.target, version, reviewedPackageSha256: content.packageSha256, ...reviewedFields(content), identity })
    await assert.rejects(f.workflow.prepare({ action: 'publish.prepare', stage: 'content', localId, target, identity }), /选择并核对/)
    await assert.rejects(f.selected({ localId, target }, () => ['SKILL.md', 'references/private.txt']), /禁止发布.*private.txt/)
    const view = await f.selected({ localId, target }, view => {
      assert.deepEqual(view.selected.sort(), ['SKILL.md', 'ordinary.md'])
      return ['SKILL.md', 'references/doc.md', 'test_only.py']
    })
    await assert.rejects(commit({ ...view, selection: undefined }, '1'), /选择并核对/)
    assert.ok(!f.commands.some(command => ['resource.create', 'version.publish.ticket'].includes(command.action)))
    const first = await commit(view, '1')
    if (first.state !== 'published') throw new Error(first.message)
    assert.equal(first.publishedLocalId, localId)
    assert.equal(first.createdCopy, undefined)
    const published = JSON.parse(f.objects.get(first.publication.versions[0]!.objectKey!)!.bytes.toString()) as ResourcePackage
    assert.deepEqual(published.files.map(file => file.path), ['SKILL.md', 'references/doc.md', 'test_only.py'])
    assert.equal(Buffer.from(published.files[1]!.content, 'base64').toString(), 'selected')
    const existing = { kind: 'existing' as const, id: first.publication.id }
    const next = await f.selected({ localId, target: existing }, view => {
      assert.deepEqual(view.selected.sort(), ['SKILL.md', 'test_only.py'])
      return view.selected
    })
    assert.equal(next.comparison.version, '1')
    await publishToServer(f.invoke, f.objects, existing.id, '2', skillBundle('linked-review'))
    const third = await commit(next, '3')
    assert.equal(third.state, 'published')
    const other = { kind: 'new' as const, owner: { kind: 'group' as const, groupId: f.groups[0]!.id }, visibility: { kind: 'public' as const } }
    const fork = await f.selected({ localId, target: other }, () => ['SKILL.md', 'references/doc.md'])
    assert.equal(fork.needsCopy, true)
    const second = await commit(fork, '1')
    if (second.state !== 'published') throw new Error(second.message)
    const after = await f.store.read()
    assert.deepEqual(after.resources.find(row => row.id === localId), f.source)
    const copy = after.resources.find(row => row.id === second.publishedLocalId)
    if (copy?.payload.kind !== 'skill' || copy.id === localId) throw new Error('缺少独立的维护副本 ' + second.warnings.join('、'))
    assert.equal(await readFile(join(copy.payload.directory, 'SKILL.md'), 'utf8'), f.main)
    assert.deepEqual((await readdir(copy.payload.directory)).sort(), ['SKILL.md', 'references'])
    assert.deepEqual(await readdir(join(copy.payload.directory, 'references')), ['doc.md'])
    assert.ok((await fs.lstat(join(copy.payload.directory, 'references'))).isDirectory())
    assert.ok((await fs.lstat(join(f.original, 'references'))).isSymbolicLink())
    assert.equal((await f.local.published()).find(item => item.localId === localId)?.publicationId, existing.id)
    const start = f.commands.length
    const removed = await f.run({ action: 'agent-resources-cli.remove', values: {
      resource: localId, 'expected-revision': after.revision, 'expected-resource-revision': f.source.revision,
      'operation-id': 'remove-source', 'account-cleanup': 'current-account',
    } }) as { status: string }
    assert.equal(removed.status, 'ok')
    assert.ok(!(await f.store.read()).resources.some(card => card.id === localId))
    assert.ok(!f.commands.slice(start).some(command => command.action === 'acquisition.remove'))
    assert.equal(await readFile(join(f.original, 'SKILL.md'), 'utf8'), f.main)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('来源卡发布向导自动列出文件，返回保留选集，切换目标不能复用旧确认', {
  category: 'unit', reason: '真实浏览器通过本机资源入口读取链接清单和文件，使用隔离的发布服务核对版本内容。'
}, async () => {
  const { build } = await import('esbuild')
  const { launchResourceUiBrowser, resourceUiStateFixture } = await import('./application-ui-fixtures.js')
  const { uiCss } = await import('../../../../framework/client/gateway/src/server.js')
  const root = await mkdtemp(join(tmpdir(), 'publish-skill-window-'))
  const browser = await launchResourceUiBrowser()
  try {
    const f = await linkedPublication(root)
    const bundle = await build({ stdin: { contents: `
      import { mountResourcePage } from './business/domain/agent-resources/src/client/ui/index.ts'
      import { discoveryClient } from './business/domain/agent-resources/src/shared/discovery-commands.ts'
      ${resourceUiStateFixture}
      resourceIdentitySnapshot.value.identity = ${JSON.stringify(f.identity)}
      mountResourcePage(document.querySelector('main'), { state: resourceState, contributionId: 'agent-resource-local',
        signal: resourceStateLifetime.signal, observation: { tracedJson: async (_, url, init) => ({
          response: new Response(), value: { result: await window.resourceCommand(JSON.parse(init.body)) },
        }) } }, discoveryClient)
    `, resolveDir: process.cwd() }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
    const page = await browser.newPage({ viewport: { width: 860, height: 800 } })
    page.setDefaultTimeout(15000)
    const errors: string[] = []
    const selections: string[] = [], cancelled: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.exposeFunction('resourceCommand', async (command: { action: string; stage?: string; operationId: string }) => {
      if (command.action === 'identity') return { account: { userId: f.identity.subject, username: 'Alice' }, roster: { groups: f.groups } }
      if (command.action === 'local.apply-targets') return { targets: [] }
      if (command.action === 'acquisition.list') return f.invoke(command)
      try {
        const value = await f.run(command)
        if (command.stage === 'selection') selections.push((value as { view: { operationId: string } }).view.operationId)
        if (command.action === 'local.skill-files.cancel') cancelled.push(command.operationId)
        return value
      } catch (error) { errors.push(command.action + ' ' + String(error)); throw error }
    })
    await f.invoke({ action: 'resource.create', owner: f.target.owner, visibility: f.target.visibility, name: 'linked-review', category: 'skill', toolType: null })
    await page.setContent('<style>' + uiCss + '</style><main></main>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const dialog = page.getByRole('dialog')
    const button = (name: string) => dialog.getByRole('button', { name, exact: true })
    const file = (name: string) => dialog.getByRole('checkbox', { name, exact: true })
    try {
      await page.getByRole('button', { name: '发布', exact: true }).first().click()
      await file('references/doc.md').waitFor()
      await assertLocatorDisabled(file('SKILL.md'), true)
      await assertLocatorChecked(file('test_only.py'), false)
      await assertLocatorChecked(file('references/doc.md'), false)
      await file('references/private.txt').check()
      await dialog.getByText(/疑似包含凭据/).waitFor()
      await assertLocatorDisabled(button('下一步'), true)
      await file('references/private.txt').uncheck()
      await file('references/doc.md').check()
      await button('下一步').click()
      await button('返回修改').click()
      await assertLocatorChecked(file('references/doc.md'), true)
      assert.equal(selections.length, 1)
      await dialog.getByRole('tab', { name: /新发布/ }).click()
      await file('references/doc.md').waitFor()
      await assertLocatorChecked(file('references/doc.md'), false)
      assert.equal(selections.length, 2)
      await dialog.getByText('正在核对…').waitFor({ state: 'hidden' })
      await assertLocatorEnabled(button('下一步'))
      await waitFor(() => cancelled.length, count => count >= 1, '切换发布目标后释放旧选集', 5000)
      assert.deepEqual(cancelled, [selections[0]])
      await button('取消').click()
      await dialog.waitFor({ state: 'hidden' })
      await waitFor(() => cancelled.length, count => count >= selections.length, '关闭发布向导后释放当前选集', 5000)
      assert.deepEqual(cancelled, selections)
      assert.equal(f.objects.size, 0)
      assert.deepEqual(errors, [])
    } catch (error) { throw new Error(JSON.stringify({ errors, selections, cancelled, text: (await page.locator('body').innerText()).slice(-600) }), { cause: error }) }
  } finally { await browser.close(); await rm(root, { recursive: true, force: true }) }
})

const publishingFixture = async (root: string, components?: Parameters<typeof confirmSkillWriters>[0]) => {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: plugin } = await import('../../../domain/agent-resources/src/service/index.js')
  const localRoot = join(root, 'client'), local = localResourceLibrary(localRoot, components && (() => confirmSkillWriters(components, async () => skillWriterCapability())))
  let client!: { call(input: unknown, peer: CallClientPlugin): Promise<unknown> }
  const { default: clientPlugin } = await import('../../../domain/agent-resources/src/client/index.js')
  await clientPlugin({ effect() {}, provide(_id: string, value: unknown) { client = value as typeof client } } as unknown as Context, { dataDir: localRoot, components })
  let service!: { call(input: unknown, principal: { subject: string }, peer: CallClientPlugin): Promise<unknown> }
  const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
  const { storage, objects } = makeStorage()
  plugin(ctx, { dataDir: join(root, 'service'), objectStorage: storage })
  const identity = { contractVersion: 1 as const, subject: randomUUID(), serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const groups = [{ id: randomUUID(), name: 'Owner team', myRole: 'owner', capabilities: [] }, { id: randomUUID(), name: 'Member team', myRole: 'member', capabilities: [] }]
  const invoke = (input: unknown) => service.call(input, { subject: identity.subject }, async () => ({ revision: 1, groups }))
  const commands: any[] = [], downloads: string[] = []
  const beforeRemote = new Map<string, () => Promise<unknown>>()
  let afterCommit: (() => Promise<void>) | undefined, lostReply = false, warningFailure = false, failAction: string | undefined
  const call: CallClientPlugin = async (id, input: any) => {
    if (id !== 'account-access') throw new Error('意外调用 ' + id)
    if (input.action === 'status') return { account: { subject: identity.subject } }
    if (input.action === 'request-identity') return identity
    if (!isDeepStrictEqual(input.expectedIdentity, identity)) throw new Error('all child operations retain the reviewed service identity')
    if (input.action === 'content.release') { await rm(input.downloadId); return { released: true } }
    if (!(input.timeoutMs > 0 && input.timeoutMs <= 600_000)) throw new Error('无效的请求超时')
    if (input.action === 'content.transfer.download') {
      if (input.reference.purpose !== 'publish-compare') throw new Error('public publishing entry uses the dedicated manager-only read')
      const descriptor = await invoke({ action: 'resource.content.resolve', reference: input.reference }) as { key: string }
      const path = join(root, 'comparison-' + randomUUID() + '.json')
      await writeFile(path, objects.get(descriptor.key)!.bytes)
      return { path, downloadId: path }
    }
    if (input.action === 'content.upload') {
      const descriptor = await invoke({ action: 'resource.content.upload.resolve', reference: input.reference }) as { key: string }
      const bytes = await readFile(input.path)
      objects.set(descriptor.key, { bytes, contentType: 'application/json' })
      return { uploaded: true, sizeBytes: bytes.length, sha256: digest(bytes) }
    }
    if (input.action !== 'invoke-bound') throw new Error('意外调用 ' + input.action)
    commands.push(input.input)
    if (input.input.action === failAction) throw new Error('controlled remote rejection')
    await beforeRemote.get(input.input.action)?.()
    const result = await invoke(input.input)
    if (input.input.action === 'version.publish') {
      if (afterCommit) await afterCommit()
      if (lostReply) throw new Error('reply lost after server committed')
    }
    return result
  }
  const picker = skillFileOperations(localRoot, local)
  const restart = (library = localResourceLibrary(localRoot)) => localPublishing({ dataDir: localRoot, skillFiles: library === local ? picker : skillFileOperations(localRoot, library), local: library, call, request: { expectedIdentity: identity }, warn() { if (warningFailure) throw new Error('warning sink unavailable') }, async download(id, version) {
    downloads.push(`${id}@${version}`)
    const descriptor = await invoke({ action: 'resource.content.resolve', reference: { id, version, purpose: 'publish-compare' } }) as { key: string }
    return JSON.parse(objects.get(descriptor.key)!.bytes.toString()) as ResourcePackage
  } })
  const workflow = restart(local)
  const selected = (input: Omit<PublishPrepareInput, 'action' | 'stage'>, choose?: Parameters<typeof prepareSelectedSkill>[2]) =>
    prepareSelectedSkill(command => command.action === 'publish.prepare' ? workflow.prepare(command) : picker.handle(discoveryScope(identity), command), { identity, ...input }, choose)
  const content = async (localId: string, id: string) => (await local.readInventory()).catalog.resources.find(item => item.id === localId)?.category === 'skill' ?
    selected({ localId, target: { kind: 'existing', id } }) : await workflow.prepare({ action: 'publish.prepare', stage: 'content', localId, target: { kind: 'existing', id }, identity }) as Extract<PublishPreparation, { state: 'content' }>
  const create = (name: string) => invoke({ action: 'resource.create', owner: { kind: 'personal', subject: identity.subject }, visibility: { kind: 'public' }, name, category: 'model', toolType: 'icode' }) as Promise<PublishedResource>
  const publicContent = async (localId: string, id: string) => {
    if ((await local.readInventory()).catalog.resources.find(item => item.id === localId)?.category === 'skill') return prepareSelectedSkill(command => client.call(command, call), { localId, target: { kind: 'existing', id }, identity })
    return client.call({ action: 'publish.prepare', stage: 'content', localId, target: { kind: 'existing', id }, identity }, call) as Promise<Extract<PublishPreparation, { state: 'content' }>>
  }
  return { local, localRoot, workflow, restart, identity, groups, run: (command: unknown) => client.call(command, call), commands, downloads, objects, content, selected, publicContent, publicPrepare: (command: PublishPrepareInput) => client.call(command, call) as Promise<PublishPreparation>, create, invoke, beforeRemote, setAfterCommit(value: typeof afterCommit) { afterCommit = value }, loseReply() { lostReply = true }, failWarnings() { warningFailure = true }, failRemote(action: string) { failAction = action } }
}

for (const phase of ['after-review', 'before-create', 'before-ticket', 'before-commit'] as const) caseTest(`a private publish cannot reuse a concurrent public target: ${phase}`, {
  category: 'unit', reason: '真实本机和服务端存储在核对、创建、出票和提交边界插入另一端的公开操作，验证版本、历史和本机关联均不落盘。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-private-race-'))
  try {
    const f = await publishingFixture(root)
    const model = await f.local.createModel({ name: 'private-race', provider: 'openai', modelId: 'gpt-test' })
    const target = { kind: 'new' as const, owner: { kind: 'personal' as const, subject: f.identity.subject }, visibility: { kind: 'private' as const } }
    const content = await f.workflow.prepare({ action: 'publish.prepare', stage: 'content', localId: model.id, target, identity: f.identity })
    if (content.state !== 'content') throw new Error('content expected')
    assert.deepEqual(content.target, target)
    const publications = () => f.invoke({ action: 'publication.list' }) as Promise<PublishedResource[]>
    const makePublic = async () => f.invoke({ action: 'resource.visibility', id: (await publications())[0]!.id, visibility: { kind: 'public' } })
    if (phase === 'after-review') await f.create(model.name)
    if (phase === 'before-create') f.beforeRemote.set('resource.create', () => f.create(model.name))
    if (phase === 'before-ticket') f.beforeRemote.set('version.publish.ticket', makePublic)
    if (phase === 'before-commit') f.beforeRemote.set('version.publish', makePublic)
    const submit = () => f.workflow.publish({ action: 'version.publish', localId: model.id, target, version: '1.0.0', reviewedPackageSha256: content.packageSha256, ...reviewedFields(content), identity: f.identity })
    if (phase === 'after-review') await assert.rejects(submit(), /共享范围/)
    else {
      const receipt = await submit()
      assert.equal(receipt.state, phase === 'before-ticket' ? 'draft-created' : 'unconfirmed')
      assert.match(receipt.message, /共享范围/)
    }
    const current = await publications()
    assert.equal(current.length, 1)
    assert.deepEqual(current[0]!.visibility, { kind: 'public' })
    assert.deepEqual(current[0]!.versions, [])
    assert.deepEqual(await f.local.published(), [])
    assert.deepEqual(await f.invoke({ action: 'acquisition.list' }), [])
    assert.equal(f.objects.size, phase === 'before-commit' ? 1 : 0)
    const writes = f.commands.filter(command => ['version.publish.ticket', 'version.publish'].includes(command.action))
    assert.equal(writes.length, phase === 'before-commit' ? 2 : phase === 'before-ticket' ? 1 : 0)
    for (const command of writes) {
      assert.equal('id' in command, false, '旧服务端必须拒绝无法校验目标的请求')
      assert.deepEqual(command.reviewedTarget, { id: current[0]!.id, owner: target.owner, visibility: target.visibility })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('existing publication review binds owner and exact group even for ID-only callers', {
  category: 'unit', reason: '仍有维护权限时切换共享团队、转移归属，已核对的相同发布包也须重核。核对当前目标后可正常提交。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'publish-reviewed-target-'))
  try {
    const f = await publishingFixture(root)
    const model = await f.local.createModel({ name: 'reviewed-model', provider: 'openai', modelId: 'gpt-test' })
    const { id } = await f.create(model.name)
    const target = { kind: 'existing' as const, id }
    const submit = (content: Extract<PublishPreparation, { state: 'content' }>) => f.workflow.publish({ action: 'version.publish', localId: model.id, target, version: '1.0.0', reviewedPackageSha256: content.packageSha256, ...reviewedFields(content), identity: f.identity })
    const scope = (index: number) => ({ kind: 'group' as const, groupId: f.groups[index]!.id })
    await f.invoke({ action: 'resource.visibility', id, visibility: scope(1) })
    const first = await f.content(model.id, id)
    await f.invoke({ action: 'resource.visibility', id, visibility: scope(0) })
    await assert.rejects(f.workflow.prepare({ action: 'publish.prepare', stage: 'content', localId: model.id, target: first.target }), /共享范围/)
    await assert.rejects(submit(first), /共享范围/)
    const second = await f.content(model.id, id)
    await f.invoke({ action: 'resource.ownership', id, owner: scope(0), visibility: scope(0) })
    await assert.rejects(submit(second), /归属/)
    assert.equal(f.commands.some(command => command.action === 'version.publish.ticket'), false)
    const fresh = await f.content(model.id, id)
    assert.deepEqual(fresh.target, { ...target, owner: scope(0), visibility: scope(0) })
    assert.equal(fresh.packageSha256, first.packageSha256)
    const receipt = await submit(fresh)
    assert.equal(receipt.state, 'published')
    if (receipt.state === 'published') {
      assert.deepEqual(receipt.publication.owner, scope(0))
      assert.deepEqual(receipt.publication.visibility, scope(0))
      assert.equal(receipt.publication.versions.length, 1)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

function mcpFixtureBundle() {
  const js = 'process.stdin.resume()'
  return parseMcpImport([{ path: 'server.js', content: Buffer.from(js).toString('base64'), sha256: digest(js) }], 'server.js',
    { type: 'bundle', name: 'flow-mcp', runtime: 'node', entry: 'server.js' }).bundle
}

for (const faulty of ['acquired.json', 'subscriptions.json']) caseTest(`MCP 获取中断只补原卡缺失的关联 ${faulty}`, {
  category: 'unit', reason: '在本机原件落盘后拦截实际账本提交，重启后不新建第二张卡，不允许跨身份补全。'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-obtain-restart-'))
  const rename = fs.rename
  try {
    const library = localResourceLibrary(root), bundle = mcpFixtureBundle(), publication = publishedEntry(randomUUID(), bundle, '1.0.0')
    const identity = { contractVersion: 1 as const, subject: randomUUID(), serviceBindingId: 'sha256:' + 'b'.repeat(64) }
    const subscription = { source: 'mcp-market' as const, remoteId: 'test' }
    t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
      if (String(to) === join(root, faulty)) throw new Error('模拟账本提交中断')
      return rename(from, to)
    })
    syncBuiltinESMExports()
    await assert.rejects(library.obtain(publication, bundle, '1.0.0', { identity, subscription }), /模拟账本提交中断/)
    t.mock.restoreAll(); syncBuiltinESMExports()
    const restarted = localResourceLibrary(root), first = await restarted.list()
    const pending = first.incompleteAcquisitions![0]!
    assert.equal(first.cards[pending.localId]!.actions.edit.visible, false)
    assert.equal(first.cards[pending.localId]!.actions.publish.visible, false)
    await assert.rejects(restarted.obtain(publication, bundle, '1.0.0', { identity, subscription }), /补全本机关联/)
    await assert.rejects(restarted.completeMcpAcquisition(pending.localId, pending.operationId, { ...identity, subject: randomUUID() }), /不属于/)
    await restarted.completeMcpAcquisition(pending.localId, pending.operationId, identity)
    const current = await restarted.readInventory()
    assert.deepEqual(current.catalog, first.catalog)
    assert.equal(current.acquired[0]!.localId, pending.localId)
    assert.equal(current.subscriptions[0]!.localId, pending.localId)
    assert.deepEqual(await acquisitionRecords(root).list(), [])
    if (faulty === 'subscriptions.json') assert.deepEqual(current.acquired, first.acquired)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

for (const failure of ['lost', 'copy', 'link', 'history', 'permission', 'abandon', 'other-card', 'source-removed']) caseTest(`MCP 发布重启只处理原目标并拒绝未确证的同包 ${failure}`, {
  category: 'unit', reason: '真实服务端发布及分发包，分别在远端提交、维护卡创建、来源关联和历史登记之间模拟中断。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-publish-restart-'))
  try {
    const f = await publishingFixture(root), bundle = mcpFixtureBundle()
    const original = await f.local.obtain(publishedEntry(randomUUID(), bundle, '1.0.0'), bundle, '1.0.0')
    const target = { kind:'new' as const, owner: {kind:'group' as const,groupId:f.groups[0]!.id},visibility:{kind:'public' as const} }
    const prepared = await f.workflow.prepare({ action: 'publish.prepare', stage: 'content', localId: original.localId, target, identity: f.identity })
    if (prepared.state !== 'content') throw new Error('没有发布预览')
    if (failure === 'lost') f.loseReply()
    if (failure === 'copy' || failure === 'permission' || failure === 'other-card') f.local.commitCapturedCopy = async () => { throw new Error('模拟建卡失败') }
    if (failure === 'link' || failure === 'abandon') f.local.recordPublished = async () => { throw new Error('模拟关联失败') }
    if (failure === 'history') f.failRemote('acquisition.record')
    if (failure === 'source-removed') f.setAfterCommit(async () => { await f.local.remove(original.localId) })
    const input = { action:'version.publish' as const, localId:original.localId, target, version:'2.0.0', reviewedPackageSha256:prepared.packageSha256, ...reviewedFields(prepared),identity:f.identity }
    const reply = await f.workflow.publish(input)
    assert.equal(reply.state, failure === 'lost' ? 'unconfirmed' : 'published')
    const records = publicationRecords(f.localRoot), [pending] = await records.list()
    assert.ok(pending)
    assert.notEqual(pending.localId, original.localId)
    const after = await f.local.readInventory()
    const resume = () => f.restart().reconcilePublication(pending.operationId)
    f.failRemote('')
    const subject = f.identity.subject
    f.identity.subject = randomUUID()
    await assert.rejects(resume(), /不属于当前账号/)
    f.identity.subject = subject
    if (failure === 'lost') {
      await assert.rejects(f.restart().prepare({ action: 'publish.prepare', stage: 'content', localId: original.localId, target, identity: f.identity }), /待核对结果/)
      await assert.rejects(f.restart().publish(input), /已变化|版本号已存在|待核对结果/)
      assert.match((await resume()).message, /同版同包.*无法证明/)
      assert.match((await resume()).message, /待核对/)
      assert.deepEqual(await f.local.readInventory(), after)
      assert.equal(after.catalog.resources.length, 1)
      assert.equal(after.published.length, 0)
    } else if (failure === 'abandon') {
      await f.restart().reconcilePublication(pending.operationId, true)
      assert.deepEqual(await f.local.readInventory(), after)
      assert.deepEqual(await records.list(), [])
    } else if (failure === 'source-removed') {
      assert.equal(after.catalog.resources.length, 0)
      await assert.rejects(resume(), /不存在/)
      assert.deepEqual(await f.local.readInventory(), after)
    } else if (failure === 'other-card') {
      const another = localResourceLibrary(f.localRoot)
      const copy = await another.copy(original.localId, bundle.definition.name)
      if (pending.target.kind !== 'existing') throw new Error('应有已确认的发布目标')
      await another.recordPublished({ version: pending.version, localId: copy.resource.id, publicationId: pending.target.id })
      const before = await another.readInventory()
      await assert.rejects(resume(), /另一张本机卡/)
      assert.deepEqual(await another.readInventory(), before)
    } else if (failure === 'permission') {
      f.groups.splice(0, 1)
      await assert.rejects(resume(), /维护权限/)
      assert.deepEqual(await f.local.readInventory(), after)
    } else {
      await resume()
      await assert.rejects(resume(), /待办已变化/)
      const repaired = await f.local.readInventory()
      assert.equal(repaired.catalog.resources.length, 2)
      assert.equal(repaired.published[0]!.localId, pending.localId)
      assert.equal(repaired.published[0]!.sha256, prepared.packageSha256)
      if (failure !== 'copy') assert.deepEqual(repaired.catalog, after.catalog)
      assert.deepEqual(await records.list(), [])
    }
    assert.equal(f.commands.filter(command => command.action === 'version.publish').length, 1)
  } finally { await rm(root,{recursive:true,force:true}) }
})

async function copyPublishingFixture(root: string, kind: 'skill' | 'model' | 'market' | 'maintainer' = 'model') {
  const f = await publishingFixture(root), store = configurationResourceStore(f.localRoot)
  let original
  if (kind === 'skill') {
    const bundle = skillBundle('f8-skill')
    const text = '---\r\nname: "f8-skill"\r\ndescription: test\r\n---\r\n# Reviewed skill\r\n'
    if (bundle.definition.payload.kind !== 'skill') throw new Error('Skill expected')
    bundle.definition.payload.content = text
    bundle.files[0] = { path: 'SKILL.md', content: Buffer.from(text).toString('base64'), sha256: digest(text) }
    bundle.files.push({ path: 'tool.sh', content: Buffer.from('echo reviewed').toString('base64'), sha256: digest('echo reviewed'), executable: true })
    const acquired = await f.local.obtain(publishedEntry(randomUUID(), bundle, '1.0.0'), bundle, '1.0.0')
    original = acquired.catalog.resources.find(item => item.id === acquired.localId)!
  } else {
    original = kind === 'market'
      ? (await store.save({category:'mcp',name:'f8-market',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://example.test/mcp',headers:{Authorization:'f8-secret'}}}, (await store.read()).revision)).resources.at(-1)!
      : await f.local.createModel({ name: 'f8-model', provider: 'openai', modelId: 'gpt-test', apiKey: 'f8-secret' })
    if (kind === 'maintainer') {
      const publication = await f.create(original.name), content = await f.content(original.id, publication.id)
      await f.workflow.publish({action:'version.publish',localId:original.id,target:{kind:'existing',id:publication.id},version:'1.0.0',reviewedPackageSha256:content.packageSha256,...reviewedFields(content),identity:f.identity})
    } else {
      const bundle = await preparePackage(original), publication = publishedEntry(randomUUID(), bundle, '1.0.0')
      const acquired = await f.local.obtain(publication, bundle, '1.0.0')
      const next = await store.save({category:original.category,name:original.name,toolType:original.toolType,payload:original.payload as typeof bundle.definition.payload}, acquired.catalog.revision, acquired.localId)
      original = next.resources.find(item => item.id === acquired.localId)!
      if (kind === 'market') await f.local.recordSubscription({source:'mcp-market',remoteId:'market-1',localId:original.id,publicationId:publication.id,remoteVersion:'1.0.0',subscribedAt:new Date().toISOString()})
    }
  }
  const target = {kind:'new' as const,owner:{kind:'group' as const,groupId:f.groups[0]!.id},visibility:{kind:'public' as const}}
  const prepare = async () => {
    if (original.category === 'skill') return f.selected({ localId: original.id, target })
    const content = await f.workflow.prepare({action:'publish.prepare',stage:'content',localId:original.id,target,identity:f.identity})
    if (content.state !== 'content') throw new Error('Content expected')
    return content
  }
  const submit = (content: Extract<PublishPreparation,{state:'content'}>) => f.workflow.publish({action:'version.publish',localId:original.id,target,version:'2.0.0',reviewedPackageSha256:content.packageSha256,...reviewedFields(content),identity:f.identity})
  return { ...f, original, target, prepare, submit }
}

for (const kind of ['skill', 'model', 'market', 'maintainer'] as const) caseTest(`publish copy preview is read-only and commits the exact reviewed snapshot after remote success: ${kind}`, {
  category:'unit',reason:'真实本机目录、来源记录与受控服务存储独立验证：准备不落库，发布后才生成维护副本，上传包等于核对包，字面凭据仅保留本地，原卡来源及应用不被转移。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(),'publish-copy-snapshot-'))
  try {
    const f = await copyPublishingFixture(root,kind), before = await f.local.readInventory(), files = await fileSnapshot(f.localRoot), count = f.commands.length
    const content = await f.prepare()
    assert.equal(content.needsCopy,true)
    assert.deepEqual(await f.local.readInventory(),before)
    assert.deepEqual(await fileSnapshot(f.localRoot),files)
    assert.equal(f.commands.slice(count).some(command=>['resource.create','version.publish.ticket','version.publish','acquisition.record'].includes(command.action)),false)
    assert.equal(JSON.stringify(content.review).includes('f8-secret'),false)
    const receipt = await f.submit(content)
    assert.equal(receipt.state,'published')
    if (receipt.state !== 'published') throw new Error('Published expected')
    assert.equal(receipt.localId,f.original.id)
    assert.equal(receipt.localLink,'recorded')
    assert.equal(receipt.createdCopy?.id,receipt.publishedLocalId)
    assert.notEqual(receipt.publishedLocalId,f.original.id)
    const after = await f.local.readInventory(), copy = after.catalog.resources.find(item=>item.id===receipt.publishedLocalId)!
    assert.deepEqual(after.acquired,before.acquired); assert.deepEqual(after.subscriptions,before.subscriptions); assert.deepEqual(after.catalog.applications,before.catalog.applications)
    assert.deepEqual(after.catalog.resources.find(item=>item.id===f.original.id),f.original)
    assert.equal(after.catalog.resources.length,before.catalog.resources.length+1)
    assert.equal(digest(JSON.stringify(await preparePackage(copy))),content.packageSha256)
    if (kind !== 'skill') assert.equal(JSON.stringify(copy.payload).includes('f8-secret'),kind !== 'market')
    if (kind === 'market') assert.equal(JSON.stringify(f.original.payload).includes('f8-secret'),true, '原卡保留本机实值，MCP 分享副本只留占位符')
    const descriptor = await f.invoke({action:'resource.content.resolve',reference:{id:receipt.publication.id,version:'2.0.0',purpose:'publish-compare'}}) as {key:string}
    assert.equal(digest(f.objects.get(descriptor.key)!.bytes),content.packageSha256)
    assert.equal(f.commands.filter(command=>command.action==='version.publish'&&command.version==='2.0.0').length,1)
  } finally { await rm(root,{recursive:true,force:true}) }
})

for (const fault of ['policy', 'secret', 'draft', 'lost-reply', 'partial-copy', 'uncertain-copy', 'failed-copy'] as const) caseTest(`publish copy reports actual commit boundaries without replay: ${fault}`, {
  category:'unit',reason:'受控漂移、远端失败和本机落盘故障验证最终业务状态；未知结果无本机副本，线上成功不会被本机错误覆盖。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(),'publish-copy-failure-'))
  try {
    const f = await copyPublishingFixture(root), content = await f.prepare(), before = await f.local.readInventory()
    if (fault === 'policy') content.needsCopy = false
    if (fault === 'secret') {
      if (f.original.payload.kind !== 'native') throw new Error('Native model expected')
      await configurationResourceStore(f.localRoot).save({category:f.original.category,name:f.original.name,toolType:f.original.toolType,payload:{...f.original.payload,content:f.original.payload.content.replace('f8-secret','changed-secret')}},before.catalog.revision,f.original.id)
      const fresh = await f.prepare()
      assert.equal(fresh.packageSha256,content.packageSha256,'只改字面密钥不会改变公开发布包，必须由来源指纹守卫')
      assert.notEqual(fresh.sourceFingerprint,content.sourceFingerprint)
    }
    if (fault === 'draft') f.failRemote('version.publish.ticket')
    if (fault === 'lost-reply') f.loseReply()
    if (fault === 'partial-copy') {
      const commit = f.local.commitCapturedCopy
      f.local.commitCapturedCopy = async snapshot => { const copied = await commit(snapshot); return {...copied,state:'partial',warnings:['controlled derived receipt failure']} }
    }
    if (fault === 'uncertain-copy') f.local.commitCapturedCopy = async () => { throw new ConfigurationCommitUncertainError(new Error('controlled uncertain save')) }
    if (fault === 'failed-copy') f.local.commitCapturedCopy = async () => { throw new Error('controlled disk failure') }
    if (fault === 'policy' || fault === 'secret') {
      await assert.rejects(f.submit(content),/来源在核对后已变化/)
      assert.equal(f.commands.some(command=>command.action==='resource.create'||command.action==='version.publish.ticket'),false)
    } else {
      const receipt = await f.submit(content)
      assert.equal(receipt.state,fault==='draft'?'draft-created':fault==='lost-reply'?'unconfirmed':'published')
      if (receipt.state==='published') {
        assert.equal(receipt.localLink,fault==='partial-copy'?'recorded':'failed')
        assert.ok(receipt.warnings.length)
        assert.equal(receipt.createdCopy?.state,fault==='partial-copy'?'partial':undefined)
        assert.equal(!!receipt.publishedLocalId,fault==='partial-copy')
      }
    }
    const after = await f.local.readInventory()
    assert.equal(after.catalog.resources.length,before.catalog.resources.length+(fault==='partial-copy'?1:0))
    assert.equal(f.commands.filter(command=>command.action==='version.publish').length,['policy','secret','draft'].includes(fault)?0:1)
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('publish workflow owns target choices, exclusive links, last-release comparison and confirmed receipts', { category: 'unit', reason: 'Real local and service stores with an isolated in-memory object facility verify permissions, concurrent creation, source selection and ownership, most-recent release ordering and receipt snapshots.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-publishing-workflow-'))
  try {
    const f = await publishingFixture(root)
    const model = await f.local.createModel({ name: 'workflow-model', provider: 'openai', modelId: 'gpt-5' })
    const copies = await Promise.all(Array.from({ length: 5 }, () => f.create(model.name)))
    assert.equal(new Set(copies.map(item => item.id)).size, 1, 'same-owner concurrent create returns one publication')
    const publication = copies[0]!
    let plan = await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: model.id })
    assert.equal(plan.state, 'options')
    if (plan.state !== 'options') throw new Error('options expected')
    assert.equal(plan.owners.some(item => item.owner.kind === 'group' && item.owner.groupId === f.groups[0]!.id), true)
    assert.equal(plan.owners.some(item => item.owner.kind === 'group' && item.owner.groupId === f.groups[1]!.id), false)
    assert.deepEqual(f.downloads, [], 'choosing a target downloads no packages')
    const first = await f.content(model.id, publication.id)
    const submit = async (version: string, reviewed?: string) => {
      const content = await f.content(model.id, publication.id)
      return f.workflow.publish({ action: 'version.publish', localId: model.id, target: { kind: 'existing', id: publication.id }, version, reviewedPackageSha256: reviewed ?? content.packageSha256, ...reviewedFields(content), identity: f.identity })
    }
    const outcomes = await Promise.allSettled([submit('9.0.0'), submit('9.0.0')])
    assert.equal(outcomes.filter(item => item.status === 'fulfilled' && item.value.state === 'published').length, 1)
    assert.equal(f.commands.filter(item => item.action === 'version.publish.ticket' && item.version === '9.0.0').length, 1, 'concurrent same-card submission is rejected before any ticket side effect')
    assert.equal((await f.local.published()).length, 1)
    const advanced = await submit('1.0.0')
    assert.equal(advanced.state, 'published')
    assert.equal((await f.local.published())[0]!.sha256, first.packageSha256)
    await f.invoke({ action: 'version.withdraw', id: publication.id, version: '1.0.0' })
    const preview = await f.content(model.id, publication.id)
    assert.equal(preview.comparison.version, '1.0.0', 'latest append record wins over numeric maximum')
    assert.equal(preview.comparison.withdrawn, true)
    const publicPreview = await f.publicContent(model.id, publication.id)
    assert.equal(publicPreview.comparison.version, '1.0.0')
    assert.equal(publicPreview.comparison.withdrawn, true)
    assert.equal(publicPreview.comparison.previous?.definition.name, model.name)
    assert.deepEqual(f.downloads, [`${publication.id}@9.0.0`, `${publication.id}@1.0.0`])
    const copy = await f.local.copy(model.id, model.name)
    const before = f.commands.length
    const forbidden = await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: copy.resource.id })
    assert.equal(forbidden.state, 'options')
    if (forbidden.state !== 'options') throw new Error('options expected')
    assert.equal(forbidden.targets[0]!.allowed, false)
    await assert.rejects(f.workflow.publish({ action: 'version.publish', localId: copy.resource.id, target: { kind: 'existing', id: publication.id }, version: '2.0.0', reviewedPackageSha256: first.packageSha256, ...reviewedFields(first), identity: f.identity }), /另一张|跟踪/)
    assert.equal(f.commands.slice(before).some(item => ['resource.create', 'version.publish.ticket'].includes(item.action)), false)
    const exact = await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', publicationId: publication.id })
    assert.equal(exact.state === 'options' && exact.source.id, model.id)
    const unbound = await f.create('ambiguous-model')
    const candidate = await f.local.createModel({ name: 'ambiguous-model', provider: 'openai', modelId: 'gpt-5' })
    const secondCandidate = await f.local.copy(candidate.id, candidate.name)
    assert.equal((await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', publicationId: unbound.id })).state, 'choose-source')
    const target = { kind: 'new' as const, owner: unbound.owner, visibility: unbound.visibility }
    const contenders = await Promise.all([candidate.id, secondCandidate.resource.id].map(async localId => {
      const content = await f.workflow.prepare({ action: 'publish.prepare', stage: 'content', localId, target, identity: f.identity })
      if (content.state !== 'content') throw new Error('content expected')
      return content
    }))
    const raced = await Promise.allSettled(contenders.map((content, index) => f.workflow.publish({ action: 'version.publish', localId: content.source.id, target, version: `1.0.${index}`, reviewedPackageSha256: content.packageSha256, ...reviewedFields(content), identity: f.identity })))
    assert.equal(raced.filter(item => item.status === 'fulfilled' && item.value.state === 'published').length, 1, 'two source cards cannot take over one same-name target concurrently')
    const remote = await f.invoke({ action: 'publication.list' }) as PublishedResource[]
    assert.equal(remote.find(item => item.id === unbound.id)!.versions.length, 1)
    await assert.rejects(f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: model.id, identity: { ...f.identity, serviceBindingId: 'sha256:' + 'b'.repeat(64) } }), /账号或服务已切换/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Skill publish comparison reads the complete latest withdrawn package without changing files or receipts', { category: 'unit', reason: 'The public client command and real service stores compare a changed local attachment against the latest withdrawn release. Ordinary acquisition remains denied; comparison returns the original complete package and changes no local, shared or service files, timestamps or ledgers.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-publish-comparison-'))
  try {
    const f = await publishingFixture(root), bundle = skillBundle('comparison-source')
    const attachment = Buffer.from('first attachment')
    bundle.files.push({ path: 'references/guide.md', content: attachment.toString('base64'), sha256: digest(attachment) })
    const obtained = await f.local.obtain(publishedEntry(randomUUID(), bundle, '1.0.0'), bundle, '1.0.0')
    const { resource: source } = await f.local.copy(obtained.localId, 'comparison-skill')
    if (source.payload.kind !== 'skill') throw new Error('Skill copy expected')
    const publication = await f.invoke({ action: 'resource.create', owner: { kind: 'personal', subject: f.identity.subject }, visibility: { kind: 'public' }, name: source.name, category: 'skill', toolType: null }) as PublishedResource
    const publish = async (version: string) => {
      const preview = await f.content(source.id, publication.id)
      const receipt = await f.workflow.publish({ action: 'version.publish', localId: source.id, target: { kind: 'existing', id: publication.id }, version, reviewedPackageSha256: preview.packageSha256, ...reviewedFields(preview), identity: f.identity })
      assert.equal(receipt.state, 'published')
      return preparePackage(source, f.localRoot)
    }
    await publish('1.0.0')
    await writeFile(join(source.payload.directory, 'references', 'guide.md'), 'released second attachment')
    const released = await publish('1.0.1')
    await f.invoke({ action: 'version.withdraw', id: publication.id, version: '1.0.1' })
    await writeFile(join(source.payload.directory, 'references', 'guide.md'), 'unpublished local attachment')
    const shared = join(root, 'home', '.agents', 'skills', source.name)
    await mkdir(shared, { recursive: true })
    await writeFile(join(shared, 'SKILL.md'), 'unrelated shared installation')
    const before = await fileSnapshot(root), inventory = await f.local.readInventory(), commandCount = f.commands.length
    await assert.rejects(f.invoke({ action: 'resource.get', id: publication.id, version: '1.0.1', contractVersion: 2 }), /下架/)
    const comparison = await f.publicContent(source.id, publication.id)
    assert.equal(comparison.comparison.state, 'different')
    assert.equal(comparison.comparison.version, '1.0.1')
    assert.equal(comparison.comparison.withdrawn, true)
    assert.deepEqual(comparison.comparison.previous, { definition: released.definition, dependencies: released.dependencies, files: released.files.map(file => ({ path: file.path, sha256: file.sha256, bytes: Buffer.byteLength(file.content, 'base64'), ...(file.executable ? { executable: true } : {}) })) })
    const previousAttachment = comparison.comparison.previous!.files.find(file => file.path === 'references/guide.md')!
    assert.equal(previousAttachment.sha256, digest('released second attachment'))
    const readPreview = async (side: 'current' | 'previous') => {
      const file = (side === 'previous' ? comparison.comparison.previous! : comparison.review).files.find(file => file.path === 'references/guide.md')!
      const result = await f.publicPrepare({ action: 'publish.prepare', stage: 'file', selection: comparison.selection, localId: source.id, target: { kind: 'existing', id: publication.id }, identity: f.identity, reviewedPackageSha256: comparison.packageSha256, fileSide: side, filePath: file.path, fileSha256: file.sha256, offset: 0, ...(side === 'previous' ? { previousVersion: comparison.comparison.version, previousSha256: comparison.comparison.sha256 } : {}) })
      if (result.state !== 'file') throw new Error('Expected bounded file preview')
      return Buffer.from(result.content, 'base64').toString()
    }
    assert.equal(await readPreview('previous'), 'released second attachment')
    assert.equal(await readPreview('current'), 'unpublished local attachment')
    assert.equal(JSON.stringify(comparison).includes('released second attachment'), false, 'preparing comparison returns metadata, not full attachment bytes')
    assert.deepEqual(await f.local.readInventory(), inventory, 'viewing comparison never updates the local version or application relationships')
    assert.deepEqual(await fileSnapshot(root), before, 'all original bytes and modification times remain unchanged; temporary downloads are released')
    assert.equal(f.commands.slice(commandCount).some(command => ['resource.create', 'version.publish.ticket', 'version.publish', 'acquisition.record'].includes(command.action)), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('publish keeps known remote success and reviewed hash when local content changes, and reports a lost reply as unconfirmed', { category: 'unit', reason: 'Controlled post-commit failure proves remote versions persist without false failure or accidental local linkage; a lost commit reply never triggers automatic retry or records an unconfirmed version.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-publishing-receipts-'))
  try {
    const f = await publishingFixture(root), model = await f.local.createModel({ name: 'receipt-model', provider: 'openai', modelId: 'gpt-5' })
    const publication = await f.create(model.name), preview = await f.content(model.id, publication.id)
    f.setAfterCommit(async () => { await f.local.updateModel(model.id, { name: model.name, provider: 'openai', modelId: 'changed-after-commit' }) })
    const receipt = await f.workflow.publish({ action: 'version.publish', localId: model.id, target: { kind: 'existing', id: publication.id }, version: '1.0.0', reviewedPackageSha256: preview.packageSha256, ...reviewedFields(preview), identity: f.identity })
    assert.equal(receipt.state, 'published')
    if (receipt.state !== 'published') throw new Error('known published receipt expected')
    assert.equal(receipt.localLink, 'failed')
    assert.equal(receipt.publication.versions[0]!.sha256, preview.packageSha256)
    assert.equal((await f.local.published()).length, 0)
    assert.equal(receipt.accountHistory, 'recorded')
    f.setAfterCommit(undefined); f.loseReply(); f.failWarnings()
    const fresh = await f.content(model.id, publication.id)
    const unknown = await f.workflow.publish({ action: 'version.publish', localId: model.id, target: { kind: 'existing', id: publication.id }, version: '2.0.0', reviewedPackageSha256: fresh.packageSha256, ...reviewedFields(fresh), identity: f.identity })
    assert.equal(unknown.state, 'unconfirmed')
    assert.ok(unknown.warnings.some(item => item.includes('warning sink unavailable')), 'logging failure cannot replace an uncertain remote receipt with false failure')
    const remote = await f.invoke({ action: 'publication.list' }) as PublishedResource[]
    assert.deepEqual(remote[0]!.versions.map(item => item.version), ['1.0.0', '2.0.0'])
    assert.equal(f.commands.filter(item => item.action === 'version.publish').length, 2, 'one commit per user confirmation, no retry')
    assert.equal((await f.local.published()).length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('copy preserves native literals and separates acquired identity from a publishable independent copy', { category: 'unit', reason: 'Real catalog writes prove copy is distinct from publish sanitization, enforces payload-specific names, and acquired target ownership cannot be bypassed by automatic copy.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-copy-policies-'))
  try {
    const f = await publishingFixture(root)
    const model = await f.local.createModel({ name: 'raw-model', provider: 'openai', modelId: 'gpt-5', apiKey: 'sk-local-secret' })
    const copy = await f.local.copy(model.id, '中文原生副本')
    assert.deepEqual(copy.resource.payload, model.payload, 'copy keeps exact local literals')
    assert.equal(copy.resource.provenance, undefined)
    assert.notEqual(copy.resource.id, model.id)
    const nativeSkillStore = configurationResourceStore(f.localRoot)
    const catalog = await nativeSkillStore.read()
    const nativeSkill = await nativeSkillStore.save({ category: 'skill', name: 'native-skill', toolType: 'icode', payload: { kind: 'native', format: 'text', content: 'raw' } }, catalog.revision)
    assert.equal((await f.local.copy(nativeSkill.resources.at(-1)!.id, '中文原生Skill')).state, 'completed', 'name policy follows actual payload kind')
    const publication = await f.create(model.name)
    const bundle = await preparePackage(model), serialized = JSON.stringify(bundle)
    const acquired = await f.local.obtain({ ...publication, status: 'published', versions: [{ version: '1.0.0', sha256: digest(serialized), bytes: Buffer.byteLength(serialized), credentialRefs: [], createdAt: new Date().toISOString() }] }, bundle, '1.0.0')
    const plan = await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: acquired.localId })
    if (plan.state !== 'options') throw new Error('options expected')
    assert.equal(plan.newNeedsCopy, true)
    assert.equal(plan.targets[0]!.allowed, true, 'an acquired source does not occupy the publication maintenance role')
    assert.equal(plan.targets[0]!.needsCopy, true, 'the acquired original still requires an independent maintenance copy')
    const independent = await f.local.copy(acquired.localId, 'independent-model')
    const inventory = await f.local.readInventory()
    assert.equal(inventory.acquired.some(item => item.localId === independent.resource.id), false)
    assert.equal(inventory.derived.find(item => item.localId === independent.resource.id)?.publicationId, publication.id)
    assert.equal((await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: independent.resource.id })).state, 'options')
    const skill = skillBundle('name-policy'), skillId = (await f.local.obtain(publishedEntry(randomUUID(), skill, '1.0.0'), skill, '1.0.0')).localId
    await assert.rejects(f.local.copy(skillId, '中文Skill'), /Skill 副本名称/)
    await assert.rejects(f.local.copy(skillId, 'a'.repeat(65)), /64字符/)
    await assert.rejects(f.local.copy(model.id, 'a'.repeat(161)), /名称无效/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('an acquired MCP can copy into the original publication maintenance role without taking over an existing maintainer', { category: 'unit', reason: 'The real publishing use case and local files establish A -> copy C -> original P, then prove acquisitions only update A, restoration only updates C, stale restoration is rejected, and another card cannot take C’s role.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-role-split-'))
  try {
    const f = await publishingFixture(root), store = configurationResourceStore(f.localRoot)
    const definition = { category: 'mcp' as const, name: 'chrome-devtools', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://example.com/mcp' } }
    const saved = await store.save(definition, null), original = saved.resources[0]!
    const publication = await f.invoke({ action: 'resource.create', owner: { kind: 'personal', subject: f.identity.subject }, visibility: { kind: 'public' }, name: definition.name, category: 'mcp', toolType: null }) as PublishedResource
    const initial = await f.content(original.id, publication.id)
    const first = await f.workflow.publish({ action: 'version.publish', localId: original.id, target: { kind: 'existing', id: publication.id }, version: '1.0.0', reviewedPackageSha256: initial.packageSha256, ...reviewedFields(initial), identity: f.identity })
    if (first.state !== 'published') throw new Error(first.message)
    const bundle = await preparePackage(original, f.localRoot)
    await f.local.remove(original.id)
    const acquired = await f.local.obtain(first.publication, bundle, '1.0.0')
    const options = await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: acquired.localId })
    if (options.state !== 'options') throw new Error('options expected')
    assert.equal(options.targets.find(item => item.publication.id === publication.id)?.allowed, true)
    assert.equal(options.targets.find(item => item.publication.id === publication.id)?.needsCopy, true)
    const copy = await f.local.copy(acquired.localId, definition.name)
    const content = await f.content(copy.resource.id, publication.id)
    const second = await f.workflow.publish({ action: 'version.publish', localId: copy.resource.id, target: { kind: 'existing', id: publication.id }, version: '2.0.0', reviewedPackageSha256: content.packageSha256, ...reviewedFields(content), identity: f.identity })
    assert.equal(second.state, 'published')
    if (second.state !== 'published') throw new Error('publication was not confirmed')
    const before = await f.local.list(), receipt = before.published[0]!
    assert.equal(before.acquired[0]!.localId, acquired.localId)
    assert.equal(before.acquired[0]!.version, '1.0.0')
    assert.equal(receipt.localId, copy.resource.id)
    assert.equal(receipt.publicationId, publication.id)
    const refused = await f.workflow.prepare({ action: 'publish.prepare', stage: 'options', localId: acquired.localId })
    if (refused.state !== 'options') throw new Error('options expected')
    assert.equal(refused.targets[0]!.allowed, false)
    assert.equal((await f.local.obtain(second.publication, bundle, '2.0.0')).localId, acquired.localId)
    const target = restoreContentTarget(await f.local.readInventory(), copy.resource.id)!
    const latest = await store.read()
    await store.save({ ...definition, description: 'local maintenance edit' }, latest.revision, copy.resource.id)
    await assert.rejects(f.local.obtain(second.publication, bundle, '2.0.0', { expectedTarget: target }), /恢复目标.*已变化/)
    const fresh = restoreContentTarget(await f.local.readInventory(), copy.resource.id)!
    assert.equal((await f.local.obtain(second.publication, bundle, '2.0.0', { force: true, expectedTarget: { ...fresh, contentKey: (await f.local.checkContent(copy.resource.id)).contentKey } })).localId, copy.resource.id)
    const after = await f.local.list()
    assert.deepEqual(after.published[0], { ...receipt, localRevision: after.catalog.resources.find(item => item.id === copy.resource.id)!.revision })
    assert.equal((await f.local.checkContent(copy.resource.id)).changed, false)
    assert.equal(after.acquired[0]!.localId, acquired.localId)
    assert.equal(after.acquired[0]!.version, '2.0.0')
    const duplicate = { ...after.acquired[0]!, localId: copy.resource.id }
    await writeFile(join(f.localRoot, 'acquired.json'), JSON.stringify([...after.acquired, duplicate]))
    assert.throws(() => acquisitionTarget({ ...after, acquired: [...after.acquired, duplicate] }, publication.id, '2.0.0'), /多个本机来源/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const waitUntil = async (check: () => Promise<boolean>) => {
  const deadline = Date.now() + 5000
  while (!await check()) { if (Date.now() >= deadline) throw new Error('controlled filesystem phase was not reached'); await new Promise(resolve => setTimeout(resolve, 5)) }
}
caseTest('copy cleanup distinguishes pre-commit failure, lost save receipt and unreadable commit status', { category: 'unit', reason: 'Fault injection at the filesystem rename/read boundary drives the real catalog and copy code. A committed or unconfirmable directory must survive; only a proven uncommitted copy is cleaned up.' }, async t => {
  for (const phase of ['before-rename', 'after-rename', 'after-rename-unreadable']) {
    const root = await mkdtemp(join(tmpdir(), 'resource-copy-receipt-'))
    const rename = fs.rename, read = fs.readFile
    try {
      const local = localResourceLibrary(root); await local.initialize()
      const bundle = skillBundle('receipt-skill')
      const source = await local.obtain(publishedEntry(randomUUID(), bundle, '1.0.0'), bundle, '1.0.0')
      let injected = false
      t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
        if (String(to) !== join(root, 'configuration-resources.json')) return rename(from, to)
        if (phase !== 'before-rename') await rename(from, to)
        injected = true
        throw Object.assign(new Error('injected save receipt failure'), { code: 'EIO' })
      })
      t.mock.method(fs, 'readFile', ((...args: Parameters<typeof fs.readFile>) => {
        if (injected && phase === 'after-rename-unreadable' && String(args[0]) === join(root, 'configuration-resources.json')) throw Object.assign(new Error('injected catalog unreadable'), { code: 'EIO' })
        return read(...args)
      }) as typeof fs.readFile)
      syncBuiltinESMExports()
      if (phase === 'after-rename') {
        const result = await local.copy(source.localId, 'receipt-copy')
        assert.equal(result.state, 'partial')
        assert.equal(result.catalog.resources.some(item => item.id === result.resource.id), true)
      } else await assert.rejects(local.copy(source.localId, 'receipt-copy'), phase === 'before-rename' ? /injected save receipt failure/ : /结果未确认.*目录已保留/)
      assert.equal(injected, true)
      t.mock.restoreAll(); syncBuiltinESMExports()
      const inventory = await local.readInventory()
      const entries = (await readdir(join(root, 'copies'), { withFileTypes: true })).filter(item => item.isDirectory())
      assert.equal(entries.length, phase === 'before-rename' ? 0 : 1)
      assert.equal(inventory.catalog.resources.length, phase === 'before-rename' ? 1 : 2)
      if (entries[0]) assert.match(await readFile(join(root, 'copies', entries[0].name, 'SKILL.md'), 'utf8'), /name: receipt-copy/)
      assert.equal(inventory.catalog.resources.some(item => item.id === source.localId), true)
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
  }
})
caseTest('catalog post-commit read failures retain native copies and installed obtained content', { category: 'unit', reason: 'The shared catalog reports its actual committed snapshot after a receipt failure. Both copy and obtain must preserve files/cards instead of treating a successful rename as an uncommitted write.' }, async t => {
  for (const operation of ['copy-native', 'obtain-skill']) {
    const root = await mkdtemp(join(tmpdir(), 'resource-catalog-receipt-'))
    const rename = fs.rename, read = fs.readFile
    try {
      const local = localResourceLibrary(root); await local.initialize()
      const model = await local.createModel({ name: 'committed-model', provider: 'openai', modelId: 'gpt-5' })
      let committed = false, readFailures = 0
      t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
        await rename(from, to)
        if (String(to) === join(root, 'configuration-resources.json')) committed = true
      })
      t.mock.method(fs, 'readFile', ((...args: Parameters<typeof fs.readFile>) => {
        if (committed && readFailures === 0 && String(args[0]) === join(root, 'configuration-resources.json')) {
          readFailures++; throw Object.assign(new Error('lost catalog read receipt'), { code: 'EIO' })
        }
        return read(...args)
      }) as typeof fs.readFile)
      syncBuiltinESMExports()
      if (operation === 'copy-native') {
        const copy = await local.copy(model.id, 'committed-copy')
        assert.equal(copy.state, 'partial')
        assert.equal(copy.resource.name, 'committed-copy')
        assert.deepEqual(copy.resource.payload, model.payload)
        assert.ok(copy.catalog.resources.some(item => item.id === copy.resource.id))
      } else {
        const bundle = skillBundle('committed-skill')
        await assert.rejects(local.obtain(publishedEntry(randomUUID(), bundle, '1.0.0'), bundle, '1.0.0'), /内容已写入.*未完成/)
      }
      assert.equal(readFailures, 1)
      t.mock.restoreAll(); syncBuiltinESMExports()
      const catalog = await configurationResourceStore(root).read()
      assert.equal(catalog.resources.length, 2)
      if (operation === 'obtain-skill') {
        const skill = catalog.resources.find(item => item.category === 'skill')!
        if (skill.payload.kind !== 'skill') throw new Error('committed skill expected')
        assert.match(await readFile(join(skill.payload.directory, 'SKILL.md'), 'utf8'), /name: committed-skill/)
      }
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
  }
})
caseTest('copy commits captured Skill bytes and birth version after source removal, and retains a committed partial copy', { category: 'unit', reason: 'A held catalog lock creates a deterministic window after source capture: deleting source files and advancing acquisition metadata cannot erase captured copy bytes or rewrite their birth. A sidecar failure after catalog commit returns the real saved card.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-copy-capture-'))
  try {
    const local = localResourceLibrary(root); await local.initialize()
    const bundle = skillBundle('captured-skill'), publication = publishedEntry(randomUUID(), bundle, '1.0.0')
    const obtained = await local.obtain(publication, bundle, '1.0.0')
    const source = (await local.list()).catalog.resources[0]!
    if (source.payload.kind !== 'skill') throw new Error('skill expected')
    const release = await acquireFileLock(join(root, 'configuration-resources.lock'))
    const pending = local.copy(obtained.localId, 'captured-copy')
    try {
      await waitUntil(async () => { try { const dirs = await readdir(join(root, 'copies')); return dirs.length === 1 && (await stat(join(root, 'copies', dirs[0]!, 'SKILL.md'))).isFile() } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error } })
      await rm(source.payload.directory, { recursive: true })
      const records = JSON.parse(await readFile(join(root, 'acquired.json'), 'utf8'))
      records[0].version = '2.0.0'; await writeFile(join(root, 'acquired.json'), JSON.stringify(records))
    } finally { await release() }
    const copied = await pending
    assert.equal(copied.state, 'completed')
    assert.equal(copied.resource.payload.kind, 'skill')
    if (copied.resource.payload.kind !== 'skill') throw new Error('skill copy expected')
    assert.match(await readFile(join(copied.resource.payload.directory, 'SKILL.md'), 'utf8'), /name: captured-copy/)
    assert.equal((await local.readInventory()).derived.find(item => item.localId === copied.resource.id)?.version, '1.0.0')
    assert.equal(copied.catalog.applications.some(item => item.resourceId === copied.resource.id), false)
    const otherBundle = skillBundle('partial-skill'), other = await local.obtain(publishedEntry(randomUUID(), otherBundle, '1.0.0'), otherBundle, '1.0.0')
    const releaseAgain = await acquireFileLock(join(root, 'configuration-resources.lock'))
    const partialPending = local.copy(other.localId, 'partial-copy')
    try {
      await waitUntil(async () => (await readdir(join(root, 'copies'), { withFileTypes: true })).filter(item => item.isDirectory()).length === 2)
      await rm(join(root, 'derived.json')); await mkdir(join(root, 'derived.json'))
    } finally { await releaseAgain() }
    const partial = await partialPending
    assert.equal(partial.state, 'partial')
    assert.ok(partial.warnings.length)
    const catalog = await configurationResourceStore(root).read()
    assert.equal(catalog.resources.some(item => item.id === partial.resource.id), true)
    if (partial.resource.payload.kind !== 'skill') throw new Error('skill copy expected')
    assert.match(await readFile(join(partial.resource.payload.directory, 'SKILL.md'), 'utf8'), /name: partial-copy/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('square acquisition updates only its acquisition card and preserves publication receipts and applications', { category: 'unit', reason: 'Real files establish a maintenance card and its application, then acquire a separate card from the same publication. Updates and confirmed overwrites only advance the acquired card; the maintenance receipt and native relation remain untouched.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-published-linkage-'))
  try {
    const local = localResourceLibrary(root)
    await local.initialize()
    const publicationId = randomUUID()
    const created = await local.createModel({ name: 'linkage-model', provider: 'openai', modelId: 'gpt-5.2' })
    const first = await preparePackage(created)
    await local.recordPublished({ publicationId, version: '1.0.0', localId: created.id })
    const records = await local.published()
    assert.equal(records.length, 1)
    assert.equal(records[0].publicationId, publicationId)
    assert.equal(records[0].version, '1.0.0')
    assert.equal(records[0].localId, created.id)
    assert.equal(records[0].sha256, digest(JSON.stringify(first)))
    assert.equal((await local.list()).acquired.length, 0)

    await assert.rejects(local.recordPublished({ publicationId: randomUUID(), version: 'bad version!', localId: created.id }), /无效发布记录/)
    await assert.rejects(local.recordPublished({ publicationId: randomUUID(), version: '1.0.0', localId: randomUUID() }), /本地资源不存在/)
    await assert.rejects(local.recordPublished({ publicationId: randomUUID(), version: '1.0.0', localId: created.id }), /已关联其他发布物/)
    const repostCopy = await local.copy(created.id, 'linkage-model')
    const repostCopyId = repostCopy.resource?.id
    assert.ok(repostCopyId)
    assert.notEqual(repostCopyId, created.id)
    const repostPublicationId = randomUUID()
    await local.recordPublished({ publicationId: repostPublicationId, version: '1.0.0', localId: repostCopyId })
    assert.equal((await local.published()).find(item => item.localId === repostCopyId)?.publicationId, repostPublicationId)

    const second: ResourcePackage = { definition: { category: 'model', name: 'linkage-model', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: linkage-model\nname: linkage-model\nprovider: anthropic\nmodel_id: claude-opus-4-6\n' } }, files: [], dependencies: [] }
    const entry = publishedEntry(publicationId, first, '1.0.0')
    entry.versions.push({ version: '1.1.0', sha256: digest(JSON.stringify(second)), bytes: Buffer.byteLength(JSON.stringify(second)), credentialRefs: [], createdAt: new Date().toISOString() })
    const store = configurationResourceStore(root)
    const bound = await store.bind({ resourceId: created.id, target: 'codex', category: 'model', nativeId: 'linkage-model', appliedRevision: created.revision }, (await local.list()).catalog.revision!)
    const pulled = await local.obtain(entry, second, '1.1.0')
    assert.notEqual(pulled.localId, created.id)
    const after = await local.list()
    assert.equal(after.acquired.length, 1)
    assert.equal(after.acquired[0]!.localId, pulled.localId)
    const afterLink = after.published!.find(item => item.localId === created.id)!
    assert.deepEqual(afterLink, records[0], 'downloading cannot rewrite a real publication receipt')
    assert.equal(after.catalog.applications[0].appliedRevision, bound.applications[0].appliedRevision, 'application stays on the old revision until the user syncs')
    assert.equal(after.catalog.resources.find(item => item.id === created.id)!.revision, bound.applications[0].appliedRevision)
    const acquiredResource = after.catalog.resources.find(item => item.id === pulled.localId)!
    await store.bind({ resourceId: pulled.localId, target: 'codex-acquired', category: 'model', nativeId: 'linkage-model', appliedRevision: acquiredResource.revision }, after.catalog.revision!)

    const beforeEdit = await store.read()
    await store.save({ ...second.definition, description: 'local edit' }, beforeEdit.revision, pulled.localId)
    const third: ResourcePackage = { ...second, definition: { ...second.definition, description: 'new release' } }
    entry.versions.push({ version: '1.2.0', sha256: digest(JSON.stringify(third)), bytes: Buffer.byteLength(JSON.stringify(third)), credentialRefs: [], createdAt: new Date().toISOString() })
    const conflict: { code?: string } | null = await local.obtain(entry, third, '1.2.0').then(() => null, (error: unknown) => error as { code?: string })
    assert.equal(conflict?.code, 'local-modified')
    await local.obtain(entry, third, '1.2.0', { force: true, expectedTarget: { ...acquisitionTarget(await local.list(), entry.id, '1.2.0'), contentKey: (await local.checkContent(pulled.localId)).contentKey } })
    const final = await local.list()
    assert.equal(final.acquired[0]!.version, '1.2.0')
    assert.deepEqual(final.published.find(item => item.localId === created.id), records[0])
    assert.equal(final.applicationView.applications[JSON.stringify([pulled.localId, 'codex-acquired', 'model', 'linkage-model'])], 'outdated')
    await store.unbind('codex', 'model', 'linkage-model', created.id, (await local.list()).catalog.revision!)
    await local.remove(created.id)
    assert.equal((await local.published()).some(item => item.localId === created.id), false)

    await writeFile(join(root, 'published.json'), '{broken')
    await assert.rejects(local.published(), SyntaxError)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('reposting an acquired resource requires a local copy with its own published identity', { category: 'unit', reason: 'Temporary resource library verifies the one-online-identity invariant: acquired originals refuse published writeback, copies carry derived lineage and accept publication linkage, and removal cleans linkage plus package content.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-repost-copy-'))
  try {
    const local = localResourceLibrary(root)
    await local.initialize()
    const sourceId = randomUUID()
    const bundle = skillBundle('repost-skill')
    const obtained = await local.obtain(publishedEntry(sourceId, bundle, '1.0.0'), bundle, '1.0.0')
    await assert.rejects(local.recordPublished({ publicationId: randomUUID(), version: '1.0.0', localId: obtained.localId }), /不能以原身份发布/)
    const copied = await local.copy(obtained.localId, 'repost-skill-local')
    const copiedId = copied.resource?.id
    assert.ok(copiedId)
    const mine = randomUUID()
    await local.recordPublished({ publicationId: mine, version: '1.0.0', localId: copiedId })
    const state = await local.list()
    assert.equal(state.published!.length, 1)
    assert.equal(state.published![0].localId, copiedId)
    assert.equal(state.derived.length, 1)
    assert.equal(state.derived[0].localId, copiedId)
    assert.equal(state.derived[0].publicationId, sourceId)

    const copyBundle = await preparePackage((await local.list()).catalog.resources.find(item => item.id === copiedId)!)
    const mineEntry = publishedEntry(mine, copyBundle, '1.0.0')
    mineEntry.versions.push({ version: '1.1.0', sha256: digest(JSON.stringify(copyBundle)), bytes: Buffer.byteLength(JSON.stringify(copyBundle)), credentialRefs: [], createdAt: new Date().toISOString() })
    const pulled = await local.obtain(mineEntry, copyBundle, '1.1.0')
    assert.notEqual(pulled.localId, copiedId)
    const pulledResource = pulled.catalog.resources.find(item => item.id === pulled.localId)!
    if (pulledResource.payload.kind !== 'skill') throw new Error('Skill expected')
    const pulledDirectory = pulledResource.payload.directory
    assert.match(await readFile(join(pulledDirectory, 'SKILL.md'), 'utf8'), /repost-skill-local/)
    await local.remove(copiedId)
    const after = await local.list()
    assert.equal(after.published!.length, 0)
    assert.equal(after.derived.length, 0)
    assert.equal(after.catalog.resources.some(item => item.id === copiedId), false)
    assert.match(await readFile(join(pulledDirectory, 'SKILL.md'), 'utf8'), /repost-skill-local/)
    await local.remove(pulled.localId)
    await assert.rejects(readFile(join(pulledDirectory, 'SKILL.md'), 'utf8'), /ENOENT/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('sharing into a group rejects duplicate names and published acquisitions roundtrip', { category: 'unit', reason: 'Injected service store and roster verify the group same-name visibility gate, published acquisition record validation, live status lookup and removal.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-published-service-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: agentResourcesServer } = await import('../../../domain/agent-resources/src/service/index.js')
    let service!: { call(input: unknown, principal?: { subject: string }, peer?: (id: string, input: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = { provide(_id: string, value: unknown) { service = value as typeof service }, observe: { run(_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) { return body({ result() {} }) } } } as unknown as Context
    const { storage, objects } = makeStorage()
    agentResourcesServer(ctx, { dataDir: root, objectStorage: storage })
    const groupId = randomUUID(), alice = randomUUID()
    const memberships = new Map<string, string>([[alice, 'owner']])
    const invoke = (input: unknown) => service.call(input, { subject: alice }, async (id, command) => {
      assert.equal(id, 'team-groups-server')
      assert.deepEqual(command, { action: 'visible-groups' })
      return { revision: 1, groups: memberships.has(alice) ? [{ id: groupId, name: 'Team', myRole: 'owner', capabilities: [] }] : [] }
    })
    const groupOwned = await invoke({ action: 'resource.create', owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'dup-skill', category: 'skill', toolType: null }) as { id: string }
    const personal = await invoke({ action: 'resource.create', owner: { kind: 'personal', subject: alice }, visibility: { kind: 'private' }, name: 'dup-skill', category: 'skill', toolType: null }) as { id: string }
    assert.notEqual(groupOwned.id, personal.id)
    await assert.rejects(invoke({ action: 'resource.visibility', id: personal.id, visibility: { kind: 'group', groupId } }), /团队内已有同名资源/)
    await invoke({ action: 'resource.visibility', id: personal.id, visibility: { kind: 'public' } })

    await publishToServer(invoke, objects, personal.id, '1.0.0', skillBundle('dup-skill'))
    await invoke({ action: 'acquisition.record', kind: 'published', publicationId: personal.id, version: '1.0.0', name: 'dup-skill', category: 'skill' })
    const listed = await invoke({ action: 'acquisition.list' }) as Array<{ kind: string; publicationId: string; status: string }>
    assert.equal(listed.length, 1)
    assert.equal(listed[0].kind, 'published')
    assert.equal(listed[0].publicationId, personal.id)
    assert.equal(listed[0].status, 'ok')
    await assert.rejects(invoke({ action: 'acquisition.record', kind: 'published', publicationId: 'not-a-uuid', version: '1.0.0', name: 'dup-skill', category: 'skill' }), /无效获取记录/)
    await invoke({ action: 'acquisition.remove', kind: 'published', publicationId: personal.id })
    assert.deepEqual(await invoke({ action: 'acquisition.list' }), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('published linkage enforces one publication per local entry and resolves legacy multi-link files', { category: 'unit', reason: 'The 1:1 invariant is enforced on write (recordPublished rejects a second publication for the same local entry while allowing version advances on the linked one) and read (legacy published.json files with multiple links per localId resolve to the latest record).' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-published-dedupe-'))
  try {
    const local = localResourceLibrary(root)
    await local.initialize()
    const created = await local.createModel({ name: 'dedupe-model', provider: 'openai', modelId: 'gpt-5.2' })
    const now = Date.now()
    const legacy = [
      { publicationId: randomUUID(), version: '1.0.0', localId: created.id, localRevision: created.revision, sha256: 'a'.repeat(64), publishedAt: new Date(now - 2000).toISOString() },
      { publicationId: randomUUID(), version: '2.0.0', localId: created.id, localRevision: created.revision, sha256: 'b'.repeat(64), publishedAt: new Date(now - 1000).toISOString() },
    ]
    await writeFile(join(root, 'published.json'), JSON.stringify(legacy))
    const records = await local.published()
    assert.equal(records.length, 1)
    assert.equal(records[0].version, '2.0.0')
    await assert.rejects(local.recordPublished({ publicationId: randomUUID(), version: '1.0.0', localId: created.id }), /已关联其他发布物/)
    assert.equal((await local.published()).length, 1, '本机条目回写第二个发布物被拒，关联数量不变')
    await local.recordPublished({ publicationId: records[0].publicationId, version: '2.1.0', localId: created.id })
    assert.equal((await local.published())[0].version, '2.1.0', '已关联发布物的版本前进允许')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Skill acquisition separates an occupied maintenance package and revisits older owned versions without overwriting their owner', { category: 'unit', reason: 'File-backed acquisition must allocate its own slot, preserve the maintenance snapshot and manifest, revisit an older version, and leave unrelated occupied directories untouched.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-legacy-package-role-'))
  try {
    const local = localResourceLibrary(root), first = skillBundle('legacy-maintained'), publication = publishedEntry(randomUUID(), first, '1.0.0')
    const maintained = await local.obtain(publication, first, '1.0.0')
    const before = await local.list(), maintenanceResource = before.catalog.resources.find(row => row.id === maintained.localId)!
    if (maintenanceResource.payload.kind !== 'skill') throw new Error('skill expected')
    await writeFile(join(root, 'acquired.json'), '[]')
    await local.recordPublished({ localId: maintained.localId, publicationId: publication.id, version: '1.0.0' })
    const receipt = (await local.published())[0]!, manifest = await readFile(maintenanceResource.payload.directory + '.manifest.json', 'utf8')
    const acquired = await local.obtain(publication, first, '1.0.0')
    assert.notEqual(acquired.localId, maintained.localId)
    const state = await local.list(), acquisition = state.catalog.resources.find(row => row.id === acquired.localId)!
    if (acquisition.payload.kind !== 'skill') throw new Error('skill expected')
    assert.notEqual(acquisition.payload.directory, maintenanceResource.payload.directory)
    assert.equal(await readFile(maintenanceResource.payload.directory + '.manifest.json', 'utf8'), manifest)
    assert.deepEqual((await local.published())[0], receipt)
    const next: ResourcePackage = { ...first, definition: { ...first.definition, description: 'second release' } }
    publication.versions.push({ version: '2.0.0', sha256: digest(JSON.stringify(next)), bytes: Buffer.byteLength(JSON.stringify(next)), credentialRefs: [], createdAt: new Date().toISOString() })
    assert.equal((await local.obtain(publication, next, '2.0.0')).localId, acquired.localId)
    assert.equal((await local.obtain(publication, first, '1.0.0')).localId, acquired.localId)
    assert.deepEqual((await local.published())[0], receipt)
    assert.equal(await readFile(maintenanceResource.payload.directory + '.manifest.json', 'utf8'), manifest)
    const unknown = publishedEntry(randomUUID(), skillBundle('unknown-slot'), '1.0.0')
    await mkdir(join(root, 'packages', unknown.id, '1.0.0'), { recursive: true })
    await writeFile(join(root, 'packages', unknown.id, '1.0.0', 'SKILL.md'), 'unmanaged')
    const independent = await local.obtain(unknown, skillBundle('unknown-slot'), '1.0.0')
    assert.ok(independent.localId, 'unrelated occupied slots do not prevent a new card')
    assert.equal(await readFile(join(root, 'packages', unknown.id, '1.0.0', 'SKILL.md'), 'utf8'), 'unmanaged')
    await local.remove(acquired.localId)
    assert.equal(await readFile(maintenanceResource.payload.directory + '.manifest.json', 'utf8'), manifest)
    await local.remove(maintained.localId)
    await assert.rejects(readFile(join(maintenanceResource.payload.directory, 'SKILL.md')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const format of ['yaml', 'json'] as const) caseTest(`local ${format} model edits preserve advanced fields, provenance and application history while explicit clears remain effective`, { category: 'unit', reason: 'An isolated persisted source card and application ledger prove that editing only form fields cannot rebuild the model or silently mark its target synchronized; invalid updates leave bytes unchanged.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-model-edit-preservation-'))
  try {
    const local = localResourceLibrary(root), store = configurationResourceStore(root)
    await local.initialize()
    const profile = { id: 'native-model', name: 'Original', provider: 'openai', model_id: 'old', base_url: 'https://old.example.test', api_key: 'original-secret', max_context_tokens: 100000, max_output_tokens: 4096, vision: true, api_style: 'responses', metadata: { note: 'local-only' }, future_extension: { keep: true } }
    const content = format === 'json' ? JSON.stringify(profile, null, 2) : '# local comment\nid: native-model\nname: Original\nprovider: openai\nmodel_id: old\nbase_url: https://old.example.test\napi_key: original-secret\nmax_context_tokens: 100000\nmax_output_tokens: 4096\nvision: true\napi_style: responses\nmetadata:\n  note: local-only\nfuture_extension:\n  keep: true\n'
    const provenance = { target: JSON.stringify(['chrys', 'source']), nativeId: 'native-model' }
    const first = await store.save({ category: 'model', name: 'Original', toolType: 'icode', payload: { kind: 'native', format, content } }, null, undefined, provenance)
    const card = first.resources[0]!, applied = { resourceId: card.id, target: JSON.stringify(['chrys', 'consumer']), category: 'model' as const, nativeId: 'native-model', appliedRevision: card.revision }
    await store.bind(applied, first.revision!)
    const updated = await local.updateModel(card.id, { name: 'Edited', provider: 'openai', modelId: 'new', baseUrl: '', apiKey: '' })
    if (updated.payload.kind !== 'native') throw new Error('Native expected')
    assert.equal(updated.id, card.id)
    assert.deepEqual(updated.provenance, provenance)
    assert.equal(updated.payload.format, format)
    const expected = { ...profile, name: 'Edited', model_id: 'new' }; delete (expected as Partial<typeof expected>).api_key; delete (expected as Partial<typeof expected>).base_url
    assert.deepEqual(parseModel(updated.payload.content), expected)
    if (format === 'yaml') assert.match(updated.payload.content, /# local comment/)
    const after = await store.read()
    assert.deepEqual(after.applications, [applied])
    assert.notEqual(updated.revision, card.revision)
    const path = join(root, 'configuration-resources.json'), bytes = await readFile(path, 'utf8')
    await assert.rejects(local.updateModel(card.id, { name: 'Edited', provider: 'openai', modelId: 'new', apiKey: '***' }), /密钥仍被遮蔽/)
    await assert.rejects(local.updateModel(card.id, { name: 'Edited', provider: '无效服务商', modelId: 'new' }), /请填写有效的服务商/)
    assert.equal(await readFile(path, 'utf8'), bytes, 'rejected updates have no durable side effect')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a legacy annotated model publishes a reviewed clean package and a separate consumer obtains it without rewriting the source card', { category: 'unit', reason: 'Real local/service stores and ticketed object transport cover old-card preparation, preview/submit digest agreement, server registration, recipient package validation and preservation of source identity and annotations.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-publication-roundtrip-'))
  try {
    const f = await publishingFixture(root), store = configurationResourceStore(f.localRoot)
    const content = '# source note\nid: legacy-model\nname: legacy-model\nprovider: openai\nmodel_id: example\napi_key: private-source-secret\nmax_context_tokens: 100000\nvision: true\nmetadata:\n  note: private-annotation\nverify_ssl: false\nbypass_proxy: true\nhttp_headers: \'{"Authorization":"source-header-secret"}\'\nchat_options: \'{"reasoning_effort":"high"}\'\n'
    const first = await store.save({ category: 'model', name: 'legacy-model', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content } }, (await store.read()).revision, undefined, { target: JSON.stringify(['chrys', 'source']), nativeId: 'legacy-model' })
    const card = first.resources[0]!, before = await store.read(), publication = await f.create(card.name)
    const preview = await f.publicContent(card.id, publication.id)
    assert.deepEqual(preview.omittedFields, ['metadata', 'verify_ssl', 'bypass_proxy', 'http_headers', 'chat_options'])
    assert.equal(preview.packageSha256, digest(JSON.stringify(await preparePackage(card, f.localRoot))))
    assert.equal(JSON.stringify(preview.review).includes('private-annotation'), false)
    assert.equal(JSON.stringify(preview.review).includes('private-source-secret'), false)
    assert.equal(JSON.stringify(preview.review).includes('source-header-secret'), false)
    assert.equal(JSON.stringify(preview.review).includes('reasoning_effort'), false)
    assert.deepEqual(await store.read(), before)
    const receipt = await f.workflow.publish({ action: 'version.publish', localId: card.id, target: { kind: 'existing', id: publication.id }, version: '1.0.0', reviewedPackageSha256: preview.packageSha256, sourceFingerprint: preview.sourceFingerprint, createCopy: false, identity: f.identity })
    assert.equal(receipt.state, 'published')
    if (receipt.state !== 'published') throw new Error('Published expected')
    assert.equal(receipt.publication.versions[0]!.sha256, preview.packageSha256)
    const reread = await f.publicContent(card.id, publication.id)
    assert.deepEqual(reread.comparison.previous, preview.review)
    const descriptor = await f.invoke({ action: 'resource.content.resolve', reference: { id: publication.id, version: '1.0.0', purpose: 'publish-compare' } }) as { key: string }
    const bytes = f.objects.get(descriptor.key)!.bytes
    assert.equal(digest(bytes), preview.packageSha256)
    const transferred = JSON.parse(bytes.toString('utf8')) as ResourcePackage
    assert.deepEqual(transferred, preview.review)
    const consumer = localResourceLibrary(join(root, 'consumer'))
    await consumer.initialize()
    const obtained = await consumer.obtain(receipt.publication, transferred, '1.0.0')
    const received = obtained.catalog.resources.find(item => item.id === obtained.localId)!
    if (received.payload.kind !== 'native') throw new Error('Native expected')
    assert.deepEqual(parseModel(received.payload.content), { id: 'legacy-model', name: 'legacy-model', provider: 'openai', model_id: 'example', api_key: '${credential:MODEL_API_KEY}', max_context_tokens: 100000, vision: true })
    assert.notEqual(received.id, card.id)
    assert.deepEqual(await store.read(), before, 'publication records must not mutate the source catalog')
    const annotationOnly = await store.save({ category: 'model', name: card.name, toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: content.replace('private-annotation', 'new-private-annotation').replace('"high"', '"low"').replace('bypass_proxy: true', 'bypass_proxy: false') } }, before.revision, card.id)
    assert.notEqual(annotationOnly.resources[0]!.revision, card.revision, 'local content revisions still include local annotations')
    const same = await f.publicContent(card.id, publication.id)
    assert.equal(same.comparison.state, 'same', 'local-only changes are not new shared model content')
    assert.equal(same.packageSha256, preview.packageSha256)
    const changed = await store.save({ category: 'model', name: card.name, toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: content.replace('model_id: example', 'model_id: changed-after-review') } }, annotationOnly.revision, card.id)
    const commandCount = f.commands.length
    await assert.rejects(f.workflow.publish({ action: 'version.publish', localId: card.id, target: { kind: 'existing', id: publication.id }, version: '2.0.0', reviewedPackageSha256: preview.packageSha256, sourceFingerprint: preview.sourceFingerprint, createCopy: false, identity: f.identity }), /核对后已变化/)
    assert.equal(f.commands.slice(commandCount).some(command => ['version.publish.ticket', 'version.publish'].includes(command.action)), false)
    assert.deepEqual(await store.read(), changed)
  } finally { await rm(root, { recursive: true, force: true }) }
})
