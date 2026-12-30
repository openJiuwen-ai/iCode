// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { acquisitionTarget, resourceIdentity } from '../../../domain/agent-resources/src/client/resource-policy.js'
import { catalogReader } from '../../../domain/agent-resources/src/service/catalog.js'
import { launchResourceUiBrowser as launchTestBrowser, applicationFixtureHandler } from './application-ui-fixtures.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomUUID } from 'node:crypto'
import fs, { mkdtemp, rm, readFile, writeFile, rename, mkdir, readdir, stat } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { type CatalogUpdateRequest, type PublishedResource, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { checkedLocalResourcePage, checkedUpdateCheck } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { assertLocatorInnerText } from '../../../../engineering/testing/browser.js'

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

for (const duringUnapply of [false, true]) caseTest(`CLI cascade removal pins library content before and after native cancellation: ${duringUnapply}`, { category: 'unit', reason: 'The main-branch cascade and CLI must carry R3b content consent. Real catalog bindings and Skill bytes verify stale/missing approval causes zero unapply calls, fresh approval removes the exact snapshot, and an edit during cancellation is preserved with partial progress.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-cascade-content-'))
  try {
    const id = randomUUID(), bundle = skill('cascade-content', 'original'), pub = publication(id, 'cascade-content', [{ bundle, version: '1' }])
    const { service } = await obtainService(root, [pub], new Map([[`${id}@1`, bundle]]), new Set())
    const data = join(root, 'agent-resources', 'data'), library = localResourceLibrary(data), store = configurationResourceStore(data)
    const saved = await library.obtain(pub, bundle, '1'), resource = saved.catalog.resources[0]!
    if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
    const target = 'user-shared-skills', nativeId = sharedSkillAddress(join(root, 'agents'), resource.name), primary = join(resource.payload.directory, 'SKILL.md')
    await store.bind({ resourceId: resource.id, target, category: 'skill', nativeId, appliedRevision: resource.revision }, saved.catalog.revision!)
    await writeFile(primary, '---\nname: cascade-content\n---\nfirst edit')
    const first = await library.removalPlan(resource.id)
    let unapplyCalls = 0
    const peer = async (plugin: string, input: unknown) => {
      const command = input as { action: string; expectedRevision: string }
      if (plugin !== 'agent-management' || command.action !== 'resource.unapply') throw new Error('unexpected peer')
      unapplyCalls++
      const next = await store.unbind(target, 'skill', nativeId, resource.id, command.expectedRevision)
      if (duringUnapply) await writeFile(primary, '---\nname: cascade-content\n---\nedit during cancellation')
      return { status: 'completed', effects: [], binding: 'removed', ...next }
    }
    const request = (operationId: string, contentKey?: string) => service.call({ action: 'agent-resources-cli.remove-cascade', values: {
      resource: resource.id, 'expected-revision': first.revision, 'expected-resource-revision': first.resourceRevision,
      ...(contentKey ? { 'expected-content-key': contentKey } : {}), applications: JSON.stringify([{ target, nativeId }]),
      'account-cleanup': 'skip', 'skip-reason': 'isolated test', 'operation-id': operationId,
    } }, peer)
    const missing = await request('missing-consent')
    assert.equal(missing.status, 'rejected'); assert.equal(unapplyCalls, 0)
    await writeFile(primary, '---\nname: cascade-content\n---\nlater edit')
    const stale = await request('stale-consent', first.contentKey)
    assert.equal(stale.status, 'rejected'); assert.equal(unapplyCalls, 0)
    assert.equal((await store.read()).applications.length, 1)
    const current = await library.removalPlan(resource.id), done = await request('fresh-consent', current.contentKey)
    assert.equal(done.status, 'ok', JSON.stringify(done)); assert.equal(unapplyCalls, 1)
    if (duringUnapply) {
      assert.equal(done.value.state, 'partial-failure'); assert.equal(done.value.unapplied.length, 1)
      assert.match(await readFile(primary, 'utf8'), /edit during cancellation/)
      assert.equal((await store.read()).resources[0]!.id, resource.id)
    } else {
      assert.equal(done.value.removed, true); assert.equal((await store.read()).resources.length, 0)
      await assert.rejects(stat(primary), { code: 'ENOENT' })
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('authored Skill saves remain applicable while explicit release restoration still needs approval', { category: 'unit', reason: 'A new safe snapshot committed through the catalog is a legitimate author working version, not external file damage. Applying checks that saved baseline; restoring the prior publication must separately confirm discarding it.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-authored-skill-'))
  try {
    const id = randomUUID(), original = skill('author-skill', 'published'), pub = publication(id, 'author-skill', [{ bundle: original, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@1`, original]]), new Set())
    const data = join(root, 'agent-resources', 'data'), library = localResourceLibrary(data), store = configurationResourceStore(data)
    const saved = await library.obtain(pub, original, '1')
    await writeFile(join(data, 'acquired.json'), '[]')
    await library.recordPublished({ publicationId: id, version: '1', localId: saved.localId })
    const directory = join(data, 'copies', randomUUID()), content = '---\nname: author-skill\n---\nnew unpublished author work'
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'SKILL.md'), content)
    await store.save({ category: 'skill', name: 'author-skill', toolType: null, payload: { kind: 'skill', directory, content } }, (await store.read()).revision, saved.localId)
    const checked = await library.checkContent(saved.localId)
    assert.equal(checked.changed, false, 'the newly saved local baseline is valid for application')
    const request = { action: 'resource.obtain', id, version: '1', restoreTarget: checked.recovery!.target }
    const conflict = await service.call(request, callPlugin)
    assert.equal(conflict.state, 'conflict'); assert.equal(conflict.conflicts[0].canCopy, true)
    assert.equal(await readFile(join(directory, 'SKILL.md'), 'utf8'), content)
    const restored = await service.call({ ...request, conflictResolution: { basis: conflict.basis, choice: 'copy', names: { [id]: 'author-work-backup' } } }, callPlugin)
    assert.equal(restored.state, 'ok', JSON.stringify(restored)); assert.equal(restored.localId, saved.localId)
    assert.equal((await library.checkContent(saved.localId)).changed, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const path of ['.hidden', '.teams-resource.json', 'nested/.hidden'] as const) caseTest(`library restoration never silently discards local entries: ${path}`, { category: 'unit', reason: '普通点文件需要核对并完整备份，受管标记仍阻止覆盖。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-library-hidden-'))
  try {
    const id = randomUUID(), bundle = skill('hidden-guard', 'original'), pub = publication(id, 'hidden-guard', [{ bundle, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@1`, bundle]]), new Set(), true)
    await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const store = configurationResourceStore(join(root, 'agent-resources', 'data')), before = await store.read(), resource = before.resources[0]!
    if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
    const file = join(resource.payload.directory, ...path.split('/'))
    if (path.startsWith('nested/')) await mkdir(join(resource.payload.directory, 'nested'))
    await writeFile(file, 'must survive')
    const request = { action: 'resource.obtain', id, version: '1' }
    if (path === '.teams-resource.json') {
      await assert.rejects(service.call(request, callPlugin), /无效路径/)
      assert.deepEqual(await store.read(), before)
      assert.equal(await readFile(file, 'utf8'), 'must survive')
      return
    }
    const result = await service.call(request, callPlugin)
    assert.deepEqual(await store.read(), before)
    assert.equal(await readFile(file, 'utf8'), 'must survive')
    assert.equal(result.state, 'conflict')
    assert.equal(result.conflicts[0].canCopy, true)
    const restored = await service.call({ ...request, conflictResolution: { basis: result.basis, choice: 'copy', names: { [id]: 'dotfile-backup' } } }, callPlugin)
    assert.equal(restored.state, 'ok', restored.message)
    const copy = (await store.read()).resources.find(item => item.id !== resource.id)
    if (copy?.payload.kind !== 'skill') throw new Error('缺少完整备份')
    assert.equal(await readFile(join(copy.payload.directory, ...path.split('/')), 'utf8'), 'must survive')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('restoring a maintained card cannot be redirected by a dependency version of the same publication', { category: 'unit', reason: 'A@1 may depend on A@0. The dependency acquisition card and original published maintenance card must remain separate, and the exact restoration must update the explicitly chosen original card.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-restore-version-chain-'))
  try {
    const id = randomUUID(), old = skill('self-version', 'old'), current = skill('self-version', 'published', [{ resourceId: id, version: '0' }]), pub = publication(id, 'self-version', [{ bundle: old, version: '0' }, { bundle: current, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@0`, old], [`${id}@1`, current]]), new Set())
    const data = join(root, 'agent-resources', 'data'), library = localResourceLibrary(data), saved = await library.obtain(pub, current, '1')
    await writeFile(join(data, 'acquired.json'), '[]')
    const source = resourceIdentity(await library.readInventory(), saved.localId)
    await library.recordPublished({ publicationId: id, version: '1', localId: saved.localId }, { resourceRevision: source.resource.revision, sourceKey: source.key, packageSha256: digest(JSON.stringify(current)) })
    const resource = saved.catalog.resources[0]!
    if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
    await writeFile(join(resource.payload.directory, 'SKILL.md'), '---\nname: self-version\n---\nlocal edits')
    const checked = await library.checkContent(saved.localId), request = { action: 'resource.obtain', id, version: '1', restoreTarget: checked.recovery!.target }
    const conflict = await service.call(request, callPlugin)
    const result = await service.call({ ...request, conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, callPlugin)
    assert.equal(result.state, 'ok', JSON.stringify(result)); assert.equal(result.localId, saved.localId)
    const after = await library.readInventory()
    assert.equal(after.catalog.resources.length, 2); assert.equal(after.published[0]!.localId, saved.localId)
    assert.notEqual(after.acquired[0]!.localId, saved.localId); assert.equal(after.acquired[0]!.version, '0')
    assert.equal((await library.checkContent(saved.localId)).changed, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a root overwrite preserves healthy same-version dependencies without producing pending sync', { category: 'unit', reason: 'A root conflict is not permission to reinstall unchanged dependencies. The full dependency card, directory and its application revision must survive the confirmed root update unchanged.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-healthy-dependency-'))
  try {
    const a = randomUUID(), b = randomUUID(), dependency = skill('healthy-dependency', 'dependency'), first = skill('changing-root', 'one', [{ resourceId: b, version: '1' }]), next = skill('changing-root', 'two', [{ resourceId: b, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [publication(a, 'changing-root', [{ bundle: first, version: '1' }, { bundle: next, version: '2' }]), publication(b, 'healthy-dependency', [{ bundle: dependency, version: '1' }])], new Map([[`${a}@1`, first], [`${a}@2`, next], [`${b}@1`, dependency]]), new Set())
    await service.call({ action: 'resource.obtain', id: a, version: '1' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data), initial = await store.read(), dep = initial.resources.find(item => item.name === 'healthy-dependency')!, original = initial.resources.find(item => item.name === 'changing-root')!
    await store.bind({ resourceId: dep.id, target: 'existing-agent', category: 'skill', nativeId: dep.name, appliedRevision: dep.revision }, initial.revision!)
    await modifyLocally(data, original.id)
    const conflict = await service.call({ action: 'resource.obtain', id: a, version: '2' }, callPlugin)
    assert.equal(conflict.conflicts.length, 1)
    const done = await service.call({ action: 'resource.obtain', id: a, version: '2', conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, callPlugin)
    assert.equal(done.state, 'ok', JSON.stringify(done))
    const after = await localResourceLibrary(data).list()
    assert.deepEqual(after.catalog.resources.find(item => item.id === dep.id), dep)
    assert.equal(after.cards[dep.id]!.pendingCount, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('later dependency versions cannot reuse approval for edits to an intermediate snapshot', { category: 'unit', reason: 'A controlled disk edit after this request commits B@1 must survive the attempted B@2 step. Approval for old B@0 cannot authorize a newly observed B@1 edit.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-intermediate-dependency-')), originalRename = fs.rename
  try {
    const a = randomUUID(), b = randomUUID(), c = randomUUID(), old = skill('chain-root', 'old'), b0 = skill('chain-dependency', 'B0'), b1 = skill('chain-dependency', 'B1'), b2 = skill('chain-dependency', 'B2'), middle = skill('chain-middle', 'C1', [{ resourceId: b, version: '2' }]), next = skill('chain-root', 'new', [{ resourceId: b, version: '1' }, { resourceId: c, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [publication(a, 'chain-root', [{ bundle: old, version: '0' }, { bundle: next, version: '1' }]), publication(b, 'chain-dependency', [{ bundle: b0, version: '0' }, { bundle: b1, version: '1' }, { bundle: b2, version: '2' }]), publication(c, 'chain-middle', [{ bundle: middle, version: '1' }])], new Map([[`${a}@0`, old], [`${a}@1`, next], [`${b}@0`, b0], [`${b}@1`, b1], [`${b}@2`, b2], [`${c}@1`, middle]]), new Set())
    await service.call({ action: 'resource.obtain', id: b, version: '0' }, callPlugin)
    await service.call({ action: 'resource.obtain', id: a, version: '0' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data), initial = await store.read(), dep = initial.resources.find(item => item.name === 'chain-dependency')!
    await modifyLocally(data, dep.id)
    const request = { action: 'resource.obtain', id: a, version: '1' }, conflict = await service.call(request, callPlugin)
    assert.equal(conflict.state, 'conflict')
    let edited: string | undefined
    fs.rename = async (from, to) => {
      await originalRename(from, to)
      if (!edited && String(to) === join(data, 'acquired.json')) {
        const rows = JSON.parse(await readFile(to, 'utf8'))
        if (rows.some((item: any) => item.publicationId === b && item.version === '1')) {
          const current = (await store.read()).resources.find(item => item.id === dep.id)!
          if (current.payload.kind !== 'skill') throw new Error('Skill expected')
          edited = current.payload.directory
          await writeFile(join(edited, 'SKILL.md'), '---\nname: chain-dependency\n---\nnew user edit after B1 commit')
        }
      }
    }; syncBuiltinESMExports()
    const result = await service.call({ ...request, conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, callPlugin)
    fs.rename = originalRename; syncBuiltinESMExports()
    assert.equal(result.state, 'partial', JSON.stringify(result)); assert.deepEqual(result.written, [{ id: b, version: '1' }])
    assert.ok(edited); assert.match(await readFile(join(edited!, 'SKILL.md'), 'utf8'), /new user edit after B1 commit/)
    const final = await localResourceLibrary(data).readInventory()
    assert.equal(final.acquired.find(item => item.publicationId === b)!.version, '1')
    assert.equal(final.acquired.find(item => item.publicationId === a)!.version, '0')
  } finally { fs.rename = originalRename; syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('same-version MCP overwrite restores the template and bindings without copying credential values', { category: 'unit', reason: 'Forced same-version acquisition must not take the old no-op path after a local configuration edit; the actual native payload and application identity are asserted through production APIs.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-mcp-same-version-'))
  try {
    const id = randomUUID(), bundle: ResourcePackage = { definition: { category: 'mcp', name: 'same-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/original' } }, files: [], dependencies: [] }
    const pub = { ...publication(id, 'same-mcp', [{ bundle, version: '1' }]), category: 'mcp' as const }
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@1`, bundle]]), new Set())
    await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const store = configurationResourceStore(join(root, 'agent-resources', 'data')), initial = await store.read(), original = initial.resources[0]!
    const bound = await store.bind({ resourceId: original.id, category: 'mcp', target: 'codex', nativeId: 'same-mcp', appliedRevision: original.revision }, initial.revision!)
    await store.save({ ...bundle.definition, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/edited', headers: { Authorization: 'local-secret' } } }, bound.revision, original.id)
    const conflict = await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    assert.equal(conflict.state, 'conflict')
    const result = await service.call({ action: 'resource.obtain', id, version: '1', conflictResolution: { basis: conflict.basis, choice: 'copy', names: { [id]: 'mcp-backup' } } }, callPlugin)
    assert.equal(result.state, 'ok', JSON.stringify(result))
    const after = await store.read()
    assert.deepEqual(after.resources.find(item => item.id === original.id)!.payload, bundle.definition.payload)
    assert.deepEqual(after.applications, bound.applications)
    const copy = after.resources.find(item => item.name === 'mcp-backup')!
    assert.deepEqual(copy.payload, { kind: 'mcp', transport: 'http', url: 'https://example.test/edited', headers: { Authorization: '${credential:AUTHORIZATION}' } })
    assert.equal(JSON.stringify(copy).includes('local-secret'), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('native copies validate syntax without publishing projection or provider restrictions', { category: 'unit', reason: 'Each declared native format is parsed from the current local card; valid custom providers, secrets and extension fields survive byte-for-byte while malformed formats create no card.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-native-copy-'))
  try {
    const library = localResourceLibrary(root), store = configurationResourceStore(root)
    const samples = [
      ['json', '{"provider":"custom-provider","secret":"keep","extension":{"value":1}}', '{'],
      ['jsonc', '{/* keep comment */"secret":"keep",}', '{'],
      ['yaml', 'provider: custom-provider\nsecret: keep\nextension: {value: 1}\n', 'provider: ['],
      ['toml', 'provider = "custom-provider"\nsecret = "keep"\n[extension]\nvalue = 1\n', 'provider = ['],
      ['markdown', '---\nname: any-role\nextension: keep\n---\nPrivate instructions', 'missing frontmatter'],
      ['text', 'opaque supported text', undefined],
      ['unknown', undefined, 'arbitrary bytes'],
    ] as const
    for (const [format, valid, invalid] of samples) {
      if (valid !== undefined) {
        const saved = await store.save({ category: format === 'markdown' ? 'agent' : 'model', name: `valid-${format}`, toolType: 'icode', payload: { kind: 'native', format, content: valid } }, (await store.read()).revision)
        const result = await library.copy(saved.resources.at(-1)!.id, `copy-${format}`)
        assert.equal(result.state, 'completed'); assert.deepEqual(result.resource.payload, { kind: 'native', format, content: valid })
      }
      if (invalid !== undefined) {
        const saved = await store.save({ category: format === 'markdown' ? 'agent' : 'model', name: `invalid-${format}`, toolType: 'icode', payload: { kind: 'native', format, content: invalid } }, (await store.read()).revision)
        await assert.rejects(library.copy(saved.resources.at(-1)!.id, `rejected-${format}`))
        assert.deepEqual(await store.read(), saved)
      }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const mutation of ['primary', 'attachment-added', 'attachment-changed', 'attachment-deleted', 'missing-primary', 'invalid-yaml', 'missing-directory'] as const) caseTest(`same-version recovery checks complete library contents: ${mutation}`, { category: 'unit', reason: 'Production acquisition and local content APIs operate on real files. Same-version repair requires a pinned confirmation, preserves the card and applications, and restores the complete original file set.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-repair-content-'))
  try {
    const id = randomUUID(), bundle = skill('repair-files', 'original')
    bundle.files.push({ path: 'notes.txt', content: Buffer.from('original notes').toString('base64'), sha256: digest('original notes') }, { path: 'references/base.txt', content: Buffer.from('nested content').toString('base64'), sha256: digest('nested content') })
    const pub = publication(id, 'repair-files', [{ bundle, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@1`, bundle]]), new Set())
    await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data), catalog = await store.read(), original = catalog.resources[0]!
    if (original.payload.kind !== 'skill') throw new Error('Skill fixture expected')
    const directory = original.payload.directory, primary = join(directory, 'SKILL.md')
    const bound = await store.bind({ resourceId: original.id, target: 'existing-target', nativeId: 'repair-files', category: 'skill', appliedRevision: original.revision }, catalog.revision!)
    if (mutation === 'primary') await writeFile(primary, '---\nname: edited-name\ndescription: local change\nextra: keep\n---\nEdited body')
    if (mutation === 'attachment-added') await writeFile(join(directory, 'added.txt'), 'extra')
    if (mutation === 'attachment-changed') await writeFile(join(directory, 'notes.txt'), 'edited notes')
    if (mutation === 'attachment-deleted') await rm(join(directory, 'notes.txt'))
    if (mutation === 'missing-primary') await rm(primary)
    if (mutation === 'invalid-yaml') await writeFile(primary, '---\nname: [\n---\nbroken')
    if (mutation === 'missing-directory') await rm(directory, { recursive: true })
    const checked = await service.call({ action: 'local.content-check', localId: original.id })
    assert.equal(checked.changed, true)
    const canCopy = !['missing-primary', 'invalid-yaml', 'missing-directory'].includes(mutation)
    assert.equal(checked.canCopy, canCopy)
    const request = { action: 'resource.obtain', id, version: '1', restoreTarget: { ...checked.recovery.target, contentKey: checked.contentKey } }
    const first = await service.call(request, callPlugin)
    assert.equal(first.state, 'conflict'); assert.equal(first.conflicts[0].canCopy, canCopy)
    assert.deepEqual(await store.read(), bound, 'checking never commits a replacement')
    if (!canCopy) await assert.rejects(service.call({ ...request, conflictResolution: { basis: first.basis, choice: 'copy', names: { [id]: 'repair-backup' } } }, callPlugin), /无法保存为副本/)
    const done = await service.call({ ...request, conflictResolution: { basis: first.basis, choice: canCopy ? 'copy' : 'overwrite', names: { [id]: 'repair-backup' } } }, callPlugin)
    assert.equal(done.state, 'ok'); assert.equal(done.copies.length, canCopy ? 1 : 0)
    const after = await store.read(), repaired = after.resources.find(item => item.id === original.id)!
    assert.deepEqual(after.applications, bound.applications)
    assert.equal(after.resources.length, canCopy ? 2 : 1)
    if (repaired.payload.kind !== 'skill') throw new Error('Skill expected')
    assert.equal(await readFile(join(repaired.payload.directory, 'SKILL.md'), 'utf8'), bundle.definition.payload.kind === 'skill' ? bundle.definition.payload.content : '')
    assert.equal(await readFile(join(repaired.payload.directory, 'notes.txt'), 'utf8'), 'original notes')
    assert.deepEqual((await readdir(repaired.payload.directory)).sort(), ['SKILL.md', 'notes.txt', 'references'])
    assert.equal(await readFile(join(repaired.payload.directory, 'references', 'base.txt'), 'utf8'), 'nested content')
    if (canCopy) {
      const copy = after.resources.find(item => item.id !== original.id)!
      if (copy.payload.kind !== 'skill') throw new Error('copy expected')
      assert.equal(await readFile(join(copy.payload.directory, 'references', 'base.txt'), 'utf8'), 'nested content')
      const copied = await readFile(join(copy.payload.directory, 'SKILL.md'), 'utf8')
      assert.match(copied, /name: repair-backup/)
      if (mutation === 'primary') { assert.match(copied, /Edited body/); assert.match(copied, /extra: keep/) }
      if (mutation === 'attachment-added') assert.equal(await readFile(join(copy.payload.directory, 'added.txt'), 'utf8'), 'extra')
      if (mutation === 'attachment-changed') assert.equal(await readFile(join(copy.payload.directory, 'notes.txt'), 'utf8'), 'edited notes')
      if (mutation === 'attachment-deleted') await assert.rejects(stat(join(copy.payload.directory, 'notes.txt')), { code: 'ENOENT' })
    }
    assert.equal((await service.call({ action: 'local.content-check', localId: original.id })).changed, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('confirmation pins source files, metadata, package and safe library deletion', { category: 'unit', reason: 'Independent file edits and package replacement between the two production requests cannot be covered by an earlier approval. Removal uses the same observed snapshot and read-only copying does not depend on a damaged old manifest.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-repair-confirm-'))
  try {
    const id = randomUUID(), bundle = skill('confirm-files', 'original'), pub = publication(id, 'confirm-files', [{ bundle, version: '1' }]), bundles = new Map([[`${id}@1`, bundle]])
    const { service, callPlugin } = await obtainService(root, [pub], bundles, new Set())
    await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), library = localResourceLibrary(data), store = configurationResourceStore(data), before = await store.read(), resource = before.resources[0]!
    if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
    const primary = join(resource.payload.directory, 'SKILL.md')
    await writeFile(primary, '---\nname: different\n---\nfirst edit')
    const first = await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    await writeFile(primary, '---\nname: different\n---\nsecond edit')
    await assert.rejects(service.call({ action: 'resource.obtain', id, version: '1', conflictResolution: { basis: first.basis, choice: 'overwrite' } }, callPlugin), /确认后的.*已变化/)
    assert.deepEqual(await store.read(), before); assert.match(await readFile(primary, 'utf8'), /second edit/)
    const fresh = await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const replacement = skill('confirm-files', 'changed publication package'); bundles.set(`${id}@1`, replacement)
    pub.versions = publication(id, pub.name, [{ bundle: replacement, version: '1' }]).versions
    await assert.rejects(service.call({ action: 'resource.obtain', id, version: '1', conflictResolution: { basis: fresh.basis, choice: 'overwrite' } }, callPlugin), /确认后的.*已变化/)
    assert.deepEqual(await store.read(), before)
    const plan = await library.removalPlan(resource.id)
    assert.equal(plan.contentModified, true)
    await assert.rejects(library.remove(resource.id), /已被修改/)
    await writeFile(primary, '---\nname: different\n---\nthird edit')
    await assert.rejects(library.remove(resource.id, { contentKey: plan.contentKey }), /确认后的本机文件已变化/)
    const manifest = resource.payload.manifest!
    const manifestBytes = await readFile(manifest)
    await writeFile(manifest, 'broken manifest')
    const copy = await library.copy(resource.id, 'independent-copy')
    assert.equal(copy.state, 'completed')
    if (copy.resource.payload.kind !== 'skill') throw new Error('copy expected')
    assert.match(await readFile(join(copy.resource.payload.directory, 'SKILL.md'), 'utf8'), /third edit/)
    await assert.rejects(library.removalPlan(resource.id), /清单/)
    await assert.rejects(service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin), /清单/)
    await writeFile(manifest, manifestBytes)
    const latest = await library.removalPlan(resource.id)
    await library.remove(resource.id, { contentKey: latest.contentKey, resourceRevision: latest.resourceRevision })
    await assert.rejects(stat(resource.payload.directory), { code: 'ENOENT' })
    assert.equal((await store.read()).resources[0]!.id, copy.resource.id)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('acquisition approval cannot cover a dependency card created after the conflict and copy runs in the backend', {category:'unit',reason:'Real files establish a previously absent dependency between confirmation and execution; its edited content survives the rejected old approval. A new copy decision then preserves exactly the selected root and dependency backups.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'ra-acquisition-scope-'))
  try {
    const a=randomUUID(),b=randomUUID(),old=skill('scope-root','old'),depOld=skill('scope-dep','dependency-old'),dep=skill('scope-dep','dependency'),next=skill('scope-root','new',[{resourceId:b,version:'1'}])
    const {service,callPlugin}=await obtainService(root,[publication(a,'scope-root',[{bundle:old,version:'1'},{bundle:next,version:'2'}]),publication(b,'scope-dep',[{bundle:depOld,version:'0'},{bundle:dep,version:'1'}])],new Map([[`${a}@1`,old],[`${a}@2`,next],[`${b}@0`,depOld],[`${b}@1`,dep]]),new Set())
    await service.call({action:'resource.obtain',id:a,version:'1'},callPlugin)
    const data=join(root,'agent-resources','data'),store=configurationResourceStore(data),rootId=(await store.read()).resources[0]!.id
    await modifyLocally(data,rootId)
    const first=await service.call({action:'resource.obtain',id:a,version:'2'},callPlugin)
    assert.equal(first.state,'conflict');assert.equal(first.basis.targets.find((x:any)=>x.publicationId===b).localId,null)
    await service.call({action:'resource.obtain',id:b,version:'0'},callPlugin)
    const depId=(await store.read()).resources.find(x=>x.name==='scope-dep')!.id
    await modifyLocally(data,depId)
    const before=await store.read()
    await assert.rejects(service.call({action:'resource.obtain',id:a,version:'2',conflictResolution:{basis:first.basis,choice:'overwrite'}},callPlugin),/确认后的.*已变化/)
    assert.deepEqual(await store.read(),before)
    await assert.rejects(service.call({action:'resource.obtain',id:a,version:'2',force:true},async()=>{throw new Error('must reject before any network call')}),/不再接受裸 force/)
    const fresh=await service.call({action:'resource.obtain',id:a,version:'2'},callPlugin)
    assert.equal(fresh.state,'conflict');assert.equal(fresh.conflicts.length,2)
    const result=await service.call({action:'resource.obtain',id:a,version:'2',conflictResolution:{basis:fresh.basis,choice:'copy',names:{[a]:'root-backup',[b]:'dep-backup'}}},callPlugin)
    assert.equal(result.state,'ok');assert.equal(result.copies.length,2)
    const final=await store.read()
    assert.equal(final.resources.length,4);assert.equal(final.resources.filter(x=>x.name==='root-backup').length,1);assert.equal(final.resources.filter(x=>x.name==='dep-backup').length,1)
    assert.equal(final.resources.find(x=>x.id===rootId)!.description,undefined)
    assert.equal(final.resources.find(x=>x.name==='root-backup')!.description,'本地修改')
    assert.equal(final.resources.find(x=>x.name==='dep-backup')!.description,'本地修改')
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('acquisition receipts count outdated bindings and page views perform no package or native queries', {category:'unit',reason:'The public client entry reads real inventory and bindings. Two current targets and one outdated target must yield one pending target, with catalog/market page requests avoiding package downloads or Agent probes.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'ra-acquisition-page-'))
  try {
    const id=randomUUID(),bundle=skill('pending-receipt','body'),newBundle=skill('pending-receipt','new-body'),pub=publication(id,'pending-receipt',[{bundle,version:'1'},{bundle:newBundle,version:'2'}])
    const {service,callPlugin}=await obtainService(root,[pub],new Map([[`${id}@1`,bundle],[`${id}@2`,newBundle]]),new Set())
    await service.call({action:'resource.obtain',id,version:'1'},callPlugin)
    const store=configurationResourceStore(join(root,'agent-resources','data'));let catalog=await store.read();const resource=catalog.resources[0]!
    for(let n=0;n<3;n++)catalog=await store.bind({resourceId:resource.id,category:'skill',target:`target-${n}`,nativeId:`skill-${n}`,appliedRevision:resource.revision},catalog.revision!)
    await service.call({action:'resource.obtain',id,version:'2'},callPlugin)
    catalog=await store.read()
    for(let n=0;n<2;n++)catalog=await store.bind({resourceId:resource.id,category:'skill',target:`target-${n}`,nativeId:`skill-${n}`,appliedRevision:catalog.resources[0]!.revision},catalog.revision!)
    const result=await service.call({action:'resource.obtain',id,version:'2'},callPlugin)
    assert.equal(result.state,'ok');assert.deepEqual(result.pendingSync,{state:'known',count:1});assert.deepEqual((await store.read()).applications,catalog.applications)
    const calls:Array<{plugin:string;action:string}>=[]
    const page=await service.call({action:'catalog.list',view:'acquisition'},async(plugin,input:any)=>{calls.push({plugin,action:input.action});return callPlugin(plugin,input)})
    assert.equal(page.guard,'acquisition-page-v1');assert.equal(page.cards[id].versions['2'].kind,'obtained')
    assert.equal(calls.some(x=>x.action==='content.transfer.download'||x.plugin==='agent-management'),false)
    for(const state of ['not-configured','unauthenticated','unavailable']) {
      const market=await service.call({action:'market.list',view:'acquisition'},async()=>({state,message:`provider-${state}`}))
      assert.equal(market.state,state);assert.equal(market.message,`provider-${state}`);assert.equal(market.contractVersion,1)
    }
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('one acquisition processes both requested versions and retains one current directory per dependency card', {category:'unit',reason:'A real dependency DAG needs B@1 and B@2. Both versions must be committed in order using this invocation’s receipts; the final card owns B@2 and its superseded B@1 directory is cleaned without losing other dependency cards.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'ra-dependency-versions-'))
  const originalRename=fs.rename
  try {
    const a=randomUUID(),b=randomUUID(),c=randomUUID(),b1=skill('shared-dependency','B1'),b2=skill('shared-dependency','B2'),c1=skill('middle-dependency','C1',[{resourceId:b,version:'2'}]),a1=skill('root-dependency','A1',[{resourceId:b,version:'1'},{resourceId:c,version:'1'}])
    const {service,callPlugin}=await obtainService(root,[publication(a,'root-dependency',[{bundle:a1,version:'1'}]),publication(b,'shared-dependency',[{bundle:b1,version:'1'},{bundle:b2,version:'2'}]),publication(c,'middle-dependency',[{bundle:c1,version:'1'}])],new Map([[`${a}@1`,a1],[`${b}@1`,b1],[`${b}@2`,b2],[`${c}@1`,c1]]),new Set())
    const data=join(root,'agent-resources','data')
    let first: { directory:string; content:string } | undefined
    fs.rename=async(from,to)=>{
      await originalRename(from,to)
      if(String(to)===join(data,'configuration-resources.json')) {
        const catalog=JSON.parse(await readFile(to,'utf8'))
        const resource=catalog.resources.find((item:any)=>item.name==='shared-dependency')
        if(resource) {
          const content=await readFile(join(resource.payload.directory,'SKILL.md'),'utf8')
          if(content.includes('# B1'))first={directory:resource.payload.directory,content}
        }
      }
    };syncBuiltinESMExports()
    const result=await service.call({action:'resource.obtain',id:a,version:'1'},callPlugin)
    fs.rename=originalRename;syncBuiltinESMExports()
    assert.equal(result.state,'ok');assert.deepEqual(result.acquired.map((x:any)=>[x.id,x.version]),[[b,'1'],[b,'2'],[c,'1'],[a,'1']])
    const page=await service.call({action:'local.list'})
    assert.equal(page.catalog.resources.length,3);assert.equal(page.acquired.find((x:any)=>x.publicationId===b).version,'2')
    assert.ok(first,'B@1 really committed content before B@2 replaced it');assert.match(first.content,/# B1/)
    const final=page.catalog.resources.find((item:any)=>item.name==='shared-dependency')
    assert.notEqual(final.payload.directory,first.directory)
    assert.match(await readFile(join(final.payload.directory,'SKILL.md'),'utf8'),/# B2/)
    await assert.rejects(stat(first.directory),{code:'ENOENT'})
    await assert.rejects(stat(first.directory+'.manifest.json'),{code:'ENOENT'})
  }finally{fs.rename=originalRename;syncBuiltinESMExports();await rm(root,{recursive:true,force:true})}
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

interface PluginService { call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>): Promise<any> }

async function obtainService(root: string, publications: PublishedResource[], bundles: Map<string, ResourcePackage>, failKeys: Set<string>, paired = false) {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  let service!: PluginService
  const ctx = { effect() {}, provide(_id: string, value: unknown) { service = value as PluginService } } as unknown as Context
  const dataDir = join(root, 'agent-resources', 'data')
  if (paired) {
    const { declareConfigurationWriter, skillWriterCapability } = await import('@icode-teams/plugin-sdk/node/agent-runtime-utils')
    await declareConfigurationWriter(join(root, 'agent-management', 'data'), 'agent-management')
    await agentResources(ctx, {
      dataDir,
      components: {
        getSnapshot: () => ({ contractVersion: 1, ready: true, revision: 1,
          components: ['agent-management', 'agent-resources'].map(id => ({
            id, version: '2.0.0', type: 'feature' as const, runtimeRevision: 1, active: true, capabilities: ['skill-source-v2', 'resource-library-v4'],
          })),
        }),
        subscribe: () => () => {},
      },
      dependencies: { call: async () => skillWriterCapability() },
    })
  } else await agentResources(ctx, { dataDir })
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
      if (inner.action === 'catalog.check-update') return catalogReader(expectedIdentity.subject, new Map()).checkUpdate(publications, inner as CatalogUpdateRequest)
      if (inner.action === 'catalog.list') return publications
      if (inner.action === 'resource.get') {
        const key = `${inner.id}@${inner.version}`
        if (failKeys.has(key)) throw new Error('发布者已下架该版本')
        const bundle = bundles.get(key), resource = inner.id ? byId.get(inner.id) : undefined
        if (!bundle || !resource) throw new Error('无权获取该资源')
        return { resource }
      }
      throw new Error(`unexpected server action: ${inner.action}`)
    }
    throw new Error(`unexpected plugin: ${pluginId}`)
  }
  return { service, callPlugin }
}

caseTest('withdrawn root and dependency releases never write local cards even when a remote manager can see them', { category: 'unit', reason: 'Public client entry checks both planning and execution against visible withdrawn metadata, including a dependency withdrawn after inspection, and verifies the real catalog stays empty.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-withdrawn-'))
  try {
    const id = randomUUID(), depId = randomUUID(), depBundle = skill('blocked-dependency', 'dep')
    const bundle = skill('blocked-root', 'root', [{ resourceId: depId, version: '1' }])
    const pub = publication(id, 'blocked-root', [{ bundle, version: '1' }]), dep = publication(depId, 'blocked-dependency', [{ bundle: depBundle, version: '1' }])
    const { service, callPlugin } = await obtainService(root, [pub, dep], new Map([[`${id}@1`, bundle], [`${depId}@1`, depBundle]]), new Set())
    const calls: any[] = [], call = async (plugin: string, input: any) => { calls.push(input); return callPlugin(plugin, input) }
    const store = configurationResourceStore(join(root, 'agent-resources', 'data'))
    pub.versions[0]!.withdrawn = true
    for (const action of ['resource.inspect', 'resource.obtain']) await assert.rejects(service.call({ action, id, version: '1' }, call), /下架/)
    assert.equal(calls.some(input => input.action === 'content.transfer.download'), false)
    const page = await service.call({ action: 'catalog.list', view: 'acquisition' }, call)
    assert.equal(page.cards[id].versions['1'].enabled, false)
    delete pub.versions[0]!.withdrawn
    pub.status = 'withdrawn'
    await assert.rejects(service.call({ action: 'resource.obtain', id, version: '1' }, call), /下架/)
    pub.status = 'published'
    await service.call({ action: 'resource.inspect', id, version: '1' }, call)
    dep.versions[0]!.withdrawn = true
    await assert.rejects(service.call({ action: 'resource.obtain', id, version: '1' }, call), /blocked-dependency.*下架/)
    assert.equal((await store.read()).resources.length, 0)
    assert.equal((await store.read()).applications.length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function modifyLocally(data: string, localId: string) {
  const store = configurationResourceStore(data)
  const catalog = await store.read()
  const resource = catalog.resources.find(item => item.id === localId)!
  const { id, revision, ...definition } = resource
  const payload = resource.payload.kind === 'skill' ? { kind: 'skill' as const, directory: resource.payload.directory, content: await readFile(join(resource.payload.directory, 'SKILL.md'), 'utf8') } : resource.payload
  await store.save({ ...definition, payload, description: '本地修改' }, catalog.revision, id)
}

caseTest('update checks use publication order and guarded overwrite preserves identity and pending applications', { category: 'unit', reason: 'Real service calls verify square source selection, arbitrary version labels, first conflict, post-confirmation edits, unchanged application identity and manual-sync freshness; wrong targets and stale source receipts must fail without writes.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-update-basis-'))
  try {
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const before = skill('update-basis', 'before'), after = skill('update-basis', 'after')
    const pub = publication(id, 'update-basis', [{ bundle: before, version: '9.0' }, { bundle: after, version: 'release-a' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@9.0`, before], [`${id}@release-a`, after]]), new Set())
    await service.call({ action: 'resource.obtain', id, version: '9.0' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data)
    const initial = await store.read(), resource = initial.resources[0]!
    const bound = await store.bind({ target: JSON.stringify(['chrys', 'instance']), category: 'skill', nativeId: 'role/skill/update-basis', resourceId: resource.id, appliedRevision: resource.revision, created: true }, initial.revision!)
    const check = checkedUpdateCheck(await service.call({ action: 'resource.check-update', localId: resource.id }, callPlugin))
    assert.equal(check.state, 'available')
    if (check.state !== 'available') throw new Error('expected available')
    assert.equal(check.targetVersion, 'release-a', 'append order wins over the numerically greatest version')
    assert.equal(check.recordedVersionVisible, true)
    assert.deepEqual(check.next.updateBasis, { localId: resource.id, sourceKey: JSON.stringify(['acquired', id]), recordedVersion: '9.0', targetVersion: 'release-a' })
    assert.equal(Object.hasOwn(check.next.updateBasis, 'resourceRevision'), false)
    const listed = checkedLocalResourcePage(await service.call({ action: 'local.list' }))
    const { cards: _cards, ...oldReply } = listed
    assert.throws(() => checkedLocalResourcePage(oldReply), /资源卡片状态缺失/)
    assert.equal(listed.cards[resource.id]!.actions.checkUpdate.enabled, true)
    assert.equal(listed.cards[resource.id]!.applicationCount, 1)
    assert.equal(listed.cards[resource.id]!.pendingCount, 0)
    await modifyLocally(data, resource.id)
    const conflict = await service.call(check.next, callPlugin)
    assert.equal(conflict.state, 'conflict')
    const edited = await store.read()
    const { id: localId, revision: _revision, ...definition } = edited.resources[0]!
    const savedPayload = definition.payload.kind === 'skill' ? { kind: 'skill' as const, directory: definition.payload.directory, content: await readFile(join(definition.payload.directory, 'SKILL.md'), 'utf8') } : definition.payload
    await store.save({ ...definition, payload: savedPayload, description: 'edited after confirmation' }, edited.revision, localId)
    let remoteCalls = 0
    await assert.rejects(service.call({ ...check.next, version: 'wrong', conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, async (...args) => { remoteCalls++; return callPlugin(...args) }), /目标版本不符/)
    assert.equal(remoteCalls, 0)
    const beforeStale = await store.read()
    await assert.rejects(service.call({ ...check.next, conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, callPlugin), /确认后的.*已变化/)
    assert.deepEqual(await store.read(), beforeStale)
    const fresh = await service.call(check.next, callPlugin)
    await service.call({ ...check.next, conflictResolution: { basis: fresh.basis, choice: 'overwrite' } }, callPlugin)
    const updated = checkedLocalResourcePage(await service.call({ action: 'local.list' }))
    assert.equal(updated.catalog.resources.length, 1)
    assert.equal(updated.catalog.resources[0]!.id, resource.id)
    assert.deepEqual(updated.catalog.applications, bound.applications)
    assert.equal(updated.cards[resource.id]!.pendingCount, 1)
    const payload = updated.catalog.resources[0]!.payload
    assert.equal(payload.kind, 'skill')
    if (payload.kind === 'skill') assert.equal(await readFile(join(payload.directory, 'SKILL.md'), 'utf8'), after.definition.payload.kind === 'skill' ? after.definition.payload.content : '')
    await assert.rejects(service.call({ ...check.next, conflictResolution: { basis: conflict.basis, choice: 'overwrite' } }, callPlugin), /记录版本已变化/)
    assert.equal((await store.read()).resources.length, 1, 'stale updates never create a replacement card')
    pub.versions.splice(0, 1)
    const same = await service.call({ action: 'resource.check-update', localId: resource.id }, callPlugin)
    assert.equal(same.state, 'same')
    pub.versions.push({ ...pub.versions[0]!, version: 'older-label' })
    pub.versions.splice(0, 1)
    const invisible = await service.call({ action: 'resource.check-update', localId: resource.id }, callPlugin)
    assert.equal(invisible.recordedVersionVisible, false)
    const offline = await service.call({ action: 'resource.check-update', localId: resource.id }, async (_plugin, input: any) => {
      if (input.action === 'request-identity') return {contractVersion:1,subject:'user-a',serviceBindingId:'sha256:'+'a'.repeat(64)}
      assert.equal(input.action, 'invoke-bound')
      assert.deepEqual(input.input, { action: 'catalog.check-update', publicationId: id, recordedVersion: 'release-a' })
      return { state: 'unavailable', publicationId: id, recordedVersion: 'release-a' }
    })
    assert.equal(offline.state, 'source-unavailable')
    pub.versions[0]!.version = ''
    await assert.rejects(service.call({ action: 'resource.check-update', localId: resource.id }, callPlugin), /版本回复无效/)
    await assert.rejects(service.call({ action: 'resource.check-update', localId: resource.id }, async () => { throw new Error('permission denied') }), /permission denied/)
    pub.versions[0]!.version = 'release-a'
    await writeFile(join(data, 'acquired.json'), '[]')
    const library = localResourceLibrary(data)
    await library.recordPublished({ publicationId: id, version: 'release-a', localId: resource.id })
    assert.equal((await service.call({ action: 'resource.check-update', localId: resource.id }, async () => { throw new Error('maintenance-only must not query remote') })).state, 'unsupported')
    pub.versions.push({ ...pub.versions[0]!, version: 'another-label' })
    const publishedCheck = await service.call({ action: 'resource.check-update', localId: resource.id }, callPlugin)
    assert.equal(publishedCheck.state, 'unsupported')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('广场单卡检查只发一次绑定请求并拒绝错配回包和旧服务错误', {
  category: 'unit', reason: '用真实本机来源、账号绑定入口和可控的服务回复验证检查契约，不依赖全量目录。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-single-check-'))
  try {
    const id = randomUUID(), bundle = skill('single-check', 'v1')
    const pub = publication(id, 'single-check', [{ bundle, version: 'v1' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@v1`, bundle]]), new Set())
    const { localId } = await service.call({ action: 'resource.obtain', id, version: 'v1' }, callPlugin)
    const identity = { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const check = async (reply: unknown) => {
      let requests = 0
      try {
        return await service.call({ action: 'resource.check-update', localId }, async (plugin, input: any) => {
          assert.equal(plugin, 'account-access')
          if (input.action === 'request-identity') return identity
          requests++
          assert.equal(input.action, 'invoke-bound')
          assert.deepEqual(input.expectedIdentity, identity)
          assert.equal(input.componentId, 'agent-resources-server')
          assert.deepEqual(input.input, { action: 'catalog.check-update', publicationId: id, recordedVersion: 'v1' })
          if (reply instanceof Error) throw reply
          return reply
        })
      } finally { assert.equal(requests, 1) }
    }
    const candidate = { version: 'v2', sha256: 'a'.repeat(64), bytes: 1, publishedBy: 'owner' }
    const ready = { state: 'ready', publicationId: id, recordedVersion: 'v1', category: 'skill', toolType: null, recordedVersionVisible: false, candidate }
    const update = checkedUpdateCheck(await check(ready))
    assert.equal(update.state, 'available')
    if (update.state !== 'available') throw new Error('未返回可获取版本')
    assert.equal(update.publishedBy, 'owner')
    assert.equal(update.recordedVersionVisible, false)
    assert.equal(update.next.updateBasis.localId, localId)
    for (const invalid of [[], null, { state: 'unavailable' }, { ...ready, publicationId: randomUUID() }, { ...ready, recordedVersion: 'other' },
      { ...ready, category: 'mcp' }, { ...ready, toolType: 'other' }, { ...ready, state: 'no-version' }, { ...ready, recordedVersionVisible: 1 },
      ...[{ bytes: 0 }, { version: 'v1' }, { publishedBy: '' }, { sha256: 'bad' }, { objectKey: 'unexpected' }].map(fields => ({ ...ready, candidate: { ...candidate, ...fields } }))]) {
      await assert.rejects(check(invalid), /版本回复无效/)
    }
    const legacyError = Object.assign(new Error('无效资源标识'), { status: 400 })
    await assert.rejects(check(legacyError), error => error === legacyError)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const category of ['skill', 'mcp'] as const) caseTest(`automatic ${category} updates skip withdrawn manager-visible releases and recheck the chosen release`, { category: 'unit', reason: 'Defaults and update checks must select the last live release, a withdrawal before obtain must leave real files unchanged, and explicit historical acquisition remains available.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-live-version-'))
  try {
    const id = randomUUID(), name = `live-${category}`
    const bundle = (body: string): ResourcePackage => category === 'skill' ? skill(name, body) : { definition: { name, category: 'mcp', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: body } }, files: [], dependencies: [] }
    const old = bundle('old'), live = bundle('live'), down = bundle('down')
    const pub = { ...publication(id, name, [{ bundle: old, version: '99.0' }, { bundle: live, version: '1.0.1' }, { bundle: down, version: '2.0.0' }]), category }
    pub.versions[2]!.withdrawn = true
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@99.0`, old], [`${id}@1.0.1`, live], [`${id}@2.0.0`, down]]), new Set())
    const first = await service.call({ action: 'resource.obtain', id, version: '99.0' }, callPlugin)
    assert.equal(first.state, 'ok')
    const data = join(root, 'agent-resources', 'data'), store = configurationResourceStore(data)
    const catalog = await store.read(), localId = catalog.resources[0]!.id
    const check = checkedUpdateCheck(await service.call({ action: 'resource.check-update', localId }, callPlugin))
    assert.equal(check.state, 'available')
    if (check.state !== 'available') throw new Error('expected available')
    assert.equal(check.targetVersion, '1.0.1', 'latest live publication order wins over numeric labels and withdrawn records')
    const page = await service.call({ action: 'catalog.list', view: 'acquisition' }, callPlugin)
    assert.equal(page.cards[id].defaultVersion, '1.0.1')
    assert.equal(page.cards[id].versions['2.0.0'].enabled, false, 'manager-visible history cannot bypass withdrawal')
    const acquiredBefore = await readFile(join(data, 'acquired.json'), 'utf8')
    pub.versions[1]!.withdrawn = true
    await assert.rejects(service.call(check.next, callPlugin), /已下架/)
    assert.deepEqual(await store.read(), catalog)
    assert.equal(await readFile(join(data, 'acquired.json'), 'utf8'), acquiredBefore)
    await assert.rejects(service.call({ action: 'resource.obtain', id, version: '2.0.0' }, callPlugin), /已下架/)
    assert.deepEqual(await store.read(), catalog, 'rejected historical acquisition cannot modify the current card')
    pub.versions[0]!.withdrawn = true
    assert.equal((await service.call({ action: 'resource.check-update', localId }, callPlugin)).state, 'no-version')
    assert.equal((await service.call({ action: 'catalog.list', view: 'acquisition' }, callPlugin)).cards[id].defaultVersion, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('guarded updates revalidate source under the acquired lock and final catalog CAS rejects concurrent commits', { category: 'unit', reason: 'Controlled lock barriers exercise both commit windows against real files: source identity changed while waiting must reject, whereas a catalog writer after the final read must survive the updater CAS failure.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-update-locks-'))
  try {
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', before = skill('update-locks', 'before'), after = skill('update-locks', 'after')
    const pub = publication(id, 'update-locks', [{ bundle: before, version: '1' }, { bundle: after, version: '2' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@1`, before], [`${id}@2`, after]]), new Set())
    await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), library = localResourceLibrary(data), initial = await library.list(), localId = initial.catalog.resources[0]!.id
    const check = checkedUpdateCheck(await service.call({ action: 'resource.check-update', localId }, callPlugin))
    if (check.state !== 'available') throw new Error('expected update')
    const unlockSource = await acquireFileLock(join(data, 'acquired.lock'))
    const pending = library.obtain(pub, after, '2', { expectedTarget: acquisitionTarget(initial,id,'2'), updateBasis: check.next.updateBasis })
    const rejected = assert.rejects(pending, /来源.*变化/)
    try { await writeFile(join(data, 'acquired.json'), JSON.stringify(initial.acquired.map(item => ({ ...item, version: 'changed' })))) } finally { await unlockSource() }
    await rejected
    assert.deepEqual((await library.list()).catalog, initial.catalog)
    await writeFile(join(data, 'acquired.json'), JSON.stringify(initial.acquired))
    const unlockCatalog = await acquireFileLock(join(data, 'configuration-resources.lock'))
    const updating = library.obtain(pub, after, '2', { expectedTarget: acquisitionTarget(initial,id,'2'), updateBasis: check.next.updateBasis })
    const casRejected = assert.rejects(updating, /资源目录已变化/)
    try {
    for (let attempt = 0; ; attempt++) {
      const slots = join(data, 'packages', id, '.cards')
      let installed = false
      for (const slot of await readdir(slots)) {
        try { installed = (await stat(join(slots, slot, '2'))).isDirectory(); if (installed) break }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      }
      if (installed) break
      if (attempt >= 200) throw new Error('The new Skill snapshot was not written before the catalog CAS')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
      const raw = JSON.parse(await readFile(join(data, 'configuration-resources.json'), 'utf8'))
      raw.resources[0].description = 'concurrent writer retained'
      const definition = Object.fromEntries(Object.entries(raw.resources[0]).filter(([key]) => !['id', 'revision', 'provenance'].includes(key)))
      raw.resources[0].revision = digest(JSON.stringify(definition))
      await writeFile(join(data, 'concurrent.part'), JSON.stringify(raw))
      await rename(join(data, 'concurrent.part'), join(data, 'configuration-resources.json'))
    } finally { await unlockCatalog() }
    await casRejected
    const final = await library.list()
    assert.equal(final.catalog.resources[0]!.description, 'concurrent writer retained')
    assert.equal(final.acquired[0]!.version, '1')
    assert.equal(final.catalog.resources[0]!.id, localId)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('a failed root receipt reports committed content and retains a successful backup', { category: 'unit', reason: 'A failed acquisition receipt write after catalog commit: the updater must report the write honestly, preserve the old acquisition receipt and the already-created copy, and never claim a full rollback.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-update-partial-'))
  const originalRename = fs.rename
  try {
    const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', before = skill('partial-update', 'before'), after = skill('partial-update', 'after')
    const pub = publication(id, 'partial-update', [{ bundle: before, version: '1' }, { bundle: after, version: '2' }])
    const { service, callPlugin } = await obtainService(root, [pub], new Map([[`${id}@1`, before], [`${id}@2`, after]]), new Set())
    await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)
    const data = join(root, 'agent-resources', 'data'), library = localResourceLibrary(data), initial = await library.list(), localId = initial.catalog.resources[0]!.id
    const check = checkedUpdateCheck(await service.call({ action: 'resource.check-update', localId }, callPlugin))
    if (check.state !== 'available') throw new Error('expected update')
    await modifyLocally(data, localId)
    const conflict = await service.call(check.next, callPlugin); assert.equal(conflict.state, 'conflict')
    const copy = await library.copy(localId, 'partial-update-backup')
    let blocked: string | undefined
    fs.rename = async (from, to) => {
      if (String(to) === join(data, 'acquired.json')) {
        const catalog = JSON.parse(await readFile(join(data, 'configuration-resources.json'), 'utf8'))
        const resource = catalog.resources.find((item:any) => item.id === localId)
        if (resource && (await readFile(join(resource.payload.directory, 'SKILL.md'), 'utf8')).includes('# after')) {
          blocked = String(to)
          throw new Error('injected acquisition receipt failure after content commit')
        }
      }
      await originalRename(from, to)
    }; syncBuiltinESMExports()
    const partial = await service.call({ ...check.next, conflictResolution:{basis:conflict.basis,choice:'overwrite'} },callPlugin)
    fs.rename = originalRename; syncBuiltinESMExports()
    assert.ok(blocked, 'fault injection reached the acquisition receipt after content commit')
    assert.equal(partial.state,'partial'); assert.match(partial.message,/本机资源内容已写入，但来源记录、安装清单或旧内容清理未完成/)
    const final = await library.list()
    assert.equal(final.acquired.find(item => item.localId === localId)!.version, '1')
    const updated = final.catalog.resources.find(item => item.id === localId)!, savedCopy = final.catalog.resources.find(item => item.id === copy.resource!.id)!
    assert.equal(updated.payload.kind, 'skill')
    assert.equal(savedCopy.payload.kind, 'skill')
    if (updated.payload.kind === 'skill' && savedCopy.payload.kind === 'skill') {
      assert.equal(blocked, join(data, 'acquired.json'))
      assert.equal(JSON.parse(await readFile(updated.payload.manifest, 'utf8')).resourceId, updated.id)
      assert.match(await readFile(join(updated.payload.directory, 'SKILL.md'), 'utf8'), /# after/)
      assert.match(await readFile(join(savedCopy.payload.directory, 'SKILL.md'), 'utf8'), /# before/)
    }
  } finally { fs.rename = originalRename; syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('obtain aborts the whole batch with per-package attribution when a dependency download fails', { category: 'unit', reason: 'A mocked server channel fails one dependency resource.get while its dependents resolve; the batch must stop before any local write and attribute the failure to the exact package.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-obtain-atomic-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', idB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const bundleA = skill('test-a', 'A v1', [{ resourceId: idB, version: '1.0.0' }])
    const bundleB = skill('test-b', 'B v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA, version: '1.0.0' }])
    const pubB = publication(idB, 'test-b', [{ bundle: bundleB, version: '1.0.0' }])
    const { service, callPlugin } = await obtainService(root, [pubA, pubB], new Map([[`${idA}@1.0.0`, bundleA]]), new Set([`${idB}@1.0.0`]))
    await assert.rejects(service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin), /发布者已下架该版本/)
    const data = join(root, 'agent-resources', 'data')
    assert.equal((await configurationResourceStore(data).read()).resources.length, 0)
    await assert.rejects(readFile(join(data, 'acquired.json')), /ENOENT/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('obtain preflight reports local-modified conflicts before any write and supports copy-then-force', { category: 'unit', reason: 'A real local library in a temp dir verifies the two-phase obtain: modified local copies surface as one structured conflict list with zero writes, then the save-copy branch (local.copy plus forced obtain) lands the new version beside the preserved copy.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-obtain-conflict-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', idB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const bundleA1 = skill('test-a', 'A v1', [{ resourceId: idB, version: '1.0.0' }])
    const bundleA2 = skill('test-a', 'A v2', [{ resourceId: idB, version: '1.0.0' }])
    const bundleB = skill('test-b', 'B v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA1, version: '1.0.0' }, { bundle: bundleA2, version: '1.0.1' }])
    const pubB = publication(idB, 'test-b', [{ bundle: bundleB, version: '1.0.0' }])
    const { service, callPlugin } = await obtainService(root, [pubA, pubB], new Map([[`${idA}@1.0.0`, bundleA1], [`${idA}@1.0.1`, bundleA2], [`${idB}@1.0.0`, bundleB]]), new Set())
    const data = join(root, 'agent-resources', 'data')
    const acquiredFile = join(data, 'acquired.json')
    const first = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin) as { state: string }
    assert.equal(first.state, 'ok')
    const localAId = (JSON.parse(await readFile(acquiredFile, 'utf8')) as Array<{ publicationId: string; localId: string }>).find(item => item.publicationId === idA)!.localId
    await modifyLocally(data, localAId)
    const conflicted = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.1' }, callPlugin)
    assert.equal(conflicted.state, 'conflict')
    assert.equal(conflicted.conflicts.length, 1)
    assert.deepEqual([conflicted.conflicts[0].id, conflicted.conflicts[0].name, conflicted.conflicts[0].localId, conflicted.conflicts[0].version, conflicted.conflicts[0].nextVersion], [idA, 'test-a', localAId, '1.0.0', '1.0.1'])
    assert.equal((JSON.parse(await readFile(acquiredFile, 'utf8')) as Array<{ publicationId: string; version: string }>).find(item => item.publicationId === idA)!.version, '1.0.0')
    const copied = await service.call({ action: 'local.copy', localId: localAId, name: 'test-a-local' }, callPlugin) as { resource: { id: string } }
    assert.ok(uuid.test(copied.resource.id))
    const forced = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.1', conflictResolution:{basis:conflicted.basis,choice:'overwrite'} }, callPlugin) as { state: string }
    assert.equal(forced.state, 'ok')
    const acquired = JSON.parse(await readFile(acquiredFile, 'utf8')) as Array<{ publicationId: string; version: string }>
    assert.equal(acquired.find(item => item.publicationId === idA)!.version, '1.0.1')
    const derived = JSON.parse(await readFile(join(data, 'derived.json'), 'utf8')) as Array<{ localId: string; publicationId: string; version: string }>
    assert.deepEqual(derived, [{ localId: copied.resource.id, publicationId: idA, version: '1.0.0' }])
    assert.equal((await configurationResourceStore(data).read()).resources.length, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('forced obtain overwrites local modifications and keeps existing applications', { category: 'unit', reason: 'The overwrite branch must replace the modified local copy in place while the shared configuration store keeps application links so applied targets turn pending-sync instead of being dropped.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-obtain-force-'))
  try {
    const idA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', idB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const bundleA1 = skill('test-a', 'A v1', [{ resourceId: idB, version: '1.0.0' }])
    const bundleA2 = skill('test-a', 'A v2', [{ resourceId: idB, version: '1.0.0' }])
    const bundleB = skill('test-b', 'B v1')
    const pubA = publication(idA, 'test-a', [{ bundle: bundleA1, version: '1.0.0' }, { bundle: bundleA2, version: '1.0.1' }])
    const pubB = publication(idB, 'test-b', [{ bundle: bundleB, version: '1.0.0' }])
    const { service, callPlugin } = await obtainService(root, [pubA, pubB], new Map([[`${idA}@1.0.0`, bundleA1], [`${idA}@1.0.1`, bundleA2], [`${idB}@1.0.0`, bundleB]]), new Set())
    const data = join(root, 'agent-resources', 'data')
    const store = configurationResourceStore(data)
    await service.call({ action: 'resource.obtain', id: idA, version: '1.0.0' }, callPlugin)
    const catalog = await store.read()
    const localAId = (JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8')) as Array<{ publicationId: string; localId: string }>).find(item => item.publicationId === idA)!.localId
    const localA = catalog.resources.find(item => item.id === localAId)!
    await store.bind({ resourceId: localAId, category: 'skill', target: 't1', nativeId: 'test-a', appliedRevision: localA.revision }, catalog.revision!)
    await modifyLocally(data, localAId)
    const blocked = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.1' }, callPlugin)
    assert.equal(blocked.state, 'conflict')
    const forced = await service.call({ action: 'resource.obtain', id: idA, version: '1.0.1', conflictResolution:{basis:blocked.basis,choice:'overwrite'} }, callPlugin) as { state: string }
    assert.equal(forced.state, 'ok')
    const final = await store.read()
    assert.equal(final.applications.length, 1)
    assert.equal(final.applications[0].resourceId, localAId)
    assert.equal(final.resources.length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

const fixtureId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const fixtureItem = {
  id: fixtureId, owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'public' }, name: 'fixture-skill', category: 'skill', toolType: null, status: 'published',
  versions: [
    { version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z', note: '首版', dependencyCount: 0 },
    { version: '1.1.0', sha256: 'b'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-02T00:00:00.000Z', note: '修订版', dependencyCount: 1 },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
}

async function compileMarketUi(handleSource: string, source: unknown = fixtureItem) {
  const { build } = await import('esbuild')
  return build({ stdin: { contents: `
import { mount } from './business/domain/agent-resources/src/client/ui/index.ts';
window.calls=[];
const item=${JSON.stringify(source)}; const fixtureLocalResource={id:'local-1',revision:'r1',name:item.name,category:'skill',toolType:null,payload:{kind:'skill',directory:'C:/fixture',content:''}};
const handle=(body)=>{
if(body.action==='resource.detail'){if(body.id!==item.id)throw new Error('Unexpected detail id');return item;}
${handleSource}
};
${applicationFixtureHandler}
const observation={observeBrowserOperation:(n,a,run)=>run({event(){},result(){}}),tracedJson:async(name,url,init)=>{const body=JSON.parse(init.body);window.calls.push({action:body.action,body});try{return {response:{ok:true,status:200},value:{result:await fixtureHandle(body)}}}catch(error){return {response:{ok:false,status:500},value:{error:error.message}}}}};
mount(document.getElementById('root'),{device:'local',preview:false,state:resourceState,contributionId:'agent-resource-market',signal:new AbortController().signal,setDirty(){},reportError(e){throw e},observation});
`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' } })
}
const identityAndCatalog = `if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};`

caseTest('market cards disable obtained latest versions and the detail dialog lists version history', { category: 'unit', reason: 'A real browser drives the production market mount against a stubbed channel; the card must grey out the already-obtained latest version while the detail dialog renders publisher, scope, credentials, dependency count and per-version obtain states.' }, async () => {
  const built = await compileMarketUi(`${identityAndCatalog}
if(body.action==='catalog.list')return [item];
if(body.action==='local.list')return {catalog:{resources:[fixtureLocalResource],applications:[],revision:null},acquired:[{publicationId:item.id,version:'1.1.0',localId:'local-1',acquiredAt:'2026-01-02T00:00:00.000Z'}]};
if(body.action==='resource.inspect')return [{resource:item,version:body.version,files:['SKILL.md'],dependencies:[]}];
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await assertLocatorInnerText(page.locator('.resource-card .resource-meta').first(), /更新于 2026-01-02/)
    await assertLocatorInnerText(page.locator('.resource-card .resource-meta').first(), /依赖 1 项/)
    const cardObtained = page.locator('.resource-card footer').getByRole('button', { name: '已获取', exact: true })
    assert.equal(await cardObtained.isDisabled(), true)
    await page.getByRole('button', { name: '查看详情', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('历史版本').waitFor()
    const text = await dialog.innerText()
    assert.match(text, /发布者/)
    assert.match(text, /Alice · 公开/)
    assert.match(text, /无凭据要求/)
    assert.match(text, /v1\.0\.0/)
    assert.match(text, /v1\.1\.0/)
    assert.match(text, /2026-01-01/)
    assert.match(text, /2026-01-02/)
    assert.match(text, /首版/)
    assert.match(text, /修订版/)
    assert.match(text, /依赖\s*无/)
    assert.equal(await dialog.getByRole('button', { name: '已获取', exact: true }).isDisabled(), true)
    assert.equal(await dialog.getByRole('button', { name: '获取', exact: true }).isEnabled(), true)
  } finally { await browser.close() }
})

caseTest('square defaults use the live version and withdrawn history cannot be obtained', { category: 'unit', reason: 'The real UI uses backend defaultVersion and disables manager-visible withdrawn history without issuing inspect or obtain requests for it.' }, async () => {
  const source = { ...fixtureItem, versions: [fixtureItem.versions[0], { ...fixtureItem.versions[1], withdrawn: true }] }
  const built = await compileMarketUi(`${identityAndCatalog}
if(body.action==='catalog.list')return [item];
if(body.action==='local.list')return {catalog:{resources:[],applications:[],revision:null},acquired:[],derived:[]};
if(body.action==='resource.inspect')return [{resource:item,version:body.version,files:['SKILL.md'],dependencies:[]}];
throw new Error('unexpected '+body.action);`, source)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await assertLocatorInnerText(page.locator('.resource-card .resource-meta'), /1\.0\.0/)
    await page.locator('.resource-card footer').getByRole('button', { name: '获取', exact: true }).click()
    await page.getByRole('dialog').getByText(/fixture-skill@1\.0\.0/).waitFor()
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '查看详情', exact: true }).click()
    const row = page.locator('.arc-version').filter({ has: page.getByText('v1.1.0', { exact: true }) })
    await row.getByText('已下架', { exact: true }).waitFor()
    assert.equal(await row.getByRole('button', { name: '获取', exact: true }).isDisabled(), true)
    assert.match(await row.getByRole('button', { name: '获取', exact: true }).getAttribute('title') ?? '', /下架/)
    const calls = await page.evaluate(() => (window as any).calls as Array<{ action: string; body: { version?: string } }>)
    assert.equal(calls.some(call => call.action === 'resource.obtain'), false, 'cancelled history confirmation never obtains')
    assert.equal(calls.find(call => call.action === 'resource.inspect')!.body.version, '1.0.0')
    assert.equal(calls.some(call => call.action === 'resource.inspect' && call.body.version === '1.1.0'), false)
  } finally { await browser.close() }
})

caseTest('obtain conflict dialog offers three batch choices and only copies conflicting packages', { category: 'unit', reason: 'A real browser drives the production market mount; the local-modified conflict must surface one dialog listing every conflicting package with inline copy names, and each choice must issue the exact command sequence (force overwrite, copy plus force, or nothing).' }, async () => {
  const built = await compileMarketUi(`${identityAndCatalog}
if(body.action==='catalog.list')return [item];
if(body.action==='local.list')return {catalog:{resources:[fixtureLocalResource],applications:[],revision:null},acquired:[{publicationId:item.id,version:'1.0.0',localId:'local-1',acquiredAt:'2026-01-01T00:00:00.000Z'}]};
if(body.action==='resource.inspect')return [{resource:item,version:'1.1.0',files:['SKILL.md'],dependencies:[]}];
if(body.action==='resource.obtain'){if(body.conflictResolution)return {state:'ok',acquired:[{id:item.id,version:'1.1.0'}]};return {state:'conflict',conflicts:[{id:item.id,name:'fixture-skill',category:'skill',localId:'local-1',version:'1.0.0',nextVersion:'1.1.0'}]};}
if(body.action==='local.copy'){const resource={id:'local-copy',name:body.name};return {state:'completed',resource,catalog:{resources:[resource]},warnings:[]};}
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  const callsOf = (page: import('playwright').Page) => page.evaluate(() => (window as unknown as { calls: Array<{ action: string; body: Record<string, unknown> }> }).calls)
  const openConflict = async (page: import('playwright').Page) => {
    await page.getByRole('button', { name: '获取', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
    await page.getByRole('dialog').getByText('Teams 中的资源有改动').waitFor()
  }
  try {
    const overwrite = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await overwrite.setContent('<html><body><main id="root"></main></body></html>')
    await overwrite.addScriptTag({ content: built.outputFiles![0].text })
    await overwrite.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await openConflict(overwrite)
    await assertLocatorInnerText(overwrite.getByRole('dialog'), /「fixture-skill」.*即将获取 v1\.1\.0/)
    await overwrite.getByRole('dialog').getByRole('button', { name: '覆盖本地内容并获取' }).click()
    await overwrite.getByText('已获取到我的资源').waitFor()
    const overwriteCalls = await callsOf(overwrite)
    assert.equal(overwriteCalls.filter(call => call.action === 'local.copy').length, 0)
    assert.deepEqual(overwriteCalls.filter(call => call.action === 'resource.obtain').map(call => !!call.body.conflictResolution), [false, true])

    const copy = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await copy.setContent('<html><body><main id="root"></main></body></html>')
    await copy.addScriptTag({ content: built.outputFiles![0].text })
    await copy.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await openConflict(copy)
    const nameInput = copy.getByRole('dialog').getByLabel('fixture-skill 副本名称')
    assert.equal(await nameInput.inputValue(), 'fixture-skill-local')
    await nameInput.fill('my-copy')
    await copy.getByRole('dialog').getByRole('button', { name: '另存一份再获取' }).click()
    await copy.getByText('已获取到我的资源').waitFor()
    const copyCalls = await callsOf(copy)
    assert.equal(copyCalls.filter(call=>call.action==='local.copy').length,0); assert.deepEqual((copyCalls.filter(call=>call.action==='resource.obtain')[1].body.conflictResolution as any).names,{[fixtureItem.id]:'my-copy'})
    assert.equal(copyCalls.filter(call => call.action === 'resource.obtain').length, 2)

    const cancel = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await cancel.setContent('<html><body><main id="root"></main></body></html>')
    await cancel.addScriptTag({ content: built.outputFiles![0].text })
    await cancel.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await openConflict(cancel)
    await cancel.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await cancel.getByText('Teams 中的资源有改动').waitFor({ state: 'detached' })
    const cancelCalls = await callsOf(cancel)
    assert.equal(cancelCalls.filter(call => call.action === 'resource.obtain').length, 1)
    assert.equal(cancelCalls.filter(call => call.action === 'local.copy').length, 0)
    assert.equal(await cancel.getByText('已获取到我的资源').count(), 0)
  } finally { await browser.close() }
})

caseTest('successful re-obtain reports pending-sync targets for applied resources', { category: 'unit', reason: 'A real browser drives the production market mount; when the acquired resource already has application links, the success notice must state how many targets stay on the old version until synced.' }, async () => {
  const built = await compileMarketUi(`${identityAndCatalog}
if(body.action==='catalog.list')return [item];
if(body.action==='local.list')return {catalog:{resources:[{id:'local-1',revision:'new-content',category:'skill',name:'fixture-skill',toolType:null,payload:{kind:'skill',directory:'C:/fixture',content:''}}],applications:[{resourceId:'local-1',category:'skill',target:'t1',nativeId:'fixture-skill',appliedRevision:'r1'}],revision:null},acquired:[{publicationId:item.id,version:'1.0.0',localId:'local-1',acquiredAt:'2026-01-01T00:00:00.000Z'}]};
if(body.action==='resource.inspect')return [{resource:item,version:'1.1.0',files:['SKILL.md'],dependencies:[]}];
if(body.action==='resource.obtain')return {state:'ok',acquired:[{id:item.id,version:'1.1.0'}]};
throw new Error('unexpected '+body.action);`)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await page.getByRole('button', { name: '获取', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
    await page.getByText('已应用 1 个目标待同步，Agent 在同步前继续使用当前版本').waitFor()
  } finally { await browser.close() }
})

caseTest('detail version history sorts by version number regardless of publication order', { category: 'unit', reason: 'A real browser drives the production market mount: the detail dialog must always list the highest version first even when lower versions were published later (stored order [1.0.1, 1.0.0]), so the order never flips with what was acquired or when.' }, async () => {
  const flipped = { ...fixtureItem, versions: [
    { version: '1.0.1', sha256: 'b'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z', note: '修订版', dependencyCount: 0 },
    { version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-02T00:00:00.000Z', note: '首版', dependencyCount: 0 },
  ] }
  const built = await compileMarketUi(`${identityAndCatalog}
if(body.action==='catalog.list')return [item];
if(body.action==='local.list')return {catalog:{resources:[fixtureLocalResource],applications:[],revision:null},acquired:[{publicationId:item.id,version:'1.0.0',localId:'local-1',acquiredAt:'2026-01-02T00:00:00.000Z'}]};
if(body.action==='resource.inspect')return [{resource:item,version:body.version,files:['SKILL.md'],dependencies:[]}];
throw new Error('unexpected '+body.action);`, flipped)
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'fixture-skill' }).waitFor()
    await page.getByRole('button', { name: '查看详情', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('历史版本').waitFor()
    const text = await dialog.innerText()
    const newer = text.indexOf('v1.0.1')
    const older = text.indexOf('v1.0.0')
    assert.ok(newer >= 0, '1.0.1 行存在')
    assert.ok(older > newer, '1.0.1 固定排在 1.0.0 之上，与发布先后无关')
    assert.equal(await dialog.getByRole('button', { name: '已获取', exact: true }).isDisabled(), true)
    assert.equal(await dialog.getByRole('button', { name: '获取', exact: true }).isEnabled(), true)
  } finally { await browser.close() }
})


caseTest('one acquisition keeps its entry identity through remote reads, downloads and releases', {category:'unit',reason:'The production client obtains actual package files while the current identity changes after the first read; every subsequent account call must retain the original subject and only one identity lookup is allowed.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'resource-bound-chain-'))
  try{
    const id=randomUUID(),bundle=skill('bound-chain','bound chain content'),pub=publication(id,'bound-chain',[{bundle,version:'1'}])
    const {service,callPlugin}=await obtainService(root,[pub],new Map([[`${id}@1`,bundle]]),new Set())
    const a={contractVersion:1,subject:'user-a',serviceBindingId:'sha256:'+'a'.repeat(64)}
    let lookups=0;const actions:string[]=[]
    const peer=async(plugin:string,input:any)=>{
      if(plugin==='account-access'&&input.action==='request-identity'){lookups++;return lookups===1?a:{...a,subject:'user-b'}}
      if(plugin==='account-access'&&['invoke-bound','content.transfer.download','content.release'].includes(input.action)){
        actions.push(input.action);assert.deepEqual(input.expectedIdentity,a)
        if(input.action==='invoke-bound'&&input.input.action==='acquisition.record')return {}
      }
      return callPlugin(plugin,input)
    }
    const result=await service.call({action:'resource.obtain',id,version:'1'},peer)
    assert.equal(result.state,'ok');assert.equal(lookups,1)
    assert.ok(actions.includes('content.transfer.download'));assert.ok(actions.includes('content.release'))
    assert.ok(actions.filter(action=>action==='invoke-bound').length>=2)
    let cleanupCalls=0
    const local=await service.call({action:'local.list'})
    const removed=await service.call({action:'local.remove',localId:local.acquired[0].localId,accountCleanup:{mode:'skip',reason:'开始时未登录'}},async()=>{cleanupCalls++;throw new Error('new account must not be adopted')})
    assert.equal(cleanupCalls,0)
    assert.equal(removed.resources.length,0)
    assert.match(removed.warnings.join(' '),/开始时未登录/)
  }finally{await rm(root,{recursive:true,force:true})}
})
