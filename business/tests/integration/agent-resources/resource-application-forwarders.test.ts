// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PublishedResource, ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import type { ClientPluginCaller } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { installManagedSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { canonicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { v1UpgradeFixture } from './v1-upgrade-fixture.js'

;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

interface PluginService { call(input: unknown, call?: (pluginId: string, input: unknown) => Promise<unknown>, caller?: ClientPluginCaller): Promise<any> }
interface PluginCall { pluginId: string; input: Record<string, unknown> }

const owner = { adapterId: 'chrys', instanceId: 'ins-1', environment: 'local' as const }

async function forwarderService(root: string, legacy = false) {
  const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
  let service!: PluginService
  const ctx = { effect() {}, provide(_id: string, value: unknown) { service = value as PluginService }, observe: { run: async (_name: string, _attributes: unknown, body: (operation: { result(value: unknown): void }) => Promise<unknown>) => body({ result() {} }) } } as unknown as Context
  const old = legacy ? await v1UpgradeFixture(root, true, { data: join(root, 'agent-resources', 'data'), manager: join(root, 'agent-management', 'data') }) : undefined
  await agentResources(ctx, { dataDir: join(root, 'agent-resources', 'data') })
  const calls: PluginCall[] = []
  const callPlugin = async (pluginId: string, input: unknown) => {
    calls.push({ pluginId, input: input as Record<string, unknown> })
    const action = (input as { action: string }).action
    if (action === 'apply.targets') return { targets: [] }
    if (action === 'resource.apply') return { appliedRevision: 'r2', nativeId: 'n1', target: JSON.stringify([owner.adapterId, owner.instanceId]) }
    if (action === 'resource.unapply.plan') {
      const address = input as { resourceId: string; target: string; nativeId: string; expectedRevision: string }
      return { resourceId: address.resourceId, resourceName: 'fixture', category: 'skill', target: address.target, targetName: 'Pi', nativeId: address.nativeId, revision: address.expectedRevision, key: 'plan-key', policy: { kind: 'remove-declaration' } }
    }
    if (action === 'resource.unbind' || action === 'resource.unapply') return { resources: [], applications: [], revision: 'r2' }
    throw new Error(`unexpected forwarded action: ${action}`)
  }
  return { service, calls, callPlugin, old }
}

caseTest('MCP 核对与结束待办在发送扩展请求前统一核对生命周期能力', { category: 'unit', reason: '旧管理组件前拒绝写入。配套版本核对未决预留并携带用户确认的原始参数。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-reconcile-forwarder-'))
  try {
    const { service } = await forwarderService(root)
    for (const version of [1, 2, 3]) {
      const calls: Record<string, unknown>[] = []
      const peer = async (_plugin: string, value: unknown) => {
        const command = value as Record<string, unknown>; calls.push(command)
        if (command.action === 'resource.mcp.capability') return { mcpDistributionContractVersion: version }
        return { state: 'retained', message: 'fixture' }
      }
      for (const input of [{ action: 'local.mcp.reconcile', pinId: 'pin' }, { action: 'local.mcp.abandon', pinId: 'pin', expectedKey: 'key', confirmedStopped: true, confirmedKeep: true }]) {
        if (version < 3) await assert.rejects(service.call(input, peer), /生命周期合同 3/)
        else await service.call(input, peer)
      }
      const forwarded = calls.filter(command => command.action !== 'resource.mcp.capability')
      assert.equal(forwarded.length, version < 3 ? 0 : 2)
      if (version === 3) assert.deepEqual(forwarded, [{ action: 'resource.mcp.reconcile', pinId: 'pin' }, { action: 'resource.mcp.abandon', pinId: 'pin', expectedKey: 'key', confirmedStopped: true, confirmedKeep: true }])
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const legacy of [false, true]) caseTest('work preparation verifies published bytes in the explicit runtime root independently of local cards' + (legacy ? ': legacy library' : ''), { category: 'unit', reason: 'Exercises the real resource service and filesystem with a controlled authenticated download. Missing, edited and deleted local cards or a released v1 library cannot alter an exact shared installation proof; foreign ownership and all installation bytes remain unchanged.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-work-prepare-'))
  try {
    const { service, old } = await forwarderService(root, legacy), data = join(root, 'agent-resources', 'data')
    const protectedPaths = old ? [join(old.manager, 'configuration-resources.json'), join(old.directory, 'SKILL.md'), join(old.directory, 'references/help.txt'), join(old.external, 'SKILL.md'),
      join(old.agentsRoot, 'skills/shared-skill/.teams-resource.json'), ...['acquired', 'published', 'applied', 'derived', 'subscriptions'].map(name => join(data, name + '.json'))] : []
    const originalBytes = await Promise.all(protectedPaths.map(path => readFile(path)))
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
    const text = '---\nname: work-pinned\ndescription: test\n---\nPinned content.\n', attachment = 'print("pinned")\n'
    const bundle: ResourcePackage = {
      definition: { category: 'skill', name: 'work-pinned', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: text } },
      files: [['SKILL.md', text], ['check.py', attachment]].map(([path, content]) => ({ path, content: Buffer.from(content).toString('base64'), sha256: sha256(content) })), dependencies: [],
    }
    const raw = JSON.stringify(bundle), now = new Date().toISOString(), id = randomUUID()
    const resource: PublishedResource = {
      id, name: 'work-pinned', category: 'skill', toolType: null, owner: { kind: 'personal', subject: 'alice' },
      visibility: { kind: 'public' }, status: 'published', createdAt: now,
      versions: [{ version: '1', sha256: sha256(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: now }],
    }
    const agentsRoot = await canonicalSharedSkillRoot(join(root, 'selected-home', '.agents'))
    const caller = { componentId: 'agent-execution' }
    const request = { action: 'skill.prepare', contractVersion: 2, resourceId: id, version: '1', sha256: sha256(raw), target: { instanceId: 'selected-icode', configRoot: join(root, 'config'), agentsRoot } }
    const download = join(root, 'download.json')
    let deny = false, corruptDownload = false, downloads = 0
    const callPlugin = async (plugin: string, input: unknown) => {
      const command = input as Record<string, any>
      if (plugin === 'account-access' && command.action === 'request-identity') return { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
      if (plugin === 'account-access' && command.action === 'invoke-bound' && command.input.action === 'resource.launch-get') {
        if (deny) throw new Error('published resource access denied')
        return { contractVersion: 2, subject: 'alice', resource }
      }
      if (plugin === 'account-access' && command.action === 'content.transfer.download') { downloads++; await writeFile(download, corruptDownload ? raw.replace('Pinned', 'Broken') : raw); return { downloadId: 'work-download', path: download } }
      if (plugin === 'account-access' && command.action === 'content.release') { await rm(download); return { released: true } }
      throw new Error('Unexpected preparation dependency: ' + plugin + '/' + command.action)
    }
    const missing = await service.call(request, callPlugin, caller)
    assert.equal(missing.sharedVerification?.status, 'missing', 'preparation must return the shared directory proof, never a library status object')
    await assert.rejects(service.call(request, callPlugin), /execution coordinator/)
    await assert.rejects(service.call({ ...request, contractVersion: 1 }, callPlugin, caller), /incompatible/)
    await assert.rejects(service.call({ ...request, target: { instanceId: 'selected-icode', configRoot: request.target.configRoot } }, callPlugin, caller), /shared root is required/)
    assert.equal(downloads, 1)
    assert.equal(missing.sharedVerification.status, 'missing')
    assert.equal(missing.application, undefined)
    const foreignData = join(root, 'foreign-data')
    const foreignLibrary = localResourceLibrary(foreignData)
    await foreignLibrary.initialize()
    const foreignAcquired = await foreignLibrary.obtain(resource, bundle, '1')
    const foreignCard = foreignAcquired.catalog.resources.find(card => card.id === foreignAcquired.localId)!
    if (foreignCard.payload.kind !== 'skill') throw new Error('Invalid foreign Skill fixture')
    const installed = await installManagedSkill(foreignData, foreignCard.payload.directory, agentsRoot, resource.name, { resourceId: foreignCard.id, serviceOrigin: 'https://test.example', environmentLabel: 'TEST', name: resource.name, version: '1' })
    const markerPath = join(installed.target, '.teams-resource.json'), marker = await readFile(markerPath, 'utf8')
    const prepare = async () => {
      const before = await service.call({ action: 'local.list' })
      const response = await service.call(request, callPlugin, caller)
      assert.equal(response.contractVersion, 2)
      assert.equal(response.subject, 'alice')
      assert.equal(response.sharedVerification.status, 'matched')
      assert.equal(response.application.directory, join(agentsRoot, 'skills', resource.name))
      assert.equal(await realpath(response.application.directory), installed.target)
      assert.equal(response.application.sharedRoot, agentsRoot)
      assert.equal('localResourceId' in response, false)
      assert.equal('localResourceId' in response.application, false)
      assert.equal(await readFile(markerPath, 'utf8'), marker, 'using a foreign installation never adopts ownership')
      assert.equal(await readFile(join(installed.target, 'check.py'), 'utf8'), attachment)
      assert.deepEqual(await service.call({ action: 'local.list' }), before, 'preparation does not write the local ledger')
      return response
    }
    const noCard = await prepare()
    if (!legacy) {
      assert.equal((await service.call({ action: 'local.list' })).catalog.resources.length, 0)
      const library = localResourceLibrary(data), acquired = await library.obtain(resource, bundle, '1')
      const catalog = configurationResourceStore(data), current = await catalog.read(), card = current.resources.find(item => item.id === acquired.localId)!
      if (card.payload.kind !== 'skill') throw new Error('Expected a Skill fixture')
      const changed = await catalog.save({ category: card.category, name: 'edited-local-card', toolType: card.toolType, payload: { kind: 'skill', directory: card.payload.directory, content: await readFile(join(card.payload.directory, 'SKILL.md'), 'utf8') } }, current.revision, card.id)
      assert.equal((await prepare()).sourceDirectory, noCard.sourceDirectory)
      await catalog.remove(card.id, changed.revision)
      await prepare()
    } else {
      const before = downloads
      await assert.rejects(service.call({ action: 'skill.work-sync', resourceId: id, version: '1', sha256: sha256(raw), confirmed: true, agentsRoot }, callPlugin), /teams-resource-upgrade/)
      assert.equal(downloads, before, 'blocked synchronization must not download or write before upgrading')
      assert.equal((await service.call({ action: 'local.list' })).state, 'legacy')
      assert.equal((await service.call({ action: 'resource.obtain', id, version: '1' }, callPlugin)).state, 'legacy')
    }
    const other = await service.call({ ...request, target: { ...request.target, agentsRoot: join(root, 'other-home', '.agents') } }, callPlugin, caller)
    assert.equal(other.sharedVerification.status, 'missing')
    assert.equal(other.application, undefined)
    if (process.platform === 'win32') {
      const mixedCase = await service.call({ ...request, target: { ...request.target, agentsRoot: agentsRoot.toUpperCase() } }, callPlugin, caller)
      assert.deepEqual(mixedCase.application, noCard.application)
    }
    await writeFile(join(installed.target, 'check.py'), 'locally modified attachment')
    const modified = await service.call(request, callPlugin, caller)
    assert.equal(modified.sharedVerification.status, 'local-modified')
    assert.equal(modified.application, undefined)
    assert.equal(await readFile(join(installed.target, 'check.py'), 'utf8'), 'locally modified attachment')
    deny = true
    await assert.rejects(service.call(request, callPlugin, caller), /access denied/)
    deny = false
    await assert.rejects(service.call({ ...request, sha256: 'b'.repeat(64) }, callPlugin, caller), /摘要/)
    corruptDownload = true
    await assert.rejects(service.call(request, callPlugin, caller), /摘要|checksum|digest/)
    assert.equal(await readFile(markerPath, 'utf8'), marker)
    for (const [index, path] of protectedPaths.entries()) assert.deepEqual(await readFile(path), originalBytes[index], path)
    if (old) await assert.rejects(readFile(join(data, 'configuration-resources.json')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('apply targets, apply and unbind forward to agent-management with remapped resource ids', { category: 'unit', reason: 'A mocked cross-plugin channel isolates the forwarder remapping (localId -> resourceId) without touching native configuration. The local.preview forwarder was removed together with its dead UI call site; resource.preview remains available on agent-management itself.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-fwd-route-'))
  try {
    const { service, calls, callPlugin } = await forwarderService(root)
    const last = () => calls.at(-1)!

    const targets = await service.call({ action: 'local.apply-targets', localId: 'res-1' }, callPlugin) as { targets: unknown[] }
    assert.equal(last().pluginId, 'agent-management')
    assert.deepEqual(last().input, { action: 'apply.targets', resourceId: 'res-1' })
    assert.deepEqual(targets, { targets: [] })

    const plan = await service.call({ action: 'local.unapply-plan', localId: 'res-1', target: 'pi-target', nativeId: 'settings', expectedRevision: 'r1' }, callPlugin)
    assert.deepEqual(last().input, { action: 'resource.unapply.plan', resourceId: 'res-1', target: 'pi-target', nativeId: 'settings', expectedRevision: 'r1' })
    assert.deepEqual(plan.policy, { kind: 'remove-declaration' })
    assert.equal(plan.key, 'plan-key')

    const applied = await service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'mcp', credentials: { TOKEN: 'v' }, parameters: {}, expectedRevision: 'r1' }, callPlugin) as { appliedRevision: string; nativeId: string }
    assert.deepEqual(last().input, { action: 'resource.apply', resourceId: 'res-1', owner, category: 'mcp', credentials: { TOKEN: 'v' }, parameters: {}, expectedRevision: 'r1' })
    assert.equal(applied.appliedRevision, 'r2')
    assert.equal(applied.nativeId, 'n1')

    await service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'mcp', credentials: {}, parameters: {}, expectedRevision: 'r2', expectedNativeId: 'Code/mcp/exact' }, callPlugin)
    assert.equal(last().input.expectedNativeId, 'Code/mcp/exact')

    await service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'skill', credentials: {}, parameters: {}, expectedRevision: 'r2', confirmedOverwrite: true, expectedTargetKey: 'a'.repeat(64) }, callPlugin)
    assert.equal(last().input.expectedTargetKey, 'a'.repeat(64))

    await service.call({ action: 'local.unbind', target: 'ins-1', category: 'mcp', nativeId: 'n1', resourceId: 'res-1', expectedRevision: 'r2' }, callPlugin)
    assert.deepEqual(last().input, { action: 'resource.unbind', target: 'ins-1', category: 'mcp', nativeId: 'n1', resourceId: 'res-1', expectedRevision: 'r2' })

    await service.call({ action: 'local.unapply', localId: 'res-1', target: '当前系统用户 · Pi', nativeId: 'n1', expectedRevision: 'r2' }, callPlugin)
    assert.deepEqual(last().input, { action: 'resource.unapply', resourceId: 'res-1', target: '当前系统用户 · Pi', nativeId: 'n1', expectedRevision: 'r2' })

    await service.call({ action: 'local.unapply', localId: 'res-1', target: '当前系统用户 · Pi', nativeId: 'n1', expectedRevision: 'r2', owner }, callPlugin)
    assert.deepEqual(last().input, { action: 'resource.unapply', resourceId: 'res-1', target: '当前系统用户 · Pi', nativeId: 'n1', expectedRevision: 'r2', owner })

    await service.call({ action: 'local.unapply', localId: 'res-1', target: '当前系统用户 · Pi', nativeId: 'n1', expectedRevision: 'r2', owner, allowUnreachable: true }, callPlugin)
    assert.deepEqual(last().input, { action: 'resource.unapply', resourceId: 'res-1', target: '当前系统用户 · Pi', nativeId: 'n1', expectedRevision: 'r2', owner, allowUnreachable: true })

    await service.call({ action: 'local.unapply', localId: 'res-1', target: 'pi-target', nativeId: 'settings', expectedRevision: 'r2', expectedPlanKey: plan.key, confirmModified: true }, callPlugin)
    assert.deepEqual(last().input, { action: 'resource.unapply', resourceId: 'res-1', target: 'pi-target', nativeId: 'settings', expectedRevision: 'r2', expectedPlanKey: 'plan-key', confirmModified: true })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('forwarders reject missing call plugin and invalid request fields', { category: 'unit', reason: 'The forwarders must fail explicitly (no silent fallback) when the cross-plugin channel is absent or required fields are missing.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ra-fwd-reject-'))
  try {
    const { service } = await forwarderService(root)
    const noop = async () => null

    await assert.rejects(service.call({ action: 'local.apply-targets', localId: 'res-1' }), /请选择本地资源/)
    await assert.rejects(service.call({ action: 'local.apply-targets' }, noop), /请选择本地资源/)

    await assert.rejects(service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'mcp', parameters: {}, expectedRevision: 'r1' }, noop), /无效资源应用请求/)
    await assert.rejects(service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'mcp', credentials: [], parameters: {}, expectedRevision: 'r1' }, noop), /无效资源应用请求/)
    await assert.rejects(service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'mcp', credentials: {}, parameters: {}, expectedRevision: 'r1', expectedNativeId: '' }, noop), /无效资源应用请求/)
    await assert.rejects(service.call({ action: 'local.apply', localId: 'res-1', owner, category: 'skill', credentials: {}, parameters: {}, expectedRevision: 'r1', expectedTargetKey: 'invalid' }, noop), /无效资源应用请求/)

    await assert.rejects(service.call({ action: 'local.unbind', target: 'ins-1', category: 'mcp', nativeId: 'n1' }, noop), /无效应用关系/)
    await assert.rejects(service.call({ action: 'local.unbind', target: 'ins-1', category: 'mcp', nativeId: 'n1', expectedRevision: 'r2' }), /无效应用关系/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('work Skill confirmation reply preserves the pinned request and fences the next installation', { category: 'unit', reason: 'The public service returns a resumable request for a changed disk observation. Real installation bytes and the local catalog establish that an old confirmation does not install again.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-work-confirmation-'))
  try {
    const { service } = await forwarderService(root)
    const text = '---\nname: work-confirmation\ndescription: test\n---\nPinned content.\n'
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
    const bundle: ResourcePackage = {
      definition: { category: 'skill', name: 'work-confirmation', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: text } },
      files: [{ path: 'SKILL.md', content: Buffer.from(text).toString('base64'), sha256: sha256(text) }], dependencies: [],
    }
    const raw = JSON.stringify(bundle), now = new Date().toISOString(), id = randomUUID()
    const resource: PublishedResource = {
      id, name: 'work-confirmation', category: 'skill', toolType: null, owner: { kind: 'personal', subject: 'alice' },
      visibility: { kind: 'public' }, status: 'published', createdAt: now,
      versions: [{ version: '1', sha256: sha256(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: now }],
    }
    const download = join(root, 'download.json')
    const callPlugin = async (plugin: string, input: unknown) => {
      const request = input as Record<string, any>
      if (plugin === 'agent-management' && request.action === 'resource.list') return { applicationContractVersion: 2 }
      if (plugin === 'account-access' && request.action === 'request-identity') return { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
      if (plugin === 'account-access' && request.action === 'invoke-bound' && request.input.action === 'resource.launch-get') return { contractVersion: 2, subject: 'alice', resource }
      if (plugin === 'account-access' && request.action === 'content.transfer.download') { await writeFile(download, raw); return { downloadId: 'work-download', path: download } }
      if (plugin === 'account-access' && request.action === 'content.release') { await rm(download); return { released: true } }
      throw new Error('Unexpected work sync call: ' + plugin + '/' + request.action)
    }
    const request = { action: 'skill.work-sync', resourceId: id, version: '1', sha256: sha256(raw), confirmed: true, agentsRoot: join(root, '.agents') }
    const first = await service.call(request, callPlugin)
    assert.equal(first.status, 'confirmation-required')
    assert.equal(first.sharedVerification.status, 'missing')
    assert.deepEqual(first.request, { ...request, expectedTargetKey: first.sharedVerification.targetKey })
    assert.equal((await service.call({ action: 'local.list' })).catalog.resources.length, 0)
    const installed = await service.call(first.request, callPlugin)
    assert.equal(await readFile(join(installed.directory, 'SKILL.md'), 'utf8'), text)
    const before = (await service.call({ action: 'local.list' })).catalog
    const changed = await service.call(first.request, callPlugin)
    assert.equal(changed.status, 'confirmation-required')
    assert.equal(changed.sharedVerification.status, 'matched')
    assert.notEqual(changed.request.expectedTargetKey, first.request.expectedTargetKey)
    assert.deepEqual(changed.request, { ...request, expectedTargetKey: changed.sharedVerification.targetKey })
    assert.deepEqual((await service.call({ action: 'local.list' })).catalog, before)
    assert.equal(await readFile(join(installed.directory, 'SKILL.md'), 'utf8'), text)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('work Skill sync rejects an old management contract before fetching or installing content', { category: 'unit', reason: 'The existing management catalog reply advertises the shared-address protocol. Missing or old support must stop the second writer before remote fetch or any native write.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-old-management-'))
  try {
    const { service } = await forwarderService(root)
    for (const applicationContractVersion of [undefined, 1]) {
      const calls: PluginCall[] = []
      await assert.rejects(service.call({ action: 'skill.work-sync', resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '1', sha256: 'a'.repeat(64), confirmed: true }, async (pluginId, input) => {
        calls.push({ pluginId, input: input as Record<string, unknown> })
        return { resources: [], applications: [], revision: null, applicationContractVersion }
      }), /请先升级.*未安装 Skill/)
      assert.deepEqual(calls, [{ pluginId: 'agent-management', input: { action: 'resource.list' } }])
      assert.equal((await service.call({ action: 'local.list' })).catalog.resources.length, 0)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
