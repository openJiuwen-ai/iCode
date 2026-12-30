// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertLocatorDisabled, assertLocatorChecked } from '../../../../engineering/testing/browser.js'
import fs, { mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { inspectManagedSkillTarget, installManagedSkill, readManagedSkillLibraryManifest, readManagedSkillMarker } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import type { PublishedResource, ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { reviewSkillSource } from '@icode-teams/plugin-sdk/node/skill-source'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { confirmSkillWriters, declareConfigurationWriter, skillWriterCapability, withSkillCatalogCommit } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { storedSourceSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { discoveryRequests } from '../../../domain/agent-resources/src/client/discovery-requests.js'
import { discoveryClient } from '../../../domain/agent-resources/src/shared/discovery-commands.js'
import { sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { resourceIdentity, resolveUpdateSource, restoreContentTarget } from '../../../domain/agent-resources/src/client/resource-policy.js'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { skillFileOperations } from '../../../domain/agent-resources/src/client/skill-file-operations.js'
import type { ClientComponentsSnapshot } from '../../../../framework/shared/plugin-contracts/client-components.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createStreamingSecretScanner, scanTextForSecrets } from '../../../../framework/shared/security/secret-scanner.js'
import { checkSkillPathsV2, portableSkillPath, skillDirectoryPartV2, skillFilePartV2, skillPathV2 } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'
import { inspectSkillDocument, skillCredentialRisk, skillDocumentReferences } from '@icode-teams/plugin-sdk/node/skill-source'
import { digestSkillSource, inspectSkillSource, serializeSkillSourceManifest, verifySkillSource, type SkillSourceInput } from '@icode-teams/plugin-sdk/node/skill-source'

caseTest('本机字节、发布清单和服务端分块检查共用规则，跨块命中也仅返回风险类型', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, () => {
  const sample = '-----BEGIN ' + 'PRIVATE KEY-----'
  const text = '测'.repeat(21844) + sample
  const data = Buffer.from(text)
  const expected = { ruleId: 'private-key-pem', label: 'PEM 私钥头' }
  assert.deepEqual(scanTextForSecrets(text), expected)
  assert.deepEqual(skillCredentialRisk('SKILL.md', data), { ...expected, path: 'SKILL.md' })
  const stream = createStreamingSecretScanner()
  assert.equal(stream.push(data.subarray(0, 65536)), undefined)
  assert.deepEqual(stream.push(data.subarray(65536)), expected)
  assert.equal(skillCredentialRisk('SKILL.md', Buffer.from('普通说明，使用凭据引用')), undefined)
  assert.equal(skillCredentialRisk('SKILL.md', Buffer.alloc(0)), undefined)
})

const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'

async function prepareCatalog(base: string, input: SkillSourceInput) {
  const data = join(base, 'plugins', 'agent-resources', 'data'), manager = join(base, 'plugins', 'agent-management', 'data')
  await declareConfigurationWriter(data, 'agent-resources')
  await declareConfigurationWriter(manager, 'agent-management')
  const components: ClientComponentsSnapshot = { contractVersion: 1, ready: true, revision: 1,
    components: ['agent-management', 'agent-resources'].map(id => ({
      id, version: '2.0.0', type: 'feature', runtimeRevision: 1, active: true, capabilities: ['skill-source-v2', 'resource-library-v4'],
    })) }
  const host = { getSnapshot: () => structuredClone(components), subscribe: () => () => undefined }
  await writeFile(join(input.entryRoot, 'SKILL.md'), document())
  await writeFile(join(input.entryRoot, '操作 说明.md'), '请阅读正文')
  const store = configurationResourceStore(data)
  const file = join(data, 'configuration-resources.json')
  const check = await inspectSkillSource(input)
  const confirm = () => confirmSkillWriters(host, async () => skillWriterCapability())
  const add = (expected: string | null, active: () => void) => withSkillCatalogCommit(data, active, permit =>
    store.saveSkillSource(check, expected, permit, async () => { await verifySkillSource(input, check) }, { kind: 'add' }))
  return { data, manager, host, components, store, file, check, confirm, add }
}

for (const existing of [true, false]) caseTest('来源卡首次提交同一份总账完成格式切换，移除后保留格式 4，原库存在 ' + existing, { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, file, store, add, confirm, check } = await prepareCatalog(base, input)
    const original = '{ "version":3,"resources":[],"applications":[] }\n'
    if (existing) await writeFile(file, original)
    const before = await store.read()
    const current = await add(before.revision, await confirm())
    const resource = current.resources[0]!
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 4)
    const backups = join(data, 'upgrade-backups')
    if (existing) {
      const name = 'v3-' + createHash('sha256').update(original).digest('hex') + '.json'
      assert.deepEqual(await fs.readdir(backups), [name])
      assert.equal(await readFile(join(backups, name), 'utf8'), original)
    } else await assert.rejects(fs.stat(backups), { code: 'ENOENT' })
    assert.deepEqual((await storedSourceSkill(data, resource))?.snapshot, check.snapshot)
    assert.deepEqual(await configurationResourceStore(data).read(), current)
    await assert.rejects(add(current.revision, await confirm()), /已变化/)
    assert.equal((await fs.readdir(join(data, 'skill-manifests'))).length, 1)
    await localResourceLibrary(data).remove(resource.id)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 4)
    assert.deepEqual(await fs.readdir(join(data, 'skill-manifests')), [])
    assert.equal(await readFile(join(input.entryRoot, '操作 说明.md'), 'utf8'), '请阅读正文')
  })
})

for (const failure of ['peer', 'writer', 'source', 'backup', 'manifest', 'rename', 'reload'] as const) caseTest('首次来源卡提交中断保留原总账和原件 ' + failure, { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async t => {
  await fixture(async (base, input) => {
    const { data, file, manager, store, add, confirm, components, host } = await prepareCatalog(base, input)
    const original = JSON.stringify({ version: 3, resources: [], applications: [] })
    await writeFile(file, original)
    const before = await store.read(), active = await confirm()
    if (failure === 'peer') {
      await assert.rejects(confirmSkillWriters(host, async () => ({ catalog: 3, lifecycle: 3 })), /配套/)
      await assert.rejects(confirmSkillWriters(host, async () => ({ ...skillWriterCapability(), core: 'other' })), /配套/)
      components.components[0]!.active = false
    }
    if (failure === 'writer') await writeFile(join(manager, 'resource-writer.json'), JSON.stringify({ component: 'agent-management', catalog: 3, lifecycle: 3, core: skillWriterCapability().core }))
    if (failure === 'source') await writeFile(join(input.entryRoot, 'changed'), 'changed')
    if (failure === 'backup') {
      const folder = join(data, 'upgrade-backups')
      await mkdir(folder)
      await writeFile(join(folder, 'v3-' + createHash('sha256').update(original).digest('hex') + '.json'), original + ' ')
    }
    if (failure === 'rename' || failure === 'reload' || failure === 'manifest') {
      const rename = fs.rename
      t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
        if (failure === 'rename' && args[1] === file) throw new Error('中断总账替换')
        if (failure === 'reload' && String(args[1]).endsWith('.manifest.json')) components.components[0]!.runtimeRevision = 2
        if (failure === 'manifest' && String(args[1]).endsWith('.manifest.json')) {
          await rename(...args)
          throw new Error('中断清单回执')
        }
        return rename(...args)
      })
      syncBuiltinESMExports()
    }
    try { await assert.rejects(add(before.revision, active), /配套|已变化|目录不一致|备份与原始数据不符|中断总账替换|中断清单回执/) }
    finally { t.mock.restoreAll(); syncBuiltinESMExports() }
    assert.equal(await readFile(file, 'utf8'), original)
    assert.deepEqual(await store.read(), before)
    assert.deepEqual((await fs.readdir(data)).filter(name => name.includes('.part-')), [])
    if ((await fs.readdir(data)).includes('skill-manifests')) assert.deepEqual(await fs.readdir(join(data, 'skill-manifests')), [])
    assert.equal(await readFile(join(input.entryRoot, 'SKILL.md'), 'utf8'), document())
  })
})
const document = (body = '使用说明', fields = 'name: review\ndescription: 审查') => '---\n' + fields + '\n---\n' + body

caseTest('新版受管 Skill 获取、另存、发布和安装保留中文路径与点文件，混装不能切换旧总账', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, file, store, confirm, components } = await prepareCatalog(base, input)
    const previous = JSON.stringify({ version: 3, resources: [], applications: [] })
    await writeFile(file, previous)
    const content = document()
    const paths = ['SKILL.md', '参考 资料/使用 说明.txt', '.gitignore']
    const bundle: ResourcePackage = {
      definition: { category: 'skill', name: 'review', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content } },
      dependencies: [],
      files: paths.map((path, index) => {
        const bytes = Buffer.from(index === 0 ? content : '内容 ' + index)
        return { path, content: bytes.toString('base64'), sha256: createHash('sha256').update(bytes).digest('hex') }
      }),
    }
    const raw = JSON.stringify(bundle), createdAt = new Date().toISOString()
    const publication: PublishedResource = {
      id: randomUUID(), owner: { kind: 'personal', subject: randomUUID() }, visibility: { kind: 'public' },
      name: 'review', category: 'skill', toolType: null, status: 'published', createdAt,
      versions: [{ version: '1', bytes: Buffer.byteLength(raw), sha256: createHash('sha256').update(raw).digest('hex'), skillPathVersion: 2, credentialRefs: [], createdAt }],
    }
    const library = localResourceLibrary(data, confirm)
    const peer = components.components[0], capabilities = peer.capabilities
    peer.capabilities = ['resource-library-v3']
    await assert.rejects(library.obtain(publication, bundle, '1'), /配套升级/)
    assert.equal(await readFile(file, 'utf8'), previous)
    peer.capabilities = capabilities
    const result = await library.obtain(publication, bundle, '1')
    const card = (await store.read()).resources[0]
    assert.equal(card.id, result.localId)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 4)
    if (card.payload.kind !== 'skill') throw new Error('应取得 Skill 卡片')
    const { directory } = card.payload
    const manifest = await readManagedSkillLibraryManifest(directory)
    assert.equal(manifest.schemaVersion, 2)
    assert.deepEqual(manifest.files.map(item => item.path), [paths[2], paths[0], paths[1]])
    const packaged = await preparePackage(card, data)
    assert.deepEqual(packaged.files, [bundle.files[2], bundle.files[0], bundle.files[1]])
    const copy = await library.copy(card.id, 'review-copy')
    if (copy.resource.payload.kind !== 'skill') throw new Error('应取得独立副本')
    const root = join(base, 'home', '.agents')
    await mkdir(root, { recursive: true })
    await installManagedSkill(data, directory, root, card.name, card.id)
    const installation = join(root, 'skills', card.name)
    assert.equal((await readManagedSkillMarker(installation))?.schemaVersion, 2)
    assert.equal((await inspectManagedSkillTarget(root, card.name, card.id)).status, 'owned')
    for (const folder of [directory, copy.resource.payload.directory, installation]) {
      assert.equal(await readFile(join(folder, paths[1]), 'utf8'), '内容 1')
      assert.equal(await readFile(join(folder, paths[2]), 'utf8'), '内容 2')
    }
    await writeFile(join(installation, paths[1]), '本机更改')
    assert.equal((await inspectManagedSkillTarget(root, card.name, card.id)).status, 'local-modified')
    assert.equal(await readFile(join(directory, paths[1]), 'utf8'), '内容 1')
  })
})

caseTest('另存仅复制复核文件，不能跨账号、跨用途或重放；来源清单和附件链接保持原样', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const refs = join(base, 'external')
    await mkdir(refs)
    await writeFile(join(refs, 'public.txt'), '公开')
    const keyFile = join(refs, 'local.txt')
    const secret = 'sk-proj-' + 'a'.repeat(24)
    await writeFile(keyFile, 'token=' + secret)
    const link = join(input.entryRoot, 'references')
    await symlink(refs, link, directoryLink)
    const { data, store, confirm, add } = await prepareCatalog(base, input)
    const before = await add(null, await confirm())
    const card = before.resources[0]
    const library = localResourceLibrary(data, confirm), ops = skillFileOperations(data, library)
    const manifest = (await storedSourceSkill(data, card))!.manifest
    const original = await readFile(manifest)
    try {
      const view = await ops.open('user', card.id, card.revision, { kind: 'copy' })
      const { operationId } = view
      assert.deepEqual(view.selected, ['SKILL.md', '操作 说明.md'])
      assert.ok(view.model.choices.some(item => item.path === 'references/public.txt' && item.external))
      const paths = ['SKILL.md', 'references/local.txt']
      const review = { action: 'local.skill-files.review' as const, operationId, paths }
      await assert.rejects(ops.handle('other', review), /失效/)
      await assert.rejects(ops.handle('user', { ...review, paths: ['SKILL.md', '../outside'] }), /清单/)
      const first = await ops.handle('user', review)
      if (!first || !('key' in first)) throw new Error('应返回复核结果')
      assert.equal(JSON.stringify(first).includes(secret), false)
      assert.equal(first.risks[0]?.path, paths[1])
      const choice = { operationId, paths, key: first.key }
      const submit = (selection: typeof choice) => ops.copy('user', card.id, 'new-copy', selection, async () => {})
      await assert.rejects(ops.capture('user', card.id, choice, 'other-target'), /失效/)
      await assert.rejects(submit(choice), /确认/)
      assert.deepEqual(await store.read(), before)
      const safePaths = ['SKILL.md', 'references/public.txt']
      const second = await ops.handle('user', { ...review, paths: safePaths })
      if (!second || !('key' in second)) throw new Error('应返回复核结果')
      await assert.rejects(submit(choice), /核对/)
      const accepted = { operationId, paths: safePaths, key: second.key }
      const saved = await submit(accepted)
      if (saved.resource.payload.kind !== 'skill') throw new Error('应取得独立副本')
      const copy = saved.resource.payload.directory
      assert.equal(await readFile(join(copy, 'references', 'public.txt'), 'utf8'), '公开')
      assert.equal((await fs.lstat(join(copy, 'references'))).isSymbolicLink(), false)
      assert.deepEqual(await fs.readdir(join(copy, 'references')), ['public.txt'])
      assert.equal((await fs.readdir(copy)).includes('操作 说明.md'), false)
      assert.match(await readFile(join(copy, 'SKILL.md'), 'utf8'), /name: new-copy/)
      assert.deepEqual((await store.read()).resources[0], card)
      assert.deepEqual(await readFile(manifest), original)
      assert.equal((await fs.lstat(link)).isSymbolicLink(), true)
      await assert.rejects(submit(accepted), /失效/)
      const copyView = await ops.open('user', saved.resource.id, saved.resource.revision, { kind: 'copy' })
      assert.deepEqual(copyView.selected, safePaths)
      ops.restrictTo('other')
      await assert.rejects(ops.handle('user', { ...review, operationId: copyView.operationId }), /失效/)
    } finally { ops.restrictTo('') }
  })
})

caseTest('另存对话框自动加载链接目录，取消和按选集保存分别使用真实资源服务', {
  category: 'unit', reason: '浏览器连接隔离目录中的资源插件，核对主文件、外部附件、取消、风险确认和实际落盘内容。'
}, async () => {
  const { build } = await import('esbuild')
  const { launchResourceUiBrowser, resourceUiStateFixture } = await import('./application-ui-fixtures.js')
  const { uiCss } = await import('../../../../framework/client/gateway/src/server.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  const bundle = await build({ stdin: { contents: `
    import { mountResourcePage } from './business/domain/agent-resources/src/client/ui/index.ts'
    import { discoveryClient } from './business/domain/agent-resources/src/shared/discovery-commands.ts'
    ${resourceUiStateFixture}
    resourceIdentitySnapshot.value.identity = null
    mountResourcePage(document.querySelector('main'), { state: resourceState, contributionId: 'agent-resource-local',
      signal: resourceStateLifetime.signal, observation: { tracedJson: async (_, url, init) => ({
        response: new Response(), value: { result: await window.resourceCommand(JSON.parse(init.body)) },
      }) } }, discoveryClient)
  `, resolveDir: process.cwd() }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  await fixture(async (base, input) => {
    const refs = join(base, 'refs')
    await mkdir(refs)
    await writeFile(join(refs, 'doc.txt'), '文档内容')
    await writeFile(join(refs, 'private.txt'), 'token=sk-proj-' + 'x'.repeat(24))
    await symlink(refs, join(input.entryRoot, 'references'), directoryLink)
    const { data, store, host, confirm, add } = await prepareCatalog(base, input)
    const before = await add(null, await confirm())
    const ctx = observedTestContext('skill-copy-fixture').context
    const browser = await launchResourceUiBrowser()
    try {
      await agentResources(ctx, { dataDir: data, lifecycle: 'installation-validation', components: host,
        dependencies: { call: async () => skillWriterCapability() } })
      const service = ctx.get('agent-resources') as { call(command: unknown, peer: (id: string, input: any) => Promise<unknown>): Promise<unknown> }
      const page = await browser.newPage({ viewport: { width: 560, height: 720 } })
      page.setDefaultTimeout(10000)
      const calls: string[] = [], errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.exposeFunction('resourceCommand', async (command: { action: string }) => {
        calls.push(command.action)
        return service.call(command, async (id, request) => {
          if (id === 'account-access' && request.action === 'status') return { account: null }
          throw new Error('意外的组件调用 ' + id + ' ' + request.action)
        })
      })
      await page.setContent('<style>' + uiCss + '</style><main></main>')
      await page.addScriptTag({ content: bundle.outputFiles[0].text })
      const open = page.getByRole('button', { name: '另存本地副本', exact: true }).first()
      await open.click()
      const dialog = page.getByRole('dialog')
      const file = (path: string) => dialog.getByRole('checkbox', { name: path, exact: true })
      await file('references/doc.txt').waitFor()
      await assertLocatorDisabled(file('SKILL.md'), true)
      await assertLocatorChecked(file('SKILL.md'), true)
      await assertLocatorChecked(file('操作 说明.md'), true)
      await assertLocatorChecked(file('references/doc.txt'), false)
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(await store.read(), before)
      await open.click()
      await file('references/private.txt').check()
      await dialog.getByText('仍然另存到本机').waitFor()
      const submit = dialog.getByRole('button', { name: '确定', exact: true })
      await assertLocatorDisabled(submit, true)
      await file('references/private.txt').uncheck()
      await file('references/doc.txt').check()
      await file('操作 说明.md').uncheck()
      await dialog.getByRole('button', { name: '预览 references/doc.txt', exact: true }).click()
      await dialog.getByText('文档内容', { exact: true }).waitFor()
      assert.equal(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), true)
      await submit.click()
      await page.getByText('review-local', { exact: true }).first().waitFor()
      const copy = (await store.read()).resources.at(-1)!
      assert.equal(copy.name, 'review-local')
      if (copy.payload.kind !== 'skill') throw new Error('应创建 Skill')
      assert.deepEqual(await fs.readdir(join(copy.payload.directory, 'references')), ['doc.txt'])
      assert.ok(calls.includes('local.skill-files.cancel'))
      assert.equal(calls.filter(action => action === 'local.copy').length, 1)
      assert.deepEqual(errors, [])
    } finally { await browser.close(); await ctx.fiber.dispose() }
  })
})

async function changeWhileWaitingForCatalog<T>(data: string, manager: string, submit: () => Promise<T>, change: () => void) {
  const { acquireFileLock, fileLockHeld } = await import('../../../../framework/shared/file-lock/file-lock.js')
  const { waitFor } = await import('../../../../engineering/testing/async.js')
  const lock = 'configuration-resources.lock'
  await rm(join(manager, lock), { force: true })
  const unlock = await acquireFileLock(join(data, lock))
  const pending = Promise.resolve().then(submit).then(value => ({ value }), error => ({ error }))
  try {
    await waitFor(() => fs.readdir(manager), files => files.includes(lock), '等待写入请求在持有迁移锁时创建管理端锁文件', 4000)
    await waitFor(() => fileLockHeld(join(data, 'migration.lock')), held => !held, '确认已因争锁释放前置锁', 3000)
    change()
  } finally {
    await unlock()
    await pending
  }
  const result = await pending
  if ('error' in result) throw result.error
  return result.value
}

for (const action of ['add', 'update']) caseTest('争锁后重新核实身份，切换账号不提交来源卡 ' + action, {
  category: 'unit', reason: '挂起真实资源锁并切换账号，核对原始总账、清单与原件。'
}, async () => {
  await fixture(async (base, input) => {
    const { data, manager, api, find, store, state } = await prepareDiscovery(base, input)
    const candidate = await find()
    let submit: () => Promise<unknown> = () => api.add(candidate)
    if (action === 'update') {
      await api.add(candidate)
      const card = (await store.read()).resources[0]
      await writeFile(join(input.entryRoot, 'after.md'), '本机修改')
      const change = await api.reviewSource(card.id, card.revision, false)
      if (change.state !== 'review') throw new Error('预期有待确认的改动')
      submit = () => api.confirmSource(change.operationId)
    }
    const before = await store.read()
    await assert.rejects(changeWhileWaitingForCatalog(data, manager, submit, () => { state.signedIn = true }), /账号或服务|核对已失效|范围/)
    assert.deepEqual(await store.read(), before)
    assert.equal(await readFile(join(input.entryRoot, 'SKILL.md'), 'utf8'), document())
  })
})

caseTest('项目解绑发生在等待写锁期间也不得添加项目来源卡', {
  category: 'unit', reason: '以独立项目绑定与本地目录模拟提交争锁时的成员权限变动。'
}, async () => {
  await fixture(async (base, input) => {
    const { data, manager, api, find, store, state } = await prepareDiscovery(base, input, true)
    const options = await api.settings()
    const project = options.locations.find(location => location.kind === 'project')!
    await api.save({ revision: options.revision, priorSelected: options.selected, selected: [project.id], custom: [] })
    const candidate = await find()
    const before = await store.read()
    const result = await changeWhileWaitingForCatalog(data, manager, () => api.add(candidate), () => { state.revoked = true })
    if (result.state !== 'failed') throw new Error('项目已解绑，不得继续添加')
    assert.equal(result.withdrawn, true)
    assert.deepEqual(await store.read(), before)
    assert.equal(await readFile(join(input.entryRoot, 'SKILL.md'), 'utf8'), document())
  })
})

async function prepareDiscovery(base: string, input: SkillSourceInput, project = false) {
  const { data, manager, host, components, store, file } = await prepareCatalog(base, input)
  const agentsRoot = join(base, '.agents'), skills = join(agentsRoot, 'skills')
  await mkdir(skills, { recursive: true })
  await symlink(input.entryRoot, join(skills, 'alias'), directoryLink)
  const dispatch = discoveryRequests({ dataDir: data, components: host }, agentsRoot)
  const state = { page: 'a'.repeat(32), signedIn: project, revoked: false, peerChecks: 0, unexpected: [] as string[], beforeReply: async () => {} }
  const identity = { contractVersion: 1, subject: 'other', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const work = join(base, 'work')
  if (project) {
    const directory = join(work, '.agents', 'skills')
    await mkdir(directory, { recursive: true })
    await symlink(input.entryRoot, join(directory, 'alias'), directoryLink)
  }
  const api = discoveryClient(async <T>(command: object) => {
    let live = true
    try {
      return await dispatch({ ...command, discoveryIdentity: project ? identity : null, discoveryPage: state.page }, async (id, request) => {
        if (!live) throw new Error('复用了过期请求')
        const action = (request as { action: string }).action
        if (id === 'account-access' && action === 'status') return { account: state.signedIn ? { userId: 'other' } : null }
        if (id === 'account-access' && action === 'request-identity') return identity
        if (project && id === 'project-management' && action === 'binding.member-list') return {
          ...identity, bindings: state.revoked ? [] : [{
            projectId: 'p', projectName: '项目', bindingId: 'b', lifecycleId: 'first', root: work, revision: 1, valid: true,
          }],
        }
        if (id === 'agent-management' && action === 'skill.discovery.locations') return { users: [], projects: [], failures: [] }
        if (id === 'agent-management' && action === 'resource.skill.capability') {
          state.peerChecks++
          await state.beforeReply()
          return skillWriterCapability()
        }
        state.unexpected.push(id + '/' + action)
        throw new Error('发现时不允许此调用')
      }) as T
    } finally { live = false }
  })
  async function find() {
    const { planId, selected, revision } = await api.plan(true)
    const locationId = selected[0]
    const { directories } = await api.scan(planId, locationId)
    const hit = directories[0].hits.find(item => item.name === 'alias')!
    return { planId, locationId, revision, candidateId: hit.candidateId }
  }
  return { store, data, manager, file, api, find, state, components, skills, agentsRoot }
}

caseTest('展开简介只核对候选主文件，不读取附件、不注册卡片，拒绝其他页面和敏感描述', {
  category: 'unit', reason: '使用临时目录和真实发现入口验证按需读取、链接、原件变化与展示范围。',
}, async () => {
  await fixture(async (base, input) => {
    const { state, api, find, store } = await prepareDiscovery(base, input)
    const path = join(input.entryRoot, 'SKILL.md')
    const before = await store.read()
    await writeFile(path, '无效正文')
    const candidate = await find()
    await assert.rejects(api.describe(candidate), /YAML/)
    await writeFile(path, '---\nname: different\ndescription: 目录中的简介\n---\n')
    assert.equal(await api.describe(candidate), '目录中的简介')
    await writeFile(path, '---\nname: different\n---\n')
    assert.equal(await api.describe(candidate), null)
    await writeFile(path, '---\ndescription: "-----BEGIN ' + 'PRIVATE KEY-----"\n---\n')
    await assert.rejects(api.describe(candidate), /已隐藏/)
    state.page = 'b'.repeat(32)
    await assert.rejects(api.describe(candidate), /范围/)
    assert.deepEqual(await store.read(), before)
    assert.equal(state.peerChecks, 0)
  })
})

caseTest('发现与添加分开，风险仅本机确认、不可跨窗口、不可复用，整目录链接按真实目录保存', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, file, state, api, find, store } = await prepareDiscovery(base, input)
    const path = join(input.entryRoot, 'SKILL.md')
    await writeFile(path, '无效正文')
    const first = await find()
    state.page = 'b'.repeat(32)
    const other = await find()
    state.page = 'a'.repeat(32)
    const risk = '-----BEGIN ' + 'PRIVATE KEY-----'
    await writeFile(path, document(risk))
    const warning = await api.add(first)
    if (warning.state !== 'confirmation') throw new Error('应当先请求确认')
    assert.deepEqual(warning.risks, ['SKILL.md · PEM 私钥头'])
    assert.equal(JSON.stringify(warning).includes(risk), false)
    assert.equal(state.peerChecks, 0)
    await assert.rejects(readFile(file), { code: 'ENOENT' })
    state.page = 'b'.repeat(32)
    await assert.rejects(api.add(other, warning.confirmationId), /失效/)
    state.page = 'a'.repeat(32)
    await writeFile(path, document(risk + ' 已修改'))
    await assert.rejects(api.add(first, warning.confirmationId), /已变化/)
    await assert.rejects(api.add(first, warning.confirmationId), /失效/)
    const next = await api.add(first)
    if (next.state !== 'confirmation') throw new Error('应当重新确认')
    state.signedIn = true
    await assert.rejects(api.add(first, next.confirmationId), /账号或服务/)
    state.signedIn = false
    await assert.rejects(api.add(first, next.confirmationId), /变化/)
    const refreshed = await find()
    const fresh = await api.add(refreshed)
    if (fresh.state !== 'confirmation') throw new Error('应当重新确认')
    await api.cancel(refreshed.planId)
    const result = await api.add(await find(), fresh.confirmationId)
    if (result.state !== 'added') throw new Error('来源卡未添加')
    const saved = await store.read(), card = saved.resources[0]
    const source = await storedSourceSkill(data, card)
    assert.equal(card.id, result.cardId)
    assert.deepEqual(source?.snapshot?.origin, { kind: 'shared' })
    assert.equal(source?.snapshot?.realRoot, input.entryRoot)
    assert.equal(source?.snapshot?.rootLinks.length, 1)
    assert.deepEqual(saved.applications, [])
    assert.equal((await readFile(source!.manifest, 'utf8')).includes(risk), false)
    assert.equal((await readFile(file, 'utf8')).includes(risk), false)
    assert.equal(await readFile(path, 'utf8'), document(risk + ' 已修改'))
    await assert.rejects(readFile(join(data, 'copies')), { code: 'ENOENT' })
    await writeFile(path, '已变化')
    state.page = 'b'.repeat(32)
    assert.deepEqual(await api.add(await find()), { state: 'existing', cardId: card.id })
    assert.deepEqual(state.unexpected, [])
  })
})

caseTest('同根并发添加只生成一张来源卡，旧写端、确认期间发生变化的文件和受管附件均不提交', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, state, api, find, store, components } = await prepareDiscovery(base, input)
    const first = await find(), second = await find()
    const peer = components.components[0], caps = peer.capabilities
    peer.capabilities = ['resource-library-v3']
    await assert.rejects(api.add(first), /配套/)
    peer.capabilities = caps
    state.beforeReply = () => writeFile(join(input.entryRoot, 'SKILL.md'), document('正在修改'))
    await assert.rejects(api.add(first), /已变化/)
    state.beforeReply = async () => {}
    const managed = join(data, 'copies', 'review')
    await mkdir(managed, { recursive: true })
    const link = join(input.entryRoot, 'references')
    await symlink(managed, link, directoryLink)
    await assert.rejects(api.add(first), /受管/)
    await unlink(link)
    const privateDirectory = join(data, 'settings')
    await mkdir(privateDirectory)
    await symlink(privateDirectory, link, directoryLink)
    await assert.rejects(api.add(first), /受管/)
    await unlink(link)
    assert.equal((await store.read()).resources.length, 0)
    const results = await Promise.all([api.add(first), api.add(second)])
    assert.deepEqual(results.map(row => row.state).sort(), ['added', 'existing'])
    assert.equal((await store.read()).resources.length, 1)
    assert.deepEqual(state.unexpected, [])
  })
})

caseTest('不同真实根并发添加，同名来源各自进入总账且保留来源标记', {
  category: 'unit', reason: '两个候选来自相同的查找计划，验证锁内基于最新总账合并独立新增。'
}, async () => {
  await fixture(async (base, input) => {
    const { api, store, skills } = await prepareDiscovery(base, input)
    const second = join(base, 'another', 'review')
    await mkdir(second, { recursive: true })
    await writeFile(join(second, 'SKILL.md'), document())
    await symlink(second, join(skills, 'another'), directoryLink)
    const { planId, selected, revision } = await api.plan(true)
    const locationId = selected[0]
    const result = await api.scan(planId, locationId)
    const additions = await Promise.all(result.directories[0].hits.map(({ candidateId }) =>
      api.add({ planId, revision, locationId, candidateId })))
    assert.deepEqual(additions.map(row => row.state), ['added', 'added'])
    const saved = await store.read()
    assert.deepEqual(saved.resources.map(card => card.name), ['review', 'review'])
    assert.deepEqual(saved.sourceSkillIds, saved.resources.map(card => card.id))
  })
})

caseTest('安装目录须匹配当前应用记录和标记，删除标记不能将安装变为来源卡', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { api, find, store, skills, agentsRoot } = await prepareDiscovery(base, input)
    const other = join(skills, 'review')
    await mkdir(other)
    await writeFile(join(other, 'SKILL.md'), document())
    const alias = await find()
    const hit = (await api.scan(alias.planId, alias.locationId)).directories[0].hits.find(row => row.name === 'review')!
    const reference = { ...alias, candidateId: hit.candidateId }
    const marker = join(other, '.teams-resource.json')
    await writeFile(marker, '无效标记')
    await assert.rejects(api.add(reference), /受管/)
    await api.add(alias)
    const catalog = await store.read(), card = catalog.resources[0]
    await store.bindSharedSkill({ category: 'skill', target: USER_SHARED_SKILLS_TARGET, nativeId: sharedSkillAddress(agentsRoot, 'review'), appliedRevision: card.revision, resourceId: card.id }, catalog.revision!)
    await unlink(marker)
    await assert.rejects(api.add(reference), /归属/)
    await writeFile(marker, JSON.stringify({ schemaVersion: 1, name: 'review', resourceId: card.id, digest: 'a'.repeat(64) }))
    assert.deepEqual(await api.add(reference), { state: 'existing', cardId: card.id })
    assert.equal((await store.read()).resources.length, 1)
  })
})

caseTest('来源卡已发布也不提供线上覆盖或应用，单张清单损坏不影响其余卡片', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, api, find, store, skills } = await prepareDiscovery(base, input)
    const copy = join(skills, 'review')
    await mkdir(copy)
    await writeFile(join(copy, 'SKILL.md'), document())
    const first = await find()
    const other = (await api.scan(first.planId, first.locationId)).directories[0].hits.find(hit => hit.name === 'review')!
    await api.add(first)
    await api.add({ ...first, candidateId: other.candidateId })
    const local = localResourceLibrary(data)
    const [card, second] = (await store.read()).resources
    const id = card.id
    const source = resourceIdentity(await local.readInventory(), id)
    await local.recordPublished({ localId: id, version: '1.0.0', publicationId: '041b3496-4321-4814-9187-1cd82c533879' }, {
      resourceRevision: card.revision, sourceKey: source.key, packageSha256: 'a'.repeat(64),
    })
    const inventory = await local.list()
    assert.equal(inventory.cards[id].publication?.version, '1.0.0')
    assert.equal(inventory.cards[id].source, 'collected')
    assert.deepEqual(inventory.catalog.sourceSkillIds, [id, second.id])
    assert.equal('sourceSkillIds' in JSON.parse(await readFile(join(data, 'configuration-resources.json'), 'utf8')), false)
    assert.equal(inventory.cards[id].skillSource?.origin.kind, 'shared')
    assert.equal(inventory.cards[id].actions.apply.visible, false)
    assert.equal(inventory.cards[id].actions.checkUpdate.visible, false)
    assert.equal(inventory.cards[id].recovery, undefined)
    assert.equal(restoreContentTarget(inventory, id), undefined)
    assert.equal(resolveUpdateSource(inventory, id).state, 'unsupported')
    const removal = await local.removalPlan(id)
    assert.equal(removal.operation, 'unshare')
    assert.equal(removal.accountRecord, undefined)
    const sourceManifest = (await storedSourceSkill(data, card))!.manifest
    await writeFile(sourceManifest, '{}')
    const damaged = await local.list()
    assert.match(damaged.cards[id].sourceError!, /清单/)
    assert.equal(damaged.cards[id].actions.publish.enabled, false)
    assert.equal(damaged.cards[second.id].actions.publish.enabled, true)
    assert.equal(damaged.cards[second.id].skillSource?.realRoot, copy)
    await assert.rejects(local.removalPlan(id))
    assert.equal(await readFile(join(input.entryRoot, 'SKILL.md'), 'utf8'), document())
  })
})

caseTest('明确更新只替换同一卡片的清单，核对后变化不写入，保留原件、首次来源与发布关联', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, host, store, add, confirm } = await prepareCatalog(base, input)
    const before = await add(null, await confirm()), card = before.resources[0], id = card.id
    const original = (await storedSourceSkill(data, card))!.manifest
    const local = localResourceLibrary(data)
    const source = resourceIdentity(await local.readInventory(), id)
    const publicationId = '041b3496-4321-4814-9187-1cd82c533879'
    await local.recordPublished({ localId: id, version: '1.0.0', publicationId }, { resourceRevision: card.revision, sourceKey: source.key, packageSha256: 'a'.repeat(64) })
    const primary = join(input.entryRoot, 'SKILL.md'), extra = join(input.entryRoot, '新 文件.md')
    await writeFile(primary, document('有变更的正文'))
    await unlink(join(input.entryRoot, '操作 说明.md'))
    await writeFile(extra, '初稿')
    const review = () => reviewSkillSource(data, join(base, '.agents'), before, card)
    const draft = await review()
    if (draft.state !== 'ready') throw new Error('应返回变更预览')
    assert.deepEqual(draft.review.changes, [
      { path: 'SKILL.md', kind: 'modified' }, { path: '操作 说明.md', kind: 'removed' }, { path: '新 文件.md', kind: 'added' },
    ])
    await writeFile(extra, '终稿')
    await assert.rejects(draft.commit(host, async () => skillWriterCapability(), async () => {}, () => {}), /变化/)
    assert.deepEqual(await store.read(), before)
    assert.equal((await storedSourceSkill(data, card))!.manifest, original)
    const ready = await review()
    if (ready.state !== 'ready') throw new Error('应重新核对变更')
    const updated = await ready.commit(host, async () => skillWriterCapability(), async () => {}, () => {})
    assert.equal(updated.resource.id, id)
    assert.notEqual(updated.resource.revision, card.revision)
    assert.deepEqual((await storedSourceSkill(data, updated.resource))!.snapshot?.origin, input.origin)
    assert.equal((await local.published())[0].publicationId, publicationId)
    assert.equal((await local.published())[0].localRevision, card.revision)
    await assert.rejects(readFile(original), { code: 'ENOENT' })
    assert.equal(await readFile(extra, 'utf8'), '终稿')
    assert.equal((await store.read()).resources.length, 1)
  })
})

caseTest('重新指定只允许原目录丢失或改指，原目录恢复及目标已占用均不能覆盖，成功后去重跟随新目录', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, host, store, add, confirm } = await prepareCatalog(base, input)
    const old = await add(null, await confirm()), card = old.resources[0]
    const agents = join(base, '.agents'), target = join(base, 'new', 'review'), moved = join(base, 'previous')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), document())
    const review = () => reviewSkillSource(data, agents, old, card, target)
    await assert.rejects(review(), /仍可用/)
    await fs.rename(input.entryRoot, moved)
    const missing = await reviewSkillSource(data, agents, old, card)
    assert.equal(missing.state, 'unavailable')
    const draft = await review()
    if (draft.state !== 'ready') throw new Error('应允许选择新位置')
    await fs.rename(moved, input.entryRoot)
    await assert.rejects(draft.commit(host, async () => skillWriterCapability(), async () => {}, () => {}), /仍可用/)
    assert.deepEqual(await store.read(), old)
    await fs.rename(input.entryRoot, moved)
    await symlink(target, input.entryRoot, directoryLink)
    const redirected = await reviewSkillSource(data, agents, old, card)
    if (redirected.state !== 'unavailable') throw new Error('不能跟随改指的入口')
    assert.equal(redirected.position.state, 'redirected')
    const choice = await review()
    if (choice.state !== 'ready') throw new Error('应提供重新指定确认')
    const { resource } = await choice.commit(host, async () => skillWriterCapability(), async () => {}, () => {})
    assert.equal(resource.id, card.id)
    const snapshot = (await storedSourceSkill(data, resource))!.snapshot!
    assert.equal(snapshot.entryRoot, target)
    assert.equal(snapshot.realRoot, target)
    assert.equal(snapshot.origin.kind, 'custom')
    assert.equal(await realpath(input.entryRoot), target)
    assert.equal(await readFile(join(moved, 'SKILL.md'), 'utf8'), document())
    await unlink(input.entryRoot)
    await fs.rename(moved, input.entryRoot)
    const latest = await store.read()
    const again = await add(latest.revision, await confirm())
    await fs.rename(target, moved)
    await unlink(join(input.entryRoot, 'SKILL.md'))
    const conflict = await reviewSkillSource(data, agents, again, resource, input.entryRoot)
    assert.deepEqual(conflict, { state: 'existing', cardId: again.resources[1].id })
    assert.deepEqual(await store.read(), again)
  })
})

caseTest('卡片核对指令绑定页面和身份，取消、过期确认与重复提交不产生额外写入', { category: 'unit', reason: '使用真实目录、总账和独立清单验证首次不兼容提交的原子性及中断恢复' }, async () => {
  await fixture(async (base, input) => {
    const { data, api, state, find, store } = await prepareDiscovery(base, input)
    const candidate = await find()
    await api.add(candidate)
    const original = await store.read(), card = original.resources[0]
    const review = () => api.reviewSource(card.id, card.revision, false)
    assert.deepEqual(await review(), { state: 'unchanged' })
    await writeFile(join(input.entryRoot, '附件.md'), '-----BEGIN ' + 'PRIVATE KEY-----')
    const pending = await review()
    if (pending.state !== 'review') throw new Error('应核对变化')
    assert.equal(pending.risks[0].path, '附件.md')
    assert.deepEqual(pending.changes, [{ path: '附件.md', kind: 'added' }])
    state.page = 'b'.repeat(32)
    await assert.rejects(api.confirmSource(pending.operationId), /核对已失效/)
    state.page = 'a'.repeat(32)
    await api.cancelSource(pending.operationId)
    await assert.rejects(api.confirmSource(pending.operationId), /核对已失效/)
    const interrupted = await review()
    if (interrupted.state !== 'review') throw new Error('应核对变化')
    state.signedIn = true
    await assert.rejects(api.confirmSource(interrupted.operationId), /账号或服务/)
    state.signedIn = false
    await assert.rejects(api.confirmSource(interrupted.operationId), /核对已失效/)
    assert.deepEqual(await store.read(), original)
    const latest = await review()
    if (latest.state !== 'review') throw new Error('应核对变化')
    const result = await api.confirmSource(latest.operationId)
    assert.equal(result.localId, card.id)
    assert.notEqual(result.revision, card.revision)
    await assert.rejects(api.confirmSource(latest.operationId), /核对已失效/)
    assert.deepEqual(await api.reviewSource(card.id, result.revision, false), { state: 'unchanged' })
    await fs.rename(input.entryRoot, join(base, 'moved'))
    const unavailable = await api.reviewSource(card.id, result.revision, false)
    assert.equal(unavailable.state, 'unavailable')
    const affected = (await localResourceLibrary(data).list()).cards[card.id]
    assert.equal(affected.sourceUnavailable, 'missing')
    assert.equal(affected.actions.copy.enabled, false)
    assert.equal(affected.actions.remove.enabled, true)
    assert.deepEqual(state.unexpected, [])
  })
})

async function fixture(run: (base: string, input: SkillSourceInput) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'skill-source-')))
  try {
    const entryRoot = join(base, 'review')
    await mkdir(entryRoot)
    await run(base, { entryRoot, origin: { kind: 'custom' }, assertAllowed: async location => {
      assert.ok(location.realPath.startsWith(base))
    } })
  } finally { await rm(base, { recursive: true, force: true }) }
}

caseTest('新版 Skill 路径分开核对文件、目录和冲突，旧路径语义不变', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, () => {
  for (const path of ['参考 资料/使用 说明.md', 'assets/发票模板.xlsx', '.env', '.env.local', 'docs/.gitignore']) {
    assert.equal(skillPathV2(path), true, path)
    assert.equal(portableSkillPath(path), false, path)
  }
  for (const path of ['.dir/file', '../escape', 'docs//test', 'x/./doc', '/abs', 'bad\\name', 'bad:name', 'bad\tname',
    ' space', 'space ', 'x.', '-a', '.', '..', 'x/'.concat('a'.repeat(129)), 'CON.txt', 'aux .txt', 'com1.md', 'LpT0',
    '.teams-resource.json', 'docs/.TEAMS-BUILTIN-SKILL.JSON', '.teams-skill-review.lock', '.teams-shared-skill-operation.lock']) {
    assert.equal(skillPathV2(path), false, path)
  }
  assert.equal(skillDirectoryPartV2('.env'), false)
  assert.equal(skillFilePartV2('中'.repeat(128)), true)
  assert.equal(skillFilePartV2('.' + 'a'.repeat(128)), false)
  assert.equal(portableSkillPath('docs/test.md'), true)
  for (const paths of [['A','a'], ['docs','docs/x'], ['docs/x','DOCS'], ['docs/x','Docs/y']]) assert.throws(() => checkSkillPathsV2(paths), /冲突/)
  checkSkillPathsV2(['docs/x','docs/y'])
})

caseTest('主文件校验区分长度边界、类型和缺失正文，解析失败不回显正文', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, () => {
  const name = 'a'.repeat(64)
  const fields = 'name: ' + name + '\ndescription: "' + '好'.repeat(1024) + '"\ncompatibility: "' + '文'.repeat(500) + '"'
  const check = (fields: string, body = 'ok') => inspectSkillDocument(Buffer.from(document(body, fields)), name)
  assert.equal(check(fields + '\nmetadata: {author: "a"}\nextension: [1, 2]').name, name)
  assert.throws(() => check(fields, ' \n '), /缺少正文/)
  assert.throws(() => check(fields + '\nmetadata: {author: 12}'), /metadata/)
  assert.throws(() => check(fields.replace(name, 'a'.repeat(65))), /name/)
  assert.throws(() => check(fields.replace('好', '好好')), /description/)
  assert.throws(() => check(fields.replace('文', '文文')), /compatibility/)
  assert.throws(() => check('name: bad--name\ndescription: " "\nmetadata: []\ncompatibility: 123', ''), /name[\s\S]+description[\s\S]+compatibility[\s\S]+metadata[\s\S]+正文/)
  assert.throws(() => check('name: other\ndescription: hi'), /所在文件夹/)
  assert.throws(() => check('name: [UNKNOWN_SECRET'), error => !String(error).includes('UNKNOWN_SECRET'))
  assert.throws(() => inspectSkillDocument(Buffer.alloc(262145), name), /256 KiB/)
  assert.throws(() => inspectSkillDocument(Buffer.from([255]), name), /UTF-8/)
})

caseTest('Markdown 引用按段解码一次，跳过代码、未使用定义和页内锚点', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, () => {
  const { paths, notices } = skillDocumentReferences([
    '[docs](参考%20资料/使用%20说明.md#简介) ![图][asset] [页](#ref) [外](../outside) [站](https://invalid.example/)',
    '`[样例](missing.md)` [编码](a%2520b) [分隔符](a%2fb) [编码错误](a%ZZ)',
    '~~~md', '[样例](other.md)', '~~~', '', '[asset]: ./图.png', '[unused]: unused.md',
  ].join('\n'))
  assert.deepEqual(paths.sort(), ['参考 资料/使用 说明.md', '图.png'].sort())
  assert.deepEqual(notices.map(item => item.code).sort(), ['invalid-reference', 'outside-reference'])
  assert.deepEqual(skillDocumentReferences('[官网](https://example.org) [网址](http://example.org) [联系](mailto:hello@example.org)').notices, [])
})

caseTest('完整来源清单包含深层附件和点文件，凭据只返回类型与路径，确认绑定原件', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, async () => {
  await fixture(async (_, input) => {
    const root = input.entryRoot
    const file = join(root, 'a/b/c/参考 资料/使用 说明.md')
    await mkdir(join(root, 'a/b/c/参考 资料'), { recursive: true })
    await writeFile(join(root, 'SKILL.md'), document('[说明](a/b/c/参考%20资料/使用%20说明.md) [缺](missing.md)'))
    await writeFile(file, '文本')
    const secret = 'sk-proj-' + 'a'.repeat(24)
    await writeFile(join(root, '.env'), 'API_KEY=' + secret)
    const checked = await inspectSkillSource(input)
    assert.equal(checked.status, 'confirmation-required')
    assert.deepEqual(checked.risks.map(({ path, ruleId }) => [path, ruleId]), [['.env', 'provider-api-key']])
    assert.equal(JSON.stringify(checked).includes(secret), false)
    assert.deepEqual(checked.notices, [{ code: 'missing-reference', path: 'missing.md' }])
    assert.deepEqual(checked.snapshot.entries.map(file => file.path), ['.env','SKILL.md','a/b/c/参考 资料/使用 说明.md'])
    assert.equal(digestSkillSource({ ...checked.snapshot, entries: [...checked.snapshot.entries].reverse() }), checked.contentDigest)
    assert.equal(JSON.parse(serializeSkillSourceManifest('card', checked.snapshot)).schemaVersion, 2)
    assert.throws(() => serializeSkillSourceManifest('card', { ...checked.snapshot, entryRoot: '中'.repeat(22000) }), /64 KiB/)
    await verifySkillSource(input, checked)
    await writeFile(file, '更新')
    await assert.rejects(verifySkillSource(input, checked), /已变化/)
    await assert.rejects(verifySkillSource({ ...input, origin: { kind: 'shared' } }, await inspectSkillSource(input)), /已变化/)
    await writeFile(join(root, '.teams-resource.json'), '{}')
    await assert.rejects(inspectSkillSource(input), /保留/)
  })
})

caseTest('根别名、主文件链接、外部资料和断链可同时存在，外部资料不展开', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, async t => {
  const targets = new Map<string, string>()
  if (process.platform === 'win32') {
    const { lstat, readlink } = fs
    t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
      const info = await lstat(...args)
      if (targets.has(String(args[0]))) info.isSymbolicLink = () => true
      return info
    })
    t.mock.method(fs, 'readlink', async (...args: Parameters<typeof readlink>) =>
      targets.has(String(args[0])) ? targets.get(String(args[0])) : readlink(...args))
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  }
  async function fileLink(target: string, path: string) {
    if (process.platform !== 'win32') return symlink(target, path, 'file')
    targets.set(path, target)
    await writeFile(path, '')
  }
  await fixture(async (base, input) => {
    const realRoot = input.entryRoot, alias = join(base, 'my-review'), primary = join(realRoot, 'SKILL.md')
    const external = join(base, 'external')
    await mkdir(external)
    await symlink(realRoot, alias, directoryLink)
    const content = document('[参考](references/指南.md)')
    await writeFile(join(base, 'main'), content)
    await writeFile(join(base, 'same'), content)
    await fileLink(join(base, 'main'), primary)
    await symlink(external, join(realRoot, 'references'), directoryLink)
    await fileLink(join(base, 'missing'), join(realRoot, 'broken'))
    await writeFile(join(base, 'external.txt'), 'sk-proj-' + 'b'.repeat(24))
    await fileLink(join(base, 'external.txt'), join(realRoot, 'example.txt'))
    await writeFile(join(external, '.teams-resource.json'), '{}')
    const seen = new Set<string>()
    const source = { ...input, entryRoot: alias, assertAllowed: async (item: Parameters<SkillSourceInput['assertAllowed']>[0]) => {
      seen.add(item.path)
      await input.assertAllowed(item)
    } }
    const checked = await inspectSkillSource(source)
    assert.equal(checked.status, 'ready')
    assert.equal(checked.snapshot.realRoot, realRoot)
    assert.equal(checked.snapshot.entryRoot, alias)
    assert.equal(checked.snapshot.rootLinks.length, 1)
    assert.deepEqual(checked.snapshot.entries.map(item => item.kind), ['primary-link','attachment-link','attachment-link','attachment-link'])
    assert.deepEqual(checked.notices, [{ code: 'broken-link', path: 'broken' }])
    assert.deepEqual([...seen].sort(), ['.', 'SKILL.md', 'broken', 'example.txt', 'references'])
    await writeFile(join(external, '指南.md'), 'changed')
    await verifySkillSource(source, checked)
    await unlink(primary)
    await fileLink(join(base, 'same'), primary)
    await assert.rejects(verifySkillSource(source, checked), /已变化/)
    await unlink(primary)
    await fileLink(join(base, 'missing'), primary)
    await assert.rejects(inspectSkillSource(source), /SKILL.md/)
    assert.equal(await readFile(join(base, 'main'), 'utf8'), content)
  })
})

caseTest('受管归属拒绝、入口改指、直接和跨目录循环都阻断读取', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, async () => {
  await fixture(async (base, input) => {
    await writeFile(join(input.entryRoot, 'SKILL.md'), document())
    await assert.rejects(inspectSkillSource({ ...input, assertAllowed: async () => { throw new Error('归属待核对') } }), /归属待核对/)
    await assert.rejects(inspectSkillSource({ ...input, expectedRealRoot: base }), /改指/)
    await assert.rejects(inspectSkillSource({ ...input, entryRoot: '//invalid.example/share' }), /网络位置/)
    const a = join(input.entryRoot, 'a'), b = join(input.entryRoot, 'b')
    await mkdir(a)
    await mkdir(b)
    await symlink(input.entryRoot, join(a, 'loop'), directoryLink)
    await assert.rejects(inspectSkillSource(input), /循环/)
    await unlink(join(a, 'loop'))
    await symlink(b, join(a, 'to-b'), directoryLink)
    await symlink(a, join(b, 'to-a'), directoryLink)
    await assert.rejects(inspectSkillSource(input), /循环/)
  })
})

caseTest('主文件和完整来源计数独立受限，恰好 128 项可用', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, async () => {
  await fixture(async (_, input) => {
    await writeFile(join(input.entryRoot, 'SKILL.md'), document())
    await Promise.all(Array.from({ length: 127 }, (_, i) => writeFile(join(input.entryRoot, 'file-' + i), '')))
    assert.equal((await inspectSkillSource(input)).snapshot.entries.length, 128)
    await writeFile(join(input.entryRoot, 'extra'), '')
    await assert.rejects(inspectSkillSource(input), /128/)
  })
})

caseTest('复核期间在已列完的子目录新增普通文件或受管标记必须阻断', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, async () => {
  await fixture(async (_, input) => {
    await writeFile(join(input.entryRoot, 'SKILL.md'), document())
    const folder = join(input.entryRoot, 'docs')
    await mkdir(folder)
    const source = await inspectSkillSource(input)
    for (const filename of ['added.md', '.teams-resource.json']) {
      let closed = false, added = false
      await assert.rejects(verifySkillSource({ ...input, assertAllowed: async item => {
        await input.assertAllowed(item)
        if (item.path === 'docs') closed = true
        if (!added && closed && item.path === '.') {
          await writeFile(join(folder, filename), '{}')
          added = true
        }
      } }, source), /变化|保留/)
      assert.ok(added)
      await unlink(join(folder, filename))
    }
  })
})

caseTest('还原 YAML 和引用后再次扫描，凭据不会经描述、引用或名称错误返回', { category: 'unit', reason: '用临时目录和固定文本独立验证只读文件检查与链接证据，不执行资源业务操作' }, async () => {
  await fixture(async (_, input) => {
    const primary = join(input.entryRoot, 'SKILL.md')
    const secret = 'sk-proj-' + 'w'.repeat(24)
    await writeFile(primary, document('[ref](%73' + secret.slice(1) + ')', 'name: review\ndescription: "\\x73' + secret.slice(1) + '"'))
    const source = await inspectSkillSource(input)
    assert.equal(source.status, 'confirmation-required')
    assert.equal(JSON.stringify(source).includes(secret), false)
    assert.equal(source.risks.length, 1)
    await writeFile(primary, document('ok', 'name: ' + secret + '\ndescription: ok'))
    await assert.rejects(inspectSkillSource(input), error => String(error).includes('所在文件夹') && !String(error).includes(secret))
  })
})
